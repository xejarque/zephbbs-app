import { expect, test } from 'bun:test';
import { RadioPanel } from './radio-panel.ts';
import { bytesToHex, utf8Encode } from './protocol.ts';

const key = new Uint8Array(32).fill(10);
const prefix = key.slice(0, 6);
const room = '3' + bytesToHex(key);
const repeater = '2' + bytesToHex(key);
function fixture(admin = true, writable = true) {
  const commands: Uint8Array[] = [];
  const frames: string[] = [];
  const add = (...bytes: number[]) => frames.push(bytesToHex(Uint8Array.from(bytes)));
  const panel = new RadioPanel(async request => {
    expect(request.connectionId).toBe(5);
    if (request.list) return { nodes: [room, repeater, 'bad'] };
    if (!request.frame) return { frames: frames.splice(0) };
    const f = Uint8Array.from(request.frame as number[]);
    commands.push(f);
    if (f[0] === 26) add(0x85, Number(admin), ...prefix, 0, 0, 0, 0, writable ? 2 : 1);
    if (f[0] === 50) {
      add(6, 0, 42, 0, 0, 0, 0, 0, 0, 0);
      add(0x8c, 0, 42, 0, 0, 0, 1, 0, 1, 0, ...prefix, 3, 0, 0, 0, 16);
    }
    if (f[0] === 2 && f[1] === 1) add(7, ...prefix, 0, 1, 0, 0, 0, 0,
      ...utf8Encode('Meshtastic neighbors (1) 1/1\nMT (7, 3s)'));
    return {};
  }, 5);
  return { panel, commands, add };
}

test('Room login, signed messages, destination and UTF-8 limits are independent of the selected BBS', async () => {
  const { panel, commands, add } = fixture();
  expect(await panel.list()).toEqual([room, repeater]);
  expect(await panel.run(room, 'join', '', new Map())).toContain('escritura');
  add(7, 1, 2, 3, 4, 5, 6, 0, 2, 0, 0, 0, 0, 1, 2, 3, 4, ...utf8Encode('otra'));
  add(16, 0, 0, 0, ...prefix, 0, 2, 0, 0, 0, 0, 1, 2, 3, 4, ...utf8Encode('hola'));
  const messages = await panel.run(room, 'read', '', new Map());
  expect(messages).toContain('01020304 · hola');
  expect(messages).not.toContain('otra');
  await expect(panel.run(room, 'send', 'é'.repeat(71), new Map())).rejects.toThrow('140');
  await panel.run(room, 'send', 'sí', new Map());
  expect(commands.at(-1)?.slice(7, 13)).toEqual(prefix);
  expect(commands.at(-1)?.slice(13)).toEqual(utf8Encode('sí'));
});

test('Guest cannot send in a read-only room or read administrator neighbours', async () => {
  const { panel, commands } = fixture(false, false);
  await panel.list();
  await panel.run(room, 'join', '', new Map());
  await expect(panel.run(room, 'send', 'hola', new Map())).rejects.toThrow('solo lectura');
  await expect(panel.run(repeater, 'mt', '', new Map())).rejects.toThrow('administrador');
  expect(commands.every(c => c[0] === 26)).toBe(true);
});

test('MeshCore and Meshtastic use separate requests and results', async () => {
  const { panel, commands } = fixture();
  await panel.list();
  const names = new Map([[bytesToHex(prefix), 'MC']]);
  expect(await panel.run(repeater, 'mc', '', names)).toContain('MC · 4 dB · 3 s');
  expect(await panel.run(repeater, 'mt', 'pass', names)).toBe('Meshtastic\nMT (7, 3s)');
  expect(commands.at(-1)?.slice(13)).toEqual(utf8Encode('mt.neighbors 1'));
});
