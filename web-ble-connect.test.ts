import { expect, test } from 'bun:test';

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
      const name = new TextEncoder().encode('Test BBS');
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
    const name = new TextEncoder().encode('Test BBS');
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
