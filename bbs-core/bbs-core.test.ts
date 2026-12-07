import { describe, expect, test } from 'bun:test';
import {
  BbsAuthError,
  BbsClient,
  MODEM_CMD_SEND_DM,
  MODEM_EVT_CONTACTS,
  MODEM_EVT_RX_DM,
  MOCK_PRIVATE_PASSWORD,
  MockTransport,
  NativeBleTransport,
  type BbsTransport,
  base64Decode,
  base64Encode,
  crc16Ccitt,
  crc16Hex,
  decodeModemEvent,
  encodeModemSendDm,
  expandCheckersBoard,
  expandChessFen,
  formatB1Command,
  parseB1Response,
  utf8Decode,
  utf8Encode,
} from './index.ts';

describe('bbs-core protocol', () => {
  test('crc16Ccitt matches standard CCITT-FALSE vector', () => {
    const vec = utf8Encode('123456789');
    expect(crc16Ccitt(vec)).toBe(0x29b1);
    expect(crc16Hex(vec)).toBe('29b1');
  });

  test('pure-JS UTF-8 and Base64 roundtrip across padding boundaries', () => {
    for (const sample of ['', 'A', 'AB', 'ABC', 'ZephCore 868MHz ñ € 📡']) {
      const raw = utf8Encode(sample);
      const b64 = base64Encode(raw);
      const decoded = base64Decode(b64);
      expect(utf8Decode(decoded)).toBe(sample);
    }
    expect(() => base64Decode('abc')).toThrow();
    expect(() => base64Decode('a=bc')).toThrow();
  });

  test('@B1: command formatting and response parsing', () => {
    expect(formatB1Command('hello', 4)).toBe('@B1:HELLO:4');
    expect(formatB1Command('post', 7, '1:Hola mesh')).toBe('@B1:POST:7:1:Hola mesh');

    const ok = parseB1Response('@B1:OK:7:1/1:seq=3');
    expect(ok).toEqual({
      ok: true,
      status: 'OK',
      seq: 7,
      page: 1,
      totalPages: 1,
      payload: 'seq=3',
      raw: '@B1:OK:7:1/1:seq=3',
    });

    const err = parseB1Response('@B1:ERR:9:0/0:BAD_CRC');
    expect(err?.ok).toBe(false);
    expect(err?.payload).toBe('BAD_CRC');
    expect(parseB1Response('plain text')).toBeNull();
  });

  test('binary BLE modem framing encode/decode', () => {
    const frame = encodeModemSendDm('b0b0b0b0b001', '@B1:HELLO:1');
    expect(frame[0]).toBe(MODEM_CMD_SEND_DM);
    expect(frame[1]).toBe(0xb0);
    expect(frame[7]).toBe(11);
    expect(utf8Decode(frame.subarray(8))).toBe('@B1:HELLO:1');

    const rxTxt = utf8Encode('@B1:OK:1:1/1:v=1');
    const rxPkt = new Uint8Array(13 + rxTxt.length);
    rxPkt[0] = MODEM_EVT_RX_DM;
    rxPkt[1] = 0xaa;
    rxPkt[11] = 32; // +8.0 dB (x4)
    rxPkt[12] = rxTxt.length;
    rxPkt.set(rxTxt, 13);
    const decoded = decodeModemEvent(rxPkt);
    expect(decoded.type).toBe('rxDm');
    if (decoded.type === 'rxDm') {
      expect(decoded.snrDb).toBe(8);
      expect(decoded.text).toBe('@B1:OK:1:1/1:v=1');
    }

    const name = utf8Encode('V43-BBS');
    const cPkt = new Uint8Array(3 + 8 + name.length);
    cPkt[0] = MODEM_EVT_CONTACTS;
    cPkt[1] = 1;
    cPkt[2] = 1;
    cPkt[3] = 0x11;
    cPkt[9] = 1;
    cPkt[10] = name.length;
    cPkt.set(name, 11);
    const cEv = decodeModemEvent(cPkt);
    expect(cEv.type).toBe('contacts');
    if (cEv.type === 'contacts') {
      expect(cEv.done).toBe(true);
      expect(cEv.contacts[0]?.name).toBe('V43-BBS');
    }
  });

  test('board helpers expand chess FEN and checkers compact board', () => {
    const chess = expandChessFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
    expect(chess.length).toBe(64);
    expect(chess.find((c) => c.coord === 'e4')?.piece).toBe('P');
    expect(chess.find((c) => c.coord === 'e2')?.piece).toBe('');

    const checkers = expandCheckersBoard('wwwwwwwwwwww........bbbbbbbbbbbb');
    expect(checkers.length).toBe(64);
    expect(checkers.find((c) => c.coord === 'a1')?.piece).toBe('w');
    expect(checkers.find((c) => c.coord === 'b8')?.piece).toBe('b');
  });
});

describe('BbsClient + MockTransport', () => {
  test('hello, node telemetry, boards, bulletins, and posting', async () => {
    const client = new BbsClient(new MockTransport());
    await client.connect();

    const hello = await client.hello();
    expect(hello.nodeName).toBe('V43-Repeater');
    expect(hello.boardsCount).toBe(2);

    const node = await client.nodeInfo();
    expect(node.batteryMv).toBe(4120);
    expect(node.snrDb).toBe('8.5');

    const boards = await client.listBoards();
    expect(boards.length).toBe(2);

    const newSeq = await client.postBoard(1, 'Probando app movil');
    expect(newSeq).toBeGreaterThan(0);

    const posts = await client.readBoard(1);
    expect(posts.some((p) => p.text === 'Probando app movil')).toBe(true);

    const bulletins = await client.listBulletins();
    expect(bulletins.length).toBe(2);
    const rules = await client.readBulletin(1);
    expect(rules.title).toBe('BBS Rules');
  });

  test('mail list, read, send, and delete', async () => {
    const client = new BbsClient(new MockTransport());
    const users = await client.listUsers();
    expect(users).toEqual([
      { handle: 'SysOp', isSysOp: true },
      { handle: 'EA3ZEP', isSysOp: false },
    ]);

    const inbox = await client.listMail();
    expect(inbox.length).toBe(2);
    expect(inbox[0]?.unread).toBe(true);

    const read = await client.readMail(1);
    expect(read.from).toBe('SysOp');

    const sentId = await client.sendMail('EA3ZEP', 'QSL 73!');
    expect(sentId).toBeGreaterThan(0);

    const afterSend = await client.listMail();
    expect(afterSend.some((m) => m.id === sentId)).toBe(true);

    await client.deleteMail(sentId);
    const afterDel = await client.listMail();
    expect(afterDel.some((m) => m.id === sentId)).toBe(false);
  });

  test('chess/checkers games + doors + hall of fame', async () => {
    const client = new BbsClient(new MockTransport());
    const chess = await client.newGame('c', 'bot', 'w');
    expect(chess.id).toBe(1);
    expect(chess.fenOrBoard.startsWith('rnbqkbnr/')).toBe(true);

    const afterMove = await client.gameMove('c', chess.id, 'e2e4');
    expect(afterMove.lastMove).toBe('e2e4');
    const cells = expandChessFen(afterMove.fenOrBoard);
    expect(cells.find((c) => c.coord === 'e4')?.piece).toBe('P');
    expect(cells.find((c) => c.coord === 'e2')?.piece).toBe('');

    const games = await client.listGames();
    expect(games.length).toBe(1);

    const wordle = await client.doorAction('wordle', 'RADIO');
    expect(wordle).toContain('SOLVED');

    const hof = await client.listHof();
    expect(hof.length).toBe(3);

    await client.gameResign('c', chess.id);
    const ended = await client.gameState('c', chess.id);
    expect(ended.status).toBe(2);
  });

  test('feeds snapshot returns weather, solar, and RSS news', async () => {
    const client = new BbsClient(new MockTransport());
    const feeds = await client.feeds();
    expect(feeds.weather.valid).toBe(true);
    expect(feeds.weather.location).toBe('V43-Hill');
    expect(feeds.solar.sfi).toBe(168);
    expect(feeds.news.headlines.length).toBe(2);
  });

  test('media chunked download verifies CRC-16, upload succeeds, bad CRC fails, delete removes', async () => {
    const client = new BbsClient(new MockTransport());
    const banner = await client.mediaDownload(1);
    expect(banner.crcOk).toBe(true);
    expect(utf8Decode(banner.bytes)).toContain('ZEPHCORE BBS');

    const payload = utf8Encode('Linea 1 del dibujo ANSI de prueba para validar multiples chunks de 64 bytes.\nLinea 2 ok!');
    const createdId = await client.mediaUpload('ansi', 'Test Art', payload);
    expect(createdId).toBe(2);

    const downloaded = await client.mediaDownload(createdId);
    expect(downloaded.crcOk).toBe(true);
    expect(utf8Decode(downloaded.bytes)).toBe(utf8Decode(payload));

    await expect(client.mediaUpload('ansi', 'Bad', payload, '0000')).rejects.toThrow('BAD_CRC');

    await client.mediaDelete(createdId);
    const afterDel = await client.mediaList();
    expect(afterDel.some((m) => m.id === createdId)).toBe(false);
  });

  test('NativeBleTransport sends @B1: frames via native invoker and emits reply', async () => {
    const bridge = new NativeBleTransport();
    const seen: Record<string, unknown>[] = [];
    bridge.setInvoker(async (req) => {
      seen.push(req);
      if (req.op === 'ble_connect') return { connected: true };
      if (req.op === 'ble_send_and_wait') {
        return {
          ok: true,
          line: `@B1:OK:${req.seq}:1/1:v=1;lang=en;acc=open;mail=0;turn=0;b=1;n=CompanionBBS;m=Live`,
        };
      }
      return {};
    });

    const client = new BbsClient(bridge);
    const info = await client.hello();
    expect(info.nodeName).toBe('CompanionBBS');
    expect(info.motd).toBe('Live');
    expect(seen.some((r) => r.op === 'ble_send_and_wait')).toBe(true);
  });

  test('BbsClient subscribes listener when switching to an already-connected transport', async () => {
    const client = new BbsClient(new MockTransport());
    const bridge = new NativeBleTransport();
    bridge.setInvoker(async (req) => {
      if (req.op === 'ble_send_and_wait') {
        return {
          ok: true,
          line: `@B1:OK:${req.seq}:1/1:v=1;lang=en;acc=open;mail=0;turn=0;b=4;n=Repeater-F85B1BA5 BBS;m=Live`,
        };
      }
      return {};
    });

    bridge.setConnected(true);
    client.setTransport(bridge);

    const info = await client.hello();
    expect(info.nodeName).toBe('Repeater-F85B1BA5 BBS');
    expect(info.boardsCount).toBe(4);
  });

  test('la BBS de demostración abierta conserva su saludo y escribe sin contraseña', async () => {
    const transport = new MockTransport();
    const lines: string[] = [];
    transport.onLine((line) => lines.push(line));
    const client = new BbsClient(transport);

    const hello = await client.hello();
    expect(hello.access).toBe('open');
    expect(lines).toEqual([
      '@B1:OK:1:1/1:v=1;lang=en;acc=open;mail=1;turn=0;b=2;n=V43-Repeater;m=Bienvenidos a ZephCore BBS!',
    ]);
    expect(await client.postBoard(2, 'Anuncio en abierto')).toBe(3);
  });
});

function scriptedTransport(steps: ReadonlyArray<readonly [string, string]>): {
  transport: BbsTransport;
  wires: string[];
} {
  const wires: string[] = [];
  let receive: (line: string) => void = () => {};
  const transport: BbsTransport = {
    mode: 'scripted',
    status: 'connected',
    async connect() {},
    async disconnect() {},
    onLine(callback) {
      receive = callback;
      return () => {
        receive = () => {};
      };
    },
    async sendLine(line) {
      wires.push(line);
      const step = steps[wires.length - 1];
      if (!step) throw new Error(`Frame inesperado: ${line}`);
      const [expected, reply] = step;
      const seq = String(wires.length);
      expect(line).toBe(expected.replace('{seq}', seq));
      receive(reply.replace('{seq}', seq));
    },
  };
  return { transport, wires };
}

describe('BbsClient · BBS privada (PASS)', () => {
  test('envía el frame PASS con la secuencia sustituida y autentica la sesión', async () => {
    const { transport, wires } = scriptedTransport([
      ['@B1:HELLO:{seq}', '@B1:OK:{seq}:1/1:v=1;lang=es;acc=private;mail=0;turn=0;b=2;n=Repetidor;m=73'],
      ['@B1:PASS:{seq}:clave-demo-73', '@B1:OK:{seq}:1/1:authed=1'],
    ]);
    const client = new BbsClient(transport);

    const hello = await client.hello();
    expect(hello.access).toBe('private');
    expect(client.authenticated).toBe(false);

    await client.pass('clave-demo-73');
    expect(client.authenticated).toBe(true);
    expect(wires).toEqual(['@B1:HELLO:1', '@B1:PASS:2:clave-demo-73']);
  });

  const refusals: ReadonlyArray<readonly [string, string]> = [
    ['BAD_PASS', 'Contraseña incorrecta.'],
    ['RATE_LIMIT', 'Demasiados intentos fallidos. Esperá unos minutos antes de reintentar.'],
    ['AUTH_REQ', 'Iniciá sesión para continuar.'],
    ['BANNED', 'Tu indicativo está bloqueado en esta BBS.'],
  ];

  for (const [code, message] of refusals) {
    test(`traduce el rechazo ${code} y no reintenta ni autentica`, async () => {
      const password = 'clave-mala';
      const { transport, wires } = scriptedTransport([
        ['@B1:PASS:{seq}:clave-mala', `@B1:ERR:{seq}:0/0:${code}`],
      ]);
      const client = new BbsClient(transport);

      const error = await client.pass(password).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BbsAuthError);
      expect((error as BbsAuthError).code).toBe(code);
      expect((error as Error).message).toBe(message);
      expect(String(error)).not.toContain(password);
      expect(wires).toEqual([`@B1:PASS:1:${password}`]);
      expect(client.authenticated).toBe(false);
    });
  }

  test('limita la contraseña al campo de 16 caracteres en local antes de tocar el enlace', async () => {
    const accepted = 'a'.repeat(16);
    const { transport, wires } = scriptedTransport([
      [`@B1:PASS:{seq}:${accepted}`, '@B1:OK:{seq}:1/1:authed=1'],
    ]);
    const client = new BbsClient(transport);

    await expect(client.pass('')).rejects.toThrow('Escribí la contraseña de la BBS.');
    const tooLong = 'a'.repeat(17);
    const error = await client.pass(tooLong).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RangeError);
    expect((error as Error).message).toBe('La contraseña no puede superar los 16 caracteres.');
    expect((error as Error).message).not.toContain(tooLong);
    await expect(client.pass('cla:ve')).rejects.toThrow(
      'La contraseña no puede contener dos puntos ni saltos de línea.',
    );
    expect(wires).toEqual([]);
    expect(client.authenticated).toBe(false);

    await client.pass(accepted);
    expect(client.authenticated).toBe(true);
    expect(wires).toEqual([`@B1:PASS:1:${accepted}`]);
  });

  test('el modo privado de demostración exige su contraseña y no autentica tras fallar', async () => {
    const client = new BbsClient(new MockTransport({ access: 'private' }));

    const hello = await client.hello();
    expect(hello.access).toBe('private');
    expect(client.authenticated).toBe(false);
    await expect(client.postBoard(1, 'Hola')).rejects.toThrow('AUTH_REQ');

    const wrong = await client.pass('clave-mala').catch((e: unknown) => e);
    expect(wrong).toBeInstanceOf(BbsAuthError);
    expect((wrong as BbsAuthError).code).toBe('BAD_PASS');
    expect((wrong as Error).message).toBe('Contraseña incorrecta.');
    expect(client.authenticated).toBe(false);
    await expect(client.postBoard(1, 'Hola')).rejects.toThrow('AUTH_REQ');

    await client.pass(MOCK_PRIVATE_PASSWORD);
    expect(client.authenticated).toBe(true);
    const seq = await client.postBoard(1, 'Hola desde el modo privado');
    expect(seq).toBeGreaterThan(0);
    const posts = await client.readBoard(1);
    expect(posts.some((p) => p.text === 'Hola desde el modo privado')).toBe(true);

    await client.disconnect();
    expect(client.authenticated).toBe(false);
  });
});
