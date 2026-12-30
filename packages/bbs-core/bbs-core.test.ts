import { describe, expect, test } from 'bun:test';
import {
  BbsAuthError,
  BbsClient,
  BbsMediaError,
  MEDIA_CHUNK_B64_BYTES,
  MEDIA_CHUNK_BYTES,
  MEDIA_CHUNK_FIELD_MAX_CHARS,
  MEDIA_MAX_BYTES,
  MEDIA_MAX_CHUNKS,
  MODEM_CMD_SEND_DM,
  MODEM_EVT_CONTACTS,
  MODEM_EVT_RX_DM,
  MODEM_LINE_MAX_BYTES,
  MOCK_PRIVATE_PASSWORD,
  MockTransport,
  NativeBleTransport,
  type BbsTransport,
  base64Decode,
  base64Encode,
  crc16Ccitt,
  crc16Hex,
  decodeModemEvent,
  encodeModemSendDm,
  expandCheckersBoard,
  expandChessFen,
  formatB1Command,
  parseB1Response,
  sanitizeMediaTitle,
  splitMediaChunks,
  utf8Decode,
  utf8Encode,
} from './index.ts';

describe('bbs-core protocol', () => {
  test('crc16Ccitt matches standard CCITT-FALSE vector', () => {
    const vec = utf8Encode('123456789');
    expect(crc16Ccitt(vec)).toBe(0x29b1);
    expect(crc16Hex(vec)).toBe('29b1');
  });

  test('pure-JS UTF-8 and Base64 roundtrip across padding boundaries', () => {
    for (const sample of ['', 'A', 'AB', 'ABC', 'ZephCore 868MHz ñ € 📡']) {
      const raw = utf8Encode(sample);
      const b64 = base64Encode(raw);
      const decoded = base64Decode(b64);
      expect(utf8Decode(decoded)).toBe(sample);
    }
    expect(() => base64Decode('abc')).toThrow();
    expect(() => base64Decode('a=bc')).toThrow();
  });

  test('@B1: command formatting and response parsing', () => {
    expect(formatB1Command('hello', 4)).toBe('@B1:HELLO:4');
    expect(formatB1Command('post', 7, '1:Hola mesh')).toBe('@B1:POST:7:1:Hola mesh');

    const ok = parseB1Response('@B1:OK:7:1/1:seq=3');
    expect(ok).toEqual({
      ok: true,
      status: 'OK',
      seq: 7,
      page: 1,
      totalPages: 1,
      payload: 'seq=3',
      raw: '@B1:OK:7:1/1:seq=3',
    });

    const err = parseB1Response('@B1:ERR:9:0/0:BAD_CRC');
    expect(err?.ok).toBe(false);
    expect(err?.payload).toBe('BAD_CRC');
    expect(parseB1Response('plain text')).toBeNull();
  });

  test('binary BLE modem framing encode/decode', () => {
    const frame = encodeModemSendDm('b0b0b0b0b001', '@B1:HELLO:1');
    expect(frame[0]).toBe(MODEM_CMD_SEND_DM);
    expect(frame[1]).toBe(0xb0);
    expect(frame[7]).toBe(11);
    expect(utf8Decode(frame.subarray(8))).toBe('@B1:HELLO:1');

    const rxTxt = utf8Encode('@B1:OK:1:1/1:v=1');
    const rxPkt = new Uint8Array(13 + rxTxt.length);
    rxPkt[0] = MODEM_EVT_RX_DM;
    rxPkt[1] = 0xaa;
    rxPkt[11] = 32; // +8.0 dB (x4)
    rxPkt[12] = rxTxt.length;
    rxPkt.set(rxTxt, 13);
    const decoded = decodeModemEvent(rxPkt);
    expect(decoded.type).toBe('rxDm');
    if (decoded.type === 'rxDm') {
      expect(decoded.snrDb).toBe(8);
      expect(decoded.text).toBe('@B1:OK:1:1/1:v=1');
    }

    const name = utf8Encode('V43-BBS');
    const cPkt = new Uint8Array(3 + 8 + name.length);
    cPkt[0] = MODEM_EVT_CONTACTS;
    cPkt[1] = 1;
    cPkt[2] = 1;
    cPkt[3] = 0x11;
    cPkt[9] = 1;
    cPkt[10] = name.length;
    cPkt.set(name, 11);
    const cEv = decodeModemEvent(cPkt);
    expect(cEv.type).toBe('contacts');
    if (cEv.type === 'contacts') {
      expect(cEv.done).toBe(true);
      expect(cEv.contacts[0]?.name).toBe('V43-BBS');
    }
  });

  test('board helpers expand chess FEN and checkers compact board', () => {
    const chess = expandChessFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
    expect(chess.length).toBe(64);
    expect(chess.find((c) => c.coord === 'e4')?.piece).toBe('P');
    expect(chess.find((c) => c.coord === 'e2')?.piece).toBe('');

    const checkers = expandCheckersBoard('wwwwwwwwwwww........bbbbbbbbbbbb');
    expect(checkers.length).toBe(64);
    expect(checkers.find((c) => c.coord === 'a1')?.piece).toBe('w');
    expect(checkers.find((c) => c.coord === 'b8')?.piece).toBe('b');
  });
});

describe('BbsClient + MockTransport', () => {
  test('hello, node telemetry, boards, bulletins, and posting', async () => {
    const client = new BbsClient(new MockTransport());
    await client.connect();

    const hello = await client.hello();
    expect(hello.handle).toBe('DemoUser');
    expect(hello.boardsCount).toBe(2);

    const node = await client.nodeInfo();
    expect(node.batteryMv).toBe(4120);
    expect(node.snrDb).toBe('8.5');

    const boards = await client.listBoards();
    expect(boards.length).toBe(2);

    const newSeq = await client.postBoard(1, 'Probando app movil');
    expect(newSeq).toBeGreaterThan(0);

    const posts = await client.readBoard(1);
    expect(posts.some((p) => p.text === 'Probando app movil')).toBe(true);

    const bulletins = await client.listBulletins();
    expect(bulletins.length).toBe(2);
    const rules = await client.readBulletin(1);
    expect(rules.title).toBe('BBS Rules');
  });

  test('listMail asks for the whole list from its first item and returns an array', async () => {
    const { transport } = scriptedTransport([
      ['@B1:LIST:{seq}:mail:1:full', '@B1:OK:{seq}:1/1:6*Ana:Tercer: aviso'],
    ]);
    expect(await new BbsClient(transport).listMail()).toEqual([
      { id: 6, unread: true, from: 'Ana', preview: 'Tercer: aviso' },
    ]);
  });

  test('mail list, read, send, and delete', async () => {
    const client = new BbsClient(new MockTransport());
    const users = await client.listUsers();
    expect(users).toEqual([
      { handle: 'SysOp', isSysOp: true },
      { handle: 'EA3ZEP', isSysOp: false },
    ]);

    const inbox = await client.listMail();
    expect(inbox.length).toBe(2);
    expect(inbox[0]?.unread).toBe(true);

    const read = await client.readMail(1);
    expect(read.from).toBe('SysOp');

    const sentId = await client.sendMail('EA3ZEP', 'QSL 73!');
    expect(sentId).toBeGreaterThan(0);

    const afterSend = await client.listMail();
    expect(afterSend.some((m) => m.id === sentId)).toBe(true);

    await client.deleteMail(sentId);
    const afterDel = await client.listMail();
    expect(afterDel.some((m) => m.id === sentId)).toBe(false);
  });

  test('chess/checkers games + doors + hall of fame', async () => {
    const client = new BbsClient(new MockTransport());
    const chess = await client.newGame('c', 'bot', 'w');
    expect(chess.id).toBe(1);
    expect(chess.fenOrBoard.startsWith('rnbqkbnr/')).toBe(true);

    const afterMove = await client.gameMove('c', chess.id, 'e2e4');
    expect(afterMove.lastMove).toBe('e2e4');
    const cells = expandChessFen(afterMove.fenOrBoard);
    expect(cells.find((c) => c.coord === 'e4')?.piece).toBe('P');
    expect(cells.find((c) => c.coord === 'e2')?.piece).toBe('');

    const games = await client.listGames();
    expect(games.length).toBe(1);

    // The node starts a game on an empty argument and only then judges guesses.
    expect(await client.doorAction('wordle', '')).toBe('Wordle 5L (6 intentos). Envia: /wordle RADIO');
    expect(await client.doorAction('wordle', 'RATIO')).toBe('Wordle 1/6: [R][A]_[I][O]');
    expect(await client.doorAction('wordle', 'RADIO')).toBe('[R][A][D][I][O] GANAS (2/6) +15pts!');

    const hof = await client.listHof();
    expect(hof.length).toBe(3);

    await client.gameResign('c', chess.id);
    const ended = await client.gameState('c', chess.id);
    expect(ended.status).toBe(2);
  });

  test('feeds snapshot returns weather, solar, and RSS news', async () => {
    const client = new BbsClient(new MockTransport());
    const feeds = await client.feeds();
    expect(feeds.weather.valid).toBe(true);
    expect(feeds.weather.location).toBe('V43-Hill');
    expect(feeds.solar.sfi).toBe(168);
    expect(feeds.news.headlines.length).toBe(2);
  });

  test('media chunked download verifies CRC-16, upload succeeds, bad CRC fails, delete removes', async () => {
    const client = new BbsClient(new MockTransport());
    const banner = await client.mediaDownload(1);
    expect(banner.crcOk).toBe(true);
    expect(utf8Decode(banner.bytes)).toContain('ZEPHCORE BBS');

    const payload = utf8Encode('Linea 1 del dibujo ANSI de prueba para validar multiples chunks de 64 bytes.\nLinea 2 ok!');
    const createdId = await client.mediaUpload('ansi', 'Test Art', payload);
    expect(createdId).toBe(2);

    const downloaded = await client.mediaDownload(createdId);
    expect(downloaded.crcOk).toBe(true);
    expect(utf8Decode(downloaded.bytes)).toBe(utf8Decode(payload));

    await expect(client.mediaUpload('ansi', 'Bad', payload, '0000')).rejects.toThrow('BAD_CRC');

    await client.mediaDelete(createdId);
    const afterDel = await client.mediaList();
    expect(afterDel.some((m) => m.id === createdId)).toBe(false);
  });

  test('NativeBleTransport sends @B1: frames via native invoker and emits reply', async () => {
    const bridge = new NativeBleTransport();
    const seen: Record<string, unknown>[] = [];
    bridge.setInvoker(async (req) => {
      seen.push(req);
      if (req.op === 'ble_connect') return { connected: true };
      if (req.op === 'ble_send_and_wait') {
        return {
          ok: true,
          line: `@B1:OK:${req.seq}:1/1:v=1;lang=en;acc=open;mail=0;turn=0;b=1;n=CompanionBBS;m=Live`,
        };
      }
      return {};
    });

    const client = new BbsClient(bridge);
    const info = await client.hello();
    expect(info.handle).toBe('CompanionBBS');
    expect(info.motd).toBe('Live');
    expect(seen.some((r) => r.op === 'ble_send_and_wait')).toBe(true);
  });

  test('BbsClient subscribes listener when switching to an already-connected transport', async () => {
    const client = new BbsClient(new MockTransport());
    const bridge = new NativeBleTransport();
    bridge.setInvoker(async (req) => {
      if (req.op === 'ble_send_and_wait') {
        return {
          ok: true,
          line: `@B1:OK:${req.seq}:1/1:v=1;lang=en;acc=open;mail=0;turn=0;b=4;n=Repeater-F85B1BA5 BBS;m=Live`,
        };
      }
      return {};
    });

    bridge.setConnected(true);
    client.setTransport(bridge);

    const info = await client.hello();
    expect(info.handle).toBe('Repeater-F85B1BA5 BBS');
    expect(info.boardsCount).toBe(4);
  });

  test('la BBS de demostración abierta conserva su saludo y escribe sin contraseña', async () => {
    const transport = new MockTransport();
    const lines: string[] = [];
    transport.onLine((line) => lines.push(line));
    const client = new BbsClient(transport);

    const hello = await client.hello();
    expect(hello.access).toBe('open');
    expect(lines).toEqual([
      '@B1:OK:1:1/1:v=1;lang=en;acc=open;mail=1;turn=0;b=2;rm=open;rmpk=5a5a5a5a0001;n=DemoUser;m=Bienvenidos a ZephCore BBS!',
    ]);
    expect(await client.postBoard(2, 'Anuncio en abierto')).toBe(3);
  });
});

function scriptedTransport(steps: ReadonlyArray<readonly [string, string]>): {
  transport: BbsTransport;
  wires: string[];
} {
  const wires: string[] = [];
  let receive: (line: string) => void = () => {};
  const transport: BbsTransport = {
    mode: 'scripted',
    status: 'connected',
    async connect() {},
    async disconnect() {},
    onLine(callback) {
      receive = callback;
      return () => {
        receive = () => {};
      };
    },
    async sendLine(line) {
      wires.push(line);
      const step = steps[wires.length - 1];
      if (!step) throw new Error(`Frame inesperado: ${line}`);
      const [expected, reply] = step;
      const seq = String(wires.length);
      expect(line).toBe(expected.replace('{seq}', seq));
      receive(reply.replace('{seq}', seq));
    },
  };
  return { transport, wires };
}

describe('BbsClient · BBS privada (PASS)', () => {
  test('envía el frame PASS con la secuencia sustituida y autentica la sesión', async () => {
    const { transport, wires } = scriptedTransport([
      ['@B1:HELLO:{seq}:full', '@B1:OK:{seq}:1/1:v=1;lang=es;acc=private;mail=0;turn=0;b=2;n=Repetidor;m=73'],
      ['@B1:PASS:{seq}:clave-demo-73', '@B1:OK:{seq}:1/1:authed=1'],
    ]);
    const client = new BbsClient(transport);

    const hello = await client.hello();
    expect(hello.access).toBe('private');
    expect(client.authenticated).toBe(false);

    await client.pass('clave-demo-73');
    expect(client.authenticated).toBe(true);
    expect(wires).toEqual(['@B1:HELLO:1:full', '@B1:PASS:2:clave-demo-73']);
  });

  const refusals: ReadonlyArray<readonly [string, string]> = [
    ['BAD_PASS', 'Contraseña incorrecta.'],
    ['RATE_LIMIT', 'Demasiados intentos fallidos. Espera unos minutos antes de reintentar.'],
    ['AUTH_REQ', 'Inicia sesión para continuar.'],
    ['BANNED', 'Tu indicativo está bloqueado en esta BBS.'],
  ];

  for (const [code, message] of refusals) {
    test(`traduce el rechazo ${code} y no reintenta ni autentica`, async () => {
      const password = 'clave-mala';
      const { transport, wires } = scriptedTransport([
        ['@B1:PASS:{seq}:clave-mala', `@B1:ERR:{seq}:0/0:${code}`],
      ]);
      const client = new BbsClient(transport);

      const error = await client.pass(password).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BbsAuthError);
      expect((error as BbsAuthError).code).toBe(code);
      expect((error as Error).message).toBe(message);
      expect(String(error)).not.toContain(password);
      expect(wires).toEqual([`@B1:PASS:1:${password}`]);
      expect(client.authenticated).toBe(false);
    });
  }

  test('limita la contraseña al campo de 16 caracteres en local antes de tocar el enlace', async () => {
    const accepted = 'a'.repeat(16);
    const { transport, wires } = scriptedTransport([
      [`@B1:PASS:{seq}:${accepted}`, '@B1:OK:{seq}:1/1:authed=1'],
    ]);
    const client = new BbsClient(transport);

    await expect(client.pass('')).rejects.toThrow('Escribe la contraseña de la BBS.');
    const tooLong = 'a'.repeat(17);
    const error = await client.pass(tooLong).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe('La contraseña no puede superar los 16 caracteres.');
    expect((error as Error).message).not.toContain(tooLong);
    await expect(client.pass('cla:ve')).rejects.toThrow(
      'La contraseña no puede contener dos puntos ni saltos de línea.',
    );
    expect(wires).toEqual([]);
    expect(client.authenticated).toBe(false);

    await client.pass(accepted);
    expect(client.authenticated).toBe(true);
    expect(wires).toEqual([`@B1:PASS:1:${accepted}`]);
  });

  test('el modo privado de demostración exige su contraseña y no autentica tras fallar', async () => {
    const client = new BbsClient(new MockTransport({ access: 'private' }));

    const hello = await client.hello();
    expect(hello.access).toBe('private');
    expect(client.authenticated).toBe(false);
    await expect(client.postBoard(1, 'Hola')).rejects.toThrow('AUTH_REQ');

    const wrong = await client.pass('clave-mala').catch((e: unknown) => e);
    expect(wrong).toBeInstanceOf(BbsAuthError);
    expect((wrong as BbsAuthError).code).toBe('BAD_PASS');
    expect((wrong as Error).message).toBe('Contraseña incorrecta.');
    expect(client.authenticated).toBe(false);
    await expect(client.postBoard(1, 'Hola')).rejects.toThrow('AUTH_REQ');

    await client.pass(MOCK_PRIVATE_PASSWORD);
    expect(client.authenticated).toBe(true);
    const seq = await client.postBoard(1, 'Hola desde el modo privado');
    expect(seq).toBeGreaterThan(0);
    const posts = await client.readBoard(1);
    expect(posts.some((p) => p.text === 'Hola desde el modo privado')).toBe(true);

    await client.disconnect();
    expect(client.authenticated).toBe(false);
  });
});

interface WireMediaItem {
  id: number;
  kind: 'ansi' | 'img' | 'aud';
  title: string;
  author: string;
  bytes: Uint8Array;
  /** Overrides the CRC the node announces, to model a corrupted transfer. */
  announcedCrcHex?: string;
}

interface WireNodeOptions {
  items?: WireMediaItem[];
  /** Exact ERR payload per command, e.g. { 'MEDIA_PUT_START': 'BUSY' }. */
  refuse?: Record<string, string>;
  /** Model a chunk that decodes short because the link dropped bytes. */
  shortenChunk?: { id: number; chunk: number; dropBytes: number };
  /** Model a start reply that announces a chunk count of its own. */
  announcedChunks?: number;
  /** Model a MEDIA_INFO record this app must refuse to reassemble. */
  infoOverride?: { kind?: string; sizeBytes?: number; chunks?: number };
}

/**
 * A node that answers MEDIA_* exactly as the firmware does (BbsEngine.cpp): 1-based chunks,
 * `id=;k=;sz=;ch=;crc=%04x;by=;t=`, 64 raw bytes per chunk except the last, and CHUNK_ERR for a
 * non-final chunk that is not 64 B. Frames are asserted against the literal expected list.
 */
function firmwareNode(options: WireNodeOptions = {}): { transport: BbsTransport; wires: string[] } {
  const wires: string[] = [];
  const items = options.items ?? [];
  let receive: (line: string) => void = () => {};
  const uploads = new Map<
    number,
    { size: number; chunks: number; crc: number; parts: Map<number, Uint8Array> }
  >();
  const reply = (ok: boolean, seq: string, payload: string, page = '1/1') => {
    receive(`@B1:${ok ? 'OK' : 'ERR'}:${seq}:${page}:${payload}`);
  };

  const transport: BbsTransport = {
    mode: 'firmware-node',
    status: 'connected',
    async connect() {},
    async disconnect() {},
    onLine(callback) {
      receive = callback;
      return () => {
        receive = () => {};
      };
    },
    async sendLine(line) {
      wires.push(line);
      const parts = line.slice(4).split(':');
      const cmd = parts[0] ?? '';
      const seq = parts[1] ?? '0';
      const refuse = options.refuse?.[cmd];
      if (refuse) {
        reply(false, seq, refuse, '0/0');
        return;
      }

      switch (cmd) {
        case 'MEDIA_INFO': {
          const item = items.find((x) => x.id === Number(parts[2] ?? 0));
          if (!item) {
            reply(false, seq, 'NOT_FOUND', '0/0');
            return;
          }
          const override = options.infoOverride ?? {};
          const sizeBytes = override.sizeBytes ?? item.bytes.length;
          const ch = override.chunks ?? Math.ceil(sizeBytes / MEDIA_CHUNK_BYTES);
          const crc = item.announcedCrcHex ?? crc16Hex(item.bytes);
          reply(
            true,
            seq,
            `id=${item.id};k=${override.kind ?? item.kind};sz=${sizeBytes};ch=${ch};crc=${crc};by=${item.author};t=${item.title}`,
          );
          return;
        }

        case 'MEDIA_GET': {
          const id = Number(parts[2] ?? 0);
          const chunk = Number(parts[3] ?? 0);
          const item = items.find((x) => x.id === id);
          const total = item ? Math.ceil(item.bytes.length / MEDIA_CHUNK_BYTES) : 0;
          if (!item || chunk < 1 || chunk > total) {
            reply(false, seq, 'NOT_FOUND', '0/0');
            return;
          }
          let slice = item.bytes.slice((chunk - 1) * MEDIA_CHUNK_BYTES, chunk * MEDIA_CHUNK_BYTES);
          if (options.shortenChunk && options.shortenChunk.id === id && options.shortenChunk.chunk === chunk) {
            slice = slice.slice(0, slice.length - options.shortenChunk.dropBytes);
          }
          reply(true, seq, base64Encode(slice), `${chunk}/${total}`);
          return;
        }

        case 'MEDIA_PUT_START': {
          const size = Number(parts[3] ?? 0);
          const crc = Number.parseInt(parts[4] ?? '', 16);
          const chunks = Math.ceil(size / MEDIA_CHUNK_BYTES);
          uploads.set(0, { size, chunks, crc, parts: new Map() });
          reply(true, seq, `slot=0;ch=${options.announcedChunks ?? chunks};csz=64`);
          return;
        }

        case 'MEDIA_PUT_CHUNK': {
          const slot = Number(parts[2] ?? -1);
          const chunk = Number(parts[3] ?? 0);
          const upload = uploads.get(slot);
          const raw = base64Decode(parts[4] ?? '');
          const expected = upload
            ? Math.min(MEDIA_CHUNK_BYTES, upload.size - (chunk - 1) * MEDIA_CHUNK_BYTES)
            : 0;
          if (!upload || chunk < 1 || chunk > upload.chunks || raw.length !== expected) {
            reply(false, seq, 'CHUNK_ERR', '0/0');
            return;
          }
          upload.parts.set(chunk, raw);
          reply(true, seq, `ok=${chunk}`);
          return;
        }

        case 'MEDIA_PUT_END': {
          const upload = uploads.get(Number(parts[2] ?? -1));
          if (!upload || upload.parts.size < upload.chunks) {
            reply(false, seq, 'INCOMPLETE', '0/0');
            return;
          }
          const out = new Uint8Array(upload.size);
          let offset = 0;
          for (let chunk = 1; chunk <= upload.chunks; chunk++) {
            const part = upload.parts.get(chunk)!;
            out.set(part, offset);
            offset += part.length;
          }
          if (crc16Ccitt(out) !== upload.crc) {
            reply(false, seq, 'BAD_CRC', '0/0');
            return;
          }
          reply(true, seq, 'id=99');
          return;
        }

        case 'MEDIA_DEL':
          reply(true, seq, 'deleted');
          return;

        default:
          reply(false, seq, 'UNKNOWN_CMD', '0/0');
      }
    },
  };

  return { transport, wires };
}

/** Bytes whose last chunk is short, so the 64 B rule is visible in the frames. */
function sampleImage(): Uint8Array {
  return Uint8Array.from({ length: 130 }, (_, i) => (i * 7 + 11) & 0xff);
}

describe('BbsClient · medios img y aud (protocolo verificado)', () => {
  test('descarga un img: frames exactos y metadatos verificados', async () => {
    const bytes = sampleImage();
    const { transport, wires } = firmwareNode({
      items: [{ id: 2, kind: 'img', title: 'Mapa de cobertura', author: 'EA3ZEP', bytes }],
    });
    const client = new BbsClient(transport);

    const download = await client.mediaDownload(2);
    expect(wires).toEqual([
      '@B1:MEDIA_INFO:1:2',
      '@B1:MEDIA_GET:2:2:1',
      '@B1:MEDIA_GET:3:2:2',
      '@B1:MEDIA_GET:4:2:3',
    ]);
    expect(download.info.kind).toBe('img');
    expect(download.info.sizeBytes).toBe(130);
    expect(download.info.chunks).toBe(3);
    expect(download.info.crcHex).toBe(crc16Hex(bytes));
    expect(download.info.author).toBe('EA3ZEP');
    expect(download.info.title).toBe('Mapa de cobertura');
    expect(download.crcOk).toBe(true);
    expect(download.actualCrcHex).toBe(crc16Hex(bytes));
    expect(Array.from(download.bytes)).toEqual(Array.from(bytes));
  });

  test('descarga un aud por el mismo camino de trozos y CRC', async () => {
    const bytes = Uint8Array.from({ length: 100 }, (_, i) => (255 - i * 3) & 0xff);
    const { transport, wires } = firmwareNode({
      items: [{ id: 3, kind: 'aud', title: 'Baliza C2 73', author: 'EA5RCA', bytes }],
    });
    const client = new BbsClient(transport);

    const download = await client.mediaDownload(3);
    expect(wires).toEqual([
      '@B1:MEDIA_INFO:1:3',
      '@B1:MEDIA_GET:2:3:1',
      '@B1:MEDIA_GET:3:3:2',
    ]);
    expect(download.info.kind).toBe('aud');
    expect(download.info.sizeBytes).toBe(100);
    expect(Array.from(download.bytes)).toEqual(Array.from(bytes));
  });

  test('un CRC que no coincide es un error tipado, nunca un resultado parcial', async () => {
    const bytes = sampleImage();
    const { transport } = firmwareNode({
      items: [
        {
          id: 2,
          kind: 'img',
          title: 'Mapa',
          author: 'EA3ZEP',
          bytes,
          announcedCrcHex: crc16Hex(Uint8Array.from([1, 2, 3])),
        },
      ],
    });
    const client = new BbsClient(transport);

    const error = await client.mediaDownload(2).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BbsMediaError);
    expect((error as BbsMediaError).code).toBe('BAD_CRC');
    expect((error as Error).message).toContain('BAD_CRC');
    expect((error as BbsMediaError).detail.id).toBe(2);
    expect((error as BbsMediaError).detail.expectedCrcHex).toBe(crc16Hex(Uint8Array.from([1, 2, 3])));
    expect((error as BbsMediaError).detail.actualCrcHex).toBe(crc16Hex(bytes));
  });

  test('un CRC ausente o mal formado aborta antes de pedir fragmentos', async () => {
    for (const announcedCrcHex of ['', 'zzzz']) {
      const { transport, wires } = firmwareNode({
        items: [{ id: 2, kind: 'img', title: 'Mapa', author: 'EA3ZEP', bytes: sampleImage(), announcedCrcHex }],
      });
      await expect(new BbsClient(transport).mediaDownload(2)).rejects.toThrow('BAD_CRC');
      expect(wires.map((line) => line.split(':')[1])).toEqual(['MEDIA_INFO']);
    }
  });

  test('un trozo corto se rechaza en vez de rellenar el hueco en silencio', async () => {
    const bytes = sampleImage();
    const { transport } = firmwareNode({
      items: [{ id: 2, kind: 'img', title: 'Mapa', author: 'EA3ZEP', bytes }],
      shortenChunk: { id: 2, chunk: 2, dropBytes: 5 },
    });
    const client = new BbsClient(transport);

    const error = await client.mediaDownload(2).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BbsMediaError);
    expect((error as BbsMediaError).code).toBe('CHUNK_ERR');
  });

  test('un tamaño o un tipo imposibles se rechazan sin pedir ni un trozo', async () => {
    const bytes = sampleImage();
    const oversize = firmwareNode({
      items: [{ id: 2, kind: 'img', title: 'Mapa', author: 'EA3ZEP', bytes }],
      infoOverride: { sizeBytes: MEDIA_MAX_BYTES + 512, chunks: 3 },
    });
    const sizeError = await new BbsClient(oversize.transport)
      .mediaDownload(2)
      .catch((e: unknown) => e);
    expect(sizeError).toBeInstanceOf(BbsMediaError);
    expect((sizeError as BbsMediaError).code).toBe('BAD_SIZE');
    expect(oversize.wires).toEqual(['@B1:MEDIA_INFO:1:2']);

    const oddKind = firmwareNode({
      items: [{ id: 2, kind: 'img', title: 'Mapa', author: 'EA3ZEP', bytes }],
      infoOverride: { kind: 'vid' },
    });
    const kindError = await new BbsClient(oddKind.transport)
      .mediaDownload(2)
      .catch((e: unknown) => e);
    expect(kindError).toBeInstanceOf(BbsMediaError);
    expect((kindError as BbsMediaError).code).toBe('BAD_KIND');
    expect(oddKind.wires).toEqual(['@B1:MEDIA_INFO:1:2']);
  });

  test('sube un img: 64 B por trozo, 88 caracteres Base64, frames exactos', async () => {
    const bytes = sampleImage();
    const { transport, wires } = firmwareNode();
    const client = new BbsClient(transport);

    const id = await client.mediaUpload('img', 'Mapa de cobertura', bytes);
    expect(id).toBe(99);
    expect(wires.length).toBe(1 + 3 + 1);
    expect(wires[0]).toBe(`@B1:MEDIA_PUT_START:1:img:130:${crc16Hex(bytes)}:Mapa de cobertura`);
    const chunkFrames = wires.slice(1, 4);
    for (const [index, frame] of chunkFrames.entries()) {
      const head = `@B1:MEDIA_PUT_CHUNK:${index + 2}:0:${index + 1}:`;
      expect(frame.startsWith(head)).toBe(true);
      const field = frame.slice(head.length);
      expect(field.length).toBe(index < 2 ? MEDIA_CHUNK_B64_BYTES : 4);
      expect(field.length).toBeLessThanOrEqual(MEDIA_CHUNK_FIELD_MAX_CHARS);
      expect(base64Decode(field).length).toBe(
        Math.min(MEDIA_CHUNK_BYTES, bytes.length - index * MEDIA_CHUNK_BYTES),
      );
      expect(frame.length).toBeLessThanOrEqual(MODEM_LINE_MAX_BYTES);
    }
    expect(wires[4]).toBe('@B1:MEDIA_PUT_END:5:0');
  });

  test('sube un aud con título saneado y el mismo tamaño de trozo', async () => {
    const bytes = Uint8Array.from({ length: 70 }, (_, i) => i & 0xff);
    const { transport, wires } = firmwareNode();
    const client = new BbsClient(transport);

    await client.mediaUpload('aud', 'Baliza: C2|73;ok', bytes);
    expect(wires[0]).toBe(
      `@B1:MEDIA_PUT_START:1:aud:70:${crc16Hex(bytes)}:Baliza C2 73 ok`,
    );
    expect(wires[1]).toBe(`@B1:MEDIA_PUT_CHUNK:2:0:1:${base64Encode(bytes.subarray(0, 64))}`);
    expect(wires[2]).toBe(`@B1:MEDIA_PUT_CHUNK:3:0:2:${base64Encode(bytes.subarray(64))}`);
    expect(wires[3]).toBe('@B1:MEDIA_PUT_END:4:0');
  });

  test('4096 B son exactamente 64 trozos de 88 caracteres dentro del presupuesto del frame', async () => {
    const bytes = Uint8Array.from({ length: MEDIA_MAX_BYTES }, (_, i) => (i * 31 + 5) & 0xff);
    expect(MEDIA_CHUNK_B64_BYTES).toBe(88);
    expect(Math.ceil(MEDIA_MAX_BYTES / MEDIA_CHUNK_BYTES)).toBe(MEDIA_MAX_CHUNKS);
    expect(splitMediaChunks(bytes).length).toBe(MEDIA_MAX_CHUNKS);

    const { transport, wires } = firmwareNode();
    const client = new BbsClient(transport);

    await client.mediaUpload('img', 'Limite', bytes);
    const chunkFrames = wires.filter((w) => w.startsWith('@B1:MEDIA_PUT_CHUNK:'));
    expect(chunkFrames.length).toBe(MEDIA_MAX_CHUNKS);
    expect(wires.length).toBe(1 + MEDIA_MAX_CHUNKS + 1);
    for (const frame of chunkFrames) {
      const field = frame.slice(frame.lastIndexOf(':') + 1);
      expect(field.length).toBe(88);
      expect(field.length).toBeLessThanOrEqual(MEDIA_CHUNK_FIELD_MAX_CHARS);
      expect(frame.length).toBeLessThanOrEqual(MODEM_LINE_MAX_BYTES);
    }
  });

  test('el tope de 4096 B y el tipo elegido se validan antes de tocar el enlace', async () => {
    const { transport, wires } = firmwareNode();
    const client = new BbsClient(transport);

    await expect(
      client.mediaUpload('img', 'Grande', new Uint8Array(MEDIA_MAX_BYTES + 1)),
    ).rejects.toThrow(`El archivo no puede superar los ${MEDIA_MAX_BYTES} bytes.`);
    await expect(client.mediaUpload('img', 'Vacio', new Uint8Array(0))).rejects.toThrow(
      'El archivo no puede estar vacío.',
    );
    await expect(
      client.mediaUpload('png' as 'img', 'Otro', new Uint8Array(1)),
    ).rejects.toThrow('Tipo de archivo desconocido: usa ansi, img o aud.');
    expect(wires).toEqual([]);
  });

  test('un trozo corto no final es CHUNK_ERR; el último trozo corto se acepta', async () => {
    const bytes = sampleImage();
    const { transport } = firmwareNode();
    const client = new BbsClient(transport);
    expect(await client.mediaUpload('img', 'Corto final', bytes)).toBe(99);

    const refused = firmwareNode({ refuse: { MEDIA_PUT_CHUNK: 'CHUNK_ERR' } });
    const error = await new BbsClient(refused.transport)
      .mediaUpload('img', 'Rechazado', bytes)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BbsMediaError);
    expect((error as BbsMediaError).code).toBe('CHUNK_ERR');
    expect(refused.wires.length).toBe(2);
  });

  test('la demo ofrece un img y un aud con bytes deterministas y CRC correcto', async () => {
    const first = new MockTransport({ mediaFixtures: true });
    const second = new MockTransport({ mediaFixtures: true });
    for (const transport of [first, second]) await transport.connect();

    const list = await new BbsClient(first).mediaList();
    expect(list.map((m) => `${m.id}:${m.kind}`)).toEqual(['1:ansi', '2:img', '3:aud']);
    expect(list[1]!.title).toBe('Mapa de cobertura');
    expect(list[2]!.title).toBe('Baliza C2 73');
    expect(list[1]!.sizeBytes).toBe(246);
    expect(list[1]!.chunks).toBe(4);
    expect(list[2]!.sizeBytes).toBe(144);
    expect(list[2]!.chunks).toBe(3);

    // Same fixtures on two independent nodes: identical bytes, so identical announced CRCs.
    const imgA = await new BbsClient(first).mediaDownload(2);
    const imgB = await new BbsClient(second).mediaDownload(2);
    expect(imgA.crcOk).toBe(true);
    expect(imgA.info.crcHex).toBe(crc16Hex(imgA.bytes));
    expect(imgA.info.crcHex).toBe(imgB.info.crcHex);
    expect(Array.from(imgA.bytes)).toEqual(Array.from(imgB.bytes));
    expect(imgA.bytes[0]).toBe(0x42); // 'B'
    expect(imgA.bytes[1]).toBe(0x4d); // 'M', an uncompressed 8x8 BMP
    expect(imgA.info.author).toBe('EA3ZEP');

    const aud = await new BbsClient(first).mediaDownload(3);
    expect(aud.crcOk).toBe(true);
    expect(aud.info.kind).toBe('aud');
    expect(utf8Decode(aud.bytes.subarray(0, 4))).toBe('RIFF');
    expect(utf8Decode(aud.bytes.subarray(8, 12))).toBe('WAVE');
    expect(aud.bytes.length).toBe(144);
    expect(aud.actualCrcHex).toBe(crc16Hex(aud.bytes));
  });

  test('la BBS de demostración rechaza con CHUNK_ERR un trozo corto que no es el último', async () => {
    const transport = new MockTransport();
    const lines: string[] = [];
    transport.onLine((line) => lines.push(line));
    await transport.connect();
    const bytes = sampleImage();

    await transport.sendLine(`@B1:MEDIA_PUT_START:1:img:${bytes.length}:${crc16Hex(bytes)}:Demo img`);
    await transport.sendLine(`@B1:MEDIA_PUT_CHUNK:2:0:1:${base64Encode(bytes.subarray(0, 64))}`);
    // A 32 B chunk in the middle of a 130 B item is exactly what the firmware refuses.
    await transport.sendLine(`@B1:MEDIA_PUT_CHUNK:3:0:2:${base64Encode(bytes.subarray(64, 96))}`);
    await transport.sendLine(`@B1:MEDIA_PUT_CHUNK:4:0:2:${base64Encode(bytes.subarray(64, 128))}`);
    await transport.sendLine(`@B1:MEDIA_PUT_CHUNK:5:0:3:${base64Encode(bytes.subarray(128))}`);
    await transport.sendLine('@B1:MEDIA_PUT_END:6:0');

    expect(lines).toEqual([
      '@B1:OK:1:1/1:slot=0;ch=3;csz=64',
      '@B1:OK:2:1/1:ok=1',
      '@B1:ERR:3:0/0:CHUNK_ERR',
      '@B1:OK:4:1/1:ok=2',
      '@B1:OK:5:1/1:ok=3',
      '@B1:OK:6:1/1:id=2',
    ]);
  });

  test('la BBS de demostración aplica el tope de 4096 B y el CRC hexadecimal', async () => {
    const transport = new MockTransport();
    const lines: string[] = [];
    transport.onLine((line) => lines.push(line));
    await transport.connect();

    await transport.sendLine('@B1:MEDIA_PUT_START:1:img:4097:0000:Grande');
    await transport.sendLine('@B1:MEDIA_PUT_START:2:img:10:zzzz:Crc');
    await transport.sendLine('@B1:MEDIA_PUT_START:3:png:10:0000:Tipo');
    expect(lines).toEqual([
      '@B1:ERR:1:0/0:BAD_ARG',
      '@B1:ERR:2:0/0:BAD_CRC',
      '@B1:ERR:3:0/0:BAD_ARG',
    ]);
  });
});

test('listBoards follows the catalogue pages while an explicit page stays single', async () => {
  const commands: string[] = [];
  let onLine: (line: string) => void = () => {};
  const transport: BbsTransport = {
    mode: 'mock',
    status: 'connected',
    async connect() {},
    async disconnect() {},
    onLine(callback) {
      onLine = callback;
      return () => {};
    },
    async sendLine(line) {
      commands.push(line);
      const [, , seq, , page] = line.split(':');
      const payload = page === '1' ? '1:General:2' : '128:Shared*:1';
      onLine(`@B1:OK:${seq}:${page}/2:${payload}`);
    },
  };
  const bbs = new BbsClient(transport);
  expect((await bbs.listBoards()).map(({ id }) => id)).toEqual([1, 128]);
  expect((await bbs.listBoards(2)).map(({ id }) => id)).toEqual([128]);
  expect(commands).toEqual(['@B1:LIST:1:boards:1:full', '@B1:LIST:2:boards:2:full', '@B1:LIST:3:boards:2:full']);
});

describe('BbsClient serialize option', () => {
  async function sendTimes(serialize: boolean): Promise<number[]> {
    const transport = new MockTransport({ latencyMs: 40 });
    const times: number[] = [];
    const send = transport.sendLine.bind(transport);
    transport.sendLine = (line) => {
      times.push(Date.now());
      return send(line);
    };
    const client = new BbsClient(transport, { serialize });
    await client.connect();
    await Promise.all([client.hello(), client.nodeInfo()]);
    return times;
  }

  test('sends the next command only after the previous answer', async () => {
    const [first, second] = await sendTimes(true);
    expect(second! - first!).toBeGreaterThanOrEqual(35);
  });

  test('is off by default: commands overlap', async () => {
    const [first, second] = await sendTimes(false);
    expect(second! - first!).toBeLessThan(20);
  });
});
