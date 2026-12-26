/**
 * Talks to a repeater through the Companion's own commands (login, status, neighbours, trace,
 * remote CLI). Frame layouts mirror ZephCore's CompanionMesh.cpp and RepeaterMesh.cpp.
 */
import { bytesToHex, hexToBytes, utf8Decode, utf8Encode } from './protocol.ts';

/** Raw Companion frames, both ways. */
export interface FrameLink {
  sendFrame(frame: Uint8Array): Promise<void>;
  onFrame(cb: (frame: Uint8Array) => void): () => void;
  /**
   * Sends a command and resolves with the Companion's own SENT or ERR for it. A link shared with
   * other commands needs this: on `onFrame` nothing tells whose SENT or ERR it is.
   */
  readonly sendRequest?: (frame: Uint8Array) => Promise<Uint8Array>;
}

export const COMPANION = {
  SEND_TXT_MSG: 0x02,
  SEND_LOGIN: 0x1a,
  SEND_STATUS_REQ: 0x1b,
  SEND_TRACE_PATH: 0x24,
  SEND_BINARY_REQ: 0x32,
} as const;

export const FRAME = {
  ERR: 0x01,
  SENT: 0x06,
  CONTACT_MSG_V2: 0x07,
  CONTACT_MSG_V3: 0x10,
  LOGIN_OK: 0x85,
  LOGIN_FAIL: 0x86,
  STATUS: 0x87,
  TRACE: 0x89,
  BINARY: 0x8c,
} as const;

export const REPEATER_REQUEST = { TELEMETRY: 0x03, NEIGHBOURS: 0x06, OWNER_INFO: 0x07 } as const;

export const TXT_TYPE_CLI = 1;
export const KEY_PREFIX_BYTES = 6;
export const STATS_BYTES = 56;
const NEIGHBOUR_BYTES = KEY_PREFIX_BYTES + 5;
const NEIGHBOURS_PER_REQUEST = 10;
const MAX_NEIGHBOUR_REQUESTS = 5;
const DEFAULT_TIMEOUT_MS = 20000;
const TIMEOUT_MARGIN_MS = 4000;

export type RepeaterAccess = 'admin' | 'guest';

export interface RepeaterStats {
  batteryMv: number;
  txQueue: number;
  noiseFloorDbm: number;
  lastRssiDbm: number;
  lastSnrDb: number;
  packetsReceived: number;
  packetsSent: number;
  txAirtimeSecs: number;
  rxAirtimeSecs: number;
  uptimeSecs: number;
  sentFlood: number;
  sentDirect: number;
  receivedFlood: number;
  receivedDirect: number;
  duplicates: number;
  receiveErrors: number;
}

export interface Neighbour {
  keyPrefix: string;
  heardSecsAgo: number;
  snrDb: number;
}

export interface OwnerInfo {
  firmware: string;
  name: string;
  owner: string;
}

export interface Sensors {
  voltage?: number;
  temperatureC?: number;
}

export interface TraceResult {
  /** One per node crossed, with the SNR at which it heard the packet. */
  hops: { hash: string; snrDb: number }[];
  /** SNR at which we heard the packet come back. */
  returnSnrDb: number;
  roundTripMs: number;
}

/** `firmware`: this connection to the Companion cannot carry repeater requests until it is updated. */
export type RepeaterFailure = 'timeout' | 'refused' | 'login' | 'firmware';

export class RepeaterError extends Error {
  constructor(readonly failure: RepeaterFailure) {
    super(`Repeater request failed: ${failure}`);
    this.name = 'RepeaterError';
  }
}

const view = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const int8 = (byte: number): number => (byte << 24) >> 24;
const u32le = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];

export function parseStats(bytes: Uint8Array): RepeaterStats {
  const full = new Uint8Array(STATS_BYTES);
  full.set(bytes.subarray(0, STATS_BYTES)); // older firmware sends a shorter record
  const d = view(full);
  const u16 = (at: number) => d.getUint16(at, true);
  const i16 = (at: number) => d.getInt16(at, true);
  const u32 = (at: number) => d.getUint32(at, true);
  return {
    batteryMv: u16(0),
    txQueue: u16(2),
    noiseFloorDbm: i16(4),
    lastRssiDbm: i16(6),
    packetsReceived: u32(8),
    packetsSent: u32(12),
    txAirtimeSecs: u32(16),
    uptimeSecs: u32(20),
    sentFlood: u32(24),
    sentDirect: u32(28),
    receivedFlood: u32(32),
    receivedDirect: u32(36),
    lastSnrDb: i16(42) / 4,
    duplicates: u16(44) + u16(46),
    rxAirtimeSecs: u32(48),
    receiveErrors: u32(52),
  };
}

export function parseNeighbours(data: Uint8Array): { total: number; entries: Neighbour[] } {
  if (data.length < 4) return { total: 0, entries: [] };
  const d = view(data);
  const total = d.getInt16(0, true);
  const count = d.getInt16(2, true);
  const entries: Neighbour[] = [];
  for (let at = 4; entries.length < count && at + NEIGHBOUR_BYTES <= data.length; at += NEIGHBOUR_BYTES) {
    entries.push({
      keyPrefix: bytesToHex(data.subarray(at, at + KEY_PREFIX_BYTES)),
      heardSecsAgo: d.getUint32(at + KEY_PREFIX_BYTES, true),
      snrDb: int8(data[at + KEY_PREFIX_BYTES + 4]!) / 4,
    });
  }
  return { total, entries };
}

/** CayenneLPP: [channel][type][value]. Stops at the first type whose size we don't know. */
export function parseSensors(data: Uint8Array): Sensors {
  const SIZES: Record<number, number> = { 103: 2, 104: 1, 115: 2, 116: 2, 117: 2, 128: 2, 136: 9 };
  const sensors: Sensors = {};
  for (let at = 0; at + 2 <= data.length; ) {
    const type = data[at + 1]!;
    const size = SIZES[type];
    if (!size || at + 2 + size > data.length) break;
    if (type === 116) sensors.voltage ??= ((data[at + 2]! << 8) | data[at + 3]!) / 100;
    if (type === 103) sensors.temperatureC ??= (((data[at + 2]! << 24) | (data[at + 3]! << 16)) >> 16) / 10;
    at += 2 + size;
  }
  return sensors;
}

interface Exchange<T> {
  frame: Uint8Array;
  /** Returns the answer once `reply` is it; `tag` is the one the Companion gave this request. */
  read: (reply: Uint8Array, tag: number | null, sentAt: number) => T | undefined;
}

export class RepeaterClient {
  private readonly key: Uint8Array;
  private readonly timeoutMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private lastTimestamp = 0;
  permissions = 0;

  constructor(
    private readonly link: FrameLink,
    publicKeyHex: string,
    options: { timeoutMs?: number } = {},
  ) {
    this.key = hexToBytes(publicKeyHex);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** An empty password is a guest login. A repeater ignores a wrong one, so it shows as a failure. */
  async login(password = ''): Promise<RepeaterAccess> {
    try {
      return await this.exchange<RepeaterAccess | 'failed'>({
        frame: this.frame(COMPANION.SEND_LOGIN, this.key, utf8Encode(password)),
        read: (reply) => {
          if (reply[0] === FRAME.LOGIN_FAIL && this.isFromRepeater(reply, 2)) return 'failed';
          if (reply[0] !== FRAME.LOGIN_OK || !this.isFromRepeater(reply, 2)) return undefined;
          this.permissions = (reply[12] ?? 0) & 3;
          return reply[1]! & 1 ? 'admin' : 'guest';
        },
      }).then((result) => {
        if (result === 'failed') throw new RepeaterError('login');
        return result;
      });
    } catch (err) {
      if (err instanceof RepeaterError && err.failure !== 'firmware' && password) throw new RepeaterError('login');
      throw err;
    }
  }

  status(): Promise<RepeaterStats> {
    return this.exchange({
      frame: this.frame(COMPANION.SEND_STATUS_REQ, this.key),
      read: (reply) =>
        reply[0] === FRAME.STATUS && this.isFromRepeater(reply, 2) ? parseStats(reply.subarray(8)) : undefined,
    });
  }

  /** Every neighbour, newest first; the repeater sends them a handful per request. */
  async neighbours(): Promise<Neighbour[]> {
    const all: Neighbour[] = [];
    for (let request = 0; request < MAX_NEIGHBOUR_REQUESTS; request++) {
      const offset = all.length;
      const data = await this.request([
        REPEATER_REQUEST.NEIGHBOURS, 0, NEIGHBOURS_PER_REQUEST, offset & 0xff, offset >> 8, 0, KEY_PREFIX_BYTES,
      ]);
      const { total, entries } = parseNeighbours(data);
      all.push(...entries);
      if (entries.length === 0 || all.length >= total) break;
    }
    return all;
  }

  async ownerInfo(): Promise<OwnerInfo> {
    const reply = utf8Decode(await this.request([REPEATER_REQUEST.OWNER_INFO]));
    // Encryption pads the reply with zeros up to a whole block.
    const [firmware = '', name = '', owner = ''] = reply.replace(/\0+$/, '').split('\n');
    return { firmware, name, owner };
  }

  async sensors(): Promise<Sensors> {
    return parseSensors(await this.request([REPEATER_REQUEST.TELEMETRY, 0, 0, 0, 0]));
  }

  /** Runs one CLI command on the repeater. Needs an admin login. */
  run(command: string): Promise<string> {
    this.lastTimestamp = Math.max(Math.floor(Date.now() / 1000), this.lastTimestamp + 1);
    const header = [TXT_TYPE_CLI, 0, ...u32le(this.lastTimestamp)];
    return this.exchange({
      frame: this.frame(COMPANION.SEND_TXT_MSG, header, this.key.subarray(0, KEY_PREFIX_BYTES), utf8Encode(command)),
      read: (reply) => {
        const keyAt = reply[0] === FRAME.CONTACT_MSG_V3 ? 4 : reply[0] === FRAME.CONTACT_MSG_V2 ? 1 : -1;
        if (keyAt < 0 || !this.isFromRepeater(reply, keyAt) || reply[keyAt + 7] !== TXT_TYPE_CLI) return undefined;
        return utf8Decode(reply.subarray(keyAt + 12));
      },
    });
  }

  /** Sends a packet along `path` (first byte of each node's key) and reports the SNR at every hop. */
  trace(path: number[]): Promise<TraceResult> {
    const tag = (Math.random() * 0xffffffff) >>> 0;
    return this.exchange({
      frame: this.frame(COMPANION.SEND_TRACE_PATH, u32le(tag), u32le(0), [0], path),
      read: (reply, _tag, sentAt) => {
        if (reply[0] !== FRAME.TRACE || reply.length < 13 || view(reply).getUint32(4, true) !== tag) return undefined;
        const length = reply[2]!;
        const hops = Array.from(reply.subarray(12, 12 + length), (hash, i) => ({
          hash: hash.toString(16).padStart(2, '0'),
          snrDb: int8(reply[12 + length + i]!) / 4,
        }));
        return { hops, returnSnrDb: int8(reply[12 + 2 * length]!) / 4, roundTripMs: Date.now() - sentAt };
      },
    });
  }

  private request(data: number[]): Promise<Uint8Array> {
    return this.exchange({
      frame: this.frame(COMPANION.SEND_BINARY_REQ, this.key, data),
      read: (reply, tag) =>
        reply[0] === FRAME.BINARY && tag !== null && view(reply).getUint32(2, true) === tag ? reply.slice(6) : undefined,
    });
  }

  private frame(command: number, ...parts: ArrayLike<number>[]): Uint8Array {
    return Uint8Array.from([command, ...parts.flatMap((part) => Array.from(part))]);
  }

  private isFromRepeater(reply: Uint8Array, at: number): boolean {
    return bytesToHex(reply.subarray(at, at + KEY_PREFIX_BYTES)) === bytesToHex(this.key.subarray(0, KEY_PREFIX_BYTES));
  }

  /** One request at a time: LoRa is a single slow channel. */
  private exchange<T>(exchange: Exchange<T>): Promise<T> {
    const result = this.queue.then(() => this.perform(exchange));
    this.queue = result.catch(() => undefined);
    return result;
  }

  private perform<T>({ frame, read }: Exchange<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const { sendRequest } = this.link;
      let tag: number | null = null;
      let sentAt = Date.now();
      let timer: ReturnType<typeof setTimeout>;
      const finish = (settle: () => void): void => {
        clearTimeout(timer);
        unsubscribe();
        settle();
      };
      const expireIn = (ms: number): void => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(() => reject(new RepeaterError('timeout'))), ms);
      };
      /** True when `reply` was the Companion taking or refusing the command. */
      const accepted = (reply: Uint8Array): boolean => {
        if (reply[0] === FRAME.ERR) {
          finish(() => reject(new RepeaterError('refused')));
          return true;
        }
        if (reply[0] !== FRAME.SENT || reply.length < 10) return false;
        tag = view(reply).getUint32(2, true);
        sentAt = Date.now();
        // The Companion knows how long this route takes; never wait less than that.
        expireIn(Math.max(this.timeoutMs, view(reply).getUint32(6, true) + TIMEOUT_MARGIN_MS));
        return true;
      };
      const unsubscribe = this.link.onFrame((reply) => {
        if (!sendRequest && accepted(reply)) return;
        const answer = read(reply, tag, sentAt);
        if (answer !== undefined) finish(() => resolve(answer));
      });
      expireIn(this.timeoutMs);
      const sending = sendRequest ? sendRequest(frame).then((reply) => void accepted(reply)) : this.link.sendFrame(frame);
      sending.catch((err) => finish(() => reject(err)));
    });
  }
}
