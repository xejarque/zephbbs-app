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
  /** True for a bridge that hands over one frame per request: whole texts would lose the rest. */
  singleReplyOnly = true;
  status: BbsTransportStatus = 'disconnected';
  /** Whether the bridge's link retransmits by itself: over NUS it does. */
  readonly retransmits: boolean;
  private listeners = new Set<(line: string) => void>();
  private invoker: NativeBleInvoker | null = null;
  /** How long the bridge waits for each reply. */
  readonly timeoutMs: number;

  constructor(options: { timeoutMs?: number; retransmits?: boolean } = {}) {
    this.timeoutMs = options.timeoutMs ?? 12000;
    this.retransmits = options.retransmits ?? false;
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
      throw new Error('El Companion no está conectado.');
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

    // A long reply comes as its PART frames, which the client joins.
    const frames = Array.isArray(res?.lines) ? res.lines : [res?.line];
    const replyLines = frames.filter((frame): frame is string => typeof frame === 'string' && frame !== '');
    if (replyLines.length === 0) {
      throw new Error('El puente Bluetooth devolvió una respuesta vacía.');
    }
    for (const replyLine of replyLines) {
      for (const cb of this.listeners) cb(replyLine);
    }
  }
}
