import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { BBS_RX_UUID, BBS_SVC_UUID, BBS_TX_UUID, BbsClient, MODEM_CMD_SEND_DM, NUS_RX_UUID, NUS_SVC_UUID, NUS_TX_UUID } from 'bbs-core';

const bare = (uuid: string) => uuid.replaceAll('-', '').toLowerCase();

/** No Bluetooth: scanning finds the peripherals listed in `nearby`. */
class FakeNoble extends EventEmitter {
  state = 'poweredOn';
  nearby: FakePeripheral[] = [];
  async startScanningAsync() {
    for (const peripheral of this.nearby) this.emit('discover', peripheral);
  }
  async stopScanningAsync() {}
}
const noble = new FakeNoble();
mock.module('@stoprocent/noble', () => ({ default: noble }));
const { NobleBleTransport } = await import('./noble-ble-transport.ts');

class FakeCharacteristic extends EventEmitter {
  subscribed = false;
  constructor(readonly uuid: string, private readonly onWrite: (bytes: Uint8Array) => void = () => {}) {
    super();
  }
  async subscribeAsync() { this.subscribed = true; }
  async unsubscribeAsync() { this.subscribed = false; }
  async writeAsync(data: Buffer) { this.onWrite(new Uint8Array(data)); }
}

/** A Companion that keeps the same characteristic objects from one connection to the next. */
class FakePeripheral extends EventEmitter {
  address = '';
  rssi = -40;
  advertisement: { localName: string; serviceUuids: string[] };
  modemAvailable = true;
  hangsUp = true;
  /** Direct messages, by the connection they were written to. */
  readonly sent: { link: 'main' | 'modem'; to: string; text: string }[] = [];
  readonly mainTx = new FakeCharacteristic(bare(NUS_TX_UUID));
  readonly modemTx = new FakeCharacteristic(bare(BBS_TX_UUID));
  private readonly mainRx = new FakeCharacteristic(bare(NUS_RX_UUID), (bytes) => {
    if (bytes[0] === 1) this.mainTx.emit('data', Buffer.from([5, ...new Array(59).fill(0)]));
    if (bytes[0] === 4) {
      this.mainTx.emit('data', contact(0xaa, 'Somebody else'));
      this.mainTx.emit('data', contact(0xbb, 'ZBBS Casa'));
      this.mainTx.emit('data', Buffer.from([4]));
    }
    if (bytes[0] === 2) this.record('main', bytes.subarray(7, 13), bytes.subarray(13));
  });
  private readonly modemRx = new FakeCharacteristic(bare(BBS_RX_UUID), (bytes) => {
    if (bytes[0] === MODEM_CMD_SEND_DM) this.record('modem', bytes.subarray(1, 7), bytes.subarray(8));
  });

  constructor(readonly id: string, name = 'MeshCore-' + id) {
    super();
    this.advertisement = { localName: name, serviceUuids: [bare(NUS_SVC_UUID)] };
  }

  private record(link: 'main' | 'modem', to: Uint8Array, text: Uint8Array) {
    this.sent.push({ link, to: Buffer.from(to).toString('hex'), text: new TextDecoder().decode(text) });
  }
  drop() { this.emit('disconnect'); }
  async connectAsync() {}
  disconnectAsync(): Promise<void> {
    if (!this.hangsUp) return new Promise(() => {});
    this.drop();
    return Promise.resolve();
  }
  async discoverSomeServicesAndCharacteristicsAsync([service]: string[]) {
    if (service === bare(NUS_SVC_UUID)) return { characteristics: [this.mainRx, this.mainTx] };
    return { characteristics: service === bare(BBS_SVC_UUID) && this.modemAvailable ? [this.modemRx, this.modemTx] : [] };
  }
}

function contact(key: number, name: string): Buffer {
  const frame = Buffer.alloc(148);
  frame[0] = 3;
  frame.fill(key, 1, 33);
  frame[33] = 1;
  frame.write(name, 100);
  return frame;
}

const BBS = 'bb'.repeat(6);
let transport: InstanceType<typeof NobleBleTransport>;
let companion: FakePeripheral;
beforeEach(() => {
  companion = new FakePeripheral('one');
  noble.nearby = [companion, new FakePeripheral('two')];
  transport = new NobleBleTransport();
});
afterEach(() => noble.removeAllListeners());

async function dial(mode: 'ble-nus' | 'ble-modem') {
  await transport.scan(1);
  transport.selectDevice('one');
  await transport.connect(async () => mode);
  transport.setTargetContact(BBS);
  const client = new BbsClient(transport, { timeoutMs: 20, serialize: true });
  await client.connect();
  return client;
}

describe('coming back after the link drops', () => {
  test.each([['ble-nus', 'main'], ['ble-modem', 'modem']] as const)('%s: mail keeps going to the chosen BBS, over the same connection', async (mode, link) => {
    const client = await dial(mode);
    companion.drop();
    expect(transport.status).toBe('disconnected');
    for (const text of ['one', 'two']) await client.sendMail('ana', text).catch(() => undefined);
    expect(transport.mode).toBe(mode);
    expect(companion.sent.map(({ link, to }) => ({ link, to }))).toEqual([{ link, to: BBS }, { link, to: BBS }]);
  });

  test('it never takes the main connection when it had the second one', async () => {
    await dial('ble-modem');
    companion.drop();
    companion.modemAvailable = false;
    await expect(transport.connect()).rejects.toThrow();
    expect(companion.mainTx.subscribed).toBe(false);
    expect(transport.status).toBe('disconnected');
  });

  test('each notification is handled once, however many times it connected', async () => {
    await dial('ble-nus');
    companion.drop();
    await transport.connect();
    expect(companion.mainTx.listenerCount('data')).toBe(1);
    expect(companion.modemTx.listenerCount('data')).toBe(0);
    await transport.disconnect();
    expect(companion.mainTx.listenerCount('data')).toBe(0);
  });
});

describe('choosing a device', () => {
  test('another one forgets the BBS, the same one keeps it', async () => {
    await dial('ble-nus');
    transport.selectDevice('one');
    expect(transport.getTargetContact()).toBe(BBS);
    transport.selectDevice('two');
    expect(transport.getTargetContact()).toBe('');
  });

  test('nobody is the target until the user chooses', async () => {
    await transport.scan(1);
    transport.selectDevice('one');
    await transport.connect(async () => 'ble-nus');
    expect(transport.getContacts()).toHaveLength(2);
    expect(transport.getTargetContact()).toBe('');
  });

  test('names from the air lose their control characters', async () => {
    const [esc, bell] = [27, 7].map((code) => String.fromCharCode(code));
    noble.nearby = [new FakePeripheral('evil', `MeshCore${esc}]0;x${bell}`)];
    const [found] = await transport.scan(1);
    expect(found?.name).toBe('MeshCore ]0;x ');
    transport.selectDevice('evil');
    await transport.connect(async () => 'ble-nus');
    expect(transport.deviceName).not.toContain(esc!);
  });

  test('scanning leaves no listener behind', async () => {
    await transport.scan(1);
    expect(noble.listenerCount('discover')).toBe(0);
  });
});

test('hanging up does not wait for ever', async () => {
  await dial('ble-nus');
  companion.hangsUp = false;
  await transport.disconnect();
  expect(transport.status).toBe('disconnected');
}, 4500);
