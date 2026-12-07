import {
  MEDIA_CHUNK_BYTES,
  MEDIA_MAX_BYTES,
  base64Decode,
  base64Encode,
  crc16Ccitt,
  crc16Hex,
  type MediaKindName,
  utf8Encode,
} from './protocol.ts';

export type BbsTransportStatus = 'disconnected' | 'connecting' | 'connected';

export interface BbsTransport {
  readonly mode: string;
  readonly status: BbsTransportStatus;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  sendLine(line: string): Promise<void>;
  onLine(cb: (line: string) => void): () => void;
}

interface MockPost {
  seq: number;
  pinned: boolean;
  author: string;
  text: string;
}

interface MockBoard {
  id: number;
  name: string;
  posts: MockPost[];
}

interface MockMail {
  id: number;
  unread: boolean;
  from: string;
  text: string;
}

interface MockBulletin {
  id: number;
  key: string;
  title: string;
  body: string;
}

interface MockMediaItem {
  id: number;
  kind: MediaKindName;
  title: string;
  author: string;
  bytes: Uint8Array;
}

interface MockUploadSlot {
  kind: MediaKindName;
  expectedSize: number;
  expectedChunks: number;
  expectedCrc: number;
  title: string;
  chunks: Map<number, Uint8Array>;
}

export class MockTransport implements BbsTransport {
  readonly mode = 'mock';
  status: BbsTransportStatus = 'disconnected';
  private listeners = new Set<(line: string) => void>();
  private readonly latencyMs: number;

  private boards: MockBoard[] = [
    {
      id: 1,
      name: 'general',
      posts: [
        { seq: 1, pinned: true, author: 'SysOp', text: 'Welcome to ZephCore Repeater BBS!' },
        { seq: 2, pinned: false, author: 'EA3ZEP', text: 'V4.3 companion dual-BLE link online.' },
      ],
    },
    {
      id: 2,
      name: 'radio',
      posts: [
        { seq: 1, pinned: false, author: 'EA3ZEP', text: '868 MHz hilltop test SNR +8.5 dB.' },
      ],
    },
  ];

  private bulletins: MockBulletin[] = [
    {
      id: 1,
      key: 'rules',
      title: 'BBS Rules',
      body: 'Keep LoRa posts concise, avoid spam, and sign off with 73.',
    },
    {
      id: 2,
      key: 'modem',
      title: 'Dual-BLE Guide',
      body: 'Connect your Companion over secondary BLE GATT 7a657068-6262-5300 for @B1: frames.',
    },
  ];

  private mail: MockMail[] = [
    { id: 1, unread: true, from: 'SysOp', text: '73! Companion dual-BLE BBS channel active.' },
  ];

  private media: MockMediaItem[] = [
    {
      id: 1,
      kind: 'ansi',
      title: 'ZephBBS Banner',
      author: 'SysOp',
      bytes: utf8Encode(
        '+------------------+\n' +
          '|   ZEPHCORE BBS   |\n' +
          '| LoRa  868/915MHz |\n' +
          '|  73 de SysOp!    |\n' +
          '+------------------+\n',
      ),
    },
  ];

  private uploads = new Map<number, MockUploadSlot>();
  private nextPostSeq = 3;
  private nextMediaId = 2;
  private motd = 'Bienvenidos a ZephCore BBS!';
  private nodeName = 'V43-Repeater';

  constructor(options: { latencyMs?: number } = {}) {
    this.latencyMs = options.latencyMs ?? 0;
  }

  async connect(): Promise<void> {
    this.status = 'connected';
  }

  async disconnect(): Promise<void> {
    this.status = 'disconnected';
  }

  onLine(cb: (line: string) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private emitReply(ok: boolean, seq: string, page: string, payload: string): void {
    const line = `@B1:${ok ? 'OK' : 'ERR'}:${seq}:${page}:${payload}`;
    const deliver = () => {
      for (const cb of this.listeners) cb(line);
    };
    if (this.latencyMs > 0) {
      setTimeout(deliver, this.latencyMs);
    } else {
      queueMicrotask(deliver);
    }
  }

  async sendLine(line: string): Promise<void> {
    if (this.status !== 'connected') {
      throw new Error('MockTransport is disconnected');
    }
    if (!line.startsWith('@B1:')) {
      return;
    }
    const parts = line.slice(4).split(':');
    const cmd = parts[0] ?? '';
    const seq = parts[1] ?? '1';

    switch (cmd) {
      case 'HELLO': {
        const unread = this.mail.filter((m) => m.unread).length;
        this.emitReply(
          true,
          seq,
          '1/1',
          `v=1;lang=en;acc=open;mail=${unread};turn=0;b=${this.boards.length};n=${this.nodeName};m=${this.motd}`,
        );
        break;
      }

      case 'NODE':
        this.emitReply(true, seq, '1/1', `n=${this.nodeName};mv=4120;up=1840;nb=5;snr=8.5;rssi=-79;h=0`);
        break;

      case 'LIST': {
        const what = parts[2] ?? '';
        if (what === 'boards') {
          this.emitReply(
            true,
            seq,
            '1/1',
            this.boards.map((b) => `${b.id}:${b.name}:${b.posts.length}`).join('|'),
          );
        } else if (what === 'bulletins') {
          this.emitReply(
            true,
            seq,
            '1/1',
            this.bulletins.map((b) => `${b.id}:${b.key}:${b.title}`).join('|'),
          );
        } else if (what === 'mail') {
          this.emitReply(
            true,
            seq,
            '1/1',
            this.mail.map((m) => `${m.id}${m.unread ? '*' : '_'}${m.from}:${m.text}`).join('|'),
          );
        } else {
          this.emitReply(false, seq, '0/0', 'BAD_LIST');
        }
        break;
      }

      case 'READ': {
        const what = parts[2] ?? '';
        const id = Number(parts[3] ?? 0);
        if (what === 'board') {
          const b = this.boards.find((x) => x.id === id);
          if (!b) {
            this.emitReply(false, seq, '0/0', 'NOT_FOUND');
          } else {
            this.emitReply(
              true,
              seq,
              '1/1',
              b.posts.map((p) => `${p.seq}${p.pinned ? '*' : ''}@${p.author}:${p.text}`).join('|'),
            );
          }
        } else if (what === 'bulletin') {
          const b = this.bulletins.find((x) => x.id === id);
          if (!b) this.emitReply(false, seq, '0/0', 'NOT_FOUND');
          else this.emitReply(true, seq, '1/1', `${b.title}:${b.body}`);
        } else if (what === 'mail') {
          const m = this.mail.find((x) => x.id === id);
          if (!m) this.emitReply(false, seq, '0/0', 'NOT_FOUND');
          else {
            m.unread = false;
            this.emitReply(true, seq, '1/1', `${m.id}@${m.from}:${m.text}`);
          }
        } else {
          this.emitReply(false, seq, '0/0', 'BAD_ARG');
        }
        break;
      }

      case 'POST': {
        const bid = Number(parts[2] ?? 0);
        const msg = parts.slice(3).join(':').trim();
        const b = this.boards.find((x) => x.id === bid);
        if (!b || !msg) {
          this.emitReply(false, seq, '0/0', 'POST_ERR');
        } else {
          const pseq = this.nextPostSeq++;
          b.posts.push({ seq: pseq, pinned: false, author: 'DemoUser', text: msg });
          this.emitReply(true, seq, '1/1', `seq=${pseq}`);
        }
        break;
      }

      case 'FEEDS': {
        const what = parts[2] || 'summary';
        if (what === 'weather' || what === 'wx') {
          this.emitReply(
            true,
            seq,
            '1/1',
            'valid=1;old=0;t=214;hum=58;wind=125;wmo=1;prec=10;ts=1796256000;loc=V43-Hill',
          );
        } else if (what === 'solar') {
          this.emitReply(
            true,
            seq,
            '1/1',
            'valid=1;old=0;sfi=168;sn=142;a=8;k=2;x=C1.4;b80=Good;b20=Fair;b15=Good;ts=1796256000',
          );
        } else if (what === 'news') {
          this.emitReply(
            true,
            seq,
            '1/1',
            'src=LoRaMesh;old=0;1:ZephCore BBS Phase 4 Media OTA Ready|2:868 MHz Solar Node DX Open',
          );
        } else {
          this.emitReply(true, seq, '1/1', 'wx=1;wx_old=0;sol=1;sol_old=0;rss=1;rss_n=2;rss_old=0');
        }
        break;
      }

      case 'MEDIA_LIST': {
        const list = this.media
          .map((m) => `${m.id}:${m.kind}:${m.bytes.length}:${Math.ceil(m.bytes.length / MEDIA_CHUNK_BYTES)}:${m.title}`)
          .join('|');
        this.emitReply(true, seq, '1/1', list);
        break;
      }

      case 'MEDIA_INFO': {
        const m = this.media.find((x) => x.id === Number(parts[2] ?? 0));
        if (!m) {
          this.emitReply(false, seq, '0/0', 'NOT_FOUND');
        } else {
          const ch = Math.ceil(m.bytes.length / MEDIA_CHUNK_BYTES);
          this.emitReply(
            true,
            seq,
            '1/1',
            `id=${m.id};k=${m.kind};sz=${m.bytes.length};ch=${ch};crc=${crc16Hex(m.bytes)};by=${m.author};t=${m.title}`,
          );
        }
        break;
      }

      case 'MEDIA_GET': {
        const m = this.media.find((x) => x.id === Number(parts[2] ?? 0));
        const ch = Number(parts[3] ?? 1);
        const tot = m ? Math.ceil(m.bytes.length / MEDIA_CHUNK_BYTES) : 0;
        if (!m || ch < 1 || ch > tot) {
          this.emitReply(false, seq, '0/0', 'NOT_FOUND');
        } else {
          const slice = m.bytes.slice((ch - 1) * MEDIA_CHUNK_BYTES, ch * MEDIA_CHUNK_BYTES);
          this.emitReply(true, seq, `${ch}/${tot}`, base64Encode(slice));
        }
        break;
      }

      case 'MEDIA_PUT_START': {
        const kind = (parts[2] ?? 'ansi') as MediaKindName;
        const sz = Number(parts[3] ?? 0);
        const crc = Number.parseInt(parts[4] ?? '', 16);
        const title = parts.slice(5).join(':').trim() || 'media';
        if (!['ansi', 'img', 'aud'].includes(kind) || sz <= 0 || sz > MEDIA_MAX_BYTES || !Number.isFinite(crc)) {
          this.emitReply(false, seq, '0/0', 'BAD_ARG');
        } else {
          const ch = Math.ceil(sz / MEDIA_CHUNK_BYTES);
          this.uploads.set(0, {
            kind,
            expectedSize: sz,
            expectedChunks: ch,
            expectedCrc: crc,
            title,
            chunks: new Map(),
          });
          this.emitReply(true, seq, '1/1', `slot=0;ch=${ch};csz=${MEDIA_CHUNK_BYTES}`);
        }
        break;
      }

      case 'MEDIA_PUT_CHUNK': {
        const slot = Number(parts[2] ?? -1);
        const ch = Number(parts[3] ?? 0);
        const b64 = parts[4] ?? '';
        const u = this.uploads.get(slot);
        if (!u || ch < 1 || ch > u.expectedChunks || !b64) {
          this.emitReply(false, seq, '0/0', 'CHUNK_ERR');
        } else {
          u.chunks.set(ch, base64Decode(b64));
          this.emitReply(true, seq, '1/1', `ok=${ch}`);
        }
        break;
      }

      case 'MEDIA_PUT_END': {
        const slot = Number(parts[2] ?? -1);
        const u = this.uploads.get(slot);
        if (!u || u.chunks.size < u.expectedChunks) {
          this.emitReply(false, seq, '0/0', 'INCOMPLETE');
        } else {
          const out = new Uint8Array(u.expectedSize);
          let off = 0;
          for (let c = 1; c <= u.expectedChunks; c++) {
            const chunk = u.chunks.get(c)!;
            out.set(chunk, off);
            off += chunk.length;
          }
          if (crc16Ccitt(out) !== u.expectedCrc) {
            this.emitReply(false, seq, '0/0', 'BAD_CRC');
          } else {
            const id = this.nextMediaId++;
            this.media.unshift({ id, kind: u.kind, title: u.title, author: 'DemoUser', bytes: out });
            this.uploads.delete(slot);
            this.emitReply(true, seq, '1/1', `id=${id}`);
          }
        }
        break;
      }

      case 'MEDIA_DEL': {
        const id = Number(parts[2] ?? 0);
        const before = this.media.length;
        this.media = this.media.filter((x) => x.id !== id);
        if (this.media.length === before) this.emitReply(false, seq, '0/0', 'NOT_FOUND');
        else this.emitReply(true, seq, '1/1', 'deleted');
        break;
      }

      default:
        this.emitReply(false, seq, '0/0', 'UNKNOWN_CMD');
        break;
    }
  }
}
