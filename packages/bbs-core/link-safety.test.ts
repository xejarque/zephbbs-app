import { afterEach, describe, expect, jest, test, setSystemTime } from 'bun:test';
import { PACKET_DEVICE_TIME } from './companion-channels.ts';
import { BbsClient } from './client.ts';
import { GattBbsTransport } from './gatt-bbs-transport.ts';
import {
  CMD_GET_CONTACTS, CMD_SEND_TXT_MSG, CMD_SYNC_NEXT_MSG, PACKET_CONTACT_MSG_V2, MODEM_CMD_SEND_DM, MODEM_EVT_CONTACTS, MODEM_EVT_RX_DM, MODEM_EVT_SEND_ACK,
  PACKET_SELF_INFO, PUSH_MSG_WAITING, PUSH_NEW_ADVERT, ROOM_TEXT_MAX, encodeModemSendDm, hexToBytes, mailTextMax,
  parseKv, postTextMax, utf8Decode, utf8Encode,
} from './protocol.ts';
import { FRAME, RepeaterClient, type FrameLink } from './repeater.ts';
import { BbsRooms } from './rooms.ts';
import { BbsLinkClosedError, BbsSendRefusedError } from './transport.ts';

const ALICE = 'a1a1a1a1a1a1';
const BBS = 'bbbbbbbbbbbb';
const KEY = 'cc'.repeat(32);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const outcome = (work: Promise<unknown>) => work.then(() => 'ok', (error: unknown) => error);

class Link extends GattBbsTransport {
  written: Uint8Array[] = [];
  connects = 0;
  failWrites = false;

  constructor(private readonly nus = false) {
    super();
  }

  private readonly write = async (bytes: Uint8Array): Promise<void> => {
    if (this.failWrites) throw new Error('write failed');
    this.written.push(bytes);
  };

  async connect(): Promise<void> {
    this.connects++;
    this.resetSession();
    if (this.nus) return this.startNusSession(this.write);
    await this.startModemSession(this.write);
    this.feed([MODEM_EVT_CONTACTS, 1, 1, ...hexToBytes(ALICE), 1, 5, ...utf8Encode('Alice')]);
  }
  async disconnect(): Promise<void> {
    this.clearLink();
  }
  drop(): void {
    this.clearLink();
  }
  feed(bytes: ArrayLike<number>): void {
    if (this.nus) this.handleNusPacket(Uint8Array.from(bytes));
    else this.handleModemPacket(Uint8Array.from(bytes));
  }
  reply(line: string): void {
    const text = utf8Encode(line);
    this.feed([MODEM_EVT_RX_DM, ...hexToBytes(BBS), 0, 0, 0, 0, 0, text.length, ...text]);
  }
  /** Lines sent as direct messages, with who they were for. */
  sent(): { to: string; line: string }[] {
    return this.written.filter((frame) => frame[0] === MODEM_CMD_SEND_DM).map((frame) => ({
      to: Buffer.from(frame.subarray(1, 7)).toString('hex'), line: utf8Decode(frame.subarray(8)),
    }));
  }
}

async function dialled(options: { timeoutMs?: number } = {}) {
  const link = new Link();
  link.setTargetContact(BBS);
  const client = new BbsClient(link, { serialize: true, ...options });
  await client.connect();
  return { link, client };
}

describe('losing the link', () => {
  test('a new command reconnects to the chosen BBS and never to another contact', async () => {
    const { link, client } = await dialled();
    link.drop();
    const post = client.postBoard(1, 'hola');
    await flush();
    expect(link.connects).toBe(2);
    expect(link.sent().map(({ to }) => to)).toEqual([BBS]);
    link.reply('@B1:OK:1:1/1:seq=7');
    expect(await post).toBe(7);

    link.setTargetContact('');
    link.drop();
    await expect(client.hello()).rejects.toThrow('target');
    expect(link.getTargetContact()).toBe('');
  });

  for (const how of ['a drop', 'disconnect()', 'setTransport()']) {
    test(`${how} ends what was in flight or queued, without opening the link again`, async () => {
      const { link, client } = await dialled();
      const results = [client.deleteMail(1), client.deleteMail(2)].map(outcome);
      await flush();
      if (how === 'a drop') link.drop();
      else if (how === 'disconnect()') await client.disconnect();
      else client.setTransport(new Link());
      for (const result of await Promise.all(results)) expect(result).toBeInstanceOf(BbsLinkClosedError);
      expect(link.connects).toBe(1);
      expect(link.sent()).toHaveLength(1);
    });
  }

  test('the private session ends with it', async () => {
    const { link, client } = await dialled();
    const pass = client.pass('radio-73');
    await flush();
    link.reply('@B1:OK:1:1/1:authed=1');
    await pass;
    expect(client.authenticated).toBe(true);
    link.drop();
    await client.connect();
    expect(link.status).toBe('connected');
    expect(client.authenticated).toBe(false);
  });

  test('a SysOp check does not outlive it', async () => {
    const { link, client } = await dialled();
    const check = outcome(client.isSysOp());
    await flush();
    link.drop();
    expect(await check).toBeInstanceOf(Error);
  });
});

test('clients sharing a link never reuse a sequence, so a late reply answers nobody else', async () => {
  const { link, client: probe } = await dialled();
  const hello = outcome(probe.hello());
  await flush();
  probe.setTransport(link);
  await hello;
  const client = new BbsClient(link, { serialize: true });
  const boards = client.listBoards();
  await flush();
  link.reply('@B1:OK:1:1/1:v=1;n=me;m=hi');
  link.reply('@B1:OK:2:1/1:1:general:3');
  expect(await boards).toEqual([{ id: 1, name: 'general', postCount: 3 }]);
});

describe('what fits in a message', () => {
  test('limits leave room for the header and the modem sequence', () => {
    expect([postTextMax(1), postTextMax(255)]).toEqual([128, 128]);
    expect([mailTextMax('sysop'), mailTextMax('EA3ZEP-1'), mailTextMax('x'.repeat(16))]).toEqual([128, 127, 119]);
    expect(mailTextMax('ñ'.repeat(5))).toBe(125);
    expect(ROOM_TEXT_MAX).toBe(136);
  });

  test('a longer text is refused before sending, counted in bytes', async () => {
    const { link, client } = await dialled();
    await expect(client.postBoard(1, 'ñ'.repeat(65))).rejects.toThrow('130 bytes');
    await expect(client.sendMail('x'.repeat(16), 'a'.repeat(120))).rejects.toThrow('119');
    await expect(new BbsRooms(client).post('a'.repeat(137))).rejects.toThrow('136');
    await expect(client.sendCommand('WALL_POST', 'a'.repeat(137))).rejects.toThrow('160');
    await expect(link.sendLine('ñ'.repeat(81))).rejects.toThrow('160');
    expect(() => encodeModemSendDm(BBS, 'ñ'.repeat(85))).toThrow('bytes');
    expect(link.sent()).toEqual([]);
  });

  test('a message the modem refuses fails at once, and only that one', async () => {
    const { link } = await dialled();
    const client = new BbsClient(link);
    await client.connect();
    const [first, second] = [client.deleteMail(1), outcome(client.deleteMail(2))];
    await flush();
    link.feed([MODEM_EVT_SEND_ACK, 0]);
    link.feed([MODEM_EVT_SEND_ACK, 2]);
    expect(await second).toBeInstanceOf(BbsSendRefusedError);
    link.reply('@B1:OK:1:1/1:deleted');
    await first;
  });

  test('a lost notice does not blame the next message', async () => {
    const { link } = await dialled();
    const client = new BbsClient(link);
    await client.connect();
    const first = client.deleteMail(1);
    await flush();
    link.reply('@B1:OK:1:1/1:deleted');
    await first;
    const second = outcome(client.deleteMail(2));
    await flush();
    link.feed([MODEM_EVT_SEND_ACK, 1]);
    expect(await second).toBeInstanceOf(BbsSendRefusedError);
  });

  test('a line whose notice and answer were both lost does not take a later refusal', async () => {
    const { link } = await dialled();
    const refused: string[] = [];
    link.onSendRefused((line) => refused.push(line));
    const start = Date.now();
    try {
      setSystemTime(new Date(start));
      await link.sendLine('@B1:PING:1');
      setSystemTime(new Date(start + 20_000));
      await link.sendLine('@B1:PING:2');
      link.feed([MODEM_EVT_SEND_ACK, 1]);
      expect(refused).toEqual(['@B1:PING:2']);
    } finally {
      setSystemTime();
    }
  });
});

describe('repeater requests on the main link', () => {
  const sentFrame = (tag: number) => [FRAME.SENT, 0, tag, 0, 0, 0, 0, 0, 0, 0];

  async function ownerRequest() {
    const link = new Link(true);
    await link.connect();
    const owner = new RepeaterClient(link, KEY).ownerInfo();
    await flush();
    return { link, owner };
  }
  const answer = [FRAME.BINARY, 0, 7, 0, 0, 0, ...utf8Encode('1.0\nHill\n')];

  test('ignore the refusals and tags of other commands', async () => {
    const { link, owner } = await ownerRequest();
    link.feed([FRAME.ERR, 2]); // an earlier command's, still on its way
    link.feed(sentFrame(9));
    link.feed([PACKET_DEVICE_TIME, 0, 0, 0, 0]);
    await flush();
    link.feed(sentFrame(7));
    await flush();
    const advert = new Uint8Array(148).fill(9, 1, 33);
    advert[0] = PUSH_NEW_ADVERT;
    advert[33] = 3;
    link.feed(advert);
    link.feed([FRAME.ERR, 2]);
    link.feed(sentFrame(9));
    link.feed(answer);
    expect(await owner).toMatchObject({ name: 'Hill' });
  });

  test('fail on their own refusal', async () => {
    const { link, owner } = await ownerRequest();
    const result = outcome(owner);
    link.feed([PACKET_DEVICE_TIME, 0, 0, 0, 0]);
    await flush();
    link.feed([FRAME.ERR, 2]);
    expect(await result).toMatchObject({ failure: 'refused' });
  });
});

test('a trace is timed from when it goes out, not from when it was asked for', async () => {
  let listener = (_frame: Uint8Array): void => undefined;
  const link: FrameLink = {
    onFrame: (cb) => {
      listener = cb;
      return () => undefined;
    },
    sendFrame: async (frame) => {
      if (frame[0] === 0x24) listener(Uint8Array.of(FRAME.TRACE, 0, 1, 0, ...frame.subarray(1, 5), 0, 0, 0, 0, 1, 4, 8));
    },
  };
  const repeater = new RepeaterClient(link, KEY, { timeoutMs: 200 });
  const status = outcome(repeater.status());
  const trace = repeater.trace([1]);
  await status;
  expect((await trace).roundTripMs).toBeLessThan(100);
});

describe('contact dump on the main link', () => {
  afterEach(() => jest.useRealTimers());

  test('a request that cannot be written does not hold back messages', async () => {
    const link = new Link(true);
    await link.connect();
    link.failWrites = true;
    link.feed([PACKET_SELF_INFO]);
    await flush();
    link.failWrites = false;
    link.feed([PUSH_MSG_WAITING]);
    await flush();
    expect(link.written.at(-1)).toEqual(Uint8Array.of(CMD_SYNC_NEXT_MSG));
  });

  test('one that never says it ended stops holding them back', async () => {
    jest.useFakeTimers();
    const link = new Link(true);
    await link.connect();
    link.feed([PACKET_SELF_INFO]);
    link.feed([PUSH_MSG_WAITING]);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(link.written.at(-1)).toEqual(Uint8Array.of(CMD_GET_CONTACTS));
    jest.advanceTimersByTime(10_000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(link.written.at(-1)).toEqual(Uint8Array.of(CMD_SYNC_NEXT_MSG));
  });
});

describe('retransmitting over NUS', () => {
  afterEach(() => jest.useRealTimers());

  const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  const pass = async (ms: number) => { jest.advanceTimersByTime(ms); await settle(); };
  const u32 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];

  async function nus(options: { timeoutMs?: number } = {}) {
    jest.useFakeTimers();
    const link = new Link(true);
    link.setTargetContact(BBS);
    const client = new BbsClient(link, { serialize: true, ...options });
    await client.connect();
    const sends = () => link.written.filter((frame) => frame[0] === CMD_SEND_TXT_MSG);
    /** The Companion answers the fence and says what it did with the last line. */
    const sent = async (ack: number, estimate = 6000) => {
      await settle();
      link.feed([PACKET_DEVICE_TIME, 0, 0, 0, 0]);
      link.feed([FRAME.SENT, 0, ...u32(ack), ...u32(estimate)]);
      await settle();
    };
    const delivered = async (ack: number) => { link.feed([0x82, ...u32(ack), ...u32(900)]); await settle(); };
    const reply = async (text: string) => {
      link.feed([PACKET_CONTACT_MSG_V2, ...hexToBytes(BBS), 0, 0, 0, 0, 0, 0, ...utf8Encode(text)]);
      await settle();
    };
    return { link, client, sends, sent, delivered, reply };
  }

  test('the same message goes again with the next attempt, three times at most', async () => {
    const { client, sends, sent, reply } = await nus();
    const post = client.postBoard(1, 'hola');
    await sent(1);
    await pass(5999);
    expect(sends()).toHaveLength(1);
    await pass(1);
    await sent(2);
    await pass(6000);
    await sent(3);
    await pass(30_000);
    const [first, second, third] = sends();
    expect(sends()).toHaveLength(3);
    expect([first![2], second![2], third![2]]).toEqual([0, 1, 2]);
    expect([second!.subarray(3), third!.subarray(3)]).toEqual([first!.subarray(3), first!.subarray(3)]);
    await reply('@B1:OK:1:1/1:seq=7');
    expect(await post).toBe(7);
  });

  test('the wait for the next attempt stays between 4 and 20 seconds', async () => {
    const { client, sends, sent } = await nus();
    void outcome(client.postBoard(1, 'hola'));
    await sent(1, 100);
    await pass(3999);
    expect(sends()).toHaveLength(1);
    await pass(1);
    await sent(2, 90_000);
    await pass(19_999);
    expect(sends()).toHaveLength(2);
    await pass(1);
    expect(sends()).toHaveLength(3);
  });

  test('the acknowledgement of any attempt stops it and gives the reply 30 seconds more', async () => {
    const { client, sends, sent, delivered } = await nus({ timeoutMs: 1000 });
    let failed: unknown;
    void client.postBoard(1, 'hola').catch((error: unknown) => { failed = error; });
    await sent(1);
    await pass(6000);
    await sent(2);
    await delivered(99);
    await delivered(1);
    await pass(29_999);
    expect(sends()).toHaveLength(2);
    expect(failed).toBeUndefined();
    await pass(1);
    expect(failed).toBeInstanceOf(Error);
  });

  test('the client waits past the next attempt, and only then times out', async () => {
    const { client, sends, sent } = await nus({ timeoutMs: 1000 });
    let failed: unknown;
    void client.postBoard(1, 'hola').catch((error: unknown) => { failed = error; });
    for (const ack of [1, 2, 3]) {
      await sent(ack);
      expect(failed).toBeUndefined();
      if (ack < 3) await pass(6000);
    }
    // The last send also has the estimate and its margin before the client gives up.
    await pass(10_999);
    expect(failed).toBeUndefined();
    await pass(1);
    expect(sends()).toHaveLength(3);
    expect(failed).toBeInstanceOf(Error);
  });

  test('an unanswered read is not asked again: the link already sent it three times', async () => {
    const { client, sends, sent } = await nus({ timeoutMs: 1000 });
    const hello = outcome(client.hello());
    for (const ack of [1, 2, 3]) {
      await sent(ack);
      await pass(ack < 3 ? 6000 : 11_000);
    }
    await pass(60_000);
    expect(await hello).toBeInstanceOf(Error);
    expect(sends()).toHaveLength(3);
    expect(new Set(sends().map((frame) => utf8Decode(frame.subarray(13)))).size).toBe(1);
  });

  test('a line confirmed while its retransmission waits for the link is not sent again', async () => {
    const { link, client, sends, sent, delivered } = await nus();
    void outcome(client.postBoard(1, 'hola'));
    await sent(1);
    const channels = outcome(link.listChannels());
    await pass(6000);
    expect(sends()).toHaveLength(1);
    await delivered(1);
    await pass(3000);
    await channels;
    await pass(1000);
    expect(sends()).toHaveLength(1);
  });

  test('a SysOp command waits its turn before its time counts', async () => {
    const { client, sends, sent, reply } = await nus({ timeoutMs: 20_000 });
    void outcome(client.postBoard(1, 'hola'));
    await sent(1);
    const poll = outcome(client.isSysOp());
    await pass(15_000);
    expect(sends().map((frame) => utf8Decode(frame.subarray(13)))).not.toContain('/sys poll');
    await reply('@B1:OK:1:1/1:seq=7');
    await pass(3000);
    expect(utf8Decode(sends().at(-1)!.subarray(13))).toBe('/sys poll');
    await pass(10_000);
    await reply('Invalid poll or option.');
    expect(await poll).toBe('ok');
  });

  test('a reply stops it, also the first part of a long one', async () => {
    const { client, sends, sent, reply } = await nus();
    void outcome(client.postBoard(1, 'hola'));
    await sent(1);
    await reply('@B1:PART:1:1/2:1/1:se');
    await pass(30_000);
    expect(sends()).toHaveLength(1);
  });

  test('another send\'s answer is not taken for the line', async () => {
    const { link, client, sends, sent } = await nus();
    void outcome(client.postBoard(1, 'hola'));
    await settle();
    link.feed([FRAME.SENT, 0, ...u32(9), ...u32(4000)]);
    link.feed([FRAME.ERR, 2]);
    await sent(1, 8000);
    link.feed([0x82, ...u32(9), ...u32(1)]);
    await pass(8000);
    expect(sends()).toHaveLength(2);
  });

  test('a refused line is not sent again', async () => {
    const { link, client, sends } = await nus();
    void outcome(client.postBoard(1, 'hola'));
    await settle();
    link.feed([PACKET_DEVICE_TIME, 0, 0, 0, 0]);
    link.feed([FRAME.ERR, 2]);
    await pass(30_000);
    expect(sends()).toHaveLength(1);
  });

  test.each(['disconnect', 'contact change', 'client that gives up'])('a %s cancels it', async (how) => {
    const { link, client, sends, sent } = await nus();
    const post = outcome(client.postBoard(1, 'hola'));
    await sent(1);
    if (how === 'disconnect') link.drop();
    if (how === 'contact change') link.setTargetContact(ALICE);
    if (how === 'client that gives up') client.setTransport(link);
    await pass(60_000);
    expect(await post).toBeInstanceOf(Error);
    expect(sends()).toHaveLength(1);
  });

  test('a SysOp command is retransmitted too', async () => {
    const { client, sends, sent, reply } = await nus({ timeoutMs: 1000 });
    const poll = client.isSysOp();
    await sent(1);
    await pass(6000);
    expect(sends()).toHaveLength(2);
    await reply('Invalid poll or option.');
    expect(await poll).toBe(true);
    await pass(60_000);
    expect(sends()).toHaveLength(2);
  });

  test('nothing is retransmitted through the BBS modem', async () => {
    jest.useFakeTimers();
    const { link, client } = await dialled();
    void outcome(client.postBoard(1, 'hola'));
    await settle();
    link.feed([MODEM_EVT_SEND_ACK, 0]);
    await pass(60_000);
    expect(link.sent()).toHaveLength(1);
  });
});

test('a welcome text with separators is kept whole and cannot change other fields', () => {
  expect(parseKv('acc=open;n=me;m=Hola; a las 8;acc=private', 'm')).toEqual({ acc: 'open', n: 'me', m: 'Hola; a las 8;acc=private' });
  expect(parseKv('id=1;id=2')).toEqual({ id: '1' });
});

test('a full directory of rooms is read to its last page', async () => {
  const pages: string[] = [];
  const client = { request: async (_cmd: string, args = '') => {
    pages.push(args);
    return { ok: true, status: 'OK' as const, seq: 1, page: pages.length, totalPages: 9, raw: '', payload: `R${'0'.repeat(12)}:r:1:1` };
  } };
  expect(await new BbsRooms(client).list()).toHaveLength(9);
});
