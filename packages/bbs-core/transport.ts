import {
  MEDIA_CHUNK_BYTES,
  SYSOP_ROLE_PROBE,
  MEDIA_MAX_BYTES,
  MEDIA_MAX_CHUNKS,
  base64Decode,
  base64Encode,
  crc16Ccitt,
  crc16Hex,
  type MediaKindName,
  mediaKindFromName,
  sanitizeMediaTitle,
  utf8Encode,
} from './protocol.ts';
import {
  checkersApplyMove,
  checkersToBoard,
  chessApplyMove,
  chessLegalMoves,
  chessToFen,
  checkersLegalMoves,
  parseCheckersBoard,
  parseChessFen,
  type CheckersPosition,
  type ChessPosition,
} from './game-rules.ts';

export type BbsTransportStatus = 'disconnected' | 'connecting' | 'connected';

/** Password of the demo private mode. Demo only: the real node authenticates per public key. */
export const MOCK_PRIVATE_PASSWORD = 'radio-73';

export type MockAccess = 'open' | 'private';

export class BbsReplyTimeout extends Error {}

/** The link dropped, was closed or was swapped before the BBS answered. */
export class BbsLinkClosedError extends Error {
  constructor() {
    super('Se cerró la conexión antes de que la BBS respondiera.');
    this.name = 'BbsLinkClosedError';
  }
}

/** The Companion said at once that it did not put the message on air. */
export class BbsSendRefusedError extends Error {
  constructor(readonly status: number) {
    super(status === 1
      ? 'El Companion no tiene esa BBS entre sus contactos.'
      : 'El Companion no pudo enviar el mensaje. Vuelve a intentarlo.');
    this.name = 'BbsSendRefusedError';
  }
}

export interface BbsTransport {
  /** Changes on disconnect or target selection, even if the same BBS is reselected. */
  readonly requestSession?: object;
  readonly singleReplyOnly?: boolean;
  /** The link sends an unconfirmed line again itself, so the client does not ask a second time. */
  readonly retransmits?: boolean;
  readonly mode: string;
  readonly status: BbsTransportStatus;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  sendLine(line: string): Promise<void>;
  onLine(cb: (line: string) => void): () => void;
  onDisconnect?(cb: () => void): () => void;
  /** A line already written that the Companion then refused to transmit. */
  onSendRefused?(cb: (line: string, error: BbsSendRefusedError) => void): () => void;
  /** A line still on its way: whoever awaits its reply waits again, at least `atLeastMs`. */
  onStillSending?(cb: (line: string, atLeastMs: number) => void): () => void;
  /** Nobody awaits the reply to this line any more: it is not retransmitted. */
  cancelLine?(line: string): void;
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

interface MockGame {
  id: number;
  kind: 'c' | 'k';
  opponent: string;
  status: number; // 0=active, 1=white win, 2=black win, 3=draw
  turn: 'w' | 'b';
  mySide: 'w' | 'b';
  lastMove: string;
  fenOrBoard: string;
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

/**
 * Demo fixtures: fixed raw bytes, so their CRC-16 and chunk counts are stable across runs.
 * The firmware has no preview, thumbnail, MIME type or dimensions for `img`/`aud`, so these bytes
 * are opaque to the BBS: a real client only ever sees size, chunk count and CRC.
 */

/** An 8x8 24-bit BMP (uncompressed, so it is byte-exact without a compressor). 54 + 8*8*3 = 246 B. */
function demoImageBytes(): Uint8Array {
  const width = 8;
  const height = 8;
  const rowBytes = width * 3;
  const pixelBytes = rowBytes * height;
  const out = new Uint8Array(54 + pixelBytes);
  const view = new DataView(out.buffer);
  out[0] = 0x42; // 'B'
  out[1] = 0x4d; // 'M'
  view.setUint32(2, out.length, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, pixelBytes, true);
  const palette = [
    [0x0b, 0x3d, 0x91],
    [0x1c, 0x8a, 0x4d],
    [0xe8, 0xb0, 0x2a],
    [0xc2, 0x2b, 0x22],
  ];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = palette[(x + y) % palette.length]!;
      const at = 54 + (height - 1 - y) * rowBytes + x * 3;
      out[at] = b!;
      out[at + 1] = g!;
      out[at + 2] = r!;
    }
  }
  return out;
}

/** A 100-sample 8-bit mono 8 kHz WAV clip (44 + 100 = 144 B, so its last chunk is short). */
function demoAudioBytes(): Uint8Array {
  const samples = 100;
  const out = new Uint8Array(44 + samples);
  const view = new DataView(out.buffer);
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  ascii(36, 'data');
  view.setUint32(40, samples, true);
  // Two integer tones (no floating point, so every host encodes the same bytes).
  for (let i = 0; i < samples; i++) {
    const phase = (i * (i % 50 < 25 ? 9 : 5)) % 32;
    out[44 + i] = (phase < 16 ? 128 + phase * 6 : 128 - (phase - 16) * 6) & 0xff;
  }
  return out;
}


const DEMO_BANNER: MockMediaItem = {
  id: 1,
  kind: 'ansi',
  title: 'ZephBBS Banner',
  author: 'SysOp',
  bytes: utf8Encode(
    '\x1b[1;34m+------------------+\n' +
      '\x1b[1;32m|   ZEPHCORE BBS   |\n' +
      '\x1b[1;36m| LoRa  868/915MHz |\n' +
      '\x1b[1;33m|  73 de SysOp!    |\n' +
      '\x1b[1;34m+------------------+\x1b[0m\n',
  ),
};

const ESC = '\x1b[';
const sgr = (codes: string, text: string): string => `${ESC}${codes}m${text}${ESC}0m`;
const RAINBOW = ['31', '33', '32', '36', '34', '35'];

/** Demo colour ANSI art (id 4): 16-colour, bold, background and 256-colour SGR sequences. */
const DEMO_COLOR_ART: MockMediaItem = {
  id: 4,
  kind: 'ansi',
  title: 'Color Demo',
  author: 'SysOp',
  bytes: utf8Encode(
    [
      sgr('1;36', '╔══════════════════════════╗'),
      `${sgr('1;36', '║')} ${sgr('1;33', 'Z E P H C O R E')}  ${sgr('1;32', 'B B S')}   ${sgr('1;36', '║')}`,
      sgr('1;36', '╚══════════════════════════╝'),
      RAINBOW.map((c) => sgr(c, '████')).join(''),
      RAINBOW.map((c) => sgr(`1;${c}`, '▓▓▓▓')).join(''),
      `${sgr('30;42', ' OK ')} ${sgr('30;43', ' WARN ')} ${sgr('37;41', ' ERR ')} ${sgr('38;5;208', 'orange 256')}`,
      sgr('2;32', '73 de SysOp'),
    ].join('\n') + '\n',
  ),
};

/** Demo image item (id 2): deterministic 246 B BMP, 4 chunks, CRC-16 of exactly those bytes. */
const DEMO_IMAGE: MockMediaItem = {
  id: 2,
  kind: 'img',
  title: 'Mapa de cobertura',
  author: 'EA3ZEP',
  bytes: demoImageBytes(),
};

/** Demo audio item (id 3): deterministic 144 B WAV, 3 chunks with a short last one. */
const DEMO_AUDIO: MockMediaItem = {
  id: 3,
  kind: 'aud',
  title: 'Baliza C2 73',
  author: 'EA5RCA',
  bytes: demoAudioBytes(),
};

/** Demo bot: the first legal reply, deterministic so tests and screenshots do not drift. */
function firstChessReply(pos: ChessPosition): { move: string; position: ChessPosition } | null {
  const move = chessLegalMoves(pos)[0];
  const position = move ? chessApplyMove(pos, move) : null;
  return move && position ? { move, position } : null;
}

function firstCheckersReply(pos: CheckersPosition): { move: string; position: CheckersPosition } | null {
  const move = checkersLegalMoves(pos)[0];
  const position = move ? checkersApplyMove(pos, move) : null;
  return move && position ? { move, position } : null;
}

/** `BbsEngine.cpp`: the longest reply line, a PART chunk, and the payload of a single-reply list. */
const REPLY_MAX_BYTES = 160;
/** `PAGE_PARTS`: the messages a list asked whole may take. */
const PAGE_PARTS = 4;
const LIST_MAX_BYTES = 136;
const WHOLE_COMMANDS = ['HELLO', 'LIST', 'READ', 'ROOM_READ', 'FEEDS'];

/** What a part carries after its header. */
const partRoom = (seq: string): number => REPLY_MAX_BYTES - utf8Encode(`@B1:PART:${seq}:9/9:`).length;

/** The start of `text` in at most `max` UTF-8 bytes, never splitting a character. */
function cutBytes(text: string, max: number): string {
  let out = '';
  let used = 0;
  for (const char of text) {
    used += utf8Encode(char).length;
    if (used > max) break;
    out += char;
  }
  return out;
}

export class MockTransport implements BbsTransport {
  readonly mode = 'mock';
  status: BbsTransportStatus = 'disconnected';
  private listeners = new Set<(line: string) => void>();
  private readonly latencyMs: number;
  private readonly access: MockAccess;
  private authenticated = false;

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
    { id: 2, unread: false, from: 'EA3ZEP', text: 'Probando enlace directo en 868 MHz desde el repetidor.' },
  ];

  private wall = [
    { id: 3, author: 'EA3ZEP', text: 'Buena señal desde el collado.' },
    { id: 2, author: 'EA5RCA', text: '¿Probamos la antena el sábado?' },
    { id: 1, author: 'SysOp', text: '¡Bienvenidos al muro! 73.' },
  ];
  private poll = {
    id: 1,
    question: '¿Cuándo hacemos la prueba de radio?',
    options: [
      { label: 'Sábado por la tarde', votes: 3 },
      { label: 'Domingo por la mañana', votes: 2 },
    ],
    voted: false,
  };
  private profile = { nick: 'DemoUser', bio: '', lang: 'es', notify: 'off' };

  private games = new Map<string, MockGame>();
  private nextGameId = 1;
  private doorsScore = 45;
  // Door sessions mirror BbsDoors.cpp: an empty argument (or no active game) starts a new one.
  private wordleActive = false;
  private wordleTries = 0;
  private hangActive = false;
  private hangLives = 6;
  private hangGuessed = new Set<string>();
  private bjActive = false;
  private bjPlayer = 0;
  private bjDealer = 0;
  private bjDeal = 0;

  private media: MockMediaItem[] = [DEMO_BANNER];

  private uploads = new Map<number, MockUploadSlot>();
  private nextPostSeq = 3;
  private nextMailId = 3;
  private nextMediaId = 2;
  private motd = 'Bienvenidos a ZephCore BBS!';
  private news = ['ZephCore BBS Phase 4 Media OTA Ready', '868 MHz Solar Node DX Open'];
  /** The request being answered asked for whole texts. */
  private whole = false;
  private nodeName = 'V43-Repeater';

  private room = [
    { ts: 1767225000, author: 'EA5RCA', text: '¿Alguien en el collado esta tarde?' },
    { ts: 1767225600, author: 'EA3ZEP', text: 'Subo a las seis con la antena nueva.' },
    { ts: 1767226200, author: 'SysOp', text: 'Os escucho desde el repetidor. 73.' },
  ];
  private triviaIndex = -1;
  private triviaActive = false;
  private triviaStreak = 0;

  private doorTrivia(arg: string): string {
    const bank = [
      { q: '¿Qué significa QTH?', a: 'Ubicación', b: 'Potencia', c: 'Antena', ok: 'a' },
      { q: '¿Qué modulación usa LoRa?', a: 'FM', b: 'Chirp', c: 'AM', ok: 'b' },
    ];
    if (!this.triviaActive || !arg) {
      this.triviaActive = true;
      this.triviaIndex = (this.triviaIndex + 1) % bank.length;
      const q = bank[this.triviaIndex]!;
      return `${q.q} a)${q.a} b)${q.b} c)${q.c} (/trivia a|b|c)`;
    }
    this.triviaActive = false;
    const { ok } = bank[this.triviaIndex]!;
    if (arg.toLowerCase() !== ok) {
      this.triviaStreak = 0;
      return `Fallo (${ok})`;
    }
    this.doorsScore += 5;
    return `Correcto! +5pts! (racha:${++this.triviaStreak})`;
  }

  private readonly mailPaging: boolean;
  /** Board posts per reply; the firmware sends 2. Unlimited by default. */
  private readonly postsPerPage: number;
  /** Caps the wall and the room below what fits, so a demo with little in it still has pages. */
  private readonly itemsPerReply: number | undefined;

  constructor(options: { latencyMs?: number; access?: MockAccess; mediaFixtures?: boolean; mailPaging?: boolean; postsPerPage?: number; itemsPerReply?: number } = {}) {
    this.postsPerPage = options.postsPerPage ?? Number.MAX_SAFE_INTEGER;
    this.itemsPerReply = options.itemsPerReply;
    this.mailPaging = options.mailPaging ?? false;
    if (this.mailPaging) {
      this.mail.unshift({ id: 8, unread: false, from: 'EA5RCA', text: 'Primera página, fixture' });
      this.nextMailId = 9;
    }
    this.latencyMs = options.latencyMs ?? 0;
    this.access = options.access ?? 'open';
    if (options.mediaFixtures) {
      // Ids stay above the seeded banner so existing flows and their pinned ids do not move.
      this.media = [DEMO_BANNER, DEMO_IMAGE, DEMO_AUDIO, DEMO_COLOR_ART];
      this.nextMediaId = 5;
    }
  }

  async connect(): Promise<void> {
    this.status = 'connected';
  }

  async disconnect(): Promise<void> {
    this.status = 'disconnected';
    this.authenticated = false;
  }

  /** Mirrors the firmware gate: a private node refuses everything but HELLO and PASS. */
  private requiresAuth(cmd: string): boolean {
    return this.access === 'private' && !this.authenticated && cmd !== 'HELLO' && cmd !== 'PASS';
  }

  onLine(cb: (line: string) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private doorWordle(arg: string): string {
    const target = 'RADIO';
    if (!this.wordleActive || !arg) {
      this.wordleActive = true;
      this.wordleTries = 0;
      return 'Wordle 5L (6 intentos). Envia: /wordle RADIO';
    }
    if (arg.length !== 5) return 'Necesito 5 letras (/wordle ABCDE)';
    const guess = arg.toUpperCase();
    const used = [false, false, false, false, false];
    const mark = ['_', '_', '_', '_', '_'];
    for (let i = 0; i < 5; i++) {
      if (guess[i] === target[i]) {
        mark[i] = '=';
        used[i] = true;
      }
    }
    for (let i = 0; i < 5; i++) {
      if (mark[i] === '=') continue;
      for (let j = 0; j < 5; j++) {
        if (!used[j] && guess[i] === target[j]) {
          mark[i] = '?';
          used[j] = true;
          break;
        }
      }
    }
    const feedback = mark.map((m, i) => (m === '=' ? `[${guess[i]}]` : m === '?' ? `(${guess[i]})` : '_')).join('');
    this.wordleTries++;
    if (guess === target) {
      this.wordleActive = false;
      this.doorsScore += 15;
      return `${feedback} GANAS (${this.wordleTries}/6) +15pts!`;
    }
    if (this.wordleTries >= 6) {
      this.wordleActive = false;
      return `${feedback} Era: ${target}`;
    }
    return `Wordle ${this.wordleTries}/6: ${feedback}`;
  }

  private doorHangman(arg: string): string {
    const word = 'ZEPHCORE';
    if (!this.hangActive || !arg) {
      this.hangActive = true;
      this.hangLives = 6;
      this.hangGuessed = new Set();
    } else {
      const ch = arg[0]!.toUpperCase();
      if (ch >= 'A' && ch <= 'Z' && !this.hangGuessed.has(ch)) {
        this.hangGuessed.add(ch);
        if (!word.includes(ch) && this.hangLives > 0) this.hangLives--;
      }
    }
    const mask = [...word].map((ch) => (this.hangGuessed.has(ch) ? ch : '_')).join('');
    if (!mask.includes('_')) {
      this.hangActive = false;
      this.doorsScore += 10;
      return `GANAS: ${word} +10pts!`;
    }
    if (this.hangLives === 0) {
      this.hangActive = false;
      return `FIN: ${word}`;
    }
    return `${mask} (${this.hangLives}) /hangman <L>`;
  }

  /** Fixed card values so the demo and its screenshots do not drift. */
  private nextBjCard(): number {
    const deck = [10, 4, 9, 6, 8, 10, 5, 2, 7, 3, 10, 8];
    return deck[this.bjDeal++ % deck.length]!;
  }

  private doorBlackjack(arg: string): string {
    const act = arg.toLowerCase();
    if (!this.bjActive || !act || act === 'new') {
      this.bjActive = true;
      this.bjPlayer = this.nextBjCard() + this.nextBjCard();
      this.bjDealer = this.nextBjCard();
      if (this.bjPlayer === 21) {
        this.bjActive = false;
        this.doorsScore += 15;
        return 'BJ 21! +15pts!';
      }
      return `BJ You:${this.bjPlayer} D:${this.bjDealer}+ (/bj hit|stand)`;
    }
    if (act === 'hit' || act === 'h') {
      this.bjPlayer += this.nextBjCard();
      if (this.bjPlayer > 21) {
        this.bjActive = false;
        return `BJ You:${this.bjPlayer} PASAS`;
      }
      return `BJ You:${this.bjPlayer} D:${this.bjDealer}+ (/bj hit|stand)`;
    }
    if (act === 'stand' || act === 's') {
      while (this.bjDealer < 17) this.bjDealer += this.nextBjCard();
      this.bjActive = false;
      if (this.bjDealer > 21 || this.bjPlayer > this.bjDealer) {
        this.doorsScore += 10;
        return `BJ You:${this.bjPlayer} D:${this.bjDealer} GANAS +10pts!`;
      }
      if (this.bjPlayer === this.bjDealer) {
        this.doorsScore += 5;
        return `BJ You:${this.bjPlayer} D:${this.bjDealer} PUSH +5pts`;
      }
      return `BJ You:${this.bjPlayer} D:${this.bjDealer} PIERDES`;
    }
    return 'BJ /bj hit|stand';
  }

  /** A field of a single reply: cut as the firmware cuts it, unless whole texts were asked for. */
  private field(text: string, max: number): string {
    return this.whole ? text : cutBytes(text, max);
  }

  /** The items of a list: a single reply leaves out those that do not fit. */
  private list(items: string[]): string {
    if (this.whole) return items.join('|');
    let payload = '';
    for (const item of items) {
      const next = payload ? `${payload}|${item}` : item;
      if (utf8Encode(next).length < LIST_MAX_BYTES) payload = next;
    }
    return payload;
  }

  /** A list asked whole: from item `from` (1 is the first), what fills four messages, one item at least. */
  private emitItems(seq: string, from: number, items: string[], most = Number.MAX_SAFE_INTEGER): void {
    const budget = PAGE_PARTS * (partRoom(seq) - 3) - 16;
    let payload = '';
    let count = 0;
    for (const item of items.slice(from - 1)) {
      const next = payload ? `${payload}|${item}` : item;
      if (count && (count >= most || utf8Encode(next).length > budget)) break;
      payload = next;
      count++;
    }
    this.emitReply(true, seq, `${from}/${items.length}`, payload);
  }

  private emitReply(ok: boolean, seq: string, page: string, payload: string): void {
    const line = `@B1:${ok ? 'OK' : 'ERR'}:${seq}:${page}:${payload}`;
    if (utf8Encode(line).length <= REPLY_MAX_BYTES) return this.emitLine(line);
    if (!this.whole) return this.emitLine(cutBytes(line, REPLY_MAX_BYTES));
    const chunks: string[] = [];
    for (let rest = `${page}:${payload}`; rest; rest = rest.slice(chunks[chunks.length - 1]!.length)) {
      chunks.push(cutBytes(rest, partRoom(seq)));
    }
    chunks.forEach((chunk, i) => this.emitLine(`@B1:PART:${seq}:${i + 1}/${chunks.length}:${chunk}`));
  }

  protected emitLine(line: string): void {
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
    if (line === SYSOP_ROLE_PROBE) this.emitLine('SysOp only.');
    if (!line.startsWith('@B1:')) {
      return;
    }
    const parts = line.slice(4).split(':');
    const cmd = parts[0] ?? '';
    const seq = parts[1] ?? '1';
    this.whole = WHOLE_COMMANDS.includes(cmd) && parts[parts.length - 1] === 'full';

    if (this.requiresAuth(cmd)) {
      this.emitReply(false, seq, '0/0', 'AUTH_REQ');
      return;
    }

    switch (cmd) {
      case 'HELLO': {
        const unread = this.mail.filter((m) => m.unread).length;
        const turns = [...this.games.values()].filter((g) => g.status === 0 && g.turn === g.mySide).length;
        this.emitReply(
          true,
          seq,
          '1/1',
          `v=1;lang=en;acc=${this.access};mail=${unread};turn=${turns};b=${this.boards.length};rm=open;rmpk=5a5a5a5a0001;n=${this.profile.nick};m=${this.field(this.motd, 43)}`,
        );
        break;
      }

      case 'PASS': {
        const candidate = parts.slice(2).join(':');
        if (candidate.length === 0 || candidate.length > 20) {
          this.emitReply(false, seq, '0/0', 'BAD_PASS');
        } else if (candidate !== MOCK_PRIVATE_PASSWORD) {
          // A wrong password leaves the session unauthenticated; no counters are consumed here.
          this.emitReply(false, seq, '0/0', 'BAD_PASS');
        } else {
          this.authenticated = true;
          this.emitReply(true, seq, '1/1', 'authed=1');
        }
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
            this.list(this.bulletins.map((b) => `${b.id}:${b.key}:${b.title}`)),
          );
        } else if (what === 'mail' && this.whole) {
          this.emitItems(seq, Math.max(1, Number(parts[3]) || 1),
            this.mail.map((m) => `${m.id}${m.unread ? '*' : '_'}${m.from}:${cutBytes(m.text, 31)}`),
            this.mailPaging ? 2 : undefined);
        } else if (what === 'mail') {
          const page = this.mailPaging ? Math.max(1, Number(parts[3]) || 1) : 1;
          const total = this.mailPaging ? Math.max(1, Math.ceil(this.mail.length / 2)) : 1;
          const items = this.mailPaging ? this.mail.slice((page - 1) * 2, page * 2) : this.mail;
          this.emitReply(
            true,
            seq,
            `${page}/${total}`,
            items.map((m) => `${m.id}${m.unread ? '*' : '_'}${m.from}:${cutBytes(m.text, 31)}`).join('|'),
          );
        } else if (what === 'games') {
          const items = [...this.games.values()].map(
            (g) => `${g.kind}${g.id}${g.turn === g.mySide ? '*' : '_'}${g.opponent}:${g.status}`,
          );
          this.emitReply(true, seq, '1/1', this.list(items));
        } else if (what === 'hof') {
          const kind = parts[3];
          const payload = kind === 'chess'
            ? `SysOp:1360|EA3ZEP:1240|${this.profile.nick}:1200`
            : kind === 'ck' || kind === 'checkers'
              ? `EA3ZEP:1310|SysOp:1230|${this.profile.nick}:1200`
              : [['DemoUser', this.doorsScore], ['SysOp', 120], ['EA3ZEP', 85]]
                .sort((a, b) => Number(b[1]) - Number(a[1])).map((row) => row.join(':')).join('|');
          this.emitReply(true, seq, '1/1', payload);
        } else if (what === 'users') {
          this.emitReply(true, seq, '1/1', 'SysOp:s|EA3ZEP:-');
        } else if (what === 'wall') {
          const page = Number(parts[3] ?? 1);
          if (!Number.isInteger(page) || page < 1) {
            this.emitReply(false, seq, '0/0', 'BAD_ARG');
            break;
          }
          if (this.whole) {
            this.emitItems(seq, page, this.wall.map(({ id, author, text }) => `${id}@${author}:${text}`), this.itemsPerReply);
            break;
          }
          const pageSize = 2;
          const totalPages = Math.ceil(this.wall.length / pageSize);
          // Firmware clamps the slice but echoes the requested page in the reply.
          const start = (Math.min(page, totalPages) - 1) * pageSize;
          const payload = this.wall.slice(start, start + pageSize)
            .map(({ id, author, text }) => `${id}@${author}:${this.field(text, 35)}`).join('|');
          this.emitReply(true, seq, `${page}/${totalPages}`, payload);
        } else if (what === 'rooms') {
          this.emitReply(true, seq, '1/1', 'L5a5a5a5a0001:Sala del collado:0:0|R5a5a5a5a0002:Sala Montseny:540:2');
        } else if (what === 'polls') {
          const { id, question, options } = this.poll;
          let payload = `${id}:${this.field(question, 43)}:`;
          options.forEach(({ label, votes }, i) => {
            const head = `${i ? ',' : ''}${i + 1}=`;
            const tail = `(${votes})`;
            // The options share what the question leaves of a single reply.
            const share = Math.floor((LIST_MAX_BYTES - utf8Encode(payload).length) / (options.length - i));
            payload += `${head}${this.field(label, Math.max(0, share - head.length - tail.length))}${tail}`;
          });
          this.emitReply(true, seq, '1/1', payload);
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
          } else if (this.whole) {
            this.emitItems(seq, Math.max(1, Number(parts[4]) || 1),
              b.posts.map((p) => `${p.seq}${p.pinned ? '*' : ''}@${p.author}:${p.text}`), this.postsPerPage);
          } else {
            const total = Math.max(1, Math.ceil(b.posts.length / this.postsPerPage));
            const page = Math.min(total, Math.max(1, Number(parts[4]) || 1));
            const start = (page - 1) * this.postsPerPage;
            this.emitReply(
              true,
              seq,
              `${page}/${total}`,
              b.posts
                .slice(start, start + this.postsPerPage)
                .map((p) => `${p.seq}${p.pinned ? '*' : ''}@${p.author}:${this.field(p.text, 39)}`)
                .join('|'),
            );
          }
        } else if (what === 'bulletin') {
          const b = this.bulletins.find((x) => x.id === id);
          if (!b) this.emitReply(false, seq, '0/0', 'NOT_FOUND');
          else this.emitReply(true, seq, '1/1', `${b.title}:${this.field(b.body, 107)}`);
        } else if (what === 'mail') {
          const m = this.mail.find((x) => x.id === id);
          if (!m) this.emitReply(false, seq, '0/0', 'NOT_FOUND');
          else {
            m.unread = false;
            this.emitReply(true, seq, '1/1', `${m.id}@${m.from}:${this.field(m.text, 107)}`);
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
          b.posts.push({ seq: pseq, pinned: false, author: 'DemoUser', text: cutBytes(msg, 154) });
          this.emitReply(true, seq, '1/1', `seq=${pseq}`);
        }
        break;
      }

      case 'WALL_POST': {
        const text = parts.slice(2).join(':').trim().replace(/[|\r\n]/g, ' ');
        if (!text.trim()) {
          this.emitReply(false, seq, '0/0', 'BAD_ARG');
        } else {
          const id = this.wall[0]!.id + 1;
          this.wall.unshift({ id, author: this.profile.nick, text: cutBytes(text, 154) });
          this.emitReply(true, seq, '1/1', `id=${id}`);
        }
        break;
      }

      case 'ROOM_INFO':
        this.emitReply(true, seq, '1/1', `on=1;acc=open;rd=1;wr=1;n=Sala del collado;pk=5a5a5a5a0001;cnt=${this.room.length};cl=3`);
        break;

      case 'ROOM_AUTH':
        this.emitReply(true, seq, '1/1', 'authed=1');
        break;

      case 'ROOM_READ': {
        // Newest first, two per page, as the node lists them.
        const total = Math.max(1, Math.ceil(this.room.length / 2));
        const page = Math.max(1, Number(parts[2]) || 1);
        if (this.whole) {
          this.emitItems(seq, page, [...this.room].reverse().map((m) => `${m.ts}@${m.author}:${m.text}`),
            this.itemsPerReply);
          break;
        }
        const items = [...this.room].reverse().slice((page - 1) * 2, page * 2);
        this.emitReply(true, seq, `${page}/${total}`, items.map((m) => `${m.ts}@${m.author}:${this.field(m.text, 43)}`).join('|'));
        break;
      }

      case 'ROOM_POST': {
        const text = parts.slice(2).join(':').trim();
        if (!text) {
          this.emitReply(false, seq, '0/0', 'BAD_TEXT');
        } else {
          const ts = this.room.at(-1)!.ts + 60;
          this.room.push({ ts, author: this.profile.nick, text });
          this.emitReply(true, seq, '1/1', `ts=${ts}`);
        }
        break;
      }

      case 'POLL_VOTE': {
        const option = this.poll.options[Number(parts[3]) - 1];
        if (Number(parts[2]) !== this.poll.id || !option) {
          this.emitReply(false, seq, '0/0', 'NOT_FOUND');
        } else if (this.poll.voted) {
          this.emitReply(false, seq, '0/0', 'DUP_OR_CLOSED');
        } else {
          option.votes++;
          this.poll.voted = true;
          this.emitReply(true, seq, '1/1', 'voted');
        }
        break;
      }

      case 'PROFILE': {
        const field = parts[2];
        const value = parts.slice(3).join(':');
        if (field === 'nick' && /^@?[A-Za-z0-9_.-]{1,16}$/.test(value)) {
          this.profile.nick = value.replace(/^@/, '');
          this.emitReply(true, seq, '1/1', this.profile.nick);
        } else if (field === 'bio') {
          this.profile.bio = value;
          this.emitReply(true, seq, '1/1', 'bio');
        } else if (field === 'lang') {
          if (/^(es|ES|en|EN)$/.test(value)) {
            this.profile.lang = value.toLowerCase();
            this.emitReply(true, seq, '1/1', this.profile.lang);
          } else {
            this.emitReply(false, seq, '0/0', 'BAD_LANG');
          }
        } else if (field === 'notify' && /^(on|off|1|0)$/.test(value)) {
          this.profile.notify = value === 'on' || value === '1' ? 'on' : 'off';
          this.emitReply(true, seq, '1/1', this.profile.notify);
        } else {
          this.emitReply(false, seq, '0/0', 'BAD_ARG');
        }
        break;
      }

      case 'MAIL_SEND': {
        const target = (parts[2] ?? '').trim();
        const msg = parts.slice(3).join(':').trim();
        const known = ['sysop', 'ea3zep', this.profile.nick.toLowerCase()].includes(target.toLowerCase()) ||
          /^[0-9a-f]{12,64}$/i.test(target);
        if (!target || !msg) {
          this.emitReply(false, seq, '0/0', 'BAD_ARG');
        } else if (!known) {
          this.emitReply(false, seq, '0/0', 'NOT_FOUND');
        } else {
          const id = this.nextMailId++;
          this.mail.unshift({ id, unread: false, from: `To:${target}`, text: cutBytes(msg, 154) });
          this.emitReply(true, seq, '1/1', `id=${id}`);
        }
        break;
      }

      case 'MAIL_DEL': {
        const id = Number(parts[2] ?? 0);
        const before = this.mail.length;
        this.mail = this.mail.filter((m) => m.id !== id);
        if (this.mail.length === before) this.emitReply(false, seq, '0/0', 'NOT_FOUND');
        else this.emitReply(true, seq, '1/1', 'deleted');
        break;
      }

      case 'GAME_NEW': {
        const rawKind = parts[2] ?? 'chess';
        const kind: 'c' | 'k' = rawKind === 'ck' || rawKind === 'k' || rawKind === 'checkers' ? 'k' : 'c';
        const opp = (parts[3] ?? 'bot') || 'bot';
        const side: 'w' | 'b' = parts[4] === 'b' ? 'b' : 'w';
        const id = this.nextGameId++;
        const fenOrBoard =
          kind === 'c'
            ? 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'
            : 'wwwwwwwwwwww........bbbbbbbbbbbb';
        this.games.set(`${kind}${id}`, {
          id,
          kind,
          opponent: opp,
          status: 0,
          turn: 'w',
          mySide: side,
          lastMove: '-',
          fenOrBoard,
        });
        this.emitReply(true, seq, '1/1', `id=${id};side=${side};turn=w`);
        break;
      }

      case 'GAME_STATE': {
        const rawKind = parts[2] ?? 'c';
        const kind: 'c' | 'k' = rawKind === 'ck' || rawKind === 'k' || rawKind === 'checkers' ? 'k' : 'c';
        const id = Number(parts[3] ?? 0);
        const g = this.games.get(`${kind}${id}`);
        if (!g) {
          this.emitReply(false, seq, '0/0', 'NOT_FOUND');
        } else if (kind === 'c') {
          this.emitReply(true, seq, '1/1', `c;${g.id};${g.status};${g.mySide};${g.lastMove};${g.fenOrBoard}`);
        } else {
          this.emitReply(
            true,
            seq,
            '1/1',
            `k;${g.id};${g.status};${g.turn};${g.mySide};${g.lastMove};${g.fenOrBoard}`,
          );
        }
        break;
      }

      case 'GAME_MOVE': {
        const rawKind = parts[2] ?? 'c';
        const kind: 'c' | 'k' = rawKind === 'ck' || rawKind === 'k' || rawKind === 'checkers' ? 'k' : 'c';
        const id = Number(parts[3] ?? 0);
        const mv = (parts[4] ?? '').trim();
        const g = this.games.get(`${kind}${id}`);
        if (!g || !mv) {
          this.emitReply(false, seq, '0/0', 'NOT_FOUND');
        } else if (g.status !== 0) {
          this.emitReply(false, seq, '0/0', 'GAME_OVER');
        } else if (kind === 'c') {
          // Same rules as the firmware: an illegal move is refused and the position is untouched.
          const pos = parseChessFen(g.fenOrBoard);
          const next = pos ? chessApplyMove(pos, mv) : null;
          if (!next) {
            this.emitReply(false, seq, '0/0', 'ILLEGAL_MOVE');
          } else {
            g.lastMove = mv.toLowerCase();
            this.emitReply(
              true,
              seq,
              '1/1',
              `c;${g.id};${g.status};${next.turn === 0 ? 'w' : 'b'};${g.lastMove};${chessToFen(next)}`,
            );
            // The firmware's bot answers after the reply; the demo's answers right away.
            const bot = g.opponent === 'bot' ? firstChessReply(next) : null;
            g.fenOrBoard = chessToFen(bot?.position ?? next);
            if (bot) g.lastMove = bot.move;
            g.turn = (bot?.position ?? next).turn === 0 ? 'w' : 'b';
          }
        } else {
          const pos = parseCheckersBoard(g.fenOrBoard, g.turn);
          const next = pos ? checkersApplyMove(pos, mv) : null;
          if (!next) {
            this.emitReply(false, seq, '0/0', 'ILLEGAL_MOVE');
          } else {
            g.lastMove = mv.toLowerCase();
            this.emitReply(
              true,
              seq,
              '1/1',
              `k;${g.id};${g.status};${next.turn === 0 ? 'w' : 'b'};${g.lastMove};${checkersToBoard(next)}`,
            );
            const bot = g.opponent === 'bot' ? firstCheckersReply(next) : null;
            g.fenOrBoard = checkersToBoard(bot?.position ?? next);
            if (bot) g.lastMove = bot.move;
            g.turn = (bot?.position ?? next).turn === 0 ? 'w' : 'b';
          }
        }
        break;
      }

      case 'GAME_RESIGN': {
        const rawKind = parts[2] ?? 'c';
        const kind: 'c' | 'k' = rawKind === 'ck' || rawKind === 'k' || rawKind === 'checkers' ? 'k' : 'c';
        const id = Number(parts[3] ?? 0);
        const g = this.games.get(`${kind}${id}`);
        if (!g || g.status !== 0) {
          this.emitReply(false, seq, '0/0', 'NOT_FOUND');
        } else {
          g.status = g.mySide === 'w' ? 2 : 1;
          this.emitReply(true, seq, '1/1', 'resigned');
        }
        break;
      }

      case 'DOOR': {
        const game = (parts[2] ?? '').toLowerCase();
        const arg = (parts[3] ?? '').trim();
        const reply = game === 'wordle' ? this.doorWordle(arg) : game === 'hangman' ? this.doorHangman(arg) : game === 'bj' ? this.doorBlackjack(arg) : game === 'trivia' ? this.doorTrivia(arg) : null;
        if (reply === null) this.emitReply(false, seq, '0/0', 'BAD_DOOR');
        else this.emitReply(true, seq, '1/1', reply);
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
            `src=LoRaMesh;old=0;${this.news.map((title, i) => `${i + 1}:${this.field(title, 40)}`).join('|')}`,
          );
        } else {
          this.emitReply(true, seq, '1/1', 'wx=1;wx_old=0;sol=1;sol_old=0;rss=1;rss_n=2;rss_old=0');
        }
        break;
      }

      case 'MEDIA_LIST': {
        const pageSize = 3;
        const totalPages = Math.max(1, Math.ceil(this.media.length / pageSize));
        const requested = Number(parts[2] ?? 1);
        const page = Math.min(totalPages, Math.max(1, Number.isSafeInteger(requested) ? requested : 1));
        const list = this.media.slice((page - 1) * pageSize, page * pageSize)
          .map((m) => `${m.id}:${m.kind}:${m.bytes.length}:${Math.ceil(m.bytes.length / MEDIA_CHUNK_BYTES)}:${m.title}`)
          .join('|');
        this.emitReply(true, seq, `${page}/${totalPages}`, list);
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
        const kind = mediaKindFromName(parts[2] ?? '');
        const sz = Number(parts[3] ?? 0);
        const crcTok = parts[4] ?? '';
        const title = sanitizeMediaTitle(parts.slice(5).join(':'), 'media');
        const crc = /^[0-9a-fA-F]{1,4}$/.test(crcTok) ? Number.parseInt(crcTok, 16) : Number.NaN;
        if (!kind || !Number.isInteger(sz) || sz <= 0 || sz > MEDIA_MAX_BYTES) {
          this.emitReply(false, seq, '0/0', 'BAD_ARG');
        } else if (!Number.isFinite(crc)) {
          this.emitReply(false, seq, '0/0', 'BAD_CRC');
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
        let raw: Uint8Array | null = null;
        try {
          raw = b64 ? base64Decode(b64) : null;
        } catch {
          raw = null;
        }
        // Firmware rule: every chunk is exactly 64 B except the last one of the item.
        const expectedLen = u
          ? Math.min(MEDIA_CHUNK_BYTES, u.expectedSize - (ch - 1) * MEDIA_CHUNK_BYTES)
          : 0;
        if (
          !u ||
          !Number.isInteger(ch) ||
          ch < 1 ||
          ch > u.expectedChunks ||
          ch > MEDIA_MAX_CHUNKS ||
          !raw ||
          raw.length !== expectedLen
        ) {
          this.emitReply(false, seq, '0/0', 'CHUNK_ERR');
        } else {
          u.chunks.set(ch, raw);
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
        const item = this.media.find((x) => x.id === id);
        if (!item) {
          this.emitReply(false, seq, '0/0', 'NOT_FOUND');
        } else if (item.author !== 'DemoUser' && item.author !== 'SysOp') {
          // Demo stands in for a non-SysOp caller deleting another author's item.
          this.emitReply(false, seq, '0/0', 'FORBIDDEN');
        } else {
          this.media = this.media.filter((x) => x.id !== id);
          this.emitReply(true, seq, '1/1', 'deleted');
        }
        break;
      }

      default:
        this.emitReply(false, seq, '0/0', 'UNKNOWN_CMD');
        break;
    }
  }
}
