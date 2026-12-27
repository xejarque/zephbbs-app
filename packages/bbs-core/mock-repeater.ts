/** A pretend repeater that answers Companion frames like the firmware does (demo and tests). */
import { bytesToHex, hexToBytes, utf8Decode, utf8Encode, type ModemContact } from './protocol.ts';
import { COMPANION, FRAME, REPEATER_REQUEST, STATS_BYTES, TXT_TYPE_CLI, type FrameLink } from './repeater.ts';

export const MOCK_ADMIN_PASSWORD = 'admin';

const key = (prefix: string): string => prefix.padEnd(64, '0');
export const MOCK_REPEATER_KEY = key('a1b2c3d4e5f6');

const NEIGHBOURS: { name: string; key: string; secsAgo: number; snr: number; type: number; path: string[] }[] = [
  { name: 'Collserola-RPT', key: key('c0113e5e01a1'), secsAgo: 120, snr: 11.5, type: 2, path: [] },
  { name: 'Tibidabo', key: key('71b1dab002b2'), secsAgo: 540, snr: 7, type: 2, path: [] },
  { name: 'EA3ZEP-movil', key: key('ea32e9000303'), secsAgo: 1860, snr: 2.25, type: 1, path: ['c0'] },
  { name: 'Montjuic', key: key('303719c00404'), secsAgo: 7200, snr: -4.5, type: 2, path: ['71'] },
  { name: 'Garraf-solar', key: key('9a22af500505'), secsAgo: 18000, snr: -7, type: 2, path: ['c0', '71'] },
];

export function mockContacts(): ModemContact[] {
  const host: ModemContact[] = [
    { pkHex: 'bb5000000001', publicKey: key('bb5000000001'), type: 1, name: 'V43-Repeater ZBBS', pathLen: 0, path: [] },
    { pkHex: MOCK_REPEATER_KEY.slice(0, 12), publicKey: MOCK_REPEATER_KEY, type: 2, name: 'V43-Repeater', pathLen: 0, path: [] },
  ];
  return host.concat(
    NEIGHBOURS.map((n) => ({ pkHex: n.key.slice(0, 12), publicKey: n.key, type: n.type, name: n.name, pathLen: n.path.length, path: n.path })),
  );
}

const u16 = (v: number): number[] => [v & 0xff, (v >> 8) & 0xff];
const u32 = (v: number): number[] => [...u16(v & 0xffff), ...u16(v >>> 16)];
const prefix = [...hexToBytes(MOCK_REPEATER_KEY.slice(0, 12))];

export class MockRepeaterLink implements FrameLink {
  private readonly listeners = new Set<(frame: Uint8Array) => void>();
  private admin = false;
  private tag = 0;
  private polls = 0;
  private readonly settings = new Map<string, string>([
    ['name', 'V43-Repeater'],
    ['owner.info', 'EA3ZEP · Barcelona'],
    ['tx', '22'],
    ['radio', '869.618,62.5,8,8'],
    ['repeat', 'on'],
    ['advert.interval', '120'],
    ['flood.max', '64'],
    ['guest.password', ''],
    ['lat', '0.0000'],
    ['lon', '0.0000'],
  ]);

  constructor(private readonly options: { latencyMs?: number } = {}) {}

  onFrame(cb: (frame: Uint8Array) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  async sendFrame(frame: Uint8Array): Promise<void> {
    setTimeout(() => this.answer(frame), this.options.latencyMs ?? 0);
  }

  private emit(bytes: number[]): void {
    const frame = Uint8Array.from(bytes);
    for (const cb of [...this.listeners]) cb(frame);
  }

  private sent(tag = ++this.tag): number {
    this.emit([FRAME.SENT, 0, ...u32(tag), ...u32(1000)]);
    return tag;
  }

  private answer(frame: Uint8Array): void {
    const body = frame.subarray(33);
    switch (frame[0]) {
      case COMPANION.SEND_LOGIN: {
        const password = utf8Decode(body);
        this.sent();
        if (password && password !== MOCK_ADMIN_PASSWORD) return this.emit([FRAME.LOGIN_FAIL, 0, ...prefix]);
        this.admin = password === MOCK_ADMIN_PASSWORD;
        return this.emit([FRAME.LOGIN_OK, this.admin ? 1 : 0, ...prefix, ...u32(0), this.admin ? 3 : 0, 2]);
      }
      case COMPANION.SEND_STATUS_REQ:
        this.sent();
        return this.emit([FRAME.STATUS, 0, ...prefix, ...this.stats()]);
      case COMPANION.SEND_BINARY_REQ: {
        const tag = this.sent();
        return this.emit([FRAME.BINARY, 0, ...u32(tag), ...this.binary(body)]);
      }
      case COMPANION.SEND_TXT_MSG: {
        this.sent();
        const reply = this.command(utf8Decode(frame.subarray(13)));
        return this.emit([FRAME.CONTACT_MSG_V3, 0, 0, 0, ...prefix, 0, TXT_TYPE_CLI, ...u32(0), ...utf8Encode(reply)]);
      }
      case COMPANION.SEND_TRACE_PATH: {
        const tag = [...frame.subarray(1, 5)];
        const path = [...frame.subarray(10)];
        this.sent();
        const snrs = path.map((_, i) => (44 - i * 9) & 0xff);
        return this.emit([FRAME.TRACE, 0, path.length, 0, ...tag, ...u32(0), ...path, ...snrs, 38]);
      }
      default:
        return this.emit([FRAME.ERR, 1]);
    }
  }

  /** Numbers drift a little on every poll so the graphs have something to draw. */
  private stats(): number[] {
    const n = ++this.polls;
    const wave = Math.round(Math.sin(n / 2) * 6);
    const bytes = [
      ...u16(4120 - (n % 30)), ...u16(n % 3), ...u16(-112 + (wave >> 1)), ...u16(-71 + wave),
      ...u32(12481 + n * 7), ...u32(3902 + n * 3), ...u32(5400 + n), ...u32(273600 + n * 60),
      ...u32(2100), ...u32(1802), ...u32(8861), ...u32(3620),
      ...u16(0), ...u16((12 + wave / 3) * 4), ...u16(214), ...u16(700), ...u32(18200), ...u32(12),
    ];
    return bytes.slice(0, STATS_BYTES);
  }

  private binary(request: Uint8Array): number[] {
    if (request[0] === REPEATER_REQUEST.OWNER_INFO) {
      return [...utf8Encode(`v1.19.0-ztc\n${this.settings.get('name')}\n${this.settings.get('owner.info')}`)];
    }
    if (request[0] === REPEATER_REQUEST.TELEMETRY) return [1, 116, 0x01, 0x9c, 1, 103, 0x01, 0x36];
    const count = request[2]!;
    const offset = request[3]! | (request[4]! << 8);
    const page = NEIGHBOURS.slice(offset, offset + Math.min(count, 3));
    return [
      ...u16(NEIGHBOURS.length),
      ...u16(page.length),
      ...page.flatMap((n) => [...hexToBytes(n.key.slice(0, 12)), ...u32(n.secsAgo), (n.snr * 4) & 0xff]),
    ];
  }

  private command(line: string): string {
    if (!this.admin) return 'Err - admin only';
    const [verb, name = '', ...rest] = line.trim().split(' ');
    if (verb === 'get') return this.settings.has(name) ? `> ${this.settings.get(name)}` : `??: ${name}`;
    if (verb === 'set') {
      this.settings.set(name, rest.join(' '));
      return 'OK';
    }
    if (verb === 'ver') return 'v1.19.0-ztc (mock)';
    if (verb === 'clock') return new Date().toISOString().slice(0, 16).replace('T', ' ');
    if (verb === 'mt.neighbors') return name === '2'
      ? 'Meshtastic neighbors (5) 2/2\nDelta (-2.0, 3m)'
      : 'Meshtastic neighbors (5) 1/2\nHill (4.0, 1s)\nNorth (2.5, 5s)\nEast (1.5, 9s)\n!12345678 (0.0, 1m)';
    if (verb === 'neighbors') return NEIGHBOURS.map((n) => `${bytesToHex(hexToBytes(n.key.slice(0, 8)))}:${n.secsAgo}:${n.snr}`).join('\n');
    if (verb === 'advert' || verb === 'reboot') return 'OK';
    return 'Unknown command';
  }
}
