import { expect, test } from 'bun:test';
import { answer } from './app.ts';

const liveLinkError = 'Live BBS is unavailable. Reconnect and select a BBS contact before retrying.';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fakeBle(handle: (request: { op: string; line?: string; seq?: number }) => unknown) {
  const calls: string[] = [];
  const bridge = {
    available: true,
    watch() {},
    async later(request: { op: string; line?: string; seq?: number }) {
      calls.push(request.op);
      return handle(request);
    },
  };
  const call = (source: string, args: string[] = []) =>
    (answer as unknown as (name: string, inputs: string[], store: object, storage: object,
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
    const upload = call('uploadMediaAnsi', ['Draft', 'a'.repeat(65)]).then((result) => {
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
      post: { ok: false, error: 'POST failed: POST_ERR' },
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
      first: { boardId: '1', page: 1, totalPages: 2, entries: [
        { id: '8', author: 'Eva', text: 'Primer: aviso', pinned: true },
      ] },
      second: { boardId: '1', page: 2, totalPages: 2, entries: [
        { id: '9', author: 'Luis', text: 'Segundo', pinned: false },
      ] },
      other: { boardId: '2', page: 1, totalPages: 1, entries: [] },
      requests: ['@B1:READ:board:1:1', '@B1:READ:board:1:2', '@B1:READ:board:2:1'],
    });
  } finally {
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
  const call = (source: string, args: string[] = []) =>
    (answer as unknown as (name: string, inputs: string[], store: object, storage: object,
      native: typeof bridge) => Promise<unknown>)(source, args, {}, {}, bridge);
  const baseline = await call('loadBoardPosts', ['1']);
  expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });

  connected = false;
  expect(await call('bbsStatus')).toMatchObject({
    transportLabel: 'BLE Disconnected',
    isBle: false,
    contacts: [],
  });
  const result = {
    ok: false,
    error: 'Live BBS is unavailable. Reconnect and select a BBS contact before retrying.',
  };
  for (const [source, args] of [
    ['postToBoard', ['1', 'Keep this draft']],
    ['sendMailMsg', ['SYSOP', 'Keep this mail']],
    ['deleteMailMsg', ['1']],
    ['createGame', ['c']],
    ['submitGameMove', ['c', '1', 'e2e4']],
    ['resignGame', ['c', '1']],
    ['playDoor', ['wordle', 'test']],
    ['uploadMediaAnsi', ['title', 'test']],
    ['deleteMediaItem', ['1']],
  ] as const) {
    expect(await call(source, [...args])).toEqual(result);
  }
  expect(await call('loadBoardPosts', ['1'])).toEqual({ boardId: '1', page: 0, totalPages: 0, entries: [] });
  expect(calls).not.toContain('ble_send_and_wait');
  expect(calls.filter((op) => op === 'ble_connect')).toHaveLength(1);

  expect(await call('useDemoLink')).toEqual({ ok: true, error: '' });
  expect(await call('loadBoardPosts', ['1'])).toEqual(baseline);
  expect(await call('postToBoard', ['1', 'Explicit demo post'])).toEqual({ ok: true, error: '' });
  expect(await call('loadBoardPosts', ['1'])).toMatchObject({
    boardId: '1', page: 1, entries: expect.arrayContaining([
      expect.objectContaining({ text: 'Explicit demo post' }),
    ]),
  });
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
      ['', 'Escribí la contraseña de la BBS.'],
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
    message: 'El enlace con la BBS no está listo. Reconectá y seleccioná un contacto BBS.',
  });
  expect(calls).not.toContain('ble_send_and_wait');
});
