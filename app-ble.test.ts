import { expect, test } from 'bun:test';
import { answer } from './app.ts';

test('a live link drop does not confirm demo writes; demo requires explicit selection', async () => {
  let connected = true;
  const calls: string[] = [];
  const bridge = {
    available: true,
    watch() {},
    async later({ op }: { op: string }) {
      calls.push(op);
      if (op === 'ble_connect' || op === 'ble_status') {
        return { supported: true, connected, selectedContactPk: 'aabbccddeeff' };
      }
      if (op === 'ble_disconnect') return { connected: false };
      throw new Error(`Unexpected bridge operation ${op}`);
    },
  };
  const call = (source: string, args: string[] = []) =>
    (answer as unknown as (name: string, inputs: string[], store: object, storage: object,
      native: typeof bridge) => Promise<unknown>)(source, args, {}, {}, bridge);
  const baseline = await call('loadBoardPosts', ['1']);
  expect(await call('connectBleLink')).toEqual({ ok: true, error: '' });

  connected = false;
  expect(await call('bbsStatus')).toMatchObject({
    transportLabel: 'BLE Disconnected',
    isBle: false,
    contacts: [],
  });
  const result = {
    ok: false,
    error: 'Live BBS is unavailable. Reconnect and select a BBS contact before retrying.',
  };
  for (const [source, args] of [
    ['postToBoard', ['1', 'Keep this draft']],
    ['sendMailMsg', ['SYSOP', 'Keep this mail']],
    ['deleteMailMsg', ['1']],
    ['createGame', ['c']],
    ['submitGameMove', ['c', '1', 'e2e4']],
    ['resignGame', ['c', '1']],
    ['playDoor', ['wordle', 'test']],
    ['uploadMediaAnsi', ['title', 'test']],
    ['deleteMediaItem', ['1']],
  ] as const) {
    expect(await call(source, [...args])).toEqual(result);
  }
  expect(await call('loadBoardPosts', ['1'])).toEqual([]);
  expect(calls).not.toContain('ble_send_and_wait');
  expect(calls.filter((op) => op === 'ble_connect')).toHaveLength(1);

  expect(await call('useDemoLink')).toEqual({ ok: true, error: '' });
  expect(await call('loadBoardPosts', ['1'])).toEqual(baseline);
  expect(await call('postToBoard', ['1', 'Explicit demo post'])).toEqual({ ok: true, error: '' });
  expect(await call('loadBoardPosts', ['1'])).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: 'Explicit demo post' }),
  ]));
});
