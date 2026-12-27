import { expect, jest, test } from 'bun:test';

// A minimal Web Bluetooth stand-in: one peripheral with a single GATT link.
class FakeGatt {
  connected = false;
  failConnect = 0;
  connects = 0;
  disconnects = 0;
  async connect() {
    this.connects++;
    if (this.failConnect > 0) { this.failConnect--; throw new Error('Connection attempt failed.'); }
    this.connected = true;
    return { getPrimaryService: async () => { throw new Error('stop after connect'); } };
  }
  disconnect() { this.disconnects++; this.connected = false; }
}

function loadBridge(target: any, all: any[]) {
  (globalThis as any).navigator = { bluetooth: { requestDevice: async () => target, getDevices: async () => all } };
  return import('./modules/web/index.js');
}

test('does not close a connected peripheral merely because the origin knows it', async () => {
  const stale = { gatt: new FakeGatt(), name: 't1k viejo', addEventListener() {} };
  stale.gatt.connected = true;
  const target = { gatt: new FakeGatt(), name: 't1k', addEventListener() {} };
  const mod = await loadBridge(target, [stale, target]);
  mod.connect({ changed() {}, agent: false });
  await mod.later({ op: 'ble_connect' }).catch(() => {});
  expect(stale.gatt.connected).toBe(true);
  expect(stale.gatt.disconnects).toBe(0);
  expect(target.gatt.connects).toBe(1);
});

test('retries once when the first GATT connect fails', async () => {
  const dev = { gatt: new FakeGatt(), name: 't1k', addEventListener() {} };
  dev.gatt.failConnect = 1;
  const mod = await loadBridge(dev, [dev]);
  mod.connect({ changed() {}, agent: false });
  await mod.later({ op: 'ble_connect' }).catch(() => {});
  expect(dev.gatt.connects).toBe(2);
});

test('reports a Spanish message when the link cannot open', async () => {
  const dev = { gatt: new FakeGatt(), name: 't1k', addEventListener() {} };
  dev.gatt.failConnect = 2;
  const mod = await loadBridge(dev, [dev]);
  mod.connect({ changed() {}, agent: false });
  const error = await mod.later({ op: 'ble_connect' }).catch((e: unknown) => e as Error);
  expect(error.message).toContain('No se pudo abrir la conexión Bluetooth');
  expect(error.message).not.toContain('Connection attempt failed');
});

for (const gate of ['request queue', 'GATT write queue', 'same contact', 'expected contact'] as const) {
  test(`dispatches B1 only to the contact selected at enqueue: ${gate}`, async () => {
    const a = '123456789abc';
    const b = 'abcdef123456';
    const writes: { key: string; line: string }[] = [];
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holdRefresh = false;
    let notify: (event: { target: { value: DataView } }) => void;
    const emit = (bytes: Uint8Array) => notify({ target: { value: new DataView(bytes.buffer) } });
    const completeSync = () => emit(Uint8Array.of(0x81, 1, 0));
    const reply = (seq: number, sender: Uint8Array, text = 'ficticio') => {
      const payload = new TextEncoder().encode(`@B1:OK:${seq}:1/1:${text}`);
      const bytes = new Uint8Array(13 + payload.length);
      bytes[0] = 0x83;
      bytes.set(sender, 1);
      bytes[12] = payload.length;
      bytes.set(payload, 13);
      emit(bytes);
    };
    const rx = {
      async writeValue(packet: Uint8Array) {
        if (packet[0] === 0x01 && holdRefresh) {
          completeSync();
          held.resolve();
          await release.promise;
        }
        if (packet[0] !== 0x02) return;
        const key = Array.from(packet.subarray(1, 7), (byte) => byte.toString(16).padStart(2, '0')).join('');
        const line = new TextDecoder().decode(packet.subarray(8));
        const seq = Number(line.split(':')[2]);
        writes.push({ key, line });
        if (seq === 1) {
          held.resolve();
          await release.promise;
        }
        reply(seq, Uint8Array.of(1, 2, 3, 4, 5, 6), 'otro contacto');
        reply(seq, packet.subarray(1, 7));
      },
    };
    const tx = {
      async startNotifications() {},
      addEventListener(_name: string, callback: typeof notify) { notify = callback; },
    };
    const server = {
      async getPrimaryService() {
        return { async getCharacteristic(uuid: string) { return uuid.startsWith('7a657068-6262-5301') ? rx : tx; } };
      },
    };
    const dev = { gatt: { async connect() { return server; } } };
    const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const { later } = await loadBridge(dev, [dev]);
    const line = (seq: number) => `@B1:HELLO:${seq}:solicitud ficticia`;
    const send = (seq: number, expectedContactPk?: string) => later({
      op: 'ble_send_and_wait', line: line(seq), seq, timeoutMs: 2000,
      ...(expectedContactPk === undefined ? {} : { expectedContactPk }),
    });
    const result = (seq: number) => ({ ok: true, line: `@B1:OK:${seq}:1/1:ficticio` });
    const pending: Promise<unknown>[] = [];
    try {
      const connected = await later({ op: 'ble_connect' });
      const name = new TextEncoder().encode('Test ZBBS');
      emit(Uint8Array.of(0x81, 1, 1, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 1, name.length, ...name));
      const unselected = await later({ op: 'ble_status' });
      expect(unselected.contacts.length).toBe(1);
      expect(unselected.selectedContactPk).toBe('');
      await later({ op: 'ble_select_contact', pkHex: a });
      if (gate === 'expected contact') {
        const selected = await later({ op: 'ble_select_contact', pkHex: b });
        expect(selected.connectionId).toBe(connected.connectionId);
        const outcome = await send(2, a).catch((err: Error) => err.message);
        expect({ outcome, writes: [...writes], trace: (await later({ op: 'ble_status' })).bleTrace }).toEqual({
          outcome: 'El contacto del repetidor BBS cambió antes del envío.',
          writes: [],
          trace: selected.bleTrace,
        });
        expect(await send(3, b)).toEqual(result(3));
        expect(writes).toEqual([{ key: b, line: line(3) }]);
        return;
      }
      holdRefresh = gate === 'GATT write queue';
      const earlier = holdRefresh ? later({ op: 'ble_refresh_contacts' }) : send(1);
      pending.push(earlier);
      await held.promise;
      const old = send(2).catch((err: Error) => err.message);
      pending.push(old);
      // Let the B1 queue run: in the GATT case only the lower-level write is held.
      await later({ op: 'ble_status' });
      const selected = gate === 'same contact' ? a : b;
      expect((await later({ op: 'ble_select_contact', pkHex: selected })).connectionId).toBe(connected.connectionId);
      const latest = send(3);
      pending.push(latest);
      const beforeRelease = holdRefresh ? [] : [{ key: a, line: line(1) }];
      expect(writes).toEqual(beforeRelease);
      release.resolve();
      if (holdRefresh) await earlier;
      else expect(await earlier).toEqual(result(1));
      const outcomes = await Promise.all([old, latest]);
      expect(outcomes).toEqual([
        selected === a ? result(2) : 'El contacto del repetidor BBS cambió antes del envío.',
        result(3),
      ]);
      expect(writes).toEqual([
        ...beforeRelease,
        ...(selected === a ? [{ key: a, line: line(2) }] : []),
        { key: selected, line: line(3) },
      ]);
    } finally {
      release.resolve();
      await Promise.allSettled(pending);
      await later({ op: 'ble_disconnect' });
      if (navigatorBefore) Object.defineProperty(globalThis, 'navigator', navigatorBefore);
      else Reflect.deleteProperty(globalThis, 'navigator');
    }
  });
}

test('disconnecting during the first GATT backoff prevents a second attempt', async () => {
  const dev = { gatt: new FakeGatt(), name: 't1k', addEventListener() {} };
  dev.gatt.failConnect = 1;
  const mod = await loadBridge(dev, [dev]);
  mod.connect({ changed() {}, agent: false });
  const original = globalThis.setTimeout;
  let enter!: (release: () => void) => void;
  const waiting = new Promise<() => void>((ready) => { enter = ready; });
  globalThis.setTimeout = ((callback: () => void, delay?: number) => {
    if (delay === 1200) { enter(callback); return 0; }
    return original(callback, delay);
  }) as typeof setTimeout;
  try {
    const result = mod.later({ op: 'ble_connect' }).catch((error: unknown) => error);
    const release = await waiting;
    await mod.later({ op: 'ble_disconnect' });
    release();
    expect(await result).toBeInstanceOf(Error);
    expect(dev.gatt.connects).toBe(1);
    expect((await mod.later({ op: 'ble_status' })).connected).toBe(false);
  } finally { globalThis.setTimeout = original; }
});

test('joins the PART frames of a long reply, in any order and only from the BBS', async () => {
  let notify: (event: { target: { value: DataView } }) => void = () => {};
  const emit = (bytes: Uint8Array) => notify({ target: { value: new DataView(bytes.buffer) } });
  const bbs = Uint8Array.of(0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc);
  const deliver = (sender: Uint8Array, text: string) => {
    const payload = new TextEncoder().encode(text);
    const bytes = new Uint8Array(13 + payload.length);
    bytes[0] = 0x83;
    bytes.set(sender, 1);
    bytes[12] = payload.length;
    bytes.set(payload, 13);
    emit(bytes);
  };
  const rx = {
    async writeValue(packet: Uint8Array) {
      if (packet[0] !== 0x02) return;
      deliver(bbs, '@B1:PART:5:2/3:b');
      deliver(Uint8Array.of(1, 2, 3, 4, 5, 6), '@B1:PART:5:1/3:intruso');
      deliver(bbs, '@B1:PART:5:2/3:repetida');
      deliver(bbs, '@B1:PART:5:3/3:c');
      deliver(bbs, '@B1:PART:5:1/3:a');
    },
  };
  const tx = {
    async startNotifications() {},
    addEventListener(_name: string, callback: typeof notify) { notify = callback; },
  };
  const server = {
    async getPrimaryService() {
      return { async getCharacteristic(uuid: string) { return uuid.startsWith('7a657068-6262-5301') ? rx : tx; } };
    },
  };
  const dev = { gatt: { async connect() { return server; } } };
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const { later } = await loadBridge(dev, [dev]);
  try {
    await later({ op: 'ble_connect' });
    const name = new TextEncoder().encode('Test ZBBS');
    emit(Uint8Array.of(0x81, 1, 1, ...bbs, 1, name.length, ...name));
    const status = await later({ op: 'ble_select_contact', pkHex: '123456789abc' });
    expect((await later({ op: 'ble_status' })).multipart).toBe(true);
    expect(status).toBeTruthy();
    expect(await later({ op: 'ble_send_and_wait', line: '@B1:POST_READ:5:1:1:full', seq: 5, timeoutMs: 1000 })).toEqual({
      ok: true, line: '@B1:PART:5:1/3:a', lines: ['@B1:PART:5:1/3:a', '@B1:PART:5:2/3:b', '@B1:PART:5:3/3:c'],
    });
  } finally {
    await later({ op: 'ble_disconnect' }).catch(() => {});
    if (before) Object.defineProperty(globalThis, 'navigator', before);
  }
});

const BBS_KEY = '123456789abc';
const BBS_BYTES = [0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc];

/** A Companion with one profile whose writes the test answers. */
function fakeCompanion(profile: 'modem' | 'nus' | 'none', onWrite: (packet: Uint8Array) => unknown = () => {}) {
  let notify: (event: { target: { value: DataView } }) => void = () => {};
  const writes: number[][] = [];
  const rx = { async writeValue(packet: Uint8Array) { writes.push([...packet]); await onWrite(packet); } };
  const tx = {
    async startNotifications() {},
    addEventListener(_name: string, callback: typeof notify) { notify = callback; },
  };
  const gatt = {
    connected: false,
    disconnects: 0,
    async connect() {
      this.connected = true;
      return {
        async getPrimaryService(uuid: string) {
          if (profile === 'none' || uuid.startsWith('7a657068') !== (profile === 'modem')) throw new Error('No such service.');
          return { async getCharacteristic(id: string) { return /^(7a657068-6262-5301|6e400002)/.test(id) ? rx : tx; } };
        },
      };
    },
    disconnect() { this.disconnects++; this.connected = false; },
  };
  const emit = (...bytes: number[]) => notify({ target: { value: new DataView(Uint8Array.from(bytes).buffer) } });
  const emitDm = (text: string) => {
    const payload = [...new TextEncoder().encode(text)];
    emit(0x83, ...BBS_BYTES, 0, 0, 0, 0, 0, payload.length, ...payload);
  };
  return { dev: { gatt, name: 't1k', addEventListener() {} }, gatt, writes, emit, emitDm };
}

/** Holds the timers of exactly `delay` ms, so a test decides when they run. */
function holdTimers(delay: number) {
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  const held = new Map<number, () => void>();
  let last = 0;
  globalThis.setTimeout = ((callback: () => void, ms?: number) => {
    if (ms !== delay) return set(callback, ms);
    held.set(--last, callback);
    return last;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => { if (!held.delete(id)) clear(id); }) as typeof clearTimeout;
  return {
    ids: () => [...held.keys()],
    fire() { const due = [...held.values()]; held.clear(); for (const run of due) run(); },
    restore() { globalThis.setTimeout = set; globalThis.clearTimeout = clear; },
  };
}

async function readyModem(companion: ReturnType<typeof fakeCompanion>) {
  const mod = await loadBridge(companion.dev, [companion.dev]);
  await mod.later({ op: 'ble_connect' });
  companion.emit(0x81, 1, 1, ...BBS_BYTES, 1, 3, 0x42, 0x42, 0x53);
  await mod.later({ op: 'ble_select_contact', pkHex: BBS_KEY });
  return mod;
}

for (const [name, profile, failing] of [
  ['no profile is compatible', 'none', -1],
  ['the first modem write fails', 'modem', 0x03],
  ['the first NUS write fails', 'nus', 0x01],
] as const) {
  test(`releases the Companion when ${name}`, async () => {
    const companion = fakeCompanion(profile, (packet) => { if (packet[0] === failing) throw new Error('GATT write failed.'); });
    const { later } = await loadBridge(companion.dev, [companion.dev]);
    await expect(later({ op: 'ble_connect' })).rejects.toThrow();
    expect(companion.gatt.disconnects).toBe(1);
    expect(await later({ op: 'ble_status' })).toMatchObject({ connected: false, syncingContacts: false });
  });
}

test('each contact restarts the sync limit and only silence ends the link', async () => {
  const timers = holdTimers(40000);
  const companion = fakeCompanion('modem');
  const { later } = await loadBridge(companion.dev, [companion.dev]);
  try {
    await later({ op: 'ble_connect' });
    const first = timers.ids();
    expect(first).toHaveLength(1);
    companion.emit(0x81, 0, 1, ...BBS_BYTES, 1, 3, 0x42, 0x42, 0x53);
    const second = timers.ids();
    expect(second).toHaveLength(1);
    expect(second).not.toEqual(first);
    companion.emit(0x81, 1, 0);
    expect(timers.ids()).toEqual([]);
    expect((await later({ op: 'ble_status' })).syncingContacts).toBe(false);

    await later({ op: 'ble_refresh_contacts' });
    timers.fire();
    expect(await later({ op: 'ble_status' })).toMatchObject({ connected: false, syncingContacts: false });
    expect(companion.gatt.disconnects).toBe(1);
  } finally {
    await later({ op: 'ble_disconnect' });
    timers.restore();
  }
});

test('a contact request that cannot be written ends the link instead of syncing for ever', async () => {
  const companion = fakeCompanion('nus', (packet) => { if (packet[0] === 0x04) throw new Error('GATT write failed.'); });
  const { later } = await loadBridge(companion.dev, [companion.dev]);
  try {
    await later({ op: 'ble_connect' });
    companion.emit(0x05);
    await Bun.sleep(0);
    expect(await later({ op: 'ble_status' })).toMatchObject({ connected: false, syncingContacts: false });
    expect(companion.gatt.connected).toBe(false);
  } finally { await later({ op: 'ble_disconnect' }); }
});

test('a write that never settles neither holds the reply limit nor the link', async () => {
  const timers = holdTimers(8000);
  const companion = fakeCompanion('modem', (packet) => packet[0] === 0x02 ? new Promise(() => {}) : undefined);
  const { later } = await readyModem(companion);
  try {
    const sent = later({ op: 'ble_send_and_wait', line: '@B1:HELLO:5:', seq: 5, timeoutMs: 30 })
      .catch((error: Error) => error.message);
    expect(await Promise.race([sent, Bun.sleep(1000).then(() => 'still waiting')]))
      .toBe('El Companion no respondió a tiempo (secuencia 5).');
    timers.fire();
    expect((await later({ op: 'ble_status' })).connected).toBe(false);
    expect(companion.gatt.disconnects).toBe(1);
  } finally {
    await later({ op: 'ble_disconnect' });
    timers.restore();
  }
});

test('a refusal from the modem fails its request at once and lets the next one go', async () => {
  const statuses = [1, 2, 3, 0];
  const companion = fakeCompanion('modem', (packet) => {
    if (packet[0] !== 0x02) return;
    const status = statuses.shift()!;
    companion.emit(0x82, status, 0, 0, 0, 0, 0, 0, 0, 0);
    if (status === 0) companion.emitDm('@B1:OK:9:1/1:hola');
  });
  const { later } = await readyModem(companion);
  const send = (seq: number) => later({ op: 'ble_send_and_wait', line: `@B1:HELLO:${seq}:`, seq, timeoutMs: 500 })
    .catch((error: Error) => error.message);
  try {
    expect(await Promise.all([send(6), send(7), send(8), send(9)])).toEqual([
      'El Companion no tiene ese contacto BBS. Actualiza los contactos y vuelve a elegirlo.',
      'El Companion no pudo enviar el mensaje por LoRa.',
      'El Companion no aceptó el mensaje BBS.',
      { ok: true, line: '@B1:OK:9:1/1:hola' },
    ]);
  } finally { await later({ op: 'ble_disconnect' }); }
});

test('a malformed reply does not answer the request', async () => {
  const companion = fakeCompanion('modem', (packet) => {
    if (packet[0] !== 0x02) return;
    for (const text of ['@B1:HOLA:5:1/1:x', '@B1:OK:5', '@B1:OK:5:1/1:bien']) companion.emitDm(text);
  });
  const { later } = await readyModem(companion);
  try {
    expect(await later({ op: 'ble_send_and_wait', line: '@B1:HELLO:5:', seq: 5, timeoutMs: 500 }))
      .toEqual({ ok: true, line: '@B1:OK:5:1/1:bien' });
  } finally { await later({ op: 'ble_disconnect' }); }
});

const u32 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];

/** A NUS link with the BBS chosen and fake timers; `answer` is the Companion taking the last line. */
async function readyNus(write?: (packet: Uint8Array) => Promise<void> | void) {
  const companion = fakeCompanion('nus', write);
  const mod = await loadBridge(companion.dev, [companion.dev]);
  await mod.later({ op: 'ble_connect' });
  companion.emit(0x05);
  const contact = new Uint8Array(148);
  contact.set([0x03, ...BBS_BYTES]);
  contact[33] = 1;
  contact.set(new TextEncoder().encode('ZBBS'), 100);
  companion.emit(...contact);
  companion.emit(0x04);
  await mod.later({ op: 'ble_select_contact', pkHex: BBS_KEY });
  jest.useFakeTimers();
  const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  const pass = async (ms: number) => { jest.advanceTimersByTime(ms); await settle(); };
  const answer = async (ack: number, estimate = 6000) => {
    await settle();
    companion.emit(0x09, 0, 0, 0, 0);
    companion.emit(0x06, 0, ...u32(ack), ...u32(estimate));
    await settle();
  };
  const sends = () => companion.writes.filter(([code]) => code === 0x02);
  const reply = (text: string) => companion.emit(0x07, ...BBS_BYTES, 0, 0, 0, 0, 0, 0, ...new TextEncoder().encode(text));
  let outcome: unknown;
  const post = () => {
    void mod.later({ op: 'ble_send_and_wait', line: '@B1:POST:5:1:hola', seq: 5, timeoutMs: 15000 })
      .then((res: unknown) => { outcome = res; }, (error: Error) => { outcome = error.message; });
  };
  const end = async () => { jest.useRealTimers(); await mod.later({ op: 'ble_disconnect' }); };
  return { mod, companion, settle, pass, answer, sends, reply, post, end, outcome: () => outcome };
}

const timedOut = 'El Companion no respondió a tiempo (secuencia 5).';

test('over NUS an unconfirmed line goes again with the next attempt, three times at most', async () => {
  const nus = await readyNus();
  try {
    nus.post();
    await nus.answer(1, 20000);
    expect(nus.companion.writes.slice(-2).map(([code]) => code)).toEqual([0x05, 0x02]);
    // The estimate is longer than the reply limit, which waits past the next attempt.
    await nus.pass(19999);
    expect(nus.sends()).toHaveLength(1);
    await nus.pass(1);
    await nus.answer(2, 100);
    await nus.pass(4000);
    // The last send also gets the whole estimate, longer than the reply limit.
    await nus.answer(3, 20000);
    await nus.pass(24999);
    const [first, second, third] = nus.sends();
    expect(nus.sends()).toHaveLength(3);
    expect([first![2], second![2], third![2]]).toEqual([0, 1, 2]);
    expect([second!.slice(3), third!.slice(3)]).toEqual([first!.slice(3), first!.slice(3)]);
    expect(nus.outcome()).toBeUndefined();
    await nus.pass(1);
    expect(nus.outcome()).toBe(timedOut);
  } finally { await nus.end(); }
});

test('an acknowledged line is not sent again and its reply gets 30 seconds', async () => {
  const nus = await readyNus();
  try {
    nus.post();
    await nus.answer(1);
    await nus.pass(6000);
    await nus.answer(2);
    nus.companion.emit(0x82, ...u32(1), ...u32(900));
    await nus.pass(29999);
    expect(nus.sends()).toHaveLength(2);
    expect(nus.outcome()).toBeUndefined();
    await nus.pass(1);
    expect(nus.outcome()).toBe(timedOut);
  } finally { await nus.end(); }
});

for (const how of ['reply', 'part of a reply', 'refusal', 'contact change'] as const) {
  test(`a ${how} leaves the line sent once`, async () => {
    const nus = await readyNus();
    try {
      nus.post();
      await nus.settle();
      // The answer to an earlier write comes before the time, so it is not the line's.
      nus.companion.emit(0x06, 0, ...u32(9), ...u32(4000));
      if (how === 'refusal') {
        nus.companion.emit(0x09, 0, 0, 0, 0);
        nus.companion.emit(0x01, 2);
      } else await nus.answer(1);
      if (how === 'reply') nus.reply('@B1:OK:5:1/1:seq=7');
      if (how === 'part of a reply') nus.reply('@B1:PART:5:1/2:se');
      if (how === 'contact change') await nus.mod.later({ op: 'ble_select_contact', pkHex: '010203040506' });
      await nus.pass(60000);
      expect(nus.sends()).toHaveLength(1);
      expect(nus.outcome()).toEqual(how === 'reply' ? { ok: true, line: '@B1:OK:5:1/1:seq=7' } : timedOut);
    } finally { await nus.end(); }
  });
}

test('a retransmission dropped while it waits does not swallow the next answer', async () => {
  let release = () => {};
  const nus = await readyNus((packet) => packet[0] === 26 ? new Promise<void>((done) => { release = done; }) : undefined);
  try {
    nus.post();
    await nus.answer(1);
    const { connectionId } = await nus.mod.later({ op: 'ble_status' });
    const radio = { op: 'ble_radio', connectionId };
    const login = nus.mod.later({ ...radio, frame: [26, 1] });
    // The retransmission queues behind the write in flight, and is confirmed there.
    await nus.pass(6000);
    nus.companion.emit(0x82, ...u32(1), ...u32(900));
    release();
    await login;
    await nus.settle();
    nus.companion.emit(0x09, 0, 0, 0, 0);
    nus.companion.emit(0x06, 0, ...u32(7), ...u32(4000));
    expect(nus.sends()).toHaveLength(1);
    expect((await nus.mod.later(radio)).frames).toEqual(['0600' + '07000000' + 'a00f0000']);
  } finally { await nus.end(); }
});

test('through the BBS modem a line is never sent again', async () => {
  const companion = fakeCompanion('modem');
  const { later } = await readyModem(companion);
  jest.useFakeTimers();
  try {
    const sent = later({ op: 'ble_send_and_wait', line: '@B1:HELLO:5:', seq: 5, timeoutMs: 45000 })
      .catch((error: Error) => error.message);
    for (let i = 0; i < 30; i++) await Promise.resolve();
    jest.advanceTimersByTime(45000);
    expect(await sent).toBe(timedOut);
    expect(companion.writes.filter(([code]) => code === 0x02)).toHaveLength(1);
  } finally {
    jest.useRealTimers();
    await later({ op: 'ble_disconnect' });
  }
});

test('an empty direct message does not stop the message drain', async () => {
  const companion = fakeCompanion('nus');
  const { later } = await loadBridge(companion.dev, [companion.dev]);
  const asked = () => companion.writes.filter(([code]) => code === 0x0a).length;
  try {
    await later({ op: 'ble_connect' });
    companion.emit(0x05);
    companion.emit(0x04);
    await Bun.sleep(0);
    expect(asked()).toBe(1);
    companion.emit(0x10, 0, 0, 0, ...BBS_BYTES, 0, 0, 0, 0, 0, 0);
    await Bun.sleep(0);
    expect(asked()).toBe(2);
    companion.emit(0x07, ...BBS_BYTES, 0, 0, 0, 0, 0, 0);
    await Bun.sleep(0);
    expect(asked()).toBe(3);
  } finally { await later({ op: 'ble_disconnect' }); }
});
