import { expect, test } from 'bun:test';
import { answer } from './app.ts';
import { MockTransport } from './packages/bbs-core/transport.ts';

const liveLinkError = 'La BBS no está disponible. Vuelve a conectar y elige una BBS de tus contactos.';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

type FakeBleRequest = { op: string; line?: string; seq?: number; expectedContactPk?: string };

function fakeBle(handle: (request: FakeBleRequest) => unknown) {
  const calls: string[] = [];
  const bridge = {
    available: true,
    watch() {},
    async later(request: FakeBleRequest) {
      calls.push(request.op);
      return handle(request);
    },
  };
  const call = (source: string, args: (string | boolean)[] = []) =>
    (answer as unknown as (name: string, inputs: (string | boolean)[], store: object, storage: object,
      native: typeof bridge) => Promise<unknown>)(source, args, {}, {}, bridge);
  return { calls, call };
}

test('a live post waiting for readiness cannot write to demo after an explicit switch', async () => {
  const live = { connected: true, selectedContactPk: 'aabbccddeeff' };
  const statusStarted = deferred<void>();
  const status = deferred<typeof live>();
  const { call, calls } = fakeBle(({ op }) => {
    if (op === 'ble_connect') return live;
    if (op === 'ble_status') {
      statusStarted.resolve();
      return status.promise;
    }
    if (op === 'ble_disconnect') return { connected: false };
    throw new Error(`Unexpected bridge operation ${op}`);
  });

  await call('useDemoLink');
  const baseline = await call('loadBoardPosts', ['1']);
  expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });

  const post = call('postToBoard', ['1', 'Keep this draft']);
  await statusStarted.promise;
  expect(await call('useDemoLink')).toEqual({ ok: true, error: '' });
  status.resolve(live);
  const result = await post;
  const posts = await call('loadBoardPosts', ['1']);
  expect({ result, posts, calls }).toEqual({
    result: { ok: false, error: liveLinkError },
    posts: baseline,
    calls: ['ble_disconnect', 'ble_connect', 'ble_status', 'ble_disconnect'],
  });
});

test('a live post waiting for readiness cannot write to a successor link', async () => {
  let live = { connected: true, selectedContactPk: 'aabbccddeeff', connectionId: 1 };
  const statusStarted = deferred<void>();
  const status = deferred<typeof live>();
  const { call, calls } = fakeBle(({ op, seq }) => {
    if (op === 'ble_connect') return live;
    if (op === 'ble_status') {
      statusStarted.resolve();
      return status.promise;
    }
    if (op === 'ble_send_and_wait') return { line: `@B1:OK:${seq}:1/1:seq=1` };
    if (op === 'ble_disconnect') return { connected: false };
    throw new Error(`Unexpected bridge operation ${op}`);
  });

  try {
    expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });
    const post = call('postToBoard', ['1', 'Do not resend']);
    await statusStarted.promise;
    const prior = live;
    live = { ...live, connectionId: 2 };
    expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });
    status.resolve(prior);
    expect({ result: await post, calls: [...calls] }).toEqual({
      result: { ok: false, error: liveLinkError },
      calls: ['ble_connect', 'ble_status', 'ble_connect'],
    });
  } finally {
    await call('useDemoLink');
  }
});

test('an in-flight upload cannot continue on a successor link or open another picker', async () => {
  let live = { connected: true, selectedContactPk: 'aabbccddeeff', connectionId: 1 };
  const firstChunk = deferred<number>();
  const chunkReply = deferred<{ line: string }>();
  const successorPost = deferred<number>();
  const successorReply = deferred<{ line: string }>();
  const commands: string[] = [];
  const { call, calls } = fakeBle(({ op, line, seq }) => {
    if (op === 'ble_connect' || op === 'ble_status') return live;
    if (op === 'ble_disconnect') return { connected: false };
    if (op !== 'ble_send_and_wait' || !line || seq === undefined) {
      throw new Error(`Unexpected bridge operation ${op}`);
    }
    const command = line.split(':')[1]!;
    commands.push(command);
    if (command === 'MEDIA_PUT_START') return { line: `@B1:OK:${seq}:1/1:slot=0;ch=2` };
    if (command === 'MEDIA_PUT_CHUNK' && live.connectionId === 1) {
      firstChunk.resolve(seq);
      return chunkReply.promise;
    }
    if (command === 'POST') {
      successorPost.resolve(seq);
      return successorReply.promise;
    }
    return { line: `@B1:OK:${seq}:1/1:id=2` };
  });

  try {
    expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });
    let uploadResult: unknown;
    const upload = call('uploadMedia', ['ansi', 'Draft', 'a'.repeat(65), '', 0, '']).then((result) => {
      uploadResult = result;
    });
    const oldSeq = await Promise.race([
      firstChunk.promise,
      upload.then(() => { throw new Error('Upload ended before its first chunk.'); }),
    ]);
    live = { ...live, connectionId: 2 };
    expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });
    const post = call('postToBoard', ['1', 'New live session']);
    const newSeq = await successorPost.promise;
    chunkReply.resolve({ line: `@B1:OK:${oldSeq}:1/1:ok=1` });
    successorReply.resolve({ line: `@B1:ERR:${newSeq}:0/0:POST_ERR` });
    const postResult = await post;
    expect({
      upload: uploadResult,
      post: postResult,
      commands,
      pickers: calls.filter((op) => op === 'ble_connect').length,
      distinctSequences: newSeq > oldSeq,
    }).toEqual({
      upload: { ok: false, error: liveLinkError },
      post: { ok: false, error: 'El tablón está lleno o ya no existe.' },
      commands: ['MEDIA_PUT_START', 'MEDIA_PUT_CHUNK', 'POST'],
      pickers: 2,
      distinctSequences: true,
    });
  } finally {
    await call('useDemoLink');
  }
});

test('board pages use the ready live link and surface only its wire replies', async () => {
  const live = { connected: true, selectedContactPk: 'aabbccddeeff', connectionId: 1 };
  const requests: string[] = [];
  const { call } = fakeBle(({ op, line, seq }) => {
    if (op === 'ble_connect' || op === 'ble_status') return live;
    if (op === 'ble_disconnect') return { connected: false };
    if (op !== 'ble_send_and_wait' || seq === undefined || !line) {
      throw new Error(`Unexpected bridge operation ${op}`);
    }
    const request = line.replace(`:${seq}:`, ':');
    requests.push(request);
    switch (request) {
      case '@B1:READ:board:1:1': return { line: `@B1:OK:${seq}:1/2:8*@Eva:Primer: aviso` };
      case '@B1:READ:board:1:2': return { line: `@B1:OK:${seq}:2/2:9@Luis:Segundo` };
      case '@B1:READ:board:2:1': return { line: `@B1:OK:${seq}:1/1:` };
      default: throw new Error(`Unexpected wire request ${line}`);
    }
  });

  try {
    expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });
    const first = await call('loadBoardPosts', ['1']);
    const second = await call('loadBoardPosts', ['1', '2']);
    const other = await call('loadBoardPosts', ['2']);
    expect({ first, second, other, requests }).toEqual({
      first: { boardId: '1', session: '', page: 1, totalPages: 2, entries: [
        { id: '8', author: 'Eva', text: 'Primer: aviso', pinned: true },
      ] },
      second: { boardId: '1', session: '', page: 2, totalPages: 2, entries: [
        { id: '9', author: 'Luis', text: 'Segundo', pinned: false },
      ] },
      other: { boardId: '2', session: '', page: 1, totalPages: 1, entries: [] },
      requests: ['@B1:READ:board:1:1', '@B1:READ:board:1:2', '@B1:READ:board:2:1'],
    });
  } finally {
    await call('useDemoLink');
  }
});

test('a board page past the end is read once', async () => {
  const { call } = fakeBle(({ op }) => {
    if (op === 'ble_disconnect') return { connected: false };
    throw new Error(`Unexpected bridge operation ${op}`);
  });
  await call('useDemoLink');
  const send = MockTransport.prototype.sendLine;
  const reads: string[] = [];
  MockTransport.prototype.sendLine = function (line) {
    if (line.startsWith('@B1:READ:')) reads.push(line);
    return send.call(this, line);
  };
  try {
    expect(await call('loadBoardPosts', ['1', '9'])).toMatchObject({ page: 1, totalPages: 1 });
    expect(reads.length).toBe(1);
  } finally {
    MockTransport.prototype.sendLine = send;
  }
});

test('inbox pages, detail and send use the live BBS wire grammar', async () => {
  let live = { connected: true, selectedContactPk: 'aabbccddeeff', connectionId: 1 };
  const requests: string[] = [];
  const { call } = fakeBle(({ op, line, seq }) => {
    if (op === 'ble_connect' || op === 'ble_status') return live;
    if (op === 'ble_disconnect') return { connected: false };
    if (op !== 'ble_send_and_wait' || seq === undefined || !line) throw new Error(`Unexpected operation ${op}`);
    const request = line.replace(`:${seq}:`, ':');
    if (line.startsWith('@B1:HELLO:')) return { line: `@B1:OK:${seq}:1/1:acc=open;n=BBS` };
    if (line.startsWith('@B1:NODE:')) return { line: `@B1:OK:${seq}:1/1:` };
    requests.push(request);
    switch (request) {
      case '@B1:LIST:mail:1': return { line: `@B1:OK:${seq}:1/3:8*Eva:Primer|7_Luis:Segundo` };
      case '@B1:LIST:mail:2': return { line: `@B1:OK:${seq}:2/3:6*Ana:Tercer: aviso|5_Paz:Cuarto` };
      case '@B1:READ:mail:8': return { line: `@B1:OK:${seq}:1/1:8@Eva:Primer: completo` };
      case '@B1:MAIL_SEND:Eva:Respuesta': return { line: `@B1:OK:${seq}:1/1:id=9` };
      default: throw new Error(`Unexpected wire request ${line}`);
    }
  });

  try {
    expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });
    const { inboxSession } = await call('bbsStatus') as { inboxSession: string };
    expect(inboxSession).toBeTruthy();
    const first = await call('loadMail', ['1', inboxSession]);
    const second = await call('loadMail', ['2', inboxSession]);
    const detail = await call('loadMailDetail', ['8']);
    const sent = await call('sendMailMsg', ['Eva', 'Respuesta']);
    expect({ first, second, detail, sent, requests }).toEqual({
      first: { page: 1, totalPages: 3, entries: [
        { id: '8', unread: true, from: 'Eva', preview: 'Primer' },
        { id: '7', unread: false, from: 'Luis', preview: 'Segundo' },
      ] },
      second: { page: 2, totalPages: 3, entries: [
        { id: '6', unread: true, from: 'Ana', preview: 'Tercer: aviso' },
        { id: '5', unread: false, from: 'Paz', preview: 'Cuarto' },
      ] },
      detail: { id: '8', from: 'Eva', body: 'Primer: completo' },
      sent: { ok: true, error: '' },
      requests: ['@B1:LIST:mail:1', '@B1:LIST:mail:2', '@B1:READ:mail:8', '@B1:MAIL_SEND:Eva:Respuesta'],
    });

    live = { ...live, connectionId: 2 };
    expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });
    expect(await call('loadMail', ['2', inboxSession])).toEqual({ page: 0, totalPages: 0, entries: [] });
    expect(requests).toHaveLength(4);
    const successor = await call('bbsStatus') as { inboxSession: string };
    expect(successor.inboxSession).not.toBe(inboxSession);
    expect(await call('loadMail', ['1', successor.inboxSession])).toEqual(first);
    expect(requests.slice(4)).toEqual(['@B1:LIST:mail:1']);
  } finally {
    await call('useDemoLink');
  }
});

test('inbox requests pin the ready contact through dispatch and deletion clamping', async () => {
  const a = 'aabbccddeeff';
  const b = '112233445566';
  let selected = a;
  let switchAtDispatch = true;
  const attempts: { contact?: string; page: string; seq: number }[] = [];
  const accepted: string[] = [];
  const { call } = fakeBle(({ op, line, seq, expectedContactPk }) => {
    if (op === 'ble_connect' || op === 'ble_status') {
      return { connected: true, connectionId: 1, selectedContactPk: selected };
    }
    if (op === 'ble_disconnect') return { connected: false };
    if (op !== 'ble_send_and_wait' || seq === undefined) throw new Error(`Unexpected operation ${op}`);
    if (line === `@B1:HELLO:${seq}:`) return { line: `@B1:OK:${seq}:1/1:acc=open` };
    if (line === `@B1:NODE:${seq}:`) return { line: `@B1:OK:${seq}:1/1:` };
    const page = line?.match(/^@B1:LIST:\d+:mail:(\d+)$/)?.[1];
    if (!page) throw new Error(`Unexpected frame ${line}`);
    attempts.push({ contact: expectedContactPk, page, seq });
    if (switchAtDispatch) {
      switchAtDispatch = false;
      selected = b;
    }
    // Like a bridge with optional claims, an unclaimed request would write to the current target.
    if (expectedContactPk !== undefined && expectedContactPk !== selected) throw new Error('Contact changed');
    accepted.push(`${selected}:${page}`);
    return { line: page === '2' ? `@B1:OK:${seq}:2/1:` : `@B1:OK:${seq}:1/1:9*Ana:Remaining` };
  });

  try {
    expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });
    const { inboxSession } = await call('bbsStatus') as { inboxSession: string };
    await expect(call('loadMail', ['2', inboxSession])).rejects.toThrow('Contact changed');
    expect(attempts.map(({ contact, page }) => ({ contact, page }))).toEqual([{ contact: a, page: '2' }]);
    expect(accepted).toEqual([]);

    const next = await call('bbsStatus') as { inboxSession: string };
    expect(next.inboxSession).not.toBe(inboxSession);
    expect(await call('loadMail', ['2', next.inboxSession])).toEqual({
      page: 1, totalPages: 1, entries: [{ id: '9', unread: true, from: 'Ana', preview: 'Remaining' }],
    });
    expect(attempts.slice(1).map(({ contact, page }) => ({ contact, page }))).toEqual([
      { contact: b, page: '2' }, { contact: b, page: '1' },
    ]);
    expect(accepted).toEqual([`${b}:2`, `${b}:1`]);
    expect(attempts[1]!.seq).toBeGreaterThan(attempts[0]!.seq);
    expect(attempts[2]!.seq).toBeGreaterThan(attempts[1]!.seq);
  } finally {
    await call('useDemoLink');
  }
});

test('selecting another contact invalidates an in-flight inbox before bridge acknowledgement', async () => {
  let live = { connected: true, selectedContactPk: 'aaaa', connectionId: 1 };
  const pageStarted = deferred<number>();
  const pageReply = deferred<{ line: string }>();
  const picking = deferred<void>();
  const requests: string[] = [];
  const { call } = fakeBle(({ op, line, seq }) => {
    if (op === 'ble_connect' || op === 'ble_status') return live;
    if (op === 'ble_disconnect') return { connected: false };
    if (op === 'ble_select_contact') {
      live = { ...live, selectedContactPk: 'bbbb' };
      return picking.promise;
    }
    if (op !== 'ble_send_and_wait' || !line || seq === undefined) throw new Error(`Unexpected operation ${op}`);
    if (line.startsWith('@B1:HELLO:')) return { line: `@B1:OK:${seq}:1/1:acc=open` };
    if (line.startsWith('@B1:NODE:')) return { line: `@B1:OK:${seq}:1/1:` };
    const request = line.replace(`:${seq}:`, ':');
    requests.push(`${live.selectedContactPk} ${request}`);
    if (request === '@B1:LIST:mail:2') {
      pageStarted.resolve(seq);
      return pageReply.promise;
    }
    return { line: `@B1:OK:${seq}:1/1:3_Bob:New inbox` };
  });

  try {
    await call('connectBleLink');
    const a = await call('bbsStatus') as { inboxSession: string };
    const old = call('loadMail', ['2', a.inboxSession]);
    const seq = await pageStarted.promise;
    const selection = call('selectBleContact', ['bbbb']);
    pageReply.resolve({ line: `@B1:OK:${seq}:2/1:9*Ana:Old inbox` });
    const oldResult = await old;
    picking.resolve();
    await selection;
    const b = await call('bbsStatus') as { inboxSession: string };
    const newResult = await call('loadMail', ['1', b.inboxSession]);
    expect({ oldResult, newResult, requests, sameSession: b.inboxSession === a.inboxSession }).toEqual({
      oldResult: { page: 0, totalPages: 0, entries: [] },
      newResult: { page: 1, totalPages: 1, entries: [{ id: '3', unread: false, from: 'Bob', preview: 'New inbox' }] },
      requests: ['aaaa @B1:LIST:mail:2', 'bbbb @B1:LIST:mail:1'],
      sameSession: false,
    });
  } finally {
    picking.resolve();
    await call('useDemoLink');
  }
});

test('a live link drop does not confirm demo writes; demo requires explicit selection', async () => {
  let connected = true;
  const calls: string[] = [];
  const bridge = {
    available: true,
    watch() {},
    async later({ op }: { op: string }) {
      calls.push(op);
      if (op === 'ble_connect' || op === 'ble_status') {
        return { supported: true, connected, selectedContactPk: 'aabbccddeeff' };
      }
      if (op === 'ble_disconnect') return { connected: false };
      throw new Error(`Unexpected bridge operation ${op}`);
    },
  };
  const call = (source: string, args: (string | boolean)[] = []) =>
    (answer as unknown as (name: string, inputs: (string | boolean)[], store: object, storage: object,
      native: typeof bridge) => Promise<unknown>)(source, args, {}, {}, bridge);
  const baseline = await call('loadBoardPosts', ['1']);
  expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });

  connected = false;
  expect(await call('bbsStatus')).toMatchObject({
    transportLabel: 'BLE desconectado',
    isBle: false,
    contacts: [],
  });
  const result = {
    ok: false,
    error: 'La BBS no está disponible. Vuelve a conectar y elige una BBS de tus contactos.',
  };
  for (const [source, args] of [
    ['postToBoard', ['1', 'Keep this draft']],
    ['sendMailMsg', ['SYSOP', 'Keep this mail']],
    ['deleteMailMsg', ['1']],
    ['createGame', ['c']],
    ['submitGameMove', ['c', '1', 'e2e4']],
    ['resignGame', ['c', '1']],
    ['playDoor', ['wordle', 'test']],
    ['uploadMedia', ['ansi', 'title', 'test', '', 0, '']],
    ['deleteMediaItem', ['1']],
  ] as const) {
    expect(await call(source, [...args])).toEqual(result);
  }
  expect(await call('loadBoardPosts', ['1'])).toEqual({ boardId: '1', session: '', page: 0, totalPages: 0, entries: [] });
  expect(calls).not.toContain('ble_send_and_wait');
  expect(calls.filter((op) => op === 'ble_connect')).toHaveLength(1);

  expect(await call('useDemoLink')).toEqual({ ok: true, error: '' });
  expect(await call('loadBoardPosts', ['1'])).toEqual(baseline);
  expect(await call('postToBoard', ['1', 'Explicit demo post'])).toEqual({ ok: true, error: '' });
  expect(await call('loadBoardPosts', ['1'])).toMatchObject({
    boardId: '1', session: '', page: 1, entries: expect.arrayContaining([
      expect.objectContaining({ text: 'Explicit demo post' }),
    ]),
  });
});

test('new board games send the exact opponent and side, preserving both quick defaults', async () => {
  const live = { connected: true, selectedContactPk: 'aabbccddeeff' };
  const frames: string[] = [];
  const { call, calls } = fakeBle(({ op, line, seq }) => {
    if (op === 'ble_connect' || op === 'ble_status') return live;
    if (op === 'ble_disconnect') return { connected: false };
    if (op !== 'ble_send_and_wait' || seq === undefined || !line) throw new Error(`Unexpected operation ${op}`);
    if (line.startsWith('@B1:GAME_STATE:')) {
      const [, , , kind, id] = line.split(':');
      const state = kind === 'ck' ? `k;${id};0;w;w;-;` : `c;${id};0;w;-;`;
      return { line: `@B1:OK:${seq}:1/1:${state}` };
    }
    frames.push(line.replace(`:${seq}:`, ':SEQ:'));
    if (line.endsWith(':Missing:b')) return { line: `@B1:ERR:${seq}:0/0:NOT_FOUND` };
    return { line: `@B1:OK:${seq}:1/1:id=${frames.length};side=${line.slice(-1)};turn=w` };
  });

  try {
    expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });
    const results = [];
    for (const args of [['c'], ['k'], ['c', ' EA3ZEP ', 'b'], ['k', 'aabbcc', 'w'], ['c', 'Missing', 'b'], ['k', 'bad:handle', 'b'], ['c', 'bot', 'x'], ['k', '', 'b']]) {
      results.push(await call('createGame', args));
    }
    const atLimit = `${'A'.repeat(21)}é`;
    results.push(await call('createGame', ['c', ` ${atLimit} `, 'b']));
    const bridgeCallsBeforeRejections = calls.length;
    results.push(await call('createGame', ['c', ` ${'A'.repeat(22)}é `, 'b']));
    results.push(await call('createGame', ['k', 'abcdef0123456789abcdef01', 'w']));
    expect({ frames, results, rejectionBridgeCalls: calls.slice(bridgeCallsBeforeRejections) }).toEqual({
      frames: ['@B1:GAME_NEW:SEQ:chess:bot:w', '@B1:GAME_NEW:SEQ:ck:bot:w', '@B1:GAME_NEW:SEQ:chess:EA3ZEP:b', '@B1:GAME_NEW:SEQ:ck:aabbcc:w', '@B1:GAME_NEW:SEQ:chess:Missing:b', '@B1:GAME_NEW:SEQ:ck:bot:b', `@B1:GAME_NEW:SEQ:chess:${atLimit}:b`],
      rejectionBridgeCalls: [],
      results: [
        { ok: true, error: 'c:1' }, { ok: true, error: 'k:2' },
        { ok: true, error: 'c:3' }, { ok: true, error: 'k:4' },
        { ok: false, error: 'Ese rival no está registrado en la BBS.' },
        { ok: false, error: 'Escribe un indicativo o prefijo de clave pública válido.' },
        { ok: false, error: 'Elige blancas o negras.' },
        { ok: true, error: 'k:6' },
        { ok: true, error: 'c:7' },
        { ok: false, error: 'El rival no puede superar los 23 bytes en UTF-8. Acorta el indicativo o el prefijo.' },
        { ok: false, error: 'El rival no puede superar los 23 bytes en UTF-8. Acorta el indicativo o el prefijo.' },
      ],
    });
  } finally {
    await call('useDemoLink');
  }
});

test('the private login sends one exact PASS frame through the ready live link and never retries', async () => {
  const live = { connected: true, selectedContactPk: 'aabbccddeeff', connectionId: 1 };
  const requests: string[] = [];
  const replies = ['@B1:ERR:{seq}:0/0:BAD_PASS', '@B1:OK:{seq}:1/1:authed=1'];
  const { call, calls } = fakeBle(({ op, line, seq }) => {
    if (op === 'ble_connect' || op === 'ble_status') return live;
    if (op === 'ble_disconnect') return { connected: false };
    if (op !== 'ble_send_and_wait' || seq === undefined || !line) {
      throw new Error(`Unexpected bridge operation ${op}`);
    }
    requests.push(line);
    const reply = replies.shift();
    if (!reply) throw new Error(`Unexpected wire request ${line}`);
    return { line: reply.replace('{seq}', String(seq)) };
  });

  try {
    expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });

    const refused = await call('signInPrivate', ['clave-mala']);
    expect(refused).toEqual({ gate: false, authenticated: false, message: 'Contraseña incorrecta.' });
    // No retry: one frame, exactly the firmware's grammar, and nothing after it.
    expect(requests).toHaveLength(1);
    const failedFrame = /^@B1:PASS:(\d+):clave-mala$/.exec(requests[0]!);
    expect(failedFrame).not.toBeNull();

    const accepted = await call('signInPrivate', ['clave-buena']);
    expect(accepted).toEqual({ gate: false, authenticated: true, message: '' });
    expect(requests).toHaveLength(2);
    const acceptedFrame = /^@B1:PASS:(\d+):clave-buena$/.exec(requests[1]!);
    expect(acceptedFrame).not.toBeNull();
    expect(Number(acceptedFrame![1])).toBeGreaterThan(Number(failedFrame![1]));
    expect(calls.filter((op) => op === 'ble_connect')).toHaveLength(1);
  } finally {
    await call('useDemoLink');
  }
});

test('a private login keeps the local password guards off the wire', async () => {
  const live = { connected: true, selectedContactPk: 'aabbccddeeff', connectionId: 1 };
  const requests: string[] = [];
  const { call } = fakeBle(({ op, line, seq }) => {
    if (op === 'ble_connect' || op === 'ble_status') return live;
    if (op === 'ble_disconnect') return { connected: false };
    if (op !== 'ble_send_and_wait' || !line) throw new Error(`Unexpected bridge operation ${op}`);
    requests.push(line);
    return { line: `@B1:OK:${seq}:1/1:authed=1` };
  });

  try {
    expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });
    for (const [password, message] of [
      ['', 'Escribe la contraseña de la BBS.'],
      ['a'.repeat(17), 'La contraseña no puede superar los 16 caracteres.'],
      ['cla:ve', 'La contraseña no puede contener dos puntos ni saltos de línea.'],
    ] as const) {
      const answer = await call('signInPrivate', [password]);
      expect(answer).toEqual({ gate: false, authenticated: false, message });
    }
    expect(requests).toEqual([]);
  } finally {
    await call('useDemoLink');
  }
});

test('a dropped link refuses the private login without writing to the demo', async () => {
  let connected = true;
  const { call, calls } = fakeBle(({ op }) => {
    if (op === 'ble_connect' || op === 'ble_status') {
      return { supported: true, connected, selectedContactPk: 'aabbccddeeff' };
    }
    if (op === 'ble_disconnect') return { connected: false };
    throw new Error(`Unexpected bridge operation ${op}`);
  });

  expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });
  connected = false;
  expect(await call('signInPrivate', ['clave-buena'])).toEqual({
    gate: false,
    authenticated: false,
    message: 'El enlace con la BBS no está listo. Reconecta y selecciona un contacto BBS.',
  });
  expect(calls).not.toContain('ble_send_and_wait');
});

test('reports a failed live greeting without dropping BLE and clears the notice after a successful greeting', async () => {
  const live = { supported: true, connected: true, connectionId: 1, selectedContactPk: 'aabbccddeeff', contacts: [] };
  let silent = true;
  const { call, calls } = fakeBle(({ op, line, seq }) => {
    if (op === 'ble_connect' || op === 'ble_status') return live;
    if (op === 'ble_disconnect') return { connected: false };
    if (op === 'ble_send_and_wait' && line) {
      if (silent) throw new Error('El Companion no respondió a tiempo.');
      const payload = line.startsWith('@B1:HELLO:') ? 'v=1;lang=en;acc=open;mail=1;turn=0;b=1;n=EA3XYZ;m=Hola' : 'n=Nodo Vivo;mv=4010;up=77;nb=2;snr=1.5;rssi=-81;h=1';
      return { line: `@B1:OK:${seq}:1/1:${payload}` };
    }
    throw new Error(`Unexpected bridge operation ${op}`);
  });
  await call('useDemoLink');
  try {
    expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });
    const failed = await call('bbsStatus');
    silent = false;
    const recovered = await call('bbsStatus');
    expect(failed).toMatchObject({ transportKey: 'ble', isBle: true, selectedContactPk: live.selectedContactPk,
      helloFailed: true, linkError: 'El Companion no respondió a tiempo.' });
    expect(recovered).toMatchObject({ transportKey: 'ble', isBle: true, selectedContactPk: live.selectedContactPk,
      helloFailed: false, nodeName: 'Nodo Vivo', handle: 'EA3XYZ', linkError: '' });
    expect(calls.filter((op) => op === 'ble_connect')).toHaveLength(1);
  } finally { await call('useDemoLink'); }
});

test('the live link hands the bridge one request at a time, so no timer counts the queue', async () => {
  const live = { connected: true, mode: 'ble-nus', connectionId: 1, selectedContactPk: 'aabbccddeeff' };
  const replies: (() => void)[] = [];
  const { call } = fakeBle(({ op, seq }) => {
    if (op === 'ble_connect' || op === 'ble_status') return live;
    if (op === 'ble_disconnect') return { connected: false };
    return new Promise((resolve) => replies.push(() => resolve({ line: `@B1:OK:${seq}:1/1:seq=1` })));
  });
  const settle = () => Bun.sleep(0);
  try {
    await call('connectBleLink');
    const posts = [call('postToBoard', ['1', 'uno']), call('postToBoard', ['1', 'dos'])];
    await settle();
    expect(replies).toHaveLength(1);
    replies[0]!();
    await settle();
    expect(replies).toHaveLength(2);
    replies[1]!();
    expect(await Promise.all(posts)).toEqual([{ ok: true, error: '' }, { ok: true, error: '' }]);
  } finally { await call('useDemoLink'); }
});

test.each([['ble-nus', 1], ['ble-modem', 2]] as const)('an unanswered greeting over %s is asked %p time(s)', async (mode, times) => {
  const live = { connected: true, mode, connectionId: 1, selectedContactPk: 'aabbccddeeff', contacts: [] };
  let greetings = 0;
  const { call } = fakeBle(({ op, line, seq }) => {
    if (op === 'ble_connect' || op === 'ble_status') return live;
    if (op === 'ble_disconnect') return { connected: false };
    if (line?.startsWith('@B1:HELLO:')) greetings++;
    throw new Error(`El Companion no respondió a tiempo (secuencia ${seq}).`);
  });
  try {
    await call('connectBleLink');
    await call('bbsStatus');
    expect(greetings).toBe(times);
  } finally { await call('useDemoLink'); }
});

test('post deletion checks effective SysOp permission and pins both commands to the BBS', async () => {
  const live = { connected: true, connectionId: 1, selectedContactPk: 'aabbccddeeff' };
  const sent: { line: string; seq: number; expectedContactPk?: string }[] = [];
  let allowed = true;
  let deleteReply = 'SysOp OK.';
  const { call } = fakeBle(({ op, line, seq, expectedContactPk }) => {
    if (op === 'ble_connect' || op === 'ble_status') return live;
    if (op === 'ble_disconnect') return { connected: false };
    if (op === 'ble_send_and_wait' && line && seq !== undefined) {
      if (line.startsWith('@B1:HELLO:')) return { line: `@B1:OK:${seq}:1/1:n=Radio` };
      if (line.startsWith('@B1:NODE:')) return { line: `@B1:OK:${seq}:1/1:` };
      sent.push({ line, seq, expectedContactPk });
      if (line === '/sys poll') {
        return { line: allowed ? 'Encuesta u opcion invalida.' : 'Solo SysOp.' };
      }
      if (line.startsWith('@B1:POST_DEL:')) return { line: `@B1:OK:${seq}:1/1:deleted` };
      if (line === '/sys del 2 17') return { line: deleteReply };
    }
    throw new Error(`Unexpected bridge request: ${op} ${line}`);
  });

  try {
    await call('connectBleLink');
    const { inboxSession } = await call('bbsStatus') as { inboxSession: string };
    const args = ['2', '17', inboxSession];
    expect(await call('loadPostDeletePermission', [true, inboxSession]))
      .toEqual({ session: inboxSession, allowed: true });
    expect(await call('deleteBoardPost', args)).toEqual({ ok: true, error: '' });

    deleteReply = 'Post failed (invalid board or full).';
    expect(await call('deleteBoardPost', args)).toEqual({ ok: false, error: deleteReply });

    allowed = false;
    expect(await call('deleteBoardPost', args)).toEqual({ ok: true, error: '' });
    expect(sent.at(-1)?.line).toBe(`@B1:POST_DEL:${sent.at(-1)?.seq}:2:17`);
    expect(await call('deleteBoardPost', ['2', '17', 'stale'])).toEqual({
      ok: false, error: 'Cambió la conexión con la BBS.',
    });
    expect(sent.slice(0, -1).map(({ line, seq }) => [line, seq])).toEqual([
      ['/sys poll', -1], ['/sys poll', -1], ['/sys del 2 17', 0],
      ['/sys poll', -1], ['/sys del 2 17', 0], ['/sys poll', -1],
    ]);
    expect(await call('deleteBoardPost', ['128', '3', inboxSession])).toEqual({ ok: true, error: '' });
    expect(sent.at(-1)?.line).toBe(`@B1:POST_DEL:${sent.at(-1)?.seq}:128:3`);
    expect(sent.every((request) => request.expectedContactPk === live.selectedContactPk)).toBe(true);
  } finally {
    await call('useDemoLink');
  }
});

test('The NUS panel works without selecting a BBS and rejects a disconnected session', async () => {
  const id = '3' + 'ab'.repeat(32);
  const live = { connected: true, mode: 'ble-nus', connectionId: 31, selectedContactPk: '',
    contacts: [{ name: 'Sala', pkHex: id.slice(1, 13) }] };
  const { call, calls } = fakeBle(({ op }) => {
    if (op === 'ble_connect' || op === 'ble_status') return live;
    if (op === 'ble_radio') return { nodes: [id] };
    if (op === 'ble_disconnect') return { connected: false };
    throw new Error(op);
  });
  await call('connectBleLink');
  const { inboxSession } = await call('bbsStatus') as { inboxSession: string };
  expect(await call('loadRadioTargets', [true, inboxSession, '1'])).toEqual([{ name: 'Sala', id, room: true }]);
  await call('useDemoLink');
  const after = calls.length;
  expect(await call('radioAction', [id, 'send', 'test', inboxSession])).toMatchObject({ sent: false });
  expect(calls.length).toBe(after);
  expect(calls.includes('ble_send_and_wait')).toBe(false);
});
