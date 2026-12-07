import { describe, expect, test } from 'bun:test';
import {
  BbsClient,
  MockTransport,
  base64Decode,
  base64Encode,
  crc16Ccitt,
  crc16Hex,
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
});

describe('BbsClient + MockTransport', () => {
  test('hello, boards, bulletins, and posting a new message', async () => {
    const client = new BbsClient(new MockTransport());
    await client.connect();

    const hello = await client.hello();
    expect(hello.nodeName).toBe('V43-Repeater');
    expect(hello.boardsCount).toBe(2);

    const boards = await client.listBoards();
    expect(boards.length).toBe(2);
    expect(boards[0]?.name).toBe('general');

    const newSeq = await client.postBoard(1, 'Probando app movil');
    expect(newSeq).toBeGreaterThan(0);

    const posts = await client.readBoard(1);
    expect(posts.some((p) => p.text === 'Probando app movil')).toBe(true);

    const bulletins = await client.listBulletins();
    expect(bulletins.length).toBe(2);
    const rules = await client.readBulletin(1);
    expect(rules.title).toBe('BBS Rules');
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

    const list = await client.mediaList();
    expect(list[0]?.id).toBe(1);
    expect(list[0]?.title).toBe('ZephBBS Banner');

    const banner = await client.mediaDownload(1);
    expect(banner.crcOk).toBe(true);
    expect(utf8Decode(banner.bytes)).toContain('ZEPHCORE BBS');

    // Multi-chunk upload (>64 B)
    const payload = utf8Encode('Linea 1 del dibujo ANSI de prueba para validar multiples chunks de 64 bytes.\nLinea 2 ok!');
    expect(payload.length).toBeGreaterThan(64);
    const createdId = await client.mediaUpload('ansi', 'Test Art', payload);
    expect(createdId).toBe(2);

    const downloaded = await client.mediaDownload(createdId);
    expect(downloaded.crcOk).toBe(true);
    expect(utf8Decode(downloaded.bytes)).toBe(utf8Decode(payload));

    // Bad CRC rejected
    await expect(client.mediaUpload('ansi', 'Bad', payload, '0000')).rejects.toThrow('BAD_CRC');

    await client.mediaDelete(createdId);
    const afterDel = await client.mediaList();
    expect(afterDel.some((m) => m.id === createdId)).toBe(false);
  });
});
