import { describe, expect, test } from 'bun:test';
import { BbsClient } from './client.ts';
import { B1Reassembler, parseB1Part } from './multipart.ts';
import type { BbsTransport } from './transport.ts';

/** Answers every request with the frames given, `gapMs` apart. */
function scriptedClient(frames: (seq: string) => string[], { gapMs = 0, timeoutMs = 200 } = {}) {
  const sent: string[] = [];
  let listener: (line: string) => void = () => {};
  const transport = {
    mode: 'mock',
    status: 'connected',
    connect: async () => {},
    disconnect: async () => {},
    onLine: (cb: (line: string) => void) => {
      listener = cb;
      return () => {};
    },
    sendLine: async (line: string) => {
      sent.push(line);
      frames(line.split(':')[2]!).forEach((frame, i) => setTimeout(() => listener(frame), (i + 1) * gapMs));
    },
  } as unknown as BbsTransport;
  return { client: new BbsClient(transport, { timeoutMs }), sent };
}

const LONG = 'a text far longer than what fits in one message';

describe('replies in several parts', () => {
  test('are joined into one, whatever order they arrive in', () => {
    const parts = new B1Reassembler();
    expect(parts.add(parseB1Part('@B1:PART:4:2/2:ob:bye')!)).toBeNull();
    const whole = parts.add(parseB1Part('@B1:PART:4:1/2:1/3:7@b')!);
    expect(whole).toMatchObject({ ok: true, seq: 4, page: 1, totalPages: 3, payload: '7@bob:bye' });
  });

  test('a board page is read whole', async () => {
    const { client, sent } = scriptedClient((seq) => [
      `@B1:PART:${seq}:1/2:1/1:2@ann:${LONG.slice(0, 20)}`,
      `@B1:PART:${seq}:2/2:${LONG.slice(20)}|1@bob:hi`,
    ]);
    const page = await client.readBoardPage(1);
    expect(page.entries.map((p) => p.text)).toEqual([LONG, 'hi']);
    expect(sent[0]).toEndWith(':board:1:1:full');
  });

  test('an older firmware still works with its single reply', async () => {
    const { client } = scriptedClient((seq) => [`@B1:OK:${seq}:1/1:1@bob:hi`]);
    expect((await client.readBoardPage(1)).entries[0]?.text).toBe('hi');
  });

  test('a preview does not ask for whole texts', async () => {
    const { client, sent } = scriptedClient((seq) => [`@B1:OK:${seq}:1/1:1@bob:hi`]);
    await client.readBoardPage(1, 1, undefined, { preview: true });
    expect(sent[0]).toEndWith(':board:1:1');
  });

  test('each part restarts the wait, so a slow answer is not cut off', async () => {
    const { client } = scriptedClient(
      (seq) => [1, 2, 3, 4].map((i) => `@B1:PART:${seq}:${i}/4:${i === 1 ? '1/1:1@bob:' : 'x'}`),
      { gapMs: 60, timeoutMs: 100 },
    );
    expect((await client.readBoardPage(1)).entries[0]?.text).toBe('xxx');
  });

  test('a lost part ends in a timeout', async () => {
    const { client } = scriptedClient((seq) => [`@B1:PART:${seq}:1/2:1/1:1@bob:half`], { timeoutMs: 50 });
    expect(client.readBoardPage(1)).rejects.toThrow('Timeout');
  });
});
