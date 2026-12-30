import {
  type B1Response,
  MEDIA_CHUNK_BYTES,
  MEDIA_CHUNK_FIELD_MAX_CHARS,
  MEDIA_MAX_BYTES,
  MEDIA_MAX_CHUNKS,
  type MediaKindName,
  base64Decode,
  base64Encode,
  crc16Ccitt,
  crc16Hex,
  formatB1Command,
  formatMediaChunkArgs,
  mediaKindFromName,
  parseB1Response,
  SYSOP_ROLE_PROBE,
  isSysOpProbeSuccess,
  isSysOpReply,
  assertLineFits,
  assertTextFits,
  mailTextMax,
  postTextMax,
  wholeArgs,
  parseKv,
  sanitizeMediaTitle,
  splitMediaChunks,
} from './protocol.ts';
import { B1Reassembler, parseB1Part } from './multipart.ts';
import { ItemPages } from './pages.ts';
import { checkMove, parseCheckersBoard, parseChessFen } from './game-rules.ts';
import { BbsLinkClosedError, BbsReplyTimeout, type BbsTransport } from './transport.ts';

export const PASS_MAX_LENGTH = 16;

const passRefusals: Record<string, string> = {
  AUTH_REQ: 'Inicia sesión para continuar.',
  BAD_PASS: 'Contraseña incorrecta.',
  BANNED: 'Tu indicativo está bloqueado en esta BBS.',
  RATE_LIMIT: 'Demasiados intentos fallidos. Espera unos minutos antes de reintentar.',
};

/** Refusals of the private-BBS PASS frame, in Spanish and without the password. */
export class BbsAuthError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'BbsAuthError';
  }
}

/** Jugada rechazada por la app antes de enviarla: no gasta ningún paquete LoRa. */
export type BbsMoveRefusal = 'illegal' | 'not-your-turn' | 'game-over' | 'incomplete' | 'ambiguous';

export class BbsMoveError extends Error {
  constructor(public readonly reason: BbsMoveRefusal, message: string) {
    super(message);
    this.name = 'BbsMoveError';
  }
}

/** Firmware refusals of GAME_MOVE, in Spanish for the player. */
const MOVE_ERRORS: Record<string, string> = {
  ILLEGAL_MOVE: 'La BBS rechazó la jugada por ilegal.',
  NOT_YOUR_TURN: 'No es tu turno.',
  GAME_OVER: 'La partida ya terminó.',
};

/**
 * Every media refusal the firmware names (BbsMedia.cpp `mediaErrorName`, plus the generic
 * B1 errors media commands answer), and the two guards this client cannot ask the node about.
 */
export type BbsMediaErrorCode =
  | 'BUSY'
  | 'FULL'
  | 'IO_ERR'
  | 'INCOMPLETE'
  | 'BAD_CRC'
  | 'CHUNK_ERR'
  | 'BAD_ARG'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'READ_ONLY'
  | 'AUTH_REQ'
  | 'RATE_LIMIT'
  | 'BANNED'
  | 'BAD_SIZE'
  | 'BAD_KIND'
  | 'OTHER';

const mediaRefusals: Record<BbsMediaErrorCode, string> = {
  BUSY: 'Otro usuario está subiendo un archivo. Prueba de nuevo en un minuto.',
  FULL: 'La BBS no tiene sitio para más archivos.',
  IO_ERR: 'La BBS no pudo leer o escribir el archivo.',
  INCOMPLETE: 'La BBS no recibió todos los trozos del archivo.',
  BAD_CRC: 'El archivo llegó dañado: la suma de comprobación no coincide.',
  CHUNK_ERR: 'La BBS rechazó un trozo del archivo.',
  BAD_ARG: 'La BBS rechazó los datos del archivo.',
  FORBIDDEN: 'Ese archivo es de otro usuario.',
  NOT_FOUND: 'Ese archivo ya no está en la BBS.',
  READ_ONLY: 'Esta BBS no admite subir archivos.',
  AUTH_REQ: 'Inicia sesión para subir archivos.',
  RATE_LIMIT: 'Demasiadas peticiones seguidas. Espera unos segundos.',
  BANNED: 'Tu indicativo está bloqueado en esta BBS.',
  BAD_SIZE: 'La BBS anunció un tamaño de archivo que no se corresponde con sus trozos.',
  BAD_KIND: 'La BBS anunció un tipo de archivo que esta app no conoce.',
  OTHER: 'La BBS rechazó la operación con archivos.',
};

/** A media refusal, typed by the firmware's own error code. Never a silent partial result. */
export class BbsMediaError extends Error {
  constructor(
    public readonly code: BbsMediaErrorCode,
    message: string,
    public readonly detail: {
      id?: number;
      expectedCrcHex?: string;
      actualCrcHex?: string;
    } = {},
  ) {
    super(message);
    this.name = 'BbsMediaError';
  }
}

function mediaRefusal(code: string, payload: string, id?: number): BbsMediaError {
  const known = Object.prototype.hasOwnProperty.call(mediaRefusals, code)
    ? (code as BbsMediaErrorCode)
    : 'OTHER';
  // The firmware code stays in the message so callers and logs can name it exactly.
  const text = known === 'OTHER' ? mediaRefusals.OTHER : `${mediaRefusals[known]} (${code})`;
  return new BbsMediaError(known, text, id === undefined ? {} : { id });
}

export interface BbsHelloInfo {
  version: string;
  lang: string;
  access: string;
  unreadMail: number;
  pendingTurns: number;
  boardsCount: number;
  /** The caller's own handle on this BBS; the station's name comes in NODE. */
  handle: string;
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
    /** The node could not refresh it lately. */
    old: boolean;
    tempTenthsC: number;
    humidity: number;
    windTenthsKmh: number;
    precipPct: number;
    location: string;
  };
  solar: {
    valid: boolean;
    old: boolean;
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
  /** The item's exact bytes. A download that does not verify throws instead of returning. */
  bytes: Uint8Array;
  crcOk: true;
  /** The CRC-16/CCITT this client computed; equal to `info.crcHex` by construction. */
  actualCrcHex: string;
}

/** Caller-chosen kind, title and bytes for an upload; `expectedCrcHex` overrides the computed CRC. */
export interface BbsMediaUploadRequest {
  kind: MediaKindName;
  title: string;
  bytes: Uint8Array;
  expectedCrcHex?: string;
}

const gameKey = (kind: 'c' | 'k', id: number): string => `${kind}:${id}`;

/** Checkers paths travel without separators (`b6c5`, `a1c3e5`); chess moves are sent as typed. */
function unvalidatedMove(kind: 'c' | 'k', move: string): string {
  const typed = move.trim();
  return kind === 'k' ? typed.toLowerCase().replace(/[-x\s]/g, '') : typed;
}

/** Clients sharing a link share its count, so a late reply to one never answers another. */
const sequences = new WeakMap<BbsTransport, number>();

function nextOnLink(transport: BbsTransport): number {
  const seq = (sequences.get(transport) ?? 0) + 1;
  sequences.set(transport, seq);
  return seq;
}

interface PendingRequest {
  answer(res: B1Response): void;
  fail(error: Error): void;
  /** A part of a long answer arrived, or the line is still on its way: the full waiting time starts again. */
  keepWaiting(atLeastMs?: number): void;
}

/**
 * Asks READ for whole texts. A firmware that can sends them in several parts; an older one
 * ignores this and answers with its shortened single reply.
 */
const WHOLE_TEXT = ':1:full';

export class BbsClient {
  /** Last state read or answered per game on this link; stale after the rival moves until refreshed. */
  private readonly knownGames = new Map<string, BbsGameState>();

  private readonly nextSequence: () => number;
  private pending = new Map<number, PendingRequest>();
  private readonly reassembler = new B1Reassembler();
  private readonly itemPages = new ItemPages();
  private unsub: (() => void) | null = null;
  private readonly timeoutMs: number;
  /** The link session whose PASS was accepted; a reconnect or another BBS starts a new one. */
  private authenticatedOn: { session: object | undefined } | null = null;
  /** Goes up when the link closes: commands issued before are never sent on the next one. */
  private generation = 0;
  private abortSysOp: (() => void) | null = null;
  private nextMediaRequestAt = 0;
  private readonly serialize: boolean;
  private queue: Promise<unknown> = Promise.resolve();
  private deletingPost = false;
  private sysOpRequestPending = false;
  private deleteReplyUncertain = false;

  constructor(
    public transport: BbsTransport,
    options: { timeoutMs?: number; nextSequence?: () => number; serialize?: boolean } = {},
  ) {
    this.serialize = options.serialize ?? false;
    this.timeoutMs = options.timeoutMs ?? 45000;
    this.nextSequence = options.nextSequence ?? (() => nextOnLink(this.transport));
  }

  /** True only after this session's PASS frame was accepted by the BBS. */
  get authenticated(): boolean {
    return this.authenticatedOn !== null && this.authenticatedOn.session === this.transport.requestSession;
  }

  setTransport(next: BbsTransport): void {
    this.unsub?.();
    this.unsub = null;
    this.abandonRequests();
    this.transport = next;
  }

  private abandonRequests(): void {
    this.generation++;
    this.authenticatedOn = null;
    for (const request of [...this.pending.values()]) request.fail(new BbsLinkClosedError());
    this.abortSysOp?.();
  }

  private assertSameLink(generation: number): void {
    if (generation !== this.generation) throw new BbsLinkClosedError();
  }

  async connect(): Promise<void> {
    if (!this.unsub) {
      const { transport } = this;
      const offs = [
        transport.onLine((line) => this.receive(line)),
        transport.onDisconnect?.(() => this.abandonRequests()),
        transport.onSendRefused?.((line, error) => this.pending.get(Number(line.split(':')[2]))?.fail(error)),
        transport.onStillSending?.((line, atLeastMs) => this.pending.get(Number(line.split(':')[2]))?.keepWaiting(atLeastMs)),
      ];
      this.unsub = () => { for (const off of offs) off?.(); };
    }
    if (this.transport.status !== 'connected') {
      await this.transport.connect();
    }
  }

  private receive(line: string): void {
    const part = parseB1Part(line);
    if (part && !this.pending.has(part.seq)) return;
    const res = part ? this.reassembler.add(part, this.pending.get(part.seq)!.keepWaiting) : parseB1Response(line);
    if (res) this.pending.get(res.seq)?.answer(res);
  }

  async disconnect(): Promise<void> {
    this.unsub?.();
    this.unsub = null;
    this.abandonRequests();
    await this.transport.disconnect();
  }

  /**
   * With `serialize`, commands go out one at a time: LoRa is a single slow channel, so a second
   * request sent before the first answer arrives is lost or delays both.
   */
  sendCommand(cmd: string, args?: string, sendLine?: BbsTransport['sendLine']): Promise<B1Response> {
    return this.inTurn(() => this.dispatch(cmd, args, sendLine));
  }

  /** A queued request's timer only starts once it is handed to the link. */
  private inTurn<T>(request: () => Promise<T>): Promise<T> {
    if (!this.serialize) return request();
    const { generation } = this;
    const run = this.queue.then(() => {
      this.assertSameLink(generation);
      return request();
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async dispatch(cmd: string, args?: string, sendLine?: BbsTransport['sendLine']): Promise<B1Response> {
    if (!this.unsub || this.transport.status !== 'connected') {
      const { generation } = this;
      await this.connect();
      this.assertSameLink(generation);
    }
    const transport = this.transport;
    const session = transport.requestSession;
    try {
      return await this.attempt(cmd, args, sendLine);
    } catch (error) {
      // A fresh sequence isolates partial or late fragments from the first request.
      if (!(error instanceof BbsReplyTimeout) || transport.retransmits || !session || session !== transport.requestSession ||
          transport !== this.transport || transport.status !== 'connected' || !this.unsub ||
          !['HELLO', 'NODE', 'LIST', 'READ', 'ROOM_READ', 'FEEDS'].includes(cmd)) throw error;
      return this.attempt(cmd, args, sendLine);
    }
  }

  private attempt(cmd: string, args?: string, sendLine?: BbsTransport['sendLine']): Promise<B1Response> {
    const seq = this.nextSequence();
    const line = formatB1Command(cmd, seq, this.transport.singleReplyOnly ? args : wholeArgs(cmd, args));
    assertLineFits(line);

    return new Promise<B1Response>((resolve, reject) => {
      let sent = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const { transport } = this;
      const forget = () => {
        transport.cancelLine?.(line);
        clearTimeout(timer);
        this.pending.delete(seq);
        this.reassembler.drop(seq);
      };
      const keepWaiting = (atLeastMs = 0) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          forget();
          const Failure = sent ? BbsReplyTimeout : Error;
          reject(new Failure(`Timeout waiting for ${cmd} (seq=${seq})`));
        }, Math.max(this.timeoutMs, atLeastMs));
      };

      this.pending.set(seq, {
        keepWaiting,
        answer: (res) => {
          forget();
          resolve(res);
        },
        fail: (error) => {
          forget();
          reject(error);
        },
      });
      keepWaiting();

      (sendLine ? sendLine(line) : this.transport.sendLine(line)).then(() => { sent = true; }, (err) => {
        forget();
        reject(err);
      });
    });
  }

  /** Set when the link brings whole lists, which are asked by item instead of by page. */
  get pages(): ItemPages | undefined {
    return this.transport.singleReplyOnly ? undefined : this.itemPages;
  }

  /** A command whose refusal throws "CMD failed: CODE". */
  request(cmd: string, args?: string): Promise<B1Response> {
    return this.requireOk(cmd, args);
  }

  private async requireOk(cmd: string, args?: string, sendLine?: BbsTransport['sendLine']): Promise<B1Response> {
    const res = await this.sendCommand(cmd, args, sendLine);
    if (!res.ok) {
      throw new Error(`${cmd} failed: ${res.payload || 'ERR'}`);
    }
    return res;
  }

  async hello(): Promise<BbsHelloInfo> {
    const res = await this.requireOk('HELLO');
    const kv = parseKv(res.payload, 'm');
    return {
      version: kv.v ?? '1',
      lang: kv.lang ?? 'en',
      access: kv.acc ?? 'open',
      unreadMail: Number(kv.mail ?? 0),
      pendingTurns: Number(kv.turn ?? 0),
      boardsCount: Number(kv.b ?? 0),
      handle: kv.n ?? '',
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
      throw new RangeError('Escribe la contraseña de la BBS.');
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
    this.authenticatedOn = { session: this.transport.requestSession };
  }

  async listBoards(page?: number): Promise<BbsBoardSummary[]> {
    const boards: BbsBoardSummary[] = [];
    let pages = page ?? 1;
    for (let current = page ?? 1; current <= pages; current++) {
      const res = await this.requireOk('LIST', `boards:${current}`);
      if (page === undefined) pages = Math.min(12, res.totalPages); // the node keeps 12 at most
      if (!res.payload) continue;
      for (const item of res.payload.split('|')) {
        const [id, name, count] = item.split(':');
        boards.push({ id: Number(id ?? 0), name: name ?? '', postCount: Number(count ?? 0) });
      }
    }
    return boards;
  }

  async readBoard(boardId: number, page = 1): Promise<BbsPostItem[]> {
    return (await this.readBoardPage(boardId, page)).entries;
  }

  /** With `preview`, the texts come shortened in a single reply, which costs much less airtime. */
  async readBoardPage(
    boardId: number,
    page = 1,
    sendLine?: BbsTransport['sendLine'],
    { preview = false } = {},
  ): Promise<BbsBoardPage> {
    const read = async (args: string) => {
      const res = await this.requireOk('READ', `board:${boardId}:${args}`, sendLine);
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
    };
    const { pages } = this;
    if (preview || !pages) return read(String(page));
    return pages.read(`board:${boardId}`, page, async (first) => {
      const res = await read(`${first}:full`);
      return { total: res.totalPages, entries: res.entries };
    });
  }

  async postBoard(boardId: number, message: string): Promise<number> {
    assertTextFits(message, postTextMax(boardId));
    const res = await this.requireOk('POST', `${boardId}:${message}`);
    const kv = parseKv(res.payload);
    return Number(kv.seq ?? 0);
  }

  async listBulletins(page = 1): Promise<BbsBulletinSummary[]> {
    return (await this.listBulletinsPage(page)).entries;
  }

  async listBulletinsPage(page = 1): Promise<{ page: number; totalPages: number; entries: BbsBulletinSummary[] }> {
    const res = await this.requireOk('LIST', `bulletins:${page}`);
    const entries = res.payload ? res.payload.split('|').map((item) => {
      const parts = item.split(':');
      return {
        id: Number(parts[0] ?? 0),
        key: parts[1] ?? '',
        title: parts.slice(2).join(':'),
      };
    }) : [];
    return { page: res.page, totalPages: res.totalPages, entries };
  }

  async readBulletin(id: number): Promise<BbsBulletinDetail> {
    const res = await this.requireOk('READ', `bulletin:${id}${this.transport.singleReplyOnly ? '' : WHOLE_TEXT}`);
    const colon = res.payload.indexOf(':');
    return {
      id,
      title: colon >= 0 ? res.payload.slice(0, colon) : `Bulletin #${id}`,
      body: colon >= 0 ? res.payload.slice(colon + 1) : res.payload,
    };
  }

  async listMail(page = 1): Promise<BbsMailItem[]> {
    return (await this.listMailPage(page)).entries;
  }

  async listMailPage(page = 1, sendLine?: BbsTransport['sendLine']): Promise<{ page: number; totalPages: number; entries: BbsMailItem[] }> {
    const read = async (at: number) => {
      const res = await this.requireOk('LIST', `mail:${at}`, sendLine);
      const entries = res.payload ? res.payload.split('|').map((item) => {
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
      }) : [];
      return { page: res.page, totalPages: res.totalPages, entries };
      };
    const { pages } = this;
    if (!pages) return read(page);
    return pages.read('mail', page, async (first) => {
      const res = await read(first);
      return { total: res.totalPages, entries: res.entries };
    });
  }

  async readMail(id: number): Promise<BbsMailDetail> {
    const res = await this.requireOk('READ', `mail:${id}${this.transport.singleReplyOnly ? '' : WHOLE_TEXT}`);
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
    assertTextFits(text, mailTextMax(target));
    const res = await this.requireOk('MAIL_SEND', `${target}:${text}`);
    const kv = parseKv(res.payload);
    return Number(kv.id ?? 0);
  }

  async deleteMail(id: number): Promise<void> {
    await this.requireOk('MAIL_DEL', String(id));
  }

  async listUsers(page = 1): Promise<BbsUserSummary[]> {
    return (await this.listUsersPage(page)).entries;
  }

  async listUsersPage(page = 1): Promise<{ page: number; totalPages: number; entries: BbsUserSummary[] }> {
    const res = await this.requireOk('LIST', `users:${page}`);
    const entries = res.payload ? res.payload.split('|').map((item) => {
      const colon = item.indexOf(':');
      const handle = colon >= 0 ? item.slice(0, colon) : item;
      const role = colon >= 0 ? item.slice(colon + 1) : '-';
      return {
        handle,
        isSysOp: role.trim().toLowerCase() === 's',
      };
    }) : [];
    return { page: res.page, totalPages: res.totalPages, entries };
  }

  async isSysOp(sendLine?: BbsTransport['sendLine']): Promise<boolean> {
    return isSysOpProbeSuccess(await this.requestSysOp(SYSOP_ROLE_PROBE, sendLine));
  }

  private async requestSysOp(command: string, sendLine?: BbsTransport['sendLine']): Promise<string> {
    if (this.sysOpRequestPending) throw new Error('Ya hay una consulta SysOp en curso.');
    this.sysOpRequestPending = true;
    try {
      return await this.inTurn(() => this.askSysOp(command, sendLine));
    } finally {
      this.sysOpRequestPending = false;
    }
  }

  private async askSysOp(command: string, sendLine?: BbsTransport['sendLine']): Promise<string> {
    const probe = command === SYSOP_ROLE_PROBE;
    if (this.transport.status !== 'connected') {
      if (!probe) throw new Error('Cambió la conexión con la BBS.');
      await this.connect();
    }
    const transport = this.transport;
    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = () => {
        settled = true;
        clearTimeout(timer);
        transport.cancelLine?.(command);
        off();
        offRefused?.();
        offStillSending?.();
        this.abortSysOp = null;
      };
      const failed = () => {
        if (settled) return;
        finish();
        if (!probe) this.deleteReplyUncertain = true;
        reject(new Error(probe
          ? 'La BBS no respondió a la consulta SysOp.'
          : 'La BBS no confirmó el borrado. Actualiza el tablón para comprobarlo.'));
      };
      const off = transport.onLine((line) => {
        if (!isSysOpReply(line, probe)) return;
        finish();
        resolve(line.trim());
      });
      const offRefused = transport.onSendRefused?.((line, error) => {
        if (line !== command || settled) return;
        if (probe) return failed();
        // Refused by the Companion: nothing went on air, so no deletion is in doubt.
        finish();
        reject(error);
      });
      this.abortSysOp = failed;
      let timer = setTimeout(failed, this.timeoutMs);
      const offStillSending = transport.onStillSending?.((line, atLeastMs) => {
        if (line !== command || settled) return;
        clearTimeout(timer);
        timer = setTimeout(failed, Math.max(this.timeoutMs, atLeastMs));
      });
      Promise.resolve().then(() => sendLine ? sendLine(command) : transport.sendLine(command)).catch(failed);
    });
  }

  async deleteBoardPost(
    boardId: number,
    postId: number,
    sendLine?: BbsTransport['sendLine'],
    // The BBS modem carries @B1: frames only, so nobody can delete as SysOp through it.
    { asSysOp = true } = {},
  ): Promise<void> {
    if (!Number.isInteger(boardId) || boardId < 1 || boardId > 255 ||
        !Number.isInteger(postId) || postId < 1 || postId > 0xffffffff) {
      throw new RangeError('Identificador de tablón o publicación inválido.');
    }
    if (this.deletingPost) throw new Error('Ya hay un borrado en curso.');
    if (this.deleteReplyUncertain) {
      throw new Error('Actualiza el tablón y reconecta antes de intentar otro borrado.');
    }
    this.deletingPost = true;
    try {
      if (!asSysOp || !await this.isSysOp(sendLine)) {
        const response = await this.sendCommand('POST_DEL', boardId + ':' + postId, sendLine);
        if (!response.ok || response.payload !== 'deleted') throw new Error('La BBS no confirmó el borrado: solo puedes borrar tus publicaciones.');
        return;
      }
      const reply = await this.requestSysOp(`/sys del ${boardId} ${postId}`, sendLine);
      if (reply !== 'SysOp OK.') throw new Error(reply);
    } finally {
      this.deletingPost = false;
    }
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

  /**
   * `fourth` is the chess payload's 4th field: GAME_STATE answers the player's own side,
   * GAME_MOVE answers the side to move. Checkers always carries both explicitly.
   */
  private parseGamePayload(
    payload: string,
    fallbackMySide: 'w' | 'b' = 'w',
    chessFourth: 'side' | 'turn' = 'turn',
  ): BbsGameState {
    const p = payload.split(';');
    if (p[0] === 'c' && p.length >= 6) {
      const id = Number(p[1] ?? 0);
      const status = Number(p[2] ?? 0);
      const fourth = p[3] === 'b' ? 'b' : 'w';
      const fen = p.slice(5).join(';');
      const fenTurn = fen.split(' ')[1];
      const turn: 'w' | 'b' = fenTurn === 'b' ? 'b' : fenTurn === 'w' ? 'w' : chessFourth === 'turn' ? fourth : 'w';
      return {
        id,
        kind: 'c',
        status,
        turn,
        mySide: chessFourth === 'side' ? fourth : fallbackMySide,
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
    const state = this.parseGamePayload(res.payload, 'w', 'side');
    this.knownGames.set(gameKey(kind, id), state);
    return state;
  }

  /**
   * Sends a move only if the firmware will accept it: every attempt crosses LoRa, so an illegal,
   * out-of-turn or unfinished move is refused here with a BbsMoveError and nothing is sent.
   * The rules mirror BbsChess.cpp / BbsCheckers.cpp; the node still has the last word. Without a
   * known state of the game (never fetched on this link) the move is sent as typed, only
   * normalised to the wire format.
   */
  async gameMove(kind: 'c' | 'k', id: number, move: string, mySide: 'w' | 'b' = 'w'): Promise<BbsGameState> {
    const key = gameKey(kind, id);
    const known = this.knownGames.get(key);
    const wireMove = known ? this.validatedMove(kind, known, move) : unvalidatedMove(kind, move);
    let res: B1Response;
    try {
      res = await this.requireOk('GAME_MOVE', `${kind === 'k' ? 'ck' : 'c'}:${id}:${wireMove}`);
    } catch (err) {
      this.knownGames.delete(key); // the node disagreed: re-read the game before trying again
      const code = err instanceof Error ? /failed: (\w+)$/.exec(err.message)?.[1] : undefined;
      if (code && MOVE_ERRORS[code]) throw new Error(MOVE_ERRORS[code]);
      throw err;
    }
    const state = this.parseGamePayload(res.payload, known?.mySide ?? mySide);
    this.knownGames.set(key, state);
    return state;
  }

  private validatedMove(kind: 'c' | 'k', known: BbsGameState, move: string): string {
    if (known.status !== 0) throw new BbsMoveError('game-over', 'La partida ya terminó.');
    if (known.turn !== known.mySide) {
      throw new BbsMoveError('not-your-turn', 'No es tu turno. Actualiza la partida por si el rival ya movió.');
    }
    const position =
      kind === 'c' ? parseChessFen(known.fenOrBoard) : parseCheckersBoard(known.fenOrBoard, known.turn);
    if (!position) return unvalidatedMove(kind, move); // unreadable state: the node decides
    const checked = checkMove(kind, position, move);
    if (checked.ok) return checked.move;
    if (checked.reason === 'incomplete') {
      throw new BbsMoveError(
        'incomplete',
        `Es una captura múltiple. Toca la casilla final o escribe el camino completo: ${checked.options.join(' o ')}.`,
      );
    }
    if (checked.reason === 'ambiguous') {
      throw new BbsMoveError(
        'ambiguous',
        `Hay varias capturas con ese origen y destino. Escribe el camino completo: ${checked.options.join(' o ')}.`,
      );
    }
    throw new BbsMoveError('illegal', 'Jugada ilegal. No se envió para no gastar aire de la radio.');
  }

  async gameResign(kind: 'c' | 'k', id: number): Promise<void> {
    await this.requireOk('GAME_RESIGN', `${kind === 'k' ? 'ck' : 'c'}:${id}`);
  }

  async doorAction(game: 'wordle' | 'hangman' | 'bj' | 'trivia', arg = ''): Promise<string> {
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
        old: wx.old === '1',
        tempTenthsC: Number(wx.t ?? 0),
        humidity: Number(wx.hum ?? 0),
        windTenthsKmh: Number(wx.wind ?? 0),
        precipPct: Number(wx.prec ?? 0),
        location: wx.loc ?? '-',
      },
      solar: {
        valid: sol.valid === '1',
        old: sol.old === '1',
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
    return (await this.mediaListPage(page)).items;
  }

  async mediaListPage(page = 1): Promise<{ page: number; totalPages: number; items: BbsMediaSummary[] }> {
    const res = await this.sendMediaCommand('MEDIA_LIST', String(page));
    if (!res.ok) throw new Error(`MEDIA_LIST failed: ${res.payload || 'ERR'}`);
    const totalPages = Math.max(1, res.totalPages);
    const served = Math.min(Math.max(1, res.page), totalPages);
    const items = (res.payload ? res.payload.split('|') : []).map((item) => {
      const parts = item.split(':');
      return {
        id: Number(parts[0] ?? 0),
        // MEDIA_LIST only names the three kinds; anything else is kept distinct, not guessed.
        kind: (mediaKindFromName(parts[1] ?? '') ?? 'unknown') as MediaKindName,
        sizeBytes: Number(parts[2] ?? 0),
        chunks: Number(parts[3] ?? 0),
        title: parts.slice(4).join(':'),
      };
    });
    return { page: served, totalPages, items };
  }

  async mediaInfo(id: number, sendLine?: BbsTransport['sendLine']): Promise<BbsMediaInfo> {
    const res = await this.sendMediaCommand('MEDIA_INFO', String(id), sendLine);
    if (!res.ok) throw new Error(`MEDIA_INFO failed: ${res.payload || 'ERR'}`);
    const kv = parseKv(res.payload);
    const crcHex = (kv.crc ?? '').toLowerCase();
    if (!/^[0-9a-f]{4}$/.test(crcHex)) {
      throw new BbsMediaError('BAD_CRC', 'La BBS no anunció un CRC-16 válido para este archivo. (BAD_CRC)', { id });
    }
    return {
      id: Number(kv.id ?? id),
      kind: (mediaKindFromName(kv.k ?? '') ?? 'unknown') as MediaKindName,
      sizeBytes: Number(kv.sz ?? 0),
      chunks: Number(kv.ch ?? 0),
      crcHex,
      author: kv.by ?? 'unknown',
      title: kv.t ?? '',
    };
  }

  private async sendMediaCommand(cmd: string, args: string, sendLine?: BbsTransport['sendLine']): Promise<B1Response> {
    const { transport, generation } = this;
    if (transport.mode.startsWith('ble-')) {
      // The radio BBS's shared reply bucket replenishes one token every four seconds.
      const now = performance.now();
      const scheduled = Math.max(now, this.nextMediaRequestAt);
      this.nextMediaRequestAt = scheduled + 4000;
      if (scheduled > now) await new Promise<void>((resolve) => setTimeout(resolve, scheduled - now));
      this.assertSameLink(generation);
    }
    return this.sendCommand(cmd, args, sendLine);
  }

  /**
   * Downloads any of the three kinds (`ansi`, `img`, `aud`) as raw bytes, newest metadata included.
   * Every chunk must arrive whole and the CRC-16 must match: a mismatch is a `BbsMediaError` with
   * code `BAD_CRC`, never a partial or unverified result.
   */
  async mediaDownload(id: number, sendLine?: BbsTransport['sendLine']): Promise<BbsMediaDownload> {
    const info = await this.mediaInfo(id, sendLine);
    this.assertDownloadable(id, info);

    const out = new Uint8Array(info.sizeBytes);
    let offset = 0;

    for (let ch = 1; ch <= info.chunks; ch++) {
      const res = await this.sendMediaCommand('MEDIA_GET', `${id}:${ch}`, sendLine);
      if (!res.ok) throw mediaRefusal(res.payload || 'IO_ERR', res.payload, id);
      const slice = base64Decode(res.payload);
      const expected = Math.min(MEDIA_CHUNK_BYTES, info.sizeBytes - offset);
      if (slice.length !== expected) {
        throw new BbsMediaError(
          'CHUNK_ERR',
          `La BBS devolvió ${slice.length} B en el trozo ${ch} de ${info.chunks} (esperaba ${expected} B). (CHUNK_ERR)`,
          { id },
        );
      }
      out.set(slice, offset);
      offset += slice.length;
    }

    const actualCrcHex = crc16Hex(out);
    if (actualCrcHex !== info.crcHex) {
      throw new BbsMediaError(
        'BAD_CRC',
        `El archivo llegó dañado: CRC ${actualCrcHex} y la BBS anunció ${info.crcHex}. (BAD_CRC)`,
        { id, expectedCrcHex: info.crcHex, actualCrcHex },
      );
    }

    return { info, bytes: out, crcOk: true, actualCrcHex };
  }

  /**
   * Uploads bytes as `ansi`, `img` or `aud`: `MEDIA_PUT_START`, one `MEDIA_PUT_CHUNK` per 64 raw
   * bytes (Base64, 88 characters per frame — the firmware's own chunk size) and `MEDIA_PUT_END`
   * with the node's CRC check. Refusals surface as `BbsMediaError` with the firmware code.
   */
  async mediaUpload(
    kind: MediaKindName,
    title: string,
    bytes: Uint8Array,
    overrideCrcHex?: string,
    sendLine?: BbsTransport['sendLine'],
  ): Promise<number> {
    this.assertUploadable(kind, bytes);

    const crc = overrideCrcHex ?? crc16Hex(bytes);
    const chunks = splitMediaChunks(bytes);
    const startRes = await this.sendMediaCommand(
      'MEDIA_PUT_START',
      `${kind}:${bytes.length}:${crc}:${sanitizeMediaTitle(title)}`,
      sendLine,
    );
    if (!startRes.ok) throw mediaRefusal(startRes.payload || 'OTHER', startRes.payload);

    const kv = parseKv(startRes.payload);
    const slot = Number(kv.slot ?? 0);
    const announced = Number(kv.ch ?? chunks.length);
    if (announced !== chunks.length || chunks.length > MEDIA_MAX_CHUNKS) {
      throw new BbsMediaError(
        'BAD_SIZE',
        `La BBS espera ${announced} trozos y el archivo son ${chunks.length}. (BAD_SIZE)`,
      );
    }

    for (const [index, chunk] of chunks.entries()) {
      const b64 = base64Encode(chunk);
      if (b64.length > MEDIA_CHUNK_FIELD_MAX_CHARS) {
        throw new BbsMediaError(
          'CHUNK_ERR',
          `El trozo ${index + 1} codificado ocupa ${b64.length} caracteres y el campo admite ${MEDIA_CHUNK_FIELD_MAX_CHARS}. (CHUNK_ERR)`,
        );
      }
      const res = await this.sendMediaCommand(
        'MEDIA_PUT_CHUNK',
        formatMediaChunkArgs(slot, index + 1, chunk),
        sendLine,
      );
      if (!res.ok) throw mediaRefusal(res.payload || 'CHUNK_ERR', res.payload);
    }

    const endRes = await this.sendMediaCommand('MEDIA_PUT_END', String(slot), sendLine);
    if (!endRes.ok) throw mediaRefusal(endRes.payload || 'IO_ERR', endRes.payload);
    const endKv = parseKv(endRes.payload);
    return Number(endKv.id ?? 0);
  }

  async mediaDelete(id: number): Promise<void> {
    const res = await this.sendCommand('MEDIA_DEL', String(id));
    if (!res.ok) throw mediaRefusal(res.payload || 'IO_ERR', res.payload, id);
  }

  /** The firmware's own sanity rules for a record this app is about to reassemble. */
  private assertDownloadable(id: number, info: BbsMediaInfo): void {
    const expectedChunks = Math.ceil(info.sizeBytes / MEDIA_CHUNK_BYTES);
    if (
      info.sizeBytes <= 0 ||
      info.sizeBytes > MEDIA_MAX_BYTES ||
      info.chunks <= 0 ||
      info.chunks > MEDIA_MAX_CHUNKS ||
      info.chunks !== expectedChunks
    ) {
      throw new BbsMediaError(
        'BAD_SIZE',
        `La BBS anunció ${info.sizeBytes} B en ${info.chunks} trozos y no cuadra. (BAD_SIZE)`,
        { id },
      );
    }
    if (info.kind === ('unknown' as MediaKindName)) {
      throw new BbsMediaError('BAD_KIND', 'La BBS anunció un tipo de archivo desconocido. (BAD_KIND)', {
        id,
      });
    }
  }

  private assertUploadable(kind: MediaKindName, bytes: Uint8Array): void {
    if (kind !== 'ansi' && kind !== 'img' && kind !== 'aud') {
      throw new RangeError('Tipo de archivo desconocido: usa ansi, img o aud.');
    }
    if (bytes.length === 0) {
      throw new RangeError('El archivo no puede estar vacío.');
    }
    if (bytes.length > MEDIA_MAX_BYTES) {
      throw new RangeError(`El archivo no puede superar los ${MEDIA_MAX_BYTES} bytes.`);
    }
  }
}

export function verifyMediaBytes(bytes: Uint8Array, expectedCrc: number): boolean {
  return crc16Ccitt(bytes) === (expectedCrc & 0xffff);
}
