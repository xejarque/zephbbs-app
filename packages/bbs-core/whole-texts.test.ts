/**
 * What a user stores is what they read back. The mock cuts as the firmware does (`BbsEngine.cpp`), so a
 * request that forgets to ask for whole texts fails here.
 */
import { describe, expect, test } from 'bun:test';
import { BbsClient } from './client.ts';
import { BbsCommunity } from './community.ts';
import { BbsTextTooLongError, BIO_MAX, mailTextMax, postTextMax, ROOM_TEXT_MAX, WALL_TEXT_MAX, wholeArgs } from './protocol.ts';
import { BbsRooms } from './rooms.ts';
import { MockTransport } from './transport.ts';

const utf8 = new TextEncoder();
const bytes = (text: string): number => utf8.encode(text).length;

/** A text of exactly `size` bytes, with two-byte letters and an end that tells if it was cut. */
function textOf(size: number, fill = 'ñ'): string {
  const room = size - 3;
  const letters = Math.floor(room / bytes(fill));
  return `${fill.repeat(letters)}${'.'.repeat(room - letters * bytes(fill))}FIN`;
}

/** A mock whose private content the test fills, and whose sent and received lines it can read. */
function node(content: Record<string, unknown> = {}) {
  const transport = new MockTransport();
  Object.assign(transport, content);
  const sent: string[] = [];
  const received: string[] = [];
  const send = transport.sendLine.bind(transport);
  transport.sendLine = async (line) => {
    sent.push(line);
    await send(line);
  };
  transport.onLine((line) => received.push(line));
  const client = new BbsClient(transport);
  return { transport, client, sent, received, community: new BbsCommunity(client), rooms: new BbsRooms(client) };
}

describe('every stored text comes back whole', () => {
  test('a wall message of the longest size', async () => {
    const { community } = node();
    const text = textOf(WALL_TEXT_MAX);
    await community.postWall(text);
    await community.postWall(text);
    expect((await community.listWall()).entries.slice(0, 2).map((e) => e.text)).toEqual([text, text]);
  });

  test('a room post of the longest size the client sends', async () => {
    const { rooms } = node();
    const text = textOf(ROOM_TEXT_MAX);
    await rooms.post(text);
    await rooms.post(text);
    expect((await rooms.read()).messages.slice(0, 2).map((m) => m.text)).toEqual([text, text]);
  });

  test('a poll keeps its question and its four options', async () => {
    const question = textOf(64);
    const labels = ['a', 'b', 'c', 'd'].map((fill) => textOf(24, fill));
    const { community } = node({
      poll: { id: 1, question, options: labels.map((label) => ({ label, votes: 32 })), voted: false },
    });
    const poll = (await community.latestPoll())!;
    expect(poll.question).toBe(question);
    expect(poll.options.map((o) => o.label)).toEqual(labels);
  });

  test('every bulletin is listed, and read whole', async () => {
    const bulletins = Array.from({ length: 8 }, (_, i) => ({
      id: i + 1, key: `key-number-${i}`, title: textOf(24, 't'), body: textOf(256),
    }));
    const { client } = node({ bulletins });
    expect((await client.listBulletins()).map((b) => b.title)).toEqual(bulletins.map((b) => b.title));
    expect((await client.readBulletin(8)).body).toBe(bulletins[7]!.body);
  });

  test('every match of the caller is listed', async () => {
    const { client } = node();
    for (let i = 0; i < 4; i++) {
      await client.newGame('c', 'un-rival-muy-lar');
      await client.newGame('k', 'un-rival-muy-lar');
    }
    expect(await client.listGames()).toHaveLength(8);
  });

  test('the message of the day', async () => {
    const motd = textOf(95);
    const { client } = node({ motd });
    expect((await client.hello()).motd).toBe(motd);
  });

  test('news titles', async () => {
    const news = [textOf(63, 'n'), textOf(63, 'm')];
    const { client } = node({ news });
    expect((await client.feeds()).news.headlines.map((h) => h.title)).toEqual(news);
  });

  test('board posts and mail of the longest size', async () => {
    const mail = textOf(154);
    const { client } = node({ mail: [{ id: 1, unread: true, from: 'SysOp', text: mail }] });
    const post = textOf(postTextMax(1));
    await client.postBoard(1, post);
    const entries = (await client.readBoardPage(1)).entries;
    expect(entries[entries.length - 1]!.text).toBe(post);
    expect((await client.readMail(1)).body).toBe(mail);
  });

  test('no line of a reply is longer than the firmware sends', async () => {
    const { community, received } = node();
    await community.postWall(textOf(WALL_TEXT_MAX));
    await community.postWall(textOf(WALL_TEXT_MAX));
    await community.listWall();
    expect(received.some((line) => line.startsWith('@B1:PART:'))).toBe(true);
    for (const line of received) expect(bytes(line)).toBeLessThanOrEqual(160);
  });
});

describe('a text the node would store cut is not sent', () => {
  test.each([
    ['wall', WALL_TEXT_MAX, (n: ReturnType<typeof node>, text: string) => n.community.postWall(text)],
    ['bio', BIO_MAX, (n: ReturnType<typeof node>, text: string) => n.community.updateProfile('bio', text)],
  ] as const)('%s', async (_name, max, write) => {
    const bbs = node();
    await write(bbs, textOf(max));
    const before = bbs.sent.length;
    await expect(write(bbs, textOf(max + 1))).rejects.toThrow(BbsTextTooLongError);
    expect(bbs.sent).toHaveLength(before);
  });
});

describe('asking for whole texts', () => {
  test.each([
    ['HELLO', undefined, 'full'],
    ['LIST', 'wall:2', 'wall:2:full'],
    ['LIST', 'polls:1', 'polls:1:full'],
    ['LIST', 'bulletins:1', 'bulletins:1:full'],
    ['LIST', 'games:1', 'games:1:full'],
    ['LIST', 'mail:1', 'mail:1:full'],
    ['LIST', 'boards:1', 'boards:1:full'],
    ['LIST', 'users:1', 'users:1:full'],
    ['LIST', 'rooms:1', 'rooms:1:full'],
    ['LIST', 'hof:chess', 'hof:chess'],
    ['ROOM_READ', '1', '1:full'],
    ['ROOM_READ', 's=1000', 's=1000:full'],
    ['FEEDS', 'news', 'news:1:full'],
    ['FEEDS', 'news:2', 'news:2:full'],
    ['FEEDS', 'weather', 'weather'],
    ['READ', 'board:1:1', 'board:1:1'],
    ['ROOM_INFO', undefined, undefined],
    ['WALL_POST', 'news', 'news'],
  ] as const)('%s %s', (cmd, args, expected) => {
    expect(wholeArgs(cmd, args)).toBe(expected);
  });

  test('a link that hands over one reply per request asks for none', async () => {
    const bbs = node({ singleReplyOnly: true });
    await bbs.community.postWall(textOf(WALL_TEXT_MAX));
    const entry = (await bbs.community.listWall()).entries[0]!;
    await bbs.client.hello();
    expect(bbs.sent.some((line) => line.endsWith(':full'))).toBe(false);
    expect(bytes(entry.text)).toBeLessThanOrEqual(35);
    expect(bbs.client.pages).toBeUndefined();
  });
});

/** Every page of a list, from the first to the last. */
async function walk<T>(read: (page: number) => Promise<{ page: number; totalPages: number; entries: T[] }>) {
  const pages: T[][] = [];
  for (let page = 1, last = 1; page <= last; page++) {
    const result = await read(page);
    pages.push(result.entries);
    last = result.totalPages;
  }
  return pages;
}

/** Messages of very different lengths, told apart by their number. */
const messages = Array.from({ length: 20 }, (_, i) => `#${i} ${textOf([12, 20, 35, 50, 80, 130][i % 6]!)}`);

describe('long lists', () => {
  const stored = messages.map((text, i) => ({ id: 20 - i, author: 'alice', text }));

  test('the wall gives every message once and whole, in at most four messages a page', async () => {
    const { community, received } = node({ wall: stored });
    const pages = await walk((page) => community.listWall(page));
    expect(pages.flat().map((e) => e.text)).toEqual(messages);
    expect(pages.length).toBeLessThan(messages.length / 2);
    expect(Math.max(...received.map((line) => Number(/^@B1:PART:\d+:\d+\/(\d+):/.exec(line)?.[1] ?? 1)))).toBe(4);
  });

  test('a board, the mail list and the room do too', async () => {
    const posts = messages.map((text, i) => ({ seq: i + 1, pinned: false, author: 'alice', text }));
    const mail = messages.map((text, i) => ({ id: i + 1, unread: false, from: 'bob', text }));
    const room = messages.map((text, i) => ({ ts: 1000 + i, author: 'alice', text }));
    const { client, rooms } = node({ boards: [{ id: 1, name: 'general', posts }], mail, room });
    expect((await walk((page) => client.readBoardPage(1, page))).flat().map((e) => e.text)).toEqual(messages);
    expect((await walk((page) => client.listMailPage(page))).flat().map((e) => e.id)).toEqual(mail.map((m) => m.id));
    const read = await walk(async (page) => {
      const res = await rooms.read(page);
      return { page: res.page, totalPages: res.totalPages, entries: res.messages };
    });
    expect(read.flat().map((m) => m.text)).toEqual([...messages].reverse());
  });

  test('one request brings at least five short messages', async () => {
    const { community } = node({ wall: stored.map((e) => ({ ...e, text: 'short message' })) });
    expect((await community.listWall()).entries.length).toBeGreaterThanOrEqual(5);
  });
});

describe('the longest text of each kind', () => {
  test('fills the radio message its command takes', () => {
    expect(WALL_TEXT_MAX).toBe(136);
    expect(ROOM_TEXT_MAX).toBe(136);
    expect(postTextMax(1)).toBe(139);
    for (let length = 1; length <= 16; length++) expect(mailTextMax('x'.repeat(length))).toBe(135 - length);
  });
});
