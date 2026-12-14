import { SYSOP_DELETE_COMMAND, SYSOP_ROLE_PROBE } from './protocol.ts';
import { BbsReplyTimeout, type BbsTransport, type BbsTransportStatus } from './transport.ts';

export type NativeBleInvoker = (request: Record<string, unknown>) => Promise<Record<string, unknown>>;

/**
 * BbsTransport backed by Exact's `native.later(...)` bridge
 * (Web main thread `modules/web/index.js`, Android Kotlin `modules/android/Module.kt`).
 */
export class NativeBleTransport implements BbsTransport {
  readonly mode = 'ble-native';
  requestSession = {};
  // Each native.later request resolves once, even when the radio has more frames.
  readonly singleReplyOnly = true;
  status: BbsTransportStatus = 'disconnected';
  private listeners = new Set<(line: string) => void>();
  private invoker: NativeBleInvoker | null = null;
  private readonly timeoutMs: number;

  constructor(options: { timeoutMs?: number } = {}) {
    this.timeoutMs = options.timeoutMs ?? 12000;
  }

  setInvoker(invoker: NativeBleInvoker | null): void {
    this.invoker = invoker;
  }

  setConnected(connected: boolean): void {
    this.requestSession = {};
    this.status = connected ? 'connected' : 'disconnected';
  }

  async connect(): Promise<void> {
    if (!this.invoker) {
      throw new Error('Native BLE bridge unavailable.');
    }
    const res = await this.invoker({ op: 'ble_connect' });
    this.status = res?.connected ? 'connected' : 'disconnected';
  }

  async disconnect(): Promise<void> {
    try {
      if (this.invoker) {
        await this.invoker({ op: 'ble_disconnect' });
      }
    } finally {
      this.setConnected(false);
    }
  }

  onLine(cb: (line: string) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  async sendLine(line: string, expectedContactPk?: string): Promise<void> {
    if (!this.invoker) {
      throw new Error('Native BLE bridge unavailable.');
    }
    if (this.status !== 'connected') {
      throw new Error('BLE Companion is not connected.');
    }

    const parts = line.startsWith('@B1:') ? line.slice(4).split(':') : [];
    const seq = line === SYSOP_ROLE_PROBE ? -1
      : SYSOP_DELETE_COMMAND.test(line) ? 0
      : Number.parseInt(parts[1] ?? '1', 10) || 1;
    const res = await this.invoker({
      op: 'ble_send_and_wait',
      line,
      seq,
      timeoutMs: this.timeoutMs,
      ...(expectedContactPk === undefined ? {} : { expectedContactPk }),
    }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (message === `El Companion no respondió a tiempo (secuencia ${seq}).`) {
        throw new BbsReplyTimeout(message);
      }
      throw error;
    });

    const replyLine = typeof res?.line === 'string' ? res.line : '';
    if (!replyLine) {
      throw new Error('Empty BLE reply from native bridge.');
    }
    for (const cb of this.listeners) {
      cb(replyLine);
    }
  }
}
