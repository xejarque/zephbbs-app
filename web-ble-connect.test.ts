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
  return import('/Users/xavier.ejarque/git/zephbbs-app/modules/web/index.js');
}

test('closes a stale link this page still holds before connecting', async () => {
  const stale = { gatt: new FakeGatt(), name: 't1k viejo', addEventListener() {} };
  stale.gatt.connected = true;
  const target = { gatt: new FakeGatt(), name: 't1k', addEventListener() {} };
  const mod = await loadBridge(target, [stale, target]);
  mod.connect({ changed() {}, agent: false });
  await mod.later({ op: 'ble_connect' }).catch(() => {});
  expect(stale.gatt.connected).toBe(false);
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
