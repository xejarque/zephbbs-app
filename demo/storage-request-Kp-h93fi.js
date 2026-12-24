// Portable Rust storage operations use the same filesystem and SQLite services
// as TS. Handles never cross this boundary. @ref LLP 1027.001 D2.
import { authorize, bodyTarget, createFileSystem, requestBody } from './storage-fs.js';
import { createSqlite } from './storage-sqlite.js';
import { READ_BYTES, RESULT_LIMIT, agentStorageRefusal, parseReadRange, storageKey } from './storage-environment.js';
import { grantError, knownFolderPath } from './grant-admission.js';
import './documents-glue.js';
const maxBytes = 16 << 20;
let toldAgent = false;
const encoder = new TextEncoder();
const bytes = args => {
  if (typeof args.text === 'string') return encoder.encode(args.text);
  if (!Array.isArray(args.bytes) || args.bytes.some(n => !Number.isInteger(n) || n < 0 || n > 255)) throw new Error('storage: invalid bytes');
  return Uint8Array.from(args.bytes);
};
const sqlValue = value => {
  if (value === null || typeof value === 'string' || typeof value === 'number' && Number.isFinite(value)) return value;
  if (value && typeof value === 'object' && Object.keys(value).length === 1) {
    if (typeof value.integer === 'string' && /^-?(0|[1-9][0-9]*)$/.test(value.integer)) {
      const n = BigInt(value.integer);
      if (n >= -(1n << 63n) && n < (1n << 63n)) return n;
    }
    if ('bytes' in value) return bytes(value);
  }
  throw new Error('invalid SQLite parameter');
};
const wire = value => {
  if (typeof value === 'bigint') return {integer:String(value)};
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return {bytes:Array.from(new Uint8Array(value.buffer || value, value.byteOffset || 0, value.byteLength))};
  return value;
};
const result = r => ({changes:String(r.changes),lastInsertRowid:String(r.lastInsertRowid)});
// The fields of a request's record that `keys` names, a null one absent: `compressImage`'s edit (LLP 1133.019
// D15), `type`, and `maxBytes` and `quality`, either of which may be unsaid (LLP 1069.002 A1.12).
const present = (args, keys) => Object.fromEntries(keys.filter(k=>args[k]!=null).map(k=>[k,args[k]]));
function base64(bytes) { let text='';for (let i=0;i<bytes.length;i+=16384)text+=String.fromCharCode(...bytes.subarray(i,i+16384));return btoa(text); }
function replyError(error) {
  const message = String(error?.message ?? error);
  const code = typeof error?.code === 'string' ? error.code : '';
  if (!/^E[A-Z]+$/.test(code)) return message;
  const prefixed = message.startsWith(`${code}: `)
    || message.startsWith(`document ${code}: `)
    || message.startsWith(`filesystem: ${code}: `)
    || message.startsWith(`SQLite ${code}: `);
  return prefixed ? message : `${code}: ${message}`;
}
export function createStorageRequests(appId, admitted) {
  const services = new Map(), key = storageKey(appId); let disposed = false;
  // What the app keeps across launches is read back before a request reaches it (LLP 1069.010.000 D4).
  const kept = globalThis.exact.documents.keeping(appId, admitted);
  // Each database's requests take turns. The worker opens a database under
  // its file's exclusive lock, in one queue per page: a second open waiting
  // for the lock there holds back the first's queries and close, and both
  // stall until the lock's 10 s bound refuses the second.
  const turns = new Map();
  const inTurn = async (path, work) => {
    const before = turns.get(path) ?? Promise.resolve();
    let done;
    const mine = before.then(() => new Promise(resolve => { done = resolve; }));
    turns.set(path, mine);
    await before;
    try { return await work(); }
    finally { done(); if (turns.get(path) === mine) turns.delete(path); }
  };
  const check = () => { if(disposed)throw new Error('storage source unloaded'); };
  return {
    /** A canvas capture's encoded file at `path` (LLP 1056 D9, as amended for #188), as `fs.atomicWriteFile`
     *  writes it, under `scope` (the app's grants, or a source's narrower ones). */
    async writeCapture(path, bytes, scope = null, active = () => true) {
      check();
      scope ??= admitted;
      const invalid = grantError(scope); if (invalid) throw new Error(invalid);
      if (key == null) throw Object.assign(new Error(agentStorageRefusal), { code: 'agent' });
      const target = await bodyTarget(appId, scope, path);
      const refusal = () => {
        check();
        return active() ? undefined : new DOMException("the capture's ticket is no longer held", 'AbortError');
      };
      return target.put(new Response(bytes), bytes.byteLength, null, refusal, refusal);
    },
    async run(payload, scope = null) {
      try {
        check();
        if (encoder.encode(payload).length > maxBytes) throw new Error('storage request exceeds its byte limit');
        const request=JSON.parse(payload), {op,args}=request;
        scope ??= admitted;
        const invalid=grantError(scope);if(invalid)throw new Error(invalid);
        // `fs.recentDocuments` and `fs.forgetDocument` (LLP 1069.010.000 D5): the page's kept handles.
        if (op==='fs.recentDocuments'||op==='fs.forgetDocument') {
          await kept;
          const value=op==='fs.recentDocuments'?await globalThis.exact.documents.recent(scope):await globalThis.exact.documents.forget(args?.path,scope);
          return encoder.encode(JSON.stringify(value??null));
        }
        if ([args?.path, args?.destination].some(knownFolderPath)) throw Object.assign(new Error('NotSupportedError: well-known folders are unavailable on this host'), { name: 'NotSupportedError', code: 'failed' });
        // An image is read from an app file or a chosen document and written to an app file (LLP 1069.002 A1.1, A1.13),
        // refused before the document branch otherwise; a document's is read in the page (documents-glue.js `image`).
        const image=op==='fs.compressImage'||op==='fs.transformImage';
        if (image && !(typeof args?.path==='string'&&(args.path.startsWith('app:/')||args.path.startsWith('doc:/'))&&typeof args?.destination==='string'&&args.destination.startsWith('app:/'))) throw new Error(op.slice(3)+': needs an app:/ destination and an app:/ or doc: source');
        const imageIn=image&&args.path.startsWith('doc:/');
        // A document the person chose is not app storage (LLP 1069.010 D1).
        // A document copied into an app file needs app storage too (documents-glue.js `copyFile`).
        const copiesIn=op==='fs.copyFile'&&typeof args?.path==='string'&&args.path.startsWith('doc:/')&&typeof args.destination==='string'&&args.destination.startsWith('app:/');
        if (request.version===1 && typeof args?.path==='string' && args.path.startsWith('doc:/') && !copiesIn && !imageIn) {
          const data=['fs.writeFile','fs.atomicWriteFile','fs.appendFile'].includes(op)?bytes(args):null;
          const encoded=encoder.encode(JSON.stringify(await globalThis.exact.documents.run(op,args,data,scope)??null));
          if(encoded.length>maxBytes)throw new Error('storage result exceeds its byte limit');
          return encoded;
        }
        if (request.version===1 && op==='fs.readRange') {
          if (!args || typeof args.path!=='string' || !args.path.startsWith('app:/')) throw new Error('invalid portable storage request');
          const spec=parseReadRange(args.position,args.length,args.expect!=null?{expect:args.expect}:undefined,'fs.readRange');
          authorize(scope,'fs.read',args.path);
          if (spec.length>READ_BYTES) throw new Error(RESULT_LIMIT);
        }
        if (key == null) {
          // The first refused read or write is said once, as on every host (trivia F7): the page's console reaches the driver's logs.
          if (!toldAgent) { toldAgent = true; console.warn(`storage refused (agent): ${agentStorageRefusal}`); }
          throw new Error(agentStorageRefusal);
        }
        if (request.version!==1 || !args || typeof args.path!=='string' || !(args.path.startsWith('app:/') || copiesIn || imageIn)) throw new Error('invalid portable storage request');
        const scopeKey=scope.seal;
        if (!services.has(scopeKey)) services.set(scopeKey,{fs:createFileSystem(key,scope),sqlite:createSqlite(key,scope)});
        const {fs,sqlite}=services.get(scopeKey); let value;
        if (op==='sqlite' || op==='sqlite.transaction') {
          if (!Array.isArray(args.commands) || args.commands.length>10000) throw new Error('invalid SQLite commands');
          // As data/host/src/native.rs refuses it: a request has no foreignKeys mode.
          if (Object.hasOwn(args,'foreignKeys')) throw new Error('storage: a Rust source\'s SQLite request has no foreignKeys mode; run the migration from app.ts with transaction(statements, { foreignKeys: "check" })');
          const commands=args.commands.map(c=>{
            if (!c || !['execute','query'].includes(c.kind) || typeof c.sql!=='string' || !Array.isArray(c.params)) throw new Error('invalid SQLite command');
            return {...c,params:c.params.map(sqlValue)};
          });
          if(op==='sqlite.transaction' && commands.some(c=>c.kind!=='execute'))throw new Error('SQLite write transaction requires execute commands');
          value=await inTurn(args.path, async () => {
            const db=await sqlite.open(args.path);
            try {
              check();
              if(op==='sqlite.transaction') return (await db.transaction(commands.map(({sql,params})=>({sql,params})))).map(result);
              const out=[];
              for(const c of commands){check();if(c.kind==='query'){
                const r=await db.query(c.sql,c.params);out.push({columns:r.columns,rows:r.rows.map(row=>row.map(wire))});
              }else out.push(result(await db.execute(c.sql,c.params)));}
              return out;
            } finally { await db.close(); }
          });
        } else {
          check();
          switch(op) {
            case 'fs.readFile':value={base64:base64(new Uint8Array(await fs.readFile(args.path)))};break;
            case 'fs.readRange': {
              const spec = parseReadRange(args.position, args.length, args.expect != null ? { expect: args.expect } : undefined, 'fs.readRange');
              value = { base64: base64(new Uint8Array(await fs.readRange(args.path, spec.position, spec.length, spec.expect ? { expect: spec.expect } : undefined))) };
              break;
            }
            case 'fs.writeFile':case 'fs.atomicWriteFile':case 'fs.appendFile':value=await fs[op.slice(3)](args.path,bytes(args));break;
            case 'fs.copyFile':
              if(copiesIn){value=await globalThis.exact.documents.copyFile(args.path,args.destination,scope,fs);break;}
            // falls through
            case 'fs.rename':
              if(typeof args.destination!=='string'||!args.destination.startsWith('app:/'))throw new Error('portable storage needs an app:/ destination');
              value=await fs[op.slice(3)](args.path,args.destination);break;
            case 'fs.compressImage': case 'fs.transformImage': {
              // A transform's record is D14's options beside the two paths (LLP 1133.019 D17).
              const {path,destination,...rest}=args, method=op.slice(3);
              const options=method==='compressImage'?{...present(args,['rotate','flip','crop','maxBytes','quality','type']),maxDimension:args.maxDimension}:rest;
              value=imageIn?await globalThis.exact.documents.image(method,path,destination,options,scope,fs):await fs[method](path,destination,options);break;
            }
            case 'fs.mkdir':case 'fs.rm':case 'fs.readdir':case 'fs.realpath':case 'fs.stat':value=await fs[op.slice(3)](args.path);break;
            default:throw new Error('unsupported storage operation '+op);
          }
        }
        check();
        const encoded=encoder.encode(JSON.stringify(value??null));
        if(encoded.length>maxBytes)throw new Error('storage result exceeds its byte limit');
        return encoded;
      } catch(error) { return encoder.encode(JSON.stringify({error:replyError(error)})); }
    },
    dispose() { disposed=true;for(const service of services.values()){service.fs.dispose();service.sqlite.dispose();}services.clear(); },
  };
}

if(globalThis.exact){globalThis.exact.createStorageRequests=createStorageRequests;globalThis.exact.requestBody=requestBody;globalThis.exact.bodyTarget=bodyTarget;}
