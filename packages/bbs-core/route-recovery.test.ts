import { expect, test } from 'bun:test';
import { BbsClient } from './client.ts';
import { NativeBleTransport } from './native-ble-transport.ts';
import type { BbsTransport } from './transport.ts';

function bridge(reply?: (seq: number) => string, retransmits = false) {
  const link = new NativeBleTransport({ retransmits });
  const client = new BbsClient(link);
  const sent: number[] = [];
  link.setConnected(true);
  link.setInvoker(async ({ seq }) => {
    sent.push(Number(seq));
    const line = reply?.(Number(seq));
    if (line) return { line };
    throw new Error(`El Companion no respondió a tiempo (secuencia ${seq}).`);
  });
  return { link, client, sent };
}

test('one new sequence on an unanswered native read, never on a refusal', async () => {
  let first = true;
  const { client, sent } = bridge(seq => {
    if (first) { first = false; return ''; }
    return `@B1:ERR:${seq}:1/1:AUTH_REQ`;
  });
  expect((await client.sendCommand('LIST', 'boards:1')).payload).toBe('AUTH_REQ');
  expect(sent.length).toBe(2);
  expect(sent[1]).not.toBe(sent[0]);
});

test('a silent peer gets one extra read and no replay of mutations or passwords', async () => {
  for (const cmd of ['HELLO', 'NODE', 'READ', 'ROOM_READ', 'FEEDS', 'POST', 'ROOM_POST', 'POST_DEL', 'PASS', 'MAIL_SEND', 'GAME_MOVE', 'DOOR']) {
    const { client, sent } = bridge();
    await expect(client.sendCommand(cmd)).rejects.toThrow('no respondió');
    expect(sent.length).toBe(['HELLO', 'NODE', 'READ', 'ROOM_READ', 'FEEDS'].includes(cmd) ? 2 : 1);
  }
});

test('a link that retransmits by itself is not asked a second time', async () => {
  for (const cmd of ['HELLO', 'NODE', 'LIST', 'READ']) {
    const { client, sent } = bridge(undefined, true);
    await expect(client.sendCommand(cmd)).rejects.toThrow('no respondió');
    expect(sent.length).toBe(1);
  }
});

test('no retry across a new selection or on a BLE write failure', async () => {
  for (const changed of [true, false]) {
    const { client, link, sent } = bridge(() => {
      if (changed) { link.requestSession = {}; return ''; }
      throw new Error('BLE disconnected');
    });
    await expect(client.sendCommand('READ')).rejects.toThrow();
    expect(sent.length).toBe(1);
  }
});

test('GATT retry ignores late fragments from the expired sequence', async () => {
  let receive = (_line: string) => {};
  const sent: string[] = [];
  const link: BbsTransport = {
    mode: 'ble-nus', status: 'connected', requestSession: {},
    connect: async () => {}, disconnect: async () => {},
    onLine(cb) { receive = cb; return () => {}; },
    async sendLine(line) {
      const seq = line.split(':')[2]!;
      sent.push(seq);
      if (sent.length === 1) receive(`@B1:PART:${seq}:1/2:1/1:old`);
      else {
        receive(`@B1:PART:${sent[0]}:2/2:end`);
        receive(`@B1:OK:${seq}:1/1:fresh`);
      }
    },
  };
  const client = new BbsClient(link, { timeoutMs: 20, serialize: true });
  expect((await client.sendCommand('READ', 'board:1:1')).payload).toBe('fresh');
  expect(sent.length).toBe(2);
});
