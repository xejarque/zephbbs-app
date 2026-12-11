import { describe, expect, test } from 'bun:test';
import { MOCK_ADMIN_PASSWORD, MOCK_REPEATER_KEY, MockRepeaterLink, mockContacts } from './mock-repeater.ts';
import { RepeaterClient, RepeaterError, parseSensors, type FrameLink } from './repeater.ts';

const client = () => new RepeaterClient(new MockRepeaterLink(), MOCK_REPEATER_KEY, { timeoutMs: 200 });

describe('RepeaterClient', () => {
  test('an empty password logs in as guest, the admin one as admin', async () => {
    expect(await client().login()).toBe('guest');
    expect(await client().login(MOCK_ADMIN_PASSWORD)).toBe('admin');
  });

  test('a wrong password is a login failure', async () => {
    await expect(client().login('nope')).rejects.toMatchObject({ failure: 'login' });
  });

  test('reads the status record', async () => {
    const stats = await client().status();
    expect(stats.batteryMv).toBeGreaterThan(4000);
    expect(stats.noiseFloorDbm).toBeLessThan(-100);
    expect(stats.packetsReceived).toBeGreaterThan(12000);
    expect(stats.receiveErrors).toBe(12);
  });

  test('collects neighbours across several requests', async () => {
    const neighbours = await client().neighbours();
    expect(neighbours).toHaveLength(5);
    expect(neighbours[0]).toEqual({ keyPrefix: 'c0113e5e01a1', heardSecsAgo: 120, snrDb: 11.5 });
    expect(neighbours.at(-1)!.snrDb).toBe(-7);
  });

  test('reads owner info and sensors', async () => {
    const repeater = client();
    expect(await repeater.ownerInfo()).toMatchObject({ firmware: 'v1.19.0-ztc', name: 'V43-Repeater' });
    expect(await repeater.sensors()).toEqual({ voltage: 4.12, temperatureC: 31 });
  });

  test('drops the zero padding the repeater leaves after its owner info', async () => {
    let listener = (_frame: Uint8Array): void => undefined;
    const link: FrameLink = {
      onFrame: (cb) => {
        listener = cb;
        return () => undefined;
      },
      sendFrame: async () => {
        listener(Uint8Array.of(0x06, 0, 7, 0, 0, 0, 0, 0, 0, 0));
        listener(Uint8Array.of(0x8c, 0, 7, 0, 0, 0, ...new TextEncoder().encode('1.19.0\nHill\n'), 0, 0, 0));
      },
    };

    expect(await new RepeaterClient(link, MOCK_REPEATER_KEY).ownerInfo()).toEqual({ firmware: '1.19.0', name: 'Hill', owner: '' });
  });

  test('runs CLI commands once admin', async () => {
    const repeater = client();
    await repeater.login(MOCK_ADMIN_PASSWORD);
    expect(await repeater.run('set tx 17')).toBe('OK');
    expect(await repeater.run('get tx')).toBe('> 17');
  });

  test('traces a path and reports each hop', async () => {
    const result = await client().trace([0xc0, 0x71, 0xc0]);
    expect(result.hops.map((h) => h.hash)).toEqual(['c0', '71', 'c0']);
    expect(result.hops[0]!.snrDb).toBe(11);
    expect(result.returnSnrDb).toBe(9.5);
  });

  test('a silent repeater times out instead of hanging', async () => {
    const silent: FrameLink = { sendFrame: async () => undefined, onFrame: () => () => undefined };
    const repeater = new RepeaterClient(silent, MOCK_REPEATER_KEY, { timeoutMs: 30 });
    await expect(repeater.status()).rejects.toBeInstanceOf(RepeaterError);
  });

  test('negative temperatures keep their sign', () => {
    expect(parseSensors(Uint8Array.from([1, 103, 0xff, 0x9c]))).toEqual({ temperatureC: -10 });
  });

  test('the mock contact list includes the repeater hosting the BBS', () => {
    expect(mockContacts().filter((c) => c.type === 2).map((c) => c.name)).toContain('V43-Repeater');
  });
});
