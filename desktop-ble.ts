import { bleReady, bleRequest, bleStatus } from '@zephbbs/desktop-ble';
import type { Sources } from './app.contract.d.ts';

type Native = NonNullable<Parameters<Sources['bbsStatus']>[3]>;

/**
 * Linux and Windows have no app module: their Bluetooth is the package
 * `packages/desktop-ble`. This gives one answer the same bridge the other hosts
 * have. A read of the status is a live read, so the answer is asked again when
 * the topic it watches changes.
 */
export function desktopBridge(): Native {
  let topic = '';
  return {
    available: true,
    watch(name: string) { topic = name; },
    async later(request: { op?: string }) {
      const reply = request.op !== 'ble_status' ? await bleRequest({ request: JSON.stringify(request) })
        : topic === 'ble' ? await bleStatus() : await bleReady();
      if (reply.error) throw new Error(reply.error);
      return JSON.parse(reply.text);
    },
  } as unknown as Native;
}
