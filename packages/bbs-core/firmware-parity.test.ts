import { describe, expect, test } from 'bun:test';
import {
  ansiArtLines, BbsClient, BbsRooms, explainBbsError, formatUptime, MockTransport, NativeBleTransport, refusalCode, stationMeters,
} from './index.ts';
import { applyTriviaReply, newTriviaSession, triviaView } from './doors-view.ts';

const refusing = (code: string) => ({ request: async (cmd: string) => { throw new Error(cmd + ' failed: ' + code); } }) as never;

describe('refusals', () => {
  test('a code becomes words, an unknown one the fallback, and other messages stay', () => {
    expect(refusalCode(new Error('POST failed: RATE_LIMIT'))).toBe('RATE_LIMIT');
    expect(refusalCode(new Error('sin enlace'))).toBe('');
    expect(explainBbsError(new Error('POST failed: RATE_LIMIT'), 'x')).toContain('demasiado rápido');
    expect(explainBbsError(new Error('POST failed: SOMETHING_NEW'), 'No se pudo publicar.')).toBe('No se pudo publicar.');
    expect(explainBbsError(new Error('El Companion no está conectado.'), 'x')).toBe('El Companion no está conectado.');
    expect(explainBbsError(undefined, 'x')).toBe('x');
  });
});

describe('rooms', () => {
  test('lists the rooms, reads newest first and posts', async () => {
    const rooms = new BbsRooms(new BbsClient(new MockTransport()));
    expect((await rooms.list()).map((r) => [r.local, r.name, r.hops])).toEqual([[true, 'Sala del collado', 0], [false, 'Sala Montseny', 2]]);
    expect(await rooms.info()).toMatchObject({ on: true, access: 'open', canRead: true, canPost: true, name: 'Sala del collado' });
    expect((await rooms.read()).messages[0]).toMatchObject({ author: 'SysOp' });
    await rooms.post('hola: con dos puntos');
    expect((await rooms.read()).messages[0]!.text).toBe('hola: con dos puntos');
  });

  test('a name with colons and a node without a room are understood', async () => {
    const reply = (payload: string) => new BbsRooms({ request: async () => ({ ok: true, page: 1, totalPages: 1, payload }) } as never);
    expect(await reply('Rabcdef012345:Sala: norte:7200:3').list()).toEqual(
      [{ local: false, pkHex: 'abcdef012345', name: 'Sala: norte', ageSecs: 7200, hops: 3 }]);
    expect((await reply('on=0').info()).on).toBe(false);
  });

  test('a password the frame cannot carry is not sent, and a refusal keeps its code', async () => {
    await expect(new BbsRooms(refusing('BAD_PASS')).signIn('a:b')).rejects.toThrow('1 a 19');
    await expect(new BbsRooms(refusing('BAD_PASS')).signIn('clave')).rejects.toThrow('ROOM_AUTH failed: BAD_PASS');
  });
});

test('trivia follows the firmware replies in Spanish and English', () => {
  const s = newTriviaSession();
  applyTriviaReply(s, '', '¿Qué es QTH? a)Lugar b)Hora c)Red (/trivia a|b|c)');
  expect(triviaView(s)).toMatchObject({ status: 'playing', question: '¿Qué es QTH?', options: [{ label: 'Lugar' }, { label: 'Hora' }, { label: 'Red' }] });
  applyTriviaReply(s, 'a', 'Correcto! +5pts! (racha:3)');
  expect(triviaView(s).message).toBe('¡Correcto! +5 puntos · racha de 3');
  applyTriviaReply(s, '', 'What is QRZ? a)Who b)When c)Where (/trivia a|b|c)');
  applyTriviaReply(s, 'c', 'Wrong (a)');
  expect(triviaView(s).options.map((o) => o.state)).toEqual(['hit', 'free', 'miss']);
});

test('station meters leave out a missing battery and flag a weak signal', () => {
  const node = { name: 'N', batteryMv: 0, uptimeSecs: 1840, neighbors: 5, snrDb: '-18.5', rssiDbm: -126, hops: 0 };
  const meters = stationMeters(node as never);
  expect(meters.map((m) => m.id)).toEqual(['snr', 'rssi', 'neighbours', 'hops', 'uptime']);
  expect(meters[0]).toMatchObject({ low: true });
  expect(meters.every((m) => m.bar === '' || [...m.bar].length === 8)).toBe(true);
  expect([formatUptime(1840), formatUptime(7260), formatUptime(200000)]).toEqual(['30 min', '2 h 1 min', '2 d 7 h']);
});

test('ANSI art keeps its colours across lines and drops other sequences', () => {
  expect(ansiArtLines('\x1b[1;31mA\x1b[0mB\r\n\x1b[2J\x1b[44mC\nD')).toEqual([
    [{ text: 'A', fg: '#ff5555', bg: '#000000' }, { text: 'B', fg: '#aaaaaa', bg: '#000000' }],
    [{ text: 'C', fg: '#aaaaaa', bg: '#0000aa' }],
    [{ text: 'D', fg: '#aaaaaa', bg: '#0000aa' }],
  ]);
});

test('a reply of several frames reaches the client whole', async () => {
  const transport = new NativeBleTransport();
  transport.singleReplyOnly = false;
  const got: string[] = [];
  transport.onLine((line) => got.push(line));
  transport.setInvoker(async () => ({ ok: true, line: '@B1:PART:7:1/2:a', lines: ['@B1:PART:7:1/2:a', '@B1:PART:7:2/2:b'] }));
  transport.setConnected(true);
  await transport.sendLine('@B1:POST_READ:7:1:1:full');
  expect(got).toEqual(['@B1:PART:7:1/2:a', '@B1:PART:7:2/2:b']);
});
