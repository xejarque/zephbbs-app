import {
  type B1Response,
  MEDIA_CHUNK_BYTES,
  type MediaKindName,
  base64Decode,
  base64Encode,
  crc16Ccitt,
  crc16Hex,
  formatB1Command,
  parseB1Response,
  parseKv,
} from './protocol.ts';
import type { BbsTransport } from './transport.ts';

export const PASS_MAX_LENGTH = 16;

const passRefusals: Record<string, string> = {
  AUTH_REQ: 'Iniciá sesión para continuar.',
  BAD_PASS: 'Contraseña incorrecta.',
  BANNED: 'Tu indicativo está bloqueado en esta BBS.',
  RATE_LIMIT: 'Demasiados intentos fallidos. Esperá unos minutos antes de reintentar.',
};

/** Refusals of the private-BBS PASS frame, in Spanish and without the password. */
export class BbsAuthError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'BbsAuthError';
  }
}

export interface BbsHelloInfo {
  version: string;
  lang: string;
  access: string;
  unreadMail: number;
  pendingTurns: number;
  boardsCount: number;
  nodeName: string;
  motd: string;
}

export interface BbsNodeTelemetry {
  name: string;
  batteryMv: number;
  uptimeSecs: number;
  neighbors: number;
  snrDb: string;
  rssiDbm: number;
  hops: number;
}

export interface BbsBoardSummary {
  id: number;
  name: string;
  postCount: number;
}

export interface BbsPostItem {
  seq: number;
  pinned: boolean;
  author: string;
  text: string;
}

export interface BbsBoardPage {
  page: number;
  totalPages: number;
  entries: BbsPostItem[];
}

export interface BbsBulletinSummary {
  id: number;
  key: string;
  title: string;
}

export interface BbsBulletinDetail {
  id: number;
  title: string;
  body: string;
}

export interface BbsMailItem {
  id: number;
  unread: boolean;
  from: string;
  preview: string;
}

export interface BbsMailDetail {
  id: number;
  from: string;
  body: string;
}

export interface BbsUserSummary {
  handle: string;
  isSysOp: boolean;
}

export interface BbsGameSummary {
  id: number;
  kind: 'c' | 'k';
  myTurn: boolean;
  opponent: string;
  status: number;
}

export interface BbsGameState {
  id: number;
  kind: 'c' | 'k';
  status: number;
  turn: 'w' | 'b';
  mySide: 'w' | 'b';
  lastMove: string;
  fenOrBoard: string;
}

export interface BbsHofEntry {
  handle: string;
  score: number;
}

export interface BbsFeedsSnapshot {
  weather: {
    valid: boolean;
    tempTenthsC: number;
    humidity: number;
    windTenthsKmh: number;
    precipPct: number;
    location: string;
  };
  solar: {
    valid: boolean;
    sfi: number;
    sunspots: number;
    aIndex: number;
    kIndex: number;
    xray: string;
    band80m: string;
    band20m: string;
    band15m: string;
  };
  news: {
    source: string;
    headlines: { id: number; title: string }[];
  };
}

export interface BbsMediaSummary {
  id: number;
  kind: MediaKindName;
  sizeBytes: number;
  chunks: number;
  title: string;
}

export interface BbsMediaInfo extends BbsMediaSummary {
  crcHex: string;
  author: string;
}

export interface BbsMediaDownload {
  info: BbsMediaInfo;
  bytes: Uint8Array;
  crcOk: boolean;
  actualCrcHex: string;
}

export class BbsClient {
  private seq = 1;
  private readonly nextSequence: () => number;
  private pending = new Map<number, (res: B1Response) => void>();
  private unsub: (() => void) | null = null;
  private readonly timeoutMs: number;
  private authenticatedSession = false;

  constructor(
    public transport: BbsTransport,
    options: { timeoutMs?: number; nextSequence?: () => number } = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 45000;
    this.nextSequence = options.nextSequence ?? (() => this.seq++);
  }

  /** True only after this session's PASS frame was accepted by the BBS. */
  get authenticated(): boolean {
    return this.authenticatedSession;
  }

  setTransport(next: BbsTransport): void {
    this.unsub?.();
    this.unsub = null;
    this.pending.clear();
    this.authenticatedSession = false;
    this.transport = next;
  }

  async connect(): Promise<void> {
    if (!this.unsub) {
      this.unsub = this.transport.onLine((line) => {
        const res = parseB1Response(line);
        if (!res) return;
        const waiter = this.pending.get(res.seq);
        if (waiter) {
          this.pending.delete(res.seq);
          waiter(res);
        }
      });
    }
    if (this.transport.status !== 'connected') {
      await this.transport.connect();
    }
  }

  async disconnect(): Promise<void> {
    this.unsub?.();
    this.unsub = null;
    this.pending.clear();
    this.authenticatedSession = false;
    await this.transport.disconnect();
  }

  async sendCommand(cmd: string, args?: string): Promise<B1Response> {
    if (!this.unsub || this.transport.status !== 'connected') {
      await this.connect();
    }
    const seq = this.nextSequence();
    const line = formatB1Command(cmd, seq, args);

    return new Promise<B1Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`Timeout waiting for ${cmd} (seq=${seq})`));
      }, this.timeoutMs);

      this.pending.set(seq, (res) => {
        clearTimeout(timer);
        resolve(res);
      });

      this.transport.sendLine(line).catch((err) => {
        clearTimeout(timer);
        this.pending.delete(seq);
        reject(err);
      });
    });
  }

  private async requireOk(cmd: string, args?: string): Promise<B1Response> {
    const res = await this.sendCommand(cmd, args);
    if (!res.ok) {
      throw new Error(`${cmd} failed: ${res.payload || 'ERR'}`);
    }
    return res;
  }

  async hello(): Promise<BbsHelloInfo> {
    const res = await this.requireOk('HELLO');
    const kv = parseKv(res.payload);
    return {
      version: kv.v ?? '1',
      lang: kv.lang ?? 'en',
      access: kv.acc ?? 'open',
      unreadMail: Number(kv.mail ?? 0),
      pendingTurns: Number(kv.turn ?? 0),
      boardsCount: Number(kv.b ?? 0),
      nodeName: kv.n ?? 'ZephBBS',
      motd: kv.m ?? '',
    };
  }

  async nodeInfo(): Promise<BbsNodeTelemetry> {
    const res = await this.requireOk('NODE');
    const kv = parseKv(res.payload);
    return {
      name: kv.n ?? 'Node',
      batteryMv: Number(kv.mv ?? 0),
      uptimeSecs: Number(kv.up ?? 0),
      neighbors: Number(kv.nb ?? 0),
      snrDb: kv.snr ?? '0.0',
      rssiDbm: Number(kv.rssi ?? 0),
      hops: Number(kv.h ?? 0),
    };
  }

  /**
   * Private-BBS login as the firmware expects it: `@B1:PASS:<seq>:<password>`, sent once.
   * Never retried here; 4 wrong passwords within 180 s lock the node and PASS uses the
   * shared 12-per-30-s budget, so the caller decides when to try again.
   */
  async pass(password: string): Promise<void> {
    if (password.length === 0) {
      throw new RangeError('Escribí la contraseña de la BBS.');
    }
    if (password.length > PASS_MAX_LENGTH) {
      throw new RangeError(`La contraseña no puede superar los ${PASS_MAX_LENGTH} caracteres.`);
    }
    if (/[:\r\n]/.test(password)) {
      throw new RangeError('La contraseña no puede contener dos puntos ni saltos de línea.');
    }

    const res = await this.sendCommand('PASS', password);
    if (!res.ok) {
      const code = res.payload || 'REFUSED';
      throw new BbsAuthError(
        code,
        Object.prototype.hasOwnProperty.call(passRefusals, code)
          ? passRefusals[code]!
          : 'La BBS rechazó la contraseña.',
      );
    }
    this.authenticatedSession = true;
  }

  async listBoards(page = 1): Promise<BbsBoardSummary[]> {
    const res = await this.requireOk('LIST', `boards:${page}`);
    if (!res.payload) return [];
    return res.payload.split('|').map((item) => {
      const [idStr, name, cntStr] = item.split(':');
      return {
        id: Number(idStr ?? 0),
        name: name ?? '',
        postCount: Number(cntStr ?? 0),
      };
    });
  }

  async readBoard(boardId: number, page = 1): Promise<BbsPostItem[]> {
    return (await this.readBoardPage(boardId, page)).entries;
  }

  async readBoardPage(boardId: number, page = 1): Promise<BbsBoardPage> {
    const res = await this.requireOk('READ', `board:${boardId}:${page}`);
    const entries = res.payload ? res.payload.split('|').map((item) => {
      const at = item.indexOf('@');
      const head = at >= 0 ? item.slice(0, at) : '0';
      const rest = at >= 0 ? item.slice(at + 1) : item;
      const colon = rest.indexOf(':');
      const author = colon >= 0 ? rest.slice(0, colon) : 'anon';
      const text = colon >= 0 ? rest.slice(colon + 1) : rest;
      const pinned = head.endsWith('*');
      const seq = Number.parseInt(head, 10) || 0;
      return { seq, pinned, author, text };
    }) : [];
    return { page: res.page, totalPages: res.totalPages, entries };
  }

  async postBoard(boardId: number, message: string): Promise<number> {
    const res = await this.requireOk('POST', `${boardId}:${message}`);
    const kv = parseKv(res.payload);
    return Number(kv.seq ?? 0);
  }

  async listBulletins(page = 1): Promise<BbsBulletinSummary[]> {
    const res = await this.requireOk('LIST', `bulletins:${page}`);
    if (!res.payload) return [];
    return res.payload.split('|').map((item) => {
      const parts = item.split(':');
      return {
        id: Number(parts[0] ?? 0),
        key: parts[1] ?? '',
        title: parts.slice(2).join(':'),
      };
    });
  }

  async readBulletin(id: number): Promise<BbsBulletinDetail> {
    const res = await this.requireOk('READ', `bulletin:${id}`);
    const colon = res.payload.indexOf(':');
    return {
      id,
      title: colon >= 0 ? res.payload.slice(0, colon) : `Bulletin #${id}`,
      body: colon >= 0 ? res.payload.slice(colon + 1) : res.payload,
    };
  }

  async listMail(page = 1): Promise<BbsMailItem[]> {
    const res = await this.requireOk('LIST', `mail:${page}`);
    if (!res.payload) return [];
    return res.payload.split('|').map((item) => {
      const m = item.match(/^(\d+)([*_])(.*)$/);
      if (!m) return { id: 0, unread: false, from: 'unknown', preview: item };
      const id = Number(m[1]);
      const unread = m[2] === '*';
      const rest = m[3] ?? '';
      const colon = rest.indexOf(':');
      return {
        id,
        unread,
        from: colon >= 0 ? rest.slice(0, colon) : 'anon',
        preview: colon >= 0 ? rest.slice(colon + 1) : rest,
      };
    });
  }

  async readMail(id: number): Promise<BbsMailDetail> {
    const res = await this.requireOk('READ', `mail:${id}`);
    const at = res.payload.indexOf('@');
    const rest = at >= 0 ? res.payload.slice(at + 1) : res.payload;
    const colon = rest.indexOf(':');
    return {
      id,
      from: colon >= 0 ? rest.slice(0, colon) : 'anon',
      body: colon >= 0 ? rest.slice(colon + 1) : rest,
    };
  }

  async sendMail(target: string, text: string): Promise<number> {
    const res = await this.requireOk('MAIL_SEND', `${target}:${text}`);
    const kv = parseKv(res.payload);
    return Number(kv.id ?? 0);
  }

  async deleteMail(id: number): Promise<void> {
    await this.requireOk('MAIL_DEL', String(id));
  }

  async listUsers(page = 1): Promise<BbsUserSummary[]> {
    const res = await this.requireOk('LIST', `users:${page}`);
    if (!res.payload) return [];
    return res.payload.split('|').map((item) => {
      const colon = item.indexOf(':');
      const handle = colon >= 0 ? item.slice(0, colon) : item;
      const role = colon >= 0 ? item.slice(colon + 1) : '-';
      return {
        handle,
        isSysOp: role.trim().toLowerCase() === 's',
      };
    });
  }

  async listGames(page = 1): Promise<BbsGameSummary[]> {
    const res = await this.requireOk('LIST', `games:${page}`);
    if (!res.payload) return [];
    return res.payload.split('|').map((item) => {
      const m = item.match(/^([ck])(\d+)([*_])([^:]+):(\d+)$/);
      if (!m) return { id: 0, kind: 'c' as const, myTurn: false, opponent: item, status: 0 };
      return {
        kind: (m[1] === 'k' ? 'k' : 'c') as 'c' | 'k',
        id: Number(m[2]),
        myTurn: m[3] === '*',
        opponent: m[4] ?? 'bot',
        status: Number(m[5] ?? 0),
      };
    });
  }

  private parseGamePayload(payload: string, fallbackMySide: 'w' | 'b' = 'w'): BbsGameState {
    const p = payload.split(';');
    if (p[0] === 'c' && p.length >= 6) {
      const id = Number(p[1] ?? 0);
      const status = Number(p[2] ?? 0);
      const fourth = p[3] === 'b' ? 'b' : 'w';
      const fen = p.slice(5).join(';');
      const fenTurn = fen.split(' ')[1];
      const turn: 'w' | 'b' = fenTurn === 'b' ? 'b' : fenTurn === 'w' ? 'w' : fourth;
      return {
        id,
        kind: 'c',
        status,
        turn,
        mySide: fallbackMySide,
        lastMove: p[4] ?? '-',
        fenOrBoard: fen,
      };
    }
    const id = Number(p[1] ?? 0);
    const status = Number(p[2] ?? 0);
    const turn: 'w' | 'b' = p[3] === 'b' ? 'b' : 'w';
    const isFullState = p.length >= 7;
    const mySide: 'w' | 'b' = isFullState ? (p[4] === 'b' ? 'b' : 'w') : fallbackMySide;
    const lastMove = isFullState ? (p[5] ?? '-') : (p[4] ?? '-');
    const board = isFullState ? (p[6] ?? '') : (p[5] ?? '');
    return { id, kind: 'k', status, turn, mySide, lastMove, fenOrBoard: board };
  }

  async newGame(kind: 'c' | 'k', opp = 'bot', side: 'w' | 'b' = 'w'): Promise<BbsGameState> {
    const res = await this.requireOk('GAME_NEW', `${kind === 'k' ? 'ck' : 'chess'}:${opp}:${side}`);
    const kv = parseKv(res.payload);
    const id = Number(kv.id ?? 1);
    return this.gameState(kind, id);
  }

  async gameState(kind: 'c' | 'k', id: number): Promise<BbsGameState> {
    const res = await this.requireOk('GAME_STATE', `${kind === 'k' ? 'ck' : 'c'}:${id}`);
    return this.parseGamePayload(res.payload);
  }

  async gameMove(kind: 'c' | 'k', id: number, move: string, mySide: 'w' | 'b' = 'w'): Promise<BbsGameState> {
    const res = await this.requireOk('GAME_MOVE', `${kind === 'k' ? 'ck' : 'c'}:${id}:${move}`);
    return this.parseGamePayload(res.payload, mySide);
  }

  async gameResign(kind: 'c' | 'k', id: number): Promise<void> {
    await this.requireOk('GAME_RESIGN', `${kind === 'k' ? 'ck' : 'c'}:${id}`);
  }

  async doorAction(game: 'wordle' | 'hangman' | 'bj', arg = ''): Promise<string> {
    const res = await this.requireOk('DOOR', `${game}:${arg}`);
    return res.payload;
  }

  async listHof(kind: 'doors' | 'chess' | 'checkers' = 'doors'): Promise<BbsHofEntry[]> {
    const selector = kind === 'chess' ? 'chess' : kind === 'checkers' ? 'ck' : '1';
    const res = await this.requireOk('LIST', `hof:${selector}`);
    if (!res.payload) return [];
    return res.payload.split('|').map((item) => {
      const colon = item.indexOf(':');
      return {
        handle: colon >= 0 ? item.slice(0, colon) : item,
        score: Number(colon >= 0 ? item.slice(colon + 1) : 0),
      };
    });
  }

  async feeds(): Promise<BbsFeedsSnapshot> {
    const [wxRes, solRes, newsRes] = await Promise.all([
      this.requireOk('FEEDS', 'weather'),
      this.requireOk('FEEDS', 'solar'),
      this.requireOk('FEEDS', 'news'),
    ]);

    const wx = parseKv(wxRes.payload);
    const sol = parseKv(solRes.payload);

    const newsSegs = newsRes.payload.split(';');
    let source = 'RSS';
    let rawList = '';
    for (const seg of newsSegs) {
      if (seg.startsWith('src=')) source = seg.slice(4);
      else if (!seg.startsWith('old=')) rawList = rawList ? `${rawList};${seg}` : seg;
    }
    const headlines = rawList
      ? rawList.split('|').map((entry) => {
          const colon = entry.indexOf(':');
          return {
            id: Number(colon >= 0 ? entry.slice(0, colon) : 0),
            title: colon >= 0 ? entry.slice(colon + 1) : entry,
          };
        })
      : [];

    return {
      weather: {
        valid: wx.valid === '1',
        tempTenthsC: Number(wx.t ?? 0),
        humidity: Number(wx.hum ?? 0),
        windTenthsKmh: Number(wx.wind ?? 0),
        precipPct: Number(wx.prec ?? 0),
        location: wx.loc ?? '-',
      },
      solar: {
        valid: sol.valid === '1',
        sfi: Number(sol.sfi ?? 0),
        sunspots: Number(sol.sn ?? 0),
        aIndex: Number(sol.a ?? 0),
        kIndex: Number(sol.k ?? 0),
        xray: sol.x ?? '-',
        band80m: sol.b80 ?? '-',
        band20m: sol.b20 ?? '-',
        band15m: sol.b15 ?? '-',
      },
      news: { source, headlines },
    };
  }

  async mediaList(page = 1): Promise<BbsMediaSummary[]> {
    const res = await this.requireOk('MEDIA_LIST', String(page));
    if (!res.payload) return [];
    return res.payload.split('|').map((item) => {
      const parts = item.split(':');
      return {
        id: Number(parts[0] ?? 0),
        kind: (parts[1] ?? 'ansi') as MediaKindName,
        sizeBytes: Number(parts[2] ?? 0),
        chunks: Number(parts[3] ?? 0),
        title: parts.slice(4).join(':'),
      };
    });
  }

  async mediaInfo(id: number): Promise<BbsMediaInfo> {
    const res = await this.requireOk('MEDIA_INFO', String(id));
    const kv = parseKv(res.payload);
    return {
      id: Number(kv.id ?? id),
      kind: (kv.k ?? 'ansi') as MediaKindName,
      sizeBytes: Number(kv.sz ?? 0),
      chunks: Number(kv.ch ?? 0),
      crcHex: (kv.crc ?? '0000').toLowerCase(),
      author: kv.by ?? 'unknown',
      title: kv.t ?? '',
    };
  }

  async mediaDownload(id: number): Promise<BbsMediaDownload> {
    const info = await this.mediaInfo(id);
    const out = new Uint8Array(info.sizeBytes);
    let offset = 0;

    for (let ch = 1; ch <= info.chunks; ch++) {
      const res = await this.requireOk('MEDIA_GET', `${id}:${ch}`);
      const slice = base64Decode(res.payload);
      const copyLen = Math.min(slice.length, info.sizeBytes - offset);
      out.set(slice.subarray(0, copyLen), offset);
      offset += copyLen;
    }

    const actualCrcHex = crc16Hex(out);
    return {
      info,
      bytes: out,
      crcOk: actualCrcHex === info.crcHex,
      actualCrcHex,
    };
  }

  async mediaUpload(
    kind: MediaKindName,
    title: string,
    bytes: Uint8Array,
    overrideCrcHex?: string,
  ): Promise<number> {
    const crc = overrideCrcHex ?? crc16Hex(bytes);
    const startRes = await this.requireOk(
      'MEDIA_PUT_START',
      `${kind}:${bytes.length}:${crc}:${title}`,
    );
    const kv = parseKv(startRes.payload);
    const slot = Number(kv.slot ?? 0);
    const totalChunks = Number(kv.ch ?? Math.ceil(bytes.length / MEDIA_CHUNK_BYTES));

    for (let ch = 1; ch <= totalChunks; ch++) {
      const slice = bytes.subarray((ch - 1) * MEDIA_CHUNK_BYTES, ch * MEDIA_CHUNK_BYTES);
      await this.requireOk('MEDIA_PUT_CHUNK', `${slot}:${ch}:${base64Encode(slice)}`);
    }

    const endRes = await this.requireOk('MEDIA_PUT_END', String(slot));
    const endKv = parseKv(endRes.payload);
    return Number(endKv.id ?? 0);
  }

  async mediaDelete(id: number): Promise<void> {
    await this.requireOk('MEDIA_DEL', String(id));
  }
}

export function verifyMediaBytes(bytes: Uint8Array, expectedCrc: number): boolean {
  return crc16Ccitt(bytes) === (expectedCrc & 0xffff);
}
