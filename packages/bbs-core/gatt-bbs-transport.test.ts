import { describe, expect, test } from 'bun:test';
import { GattBbsTransport } from './gatt-bbs-transport.ts';
import { RepeaterClient } from './repeater.ts';
import {
  CMD_APP_START,
  CMD_GET_CONTACTS,
  CMD_SEND_TXT_MSG,
  CMD_SYNC_NEXT_MSG,
  PACKET_CHANNEL_MSG_V3,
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

  test('NUS session learns contacts, selects the first as target and notifies', async () => {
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
    expect(t.getTargetContact()).toBe('010203040506');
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
