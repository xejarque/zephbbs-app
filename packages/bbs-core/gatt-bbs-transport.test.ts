import { describe, expect, test } from 'bun:test';
import { GattBbsTransport } from './gatt-bbs-transport.ts';
import { RepeaterClient } from './repeater.ts';
import { CMD_GET_COMPANION_STATS, PACKET_COMPANION_STATS, PUSH_RF_RX } from './companion-telemetry.ts';
import {
  CHANNEL_TEXT_MAX_BYTES, CMD_DEVICE_QUERY, CMD_GET_CHANNEL, CMD_GET_DEVICE_TIME, CMD_SEND_CHANNEL_TEXT,
  PACKET_CHANNEL_INFO, PACKET_DEVICE_INFO, PACKET_DEVICE_TIME, decodeChannelMessage, encodeChannelText,
} from './companion-channels.ts';
import {
  CMD_APP_START,
  CMD_GET_CONTACTS,
  CMD_SEND_TXT_MSG,
  CMD_SYNC_NEXT_MSG,
  PACKET_CHANNEL_MSG_V3,
  PACKET_CHANNEL_MSG_V2,
  PACKET_CONTACT_END,
  PACKET_CONTACT_MSG_V2,
  PACKET_SELF_INFO,
  PUSH_MSG_WAITING,
  MODEM_CMD_LIST_CONTACTS,
  MODEM_CMD_SELF_INFO,
  MODEM_CMD_SEND_DM,
  MODEM_CMD_COMPANION,
  MODEM_CONTACTS_FULL,
  MODEM_EVT_COMPANION,
  MODEM_EVT_CONTACTS,
  MODEM_EVT_SELF_INFO,
  CMD_SEND_SELF_ADVERT,
  PACKET_CONTACT,
  PACKET_CONTACT_MSG_V3,
  utf8Encode,
} from './protocol.ts';

/** Exposes the protected session hooks the real transports call from their BLE callbacks. */
class FakeGattTransport extends GattBbsTransport {
  readonly written: Uint8Array[] = [];

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {
    this.clearLink();
  }

  private readonly record = async (bytes: Uint8Array): Promise<void> => {
    this.written.push(bytes);
  };

  openModem(): Promise<void> {
    return this.startModemSession(this.record);
  }
  openNus(): Promise<void> {
    return this.startNusSession(this.record);
  }
  feedNus(u8: Uint8Array): void {
    this.handleNusPacket(u8);
  }
  feedModem(u8: Uint8Array): void {
    this.handleModemPacket(u8);
  }
}

function nusContactPacket(pk: number[], name: string): Uint8Array {
  const packet = new Uint8Array(132);
  packet[0] = PACKET_CONTACT;
  packet.set(pk, 1);
  packet[33] = 2;
  packet.set(utf8Encode(name), 100);
  return packet;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function channelInfo(id: number, name: string): Uint8Array {
  const frame = new Uint8Array(50);
  frame.set([PACKET_CHANNEL_INFO, id]);
  frame.set(utf8Encode(name), 2);
  frame.fill(0x9b, 34); // key bytes ignored by channel discovery
  return frame;
}

describe('channel radio', () => {
  test('discovers named slots, skipping gaps and retaining no channel keys', async () => {
    const t = new FakeGattTransport();
    await t.openNus();
    const directory = t.listChannels();
    await flush();
    expect(t.written.at(-1)).toEqual(Uint8Array.of(CMD_DEVICE_QUERY, 3));
    t.feedNus(Uint8Array.of(PACKET_DEVICE_INFO, 14, 128, 3));
    for (const [slot, name] of [[0, 'Public'], [1, ''], [2, '#cumbre']] as const) {
      await flush();
      expect(t.written.at(-1)).toEqual(Uint8Array.of(CMD_GET_CHANNEL, slot));
      t.feedNus(channelInfo(slot, name));
    }
    expect(await directory).toEqual([{ id: 0, name: 'Public' }, { id: 2, name: '#cumbre' }]);
  });

  test('receives channel text in both formats and drains the initial backlog and new traffic', async () => {
    const t = new FakeGattTransport();
    const received = [];
    t.onChannelMessage((message) => received.push(message));
    await t.openNus();
    t.feedNus(Uint8Array.of(PACKET_SELF_INFO));
    t.feedNus(Uint8Array.of(PACKET_CONTACT_END));
    t.feedNus(Uint8Array.of(PACKET_CHANNEL_MSG_V2, 1, 0xff, 0, 0x78, 0x56, 0x34, 0x12, ...utf8Encode('CAFE: hola')));
    t.feedNus(Uint8Array.of(PACKET_CHANNEL_MSG_V3, 5, 0, 0, 2, 2, 0, 0x78, 0x56, 0x34, 0x12, ...utf8Encode('MT: 73 📡')));
    await flush();
    expect(received).toEqual([
      { channel: 1, timestamp: 0x12345678, text: 'CAFE: hola' },
      { channel: 2, timestamp: 0x12345678, text: 'MT: 73 📡' },
    ]);
    expect(t.written.map((frame) => frame[0])).toEqual([CMD_APP_START, CMD_GET_CONTACTS,
      CMD_SYNC_NEXT_MSG, CMD_SYNC_NEXT_MSG, CMD_SYNC_NEXT_MSG]);
    expect(decodeChannelMessage(Uint8Array.of(PACKET_CHANNEL_MSG_V3, 0))).toBeUndefined();
  });

  test('serializes the channel send and ignores an earlier OK until the fence returns', async () => {
    const t = new FakeGattTransport();
    await t.openNus();
    t.setTargetContact('010203040506');
    let accepted = false;
    const send = t.sendChannelText(2, '73 📡').then((timestamp) => { accepted = true; return timestamp; });
    const dm = t.sendLine('@B1:HELLO:1');
    await flush();
    expect(t.written.at(-1)).toEqual(Uint8Array.of(CMD_GET_DEVICE_TIME));
    t.feedNus(Uint8Array.of(0));
    await flush();
    expect(accepted).toBe(false);
    expect(t.written).toHaveLength(2);
    t.feedNus(Uint8Array.of(PACKET_DEVICE_TIME, 0, 0, 0, 0));
    await flush();
    const frame = t.written.at(-1)!;
    expect([...frame.subarray(0, 3)]).toEqual([CMD_SEND_CHANNEL_TEXT, 0, 2]);
    expect(new TextDecoder().decode(frame.subarray(7))).toBe('73 📡');
    expect(t.written).toHaveLength(3);
    t.feedNus(Uint8Array.of(0));
    expect(await send).toBe(new DataView(frame.buffer).getUint32(3, true));
    await dm;
    expect(t.written.at(-1)?.[0]).toBe(CMD_SEND_TXT_MSG);
  });

  test('rejects a refused send and leaves a disconnected in-flight send unconfirmed', async () => {
    const t = new FakeGattTransport();
    await t.openNus();
    const refused = t.sendChannelText(0, 'hola').catch((error: unknown) => error);
    await flush();
    t.feedNus(Uint8Array.of(PACKET_DEVICE_TIME, 0, 0, 0, 0));
    await flush();
    t.feedNus(Uint8Array.of(1, 4));
    expect(await refused).toMatchObject({ reason: 'refused' });
    const unconfirmed = t.sendChannelText(0, 'hola').catch((error: unknown) => error);
    await flush();
    t.feedNus(Uint8Array.of(PACKET_DEVICE_TIME, 0, 0, 0, 0));
    await flush();
    await t.disconnect();
    expect(await unconfirmed).toMatchObject({ reason: 'unconfirmed' });
  });

  test('secondary BLE leaves the phone queue alone even if companion tunneling is enabled', async () => {
    const t = await modemWithTunnel();
    await expect(t.listChannels()).rejects.toMatchObject({ reason: 'main-link' });
    await expect(t.sendChannelText(0, 'hola')).rejects.toMatchObject({ reason: 'main-link' });
    expect(t.written.map((frame) => frame[0])).toEqual([MODEM_CMD_SELF_INFO, MODEM_CMD_LIST_CONTACTS]);
  });

  test('enforces the full UTF-8 byte budget without truncation', () => {
    expect(encodeChannelText(0, 1, 'a'.repeat(CHANNEL_TEXT_MAX_BYTES))).toHaveLength(7 + CHANNEL_TEXT_MAX_BYTES);
    expect(() => encodeChannelText(0, 1, 'á'.repeat(64))).toThrow('UTF-8');
    expect(() => encodeChannelText(0, 1, 'hola\n73')).toThrow('single line');
  });
});

/** SELF_INFO of a modem named "C"; older firmware sends no capability byte. */
const modemSelfInfo = (...capabilities: number[]) =>
  Uint8Array.of(MODEM_EVT_SELF_INFO, 1, 2, 3, 4, 5, 6, 1, 0x43, ...capabilities);
const tunnelled = (frame: ArrayLike<number>) => Uint8Array.of(MODEM_EVT_COMPANION, ...Array.from(frame));

async function modemWithTunnel(): Promise<FakeGattTransport> {
  const t = new FakeGattTransport();
  await t.openModem();
  t.feedModem(modemSelfInfo(1));
  return t;
}

describe('GattBbsTransport', () => {
  test('tracks local Companion setup, observed RF and diagnostics separately from the BBS', async () => {
    const t = new FakeGattTransport();
    await t.openNus();
    const self = new Uint8Array(67);
    const data = new DataView(self.buffer);
    self[0] = PACKET_SELF_INFO;
    self[2] = 22;
    data.setUint32(48, 869618, true);
    data.setUint32(52, 62500, true);
    self.set([8, 8], 56);
    self.set(utf8Encode('Handheld'), 58);
    t.feedNus(self);
    t.feedNus(Uint8Array.of(PUSH_RF_RX, 0xf0, 0xb1, 0x02));
    expect(t.getCompanionTelemetry()).toMatchObject({
      name: 'Handheld', frequencyMhz: 869.618, bandwidthKhz: 62.5, spreadingFactor: 8,
      txDbm: 22, observedRx: 1, lastSnrDb: -4, lastRssiDbm: -79,
    });

    const refresh = t.refreshCompanionTelemetry();
    await flush();
    expect(t.written.at(-1)).toEqual(Uint8Array.of(CMD_GET_COMPANION_STATS, 0));
    t.feedNus(Uint8Array.of(PACKET_COMPANION_STATS, 0, 0xa0, 0x0f, 60, 0, 0, 0, 0, 0, 2));
    await flush();
    expect(t.written.at(-1)).toEqual(Uint8Array.of(CMD_GET_COMPANION_STATS, 1));
    t.feedNus(Uint8Array.of(PACKET_COMPANION_STATS, 1, 0x91, 0xff, 0xb1, 8, 5, 0, 0, 0, 12, 0, 0, 0));
    await flush();
    expect(t.written.at(-1)).toEqual(Uint8Array.of(CMD_GET_COMPANION_STATS, 2));
    const packets = new Uint8Array(30);
    packets.set([PACKET_COMPANION_STATS, 2, 21, 0, 0, 0, 6]);
    t.feedNus(packets);
    await refresh;
    expect(t.getCompanionTelemetry()).toMatchObject({
      batteryMv: 4000, uptimeSecs: 60, pendingTx: 2, noiseDbm: -111, rxAirSecs: 12, txAirSecs: 5,
      packetsReceived: 21, packetsSent: 6, observedRx: 1,
    });
  });

  test('modem session announces itself and requests contacts', async () => {
    const t = new FakeGattTransport();
    await t.openModem();
    expect(t.mode).toBe('ble-modem');
    expect(t.status).toBe('connected');
    expect(t.written.map((w) => w[0])).toEqual([MODEM_CMD_SELF_INFO, MODEM_CMD_LIST_CONTACTS]);
  });

  test('modem sendLine wraps the text in a DM frame to the target', async () => {
    const t = new FakeGattTransport();
    await t.openModem();
    t.setTargetContact('010203040506');
    await t.sendLine('@B1:HELLO:1');
    const frame = t.written.at(-1)!;
    expect(frame[0]).toBe(MODEM_CMD_SEND_DM);
    expect([...frame.subarray(1, 7)]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(new TextDecoder().decode(frame.subarray(8))).toBe('@B1:HELLO:1');
  });

  test('NUS session learns contacts, targets none by itself and notifies', async () => {
    const t = new FakeGattTransport();
    await t.openNus();
    expect(t.mode).toBe('ble-nus');
    expect(t.written[0]![0]).toBe(CMD_APP_START);

    const seen: number[] = [];
    t.onContacts((c) => seen.push(c.length));
    t.feedNus(nusContactPacket([1, 2, 3, 4, 5, 6], 'Repeater'));
    t.feedNus(nusContactPacket([9, 9, 9, 9, 9, 9], 'Other'));
    t.feedNus(nusContactPacket([1, 2, 3, 4, 5, 6], 'Repeater renamed'));

    expect(t.getContacts().map((c) => c.name)).toEqual(['Repeater renamed', 'Other']);
    expect(t.getTargetContact()).toBe('');
    expect(seen).toEqual([1, 2, 2]);
  });

  test('NUS sendLine builds a text-message frame and incoming messages become lines', async () => {
    const t = new FakeGattTransport();
    await t.openNus();
    t.setTargetContact('0a0b0c0d0e0f');
    await t.sendLine('@B1:NODE:2');
    const frame = t.written.at(-1)!;
    expect(frame[0]).toBe(CMD_SEND_TXT_MSG);
    expect([...frame.subarray(7, 13)]).toEqual([10, 11, 12, 13, 14, 15]);
    expect(new TextDecoder().decode(frame.subarray(13))).toBe('@B1:NODE:2');

    const lines: string[] = [];
    t.onLine((l) => lines.push(l));
    const incoming = new Uint8Array(16 + 5);
    incoming[0] = PACKET_CONTACT_MSG_V3;
    incoming.set(utf8Encode('hello'), 16);
    t.feedNus(incoming);
    expect(lines).toEqual(['hello']);
  });

  test('sendLine rejects when disconnected or without a target', async () => {
    const t = new FakeGattTransport();
    await expect(t.sendLine('x')).rejects.toThrow('not connected');
    await t.openModem();
    await expect(t.sendLine('x')).rejects.toThrow('target');
    await t.disconnect();
    expect(t.status).toBe('disconnected');
  });

  test('channel traffic and message-waiting pushes are drained with SYNC_NEXT', async () => {
    const t = new FakeGattTransport();
    await t.openNus();
    t.feedNus(Uint8Array.of(PACKET_CHANNEL_MSG_V3, 0, 0));
    t.feedNus(Uint8Array.of(PUSH_MSG_WAITING));
    await flush();
    expect(t.written.slice(1).map((w) => w[0])).toEqual([CMD_SYNC_NEXT_MSG, CMD_SYNC_NEXT_MSG]);
  });

  test('draining is deferred while contacts are syncing and flushed at the end', async () => {
    const t = new FakeGattTransport();
    await t.openNus();
    t.feedNus(Uint8Array.of(PACKET_SELF_INFO));
    t.feedNus(Uint8Array.of(PUSH_MSG_WAITING));
    await flush();
    expect(t.hasSyncedContacts()).toBe(false);
    expect(t.written.slice(1).map((w) => w[0])).toEqual([CMD_GET_CONTACTS]);

    t.feedNus(Uint8Array.of(PACKET_CONTACT_END, 0, 0, 0, 0));
    await flush();
    expect(t.hasSyncedContacts()).toBe(true);
    expect(t.written.slice(1).map((w) => w[0])).toEqual([CMD_GET_CONTACTS, CMD_SYNC_NEXT_MSG]);
  });

  test('modem contacts are requested as full records and arrive with their whole key', async () => {
    const t = await modemWithTunnel();
    expect([...t.written[1]!]).toEqual([MODEM_CMD_LIST_CONTACTS, MODEM_CONTACTS_FULL]);

    const key = Array.from({ length: 32 }, (_, i) => i + 1);
    t.feedModem(tunnelled(nusContactPacket(key, 'Repeater')));
    expect(t.hasSyncedContacts()).toBe(false);
    t.feedModem(Uint8Array.of(MODEM_EVT_CONTACTS, 1, 0));

    expect(t.hasSyncedContacts()).toBe(true);
    expect(t.getContacts()[0]!.name).toBe('Repeater');
    expect(t.getContacts()[0]!.publicKey).toHaveLength(64);
  });

  test('companion frames travel wrapped through a modem that offers it', async () => {
    const t = await modemWithTunnel();
    const frames: number[][] = [];
    t.onFrame((frame) => frames.push([...frame]));

    await t.sendFrame(Uint8Array.of(0x1b, 9, 9));
    await t.sendSelfAdvert(true);
    t.feedModem(tunnelled([0x87, 0, 1]));

    expect(t.written.slice(2).map((w) => [...w])).toEqual([
      [MODEM_CMD_COMPANION, 0x1b, 9, 9],
      [MODEM_CMD_COMPANION, CMD_SEND_SELF_ADVERT, 1],
    ]);
    expect(frames).toEqual([[0x87, 0, 1]]);
  });

  test('a modem with older firmware asks for an update and sends no advert', async () => {
    const t = new FakeGattTransport();
    await t.openModem();
    t.feedModem(modemSelfInfo());

    const repeater = new RepeaterClient(t, 'ab'.repeat(32));
    await expect(repeater.status()).rejects.toMatchObject({ failure: 'firmware' });
    await expect(repeater.login('secret')).rejects.toMatchObject({ failure: 'firmware' });
    await t.sendSelfAdvert(true);
    expect(t.written).toHaveLength(2);
  });

  test('a frame too long for the modem is refused', async () => {
    const t = await modemWithTunnel();
    await expect(t.sendFrame(new Uint8Array(176))).rejects.toThrow('too long');
  });

  test('a repeater CLI command gets its reply through the modem', async () => {
    const t = await modemWithTunnel();
    const key = 'ab'.repeat(32);
    const reply = new RepeaterClient(t, key).run('ver');
    await flush();
    const header = [PACKET_CONTACT_MSG_V2, ...Array(6).fill(0xab), 0xff, 1, 0, 0, 0, 0];
    t.feedModem(tunnelled([...header, ...utf8Encode('1.19.0')]));

    expect(await reply).toBe('1.19.0');
  });

  test('legacy v2 direct messages become lines', async () => {
    const t = new FakeGattTransport();
    await t.openNus();
    const lines: string[] = [];
    t.onLine((l) => lines.push(l));
    const incoming = new Uint8Array(13 + 2);
    incoming[0] = PACKET_CONTACT_MSG_V2;
    incoming.set(utf8Encode('hi'), 13);
    t.feedNus(incoming);
    expect(lines).toEqual(['hi']);
  });
});

test('room login, signed posts and writes are isolated from the selected BBS', async () => {
  const link = new FakeGattTransport();
  await link.openNus();
  const pk = [1, 2, 3, 4, 5, 6];
  const key = '010203040506';
  const contact = nusContactPacket(pk, 'Club');
  contact[33] = 3;
  link.feedNus(contact);
  link.setTargetContact('eeeeeeeeeeee');
  const login = link.enterRoom(key, 'abc');
  await flush();
  link.feedNus(Uint8Array.of(PACKET_DEVICE_TIME, 0, 0, 0, 0));
  await flush();
  expect(link.written.at(-1)?.[0]).toBe(0x1a);
  link.feedNus(Uint8Array.of(6, 0, 1, 0, 0, 0, 0, 0, 0, 0));
  await flush();
  link.feedNus(Uint8Array.of(0x85, 0, ...pk, 0, 0, 0, 0, 2, 2));
  expect(await login).toBe(true);
  const post = [0xff, 2, 1, 0, 0, 0, 0xaa, 0xbb, 0xcc, 0xdd, ...utf8Encode('hola')];
  link.feedNus(Uint8Array.of(7, 9, 9, 9, 9, 9, 9, ...post));
  link.feedNus(Uint8Array.of(0x10, 0, 0, 0, ...pk, ...post));
  expect(link.roomMessages(key)).toEqual([{ author: 'aabbccdd', text: 'hola' }]);
  await link.postRoom(key, 'reply');
  expect([...link.written.at(-1)!.slice(7, 13)]).toEqual(pk);
  expect(link.getTargetContact()).toBe('eeeeeeeeeeee');
  await link.disconnect();
  expect(link.roomMessages(key)).toBeUndefined();
  await expect(link.postRoom(key, 'later')).rejects.toThrow();
});

test('live NUS adverts only show a room or BBS after the Companion confirms the key', async () => {
  const link = new FakeGattTransport();
  await link.openNus();
  link.feedNus(Uint8Array.of(PACKET_CONTACT_END));
  const contact = nusContactPacket([1, 2, 3, 4, 5, 6], 'Test ZBBS');
  contact[33] = 1;
  contact[0] = 0x8a;
  link.feedNus(contact);
  await flush();
  expect([...link.written.at(-1)!]).toEqual([0x1e, ...contact.slice(1, 33)]);
  expect(link.getContacts()).toEqual([]);
  contact[0] = PACKET_CONTACT;
  link.feedNus(contact);
  expect(link.getContacts()[0]?.name).toBe('Test ZBBS');
  const room = nusContactPacket([6, 5, 4, 3, 2, 1], 'Club');
  room[33] = 3;
  room[0] = 0x8a;
  link.feedNus(room);
  await flush();
  expect([...link.written.at(-1)!]).toEqual([0x1e, ...room.slice(1, 33)]);
  expect(link.getContacts()).toHaveLength(1);
});
