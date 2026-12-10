// Reglas de ajedrez y damas idénticas a las del firmware ZephCore (BbsChess.cpp / BbsCheckers.cpp).
//
// Para qué: la BBS valida cada jugada y contesta ILLEGAL_MOVE, pero cada intento viaja por LoRa.
// La app comprueba antes de enviar para no gastar aire en jugadas que el firmware va a rechazar.
// El firmware sigue siendo la autoridad; `rules-fixtures/` contrasta este port con su motor real.

export type Side = 0 | 1; // 0 = blancas, 1 = negras

// ---------------------------------------------------------------------------------------------
// Ajedrez (sq = rank * 8 + file; rank 0 = fila 1)
// ---------------------------------------------------------------------------------------------

const P = 1, N = 2, B = 3, R = 4, Q = 5, K = 6;

export interface ChessPosition {
  board: number[]; // 64 casillas: + blancas, - negras
  turn: Side;
  castling: number; // bit0=K, bit1=Q, bit2=k, bit3=q
  ep: number; // casilla de captura al paso o -1
  halfmove: number;
  fullmove: number;
}

interface ChessMove {
  from: number;
  to: number;
  promo: number; // 0 o 2..5
}

const KNIGHT: ReadonlyArray<readonly [number, number]> = [
  [-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1],
];
const DIAG: ReadonlyArray<readonly [number, number]> = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
const ORTH: ReadonlyArray<readonly [number, number]> = [[-1, 0], [1, 0], [0, -1], [0, 1]];
const KING: ReadonlyArray<readonly [number, number]> = [
  [-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1],
];

const sqFile = (sq: number): number => sq & 7;
const sqRank = (sq: number): number => sq >> 3;
const makeSq = (r: number, f: number): number => (r << 3) | f;
const inBoard = (r: number, f: number): boolean => r >= 0 && r < 8 && f >= 0 && f < 8;
const pieceSide = (p: number): number => (p > 0 ? 0 : p < 0 ? 1 : -1);
const pieceType = (p: number): number => Math.abs(p);

const FEN_PIECES: Record<string, number> = {
  P: 1, N: 2, B: 3, R: 4, Q: 5, K: 6, p: -1, n: -2, b: -3, r: -4, q: -5, k: -6,
};
const FEN_CHARS = '.PNBRQK';

export function parseChessFen(fen: string): ChessPosition | null {
  const fields = fen.trim().split(/\s+/);
  const rows = (fields[0] ?? '').split('/');
  if (rows.length !== 8 || (fields[1] !== 'w' && fields[1] !== 'b')) return null;
  const board = new Array<number>(64).fill(0);
  for (let i = 0; i < 8; i++) {
    const rank = 7 - i;
    let file = 0;
    for (const ch of rows[i]!) {
      if (ch >= '1' && ch <= '8') {
        file += Number(ch);
      } else if (FEN_PIECES[ch] !== undefined && file < 8) {
        board[makeSq(rank, file++)] = FEN_PIECES[ch]!;
      } else {
        return null;
      }
    }
    if (file !== 8) return null;
  }
  const castlingField = fields[2] ?? '-';
  let castling = 0;
  if (castlingField.includes('K')) castling |= 1;
  if (castlingField.includes('Q')) castling |= 2;
  if (castlingField.includes('k')) castling |= 4;
  if (castlingField.includes('q')) castling |= 8;
  const epField = fields[3] ?? '-';
  let ep = -1;
  if (/^[a-h][1-8]$/.test(epField)) ep = makeSq(epField.charCodeAt(1) - 49, epField.charCodeAt(0) - 97);
  return {
    board,
    turn: fields[1] === 'w' ? 0 : 1,
    castling,
    ep,
    halfmove: Number(fields[4] ?? 0) || 0,
    fullmove: Number(fields[5] ?? 1) || 1,
  };
}

export function chessToFen(pos: ChessPosition): string {
  const rows: string[] = [];
  for (let r = 7; r >= 0; r--) {
    let row = '';
    let empty = 0;
    for (let f = 0; f < 8; f++) {
      const p = pos.board[makeSq(r, f)]!;
      if (p === 0) {
        empty++;
        continue;
      }
      if (empty) row += String(empty);
      empty = 0;
      const ch = FEN_CHARS[pieceType(p)]!;
      row += p > 0 ? ch : ch.toLowerCase();
    }
    if (empty) row += String(empty);
    rows.push(row);
  }
  let cast = '';
  if (pos.castling & 1) cast += 'K';
  if (pos.castling & 2) cast += 'Q';
  if (pos.castling & 4) cast += 'k';
  if (pos.castling & 8) cast += 'q';
  const ep = pos.ep >= 0 ? `${String.fromCharCode(97 + sqFile(pos.ep))}${sqRank(pos.ep) + 1}` : '-';
  return `${rows.join('/')} ${pos.turn === 0 ? 'w' : 'b'} ${cast || '-'} ${ep} ${pos.halfmove} ${pos.fullmove}`;
}

function isSquareAttacked(pos: ChessPosition, sq: number, bySide: Side): boolean {
  const { board } = pos;
  const r = sqRank(sq);
  const f = sqFile(sq);
  const pawnRank = bySide === 0 ? r - 1 : r + 1;
  const atkPawn = bySide === 0 ? P : -P;
  if (inBoard(pawnRank, f - 1) && board[makeSq(pawnRank, f - 1)] === atkPawn) return true;
  if (inBoard(pawnRank, f + 1) && board[makeSq(pawnRank, f + 1)] === atkPawn) return true;

  const sign = bySide === 0 ? 1 : -1;
  for (const [dr, df] of KNIGHT) {
    const nr = r + dr, nf = f + df;
    if (inBoard(nr, nf) && board[makeSq(nr, nf)] === sign * N) return true;
  }
  for (const [dr, df] of KING) {
    const nr = r + dr, nf = f + df;
    if (inBoard(nr, nf) && board[makeSq(nr, nf)] === sign * K) return true;
  }
  const slide = (dirs: ReadonlyArray<readonly [number, number]>, slider: number): boolean => {
    for (const [dr, df] of dirs) {
      let nr = r + dr, nf = f + df;
      while (inBoard(nr, nf)) {
        const p = board[makeSq(nr, nf)]!;
        if (p !== 0) {
          if (p === sign * slider || p === sign * Q) return true;
          break;
        }
        nr += dr;
        nf += df;
      }
    }
    return false;
  };
  return slide(DIAG, B) || slide(ORTH, R);
}

export function chessInCheck(pos: ChessPosition, side: Side): boolean {
  const king = side === 0 ? K : -K;
  const sq = pos.board.indexOf(king);
  return sq >= 0 && isSquareAttacked(pos, sq, (side ^ 1) as Side);
}

function pseudoMoves(pos: ChessPosition): ChessMove[] {
  const out: ChessMove[] = [];
  const { board } = pos;
  const side = pos.turn;
  const dir = side === 0 ? 1 : -1;
  const startRank = side === 0 ? 1 : 6;
  const promoRank = side === 0 ? 7 : 0;
  const push = (from: number, to: number, promo = 0): void => {
    out.push({ from, to, promo });
  };
  const pushPromos = (from: number, to: number): void => {
    for (const promo of [Q, R, B, N]) push(from, to, promo);
  };

  for (let sq = 0; sq < 64; sq++) {
    const p = board[sq]!;
    if (pieceSide(p) !== side) continue;
    const pt = pieceType(p);
    const r = sqRank(sq), f = sqFile(sq);

    if (pt === P) {
      const nr = r + dir;
      if (inBoard(nr, f) && board[makeSq(nr, f)] === 0) {
        if (nr === promoRank) {
          pushPromos(sq, makeSq(nr, f));
        } else {
          push(sq, makeSq(nr, f));
          const nr2 = r + 2 * dir;
          if (r === startRank && board[makeSq(nr2, f)] === 0) push(sq, makeSq(nr2, f));
        }
      }
      for (const df of [-1, 1]) {
        const nf = f + df;
        if (!inBoard(nr, nf)) continue;
        const tsq = makeSq(nr, nf);
        if (pieceSide(board[tsq]!) === (side ^ 1)) {
          if (nr === promoRank) pushPromos(sq, tsq);
          else push(sq, tsq);
        } else if (tsq === pos.ep) {
          push(sq, tsq);
        }
      }
    } else if (pt === N) {
      for (const [dr, df] of KNIGHT) {
        const nr = r + dr, nf = f + df;
        if (inBoard(nr, nf) && pieceSide(board[makeSq(nr, nf)]!) !== side) push(sq, makeSq(nr, nf));
      }
    } else if (pt === B || pt === R || pt === Q) {
      const dirs = pt === B ? DIAG : pt === R ? ORTH : [...ORTH, ...DIAG];
      for (const [dr, df] of dirs) {
        let nr = r + dr, nf = f + df;
        while (inBoard(nr, nf)) {
          const tsq = makeSq(nr, nf);
          const s = pieceSide(board[tsq]!);
          if (s === side) break;
          push(sq, tsq);
          if (s !== -1) break;
          nr += dr;
          nf += df;
        }
      }
    } else if (pt === K) {
      for (const [dr, df] of KING) {
        const nr = r + dr, nf = f + df;
        if (inBoard(nr, nf) && pieceSide(board[makeSq(nr, nf)]!) !== side) push(sq, makeSq(nr, nf));
      }
      const homeRank = side === 0 ? 0 : 7;
      const kBit = side === 0 ? 1 : 4;
      const qBit = side === 0 ? 2 : 8;
      const enemy = (side ^ 1) as Side;
      if (r === homeRank && f === 4 && !isSquareAttacked(pos, sq, enemy)) {
        if (
          pos.castling & kBit &&
          board[makeSq(homeRank, 5)] === 0 &&
          board[makeSq(homeRank, 6)] === 0 &&
          !isSquareAttacked(pos, makeSq(homeRank, 5), enemy) &&
          !isSquareAttacked(pos, makeSq(homeRank, 6), enemy)
        ) {
          push(sq, makeSq(homeRank, 6));
        }
        if (
          pos.castling & qBit &&
          board[makeSq(homeRank, 3)] === 0 &&
          board[makeSq(homeRank, 2)] === 0 &&
          board[makeSq(homeRank, 1)] === 0 &&
          !isSquareAttacked(pos, makeSq(homeRank, 3), enemy) &&
          !isSquareAttacked(pos, makeSq(homeRank, 2), enemy)
        ) {
          push(sq, makeSq(homeRank, 2));
        }
      }
    }
  }
  return out;
}

function applyChessUnchecked(pos: ChessPosition, mv: ChessMove): ChessPosition {
  const board = pos.board.slice();
  const p = board[mv.from]!;
  let cap = board[mv.to]!;
  const pt = pieceType(p);
  const side = pos.turn;
  const fr = sqRank(mv.from), ff = sqFile(mv.from);
  const tr = sqRank(mv.to), tf = sqFile(mv.to);

  if (pt === P && mv.to === pos.ep && cap === 0) {
    board[makeSq(fr, tf)] = 0;
    cap = side === 0 ? -P : P;
  }
  board[mv.from] = 0;
  board[mv.to] = mv.promo ? (side === 0 ? mv.promo : -mv.promo) : p;

  if (pt === K && Math.abs(tf - ff) === 2) {
    if (tf === 6) {
      board[makeSq(fr, 5)] = board[makeSq(fr, 7)]!;
      board[makeSq(fr, 7)] = 0;
    } else if (tf === 2) {
      board[makeSq(fr, 3)] = board[makeSq(fr, 0)]!;
      board[makeSq(fr, 0)] = 0;
    }
  }

  let castling = pos.castling;
  if (pt === K) castling &= side === 0 ? ~0x03 : ~0x0c;
  if (mv.from === 0 || mv.to === 0) castling &= ~0x02;
  if (mv.from === 7 || mv.to === 7) castling &= ~0x01;
  if (mv.from === 56 || mv.to === 56) castling &= ~0x08;
  if (mv.from === 63 || mv.to === 63) castling &= ~0x04;

  let ep = -1;
  if (pt === P && Math.abs(tr - fr) === 2) ep = makeSq((fr + tr) / 2, ff);

  let halfmove = pos.halfmove;
  if (pt === P || cap !== 0) halfmove = 0;
  else if (halfmove < 250) halfmove++;

  return {
    board,
    turn: (side ? 0 : 1) as Side,
    castling,
    ep,
    halfmove,
    fullmove: side === 1 ? pos.fullmove + 1 : pos.fullmove,
  };
}

function legalChessMoves(pos: ChessPosition): ChessMove[] {
  return pseudoMoves(pos).filter((mv) => !chessInCheck(applyChessUnchecked(pos, mv), pos.turn));
}

const PROMO_CHARS = ['', '', 'n', 'b', 'r', 'q'];

function chessMoveToUci(mv: ChessMove): string {
  const sq = (s: number): string => `${String.fromCharCode(97 + sqFile(s))}${sqRank(s) + 1}`;
  return `${sq(mv.from)}${sq(mv.to)}${PROMO_CHARS[mv.promo] ?? ''}`;
}

/** Jugadas legales en notación UCI (`e2e4`, `e7e8q`). */
export function chessLegalMoves(pos: ChessPosition): string[] {
  return legalChessMoves(pos).map(chessMoveToUci);
}

/** Aplica una jugada UCI legal; null si el firmware la rechazaría. */
export function chessApplyMove(pos: ChessPosition, uci: string): ChessPosition | null {
  const mv = legalChessMoves(pos).find((m) => chessMoveToUci(m) === uci.toLowerCase());
  return mv ? applyChessUnchecked(pos, mv) : null;
}

// ---------------------------------------------------------------------------------------------
// Damas inglesas 8x8 (captura obligatoria, saltos múltiples; la corona termina el salto)
// ---------------------------------------------------------------------------------------------

export interface CheckersPosition {
  board: number[]; // 32 casillas oscuras: 1 peón blanco, 2 dama blanca, -1 peón negro, -2 dama negra
  turn: Side;
}

const CK_DIRS: ReadonlyArray<readonly [number, number]> = [[1, -1], [1, 1], [-1, -1], [-1, 1]];
const darkRank = (idx: number): number => idx >> 2;
const darkFile = (idx: number): number => (idx & 3) * 2 + (darkRank(idx) & 1);
const rcToDark = (r: number, f: number): number =>
  r < 0 || r >= 8 || f < 0 || f >= 8 || ((r + f) & 1) !== 0 ? -1 : (r << 2) | (f >> 1);
const ckSide = (p: number): number => (p > 0 ? 0 : p < 0 ? 1 : -1);
const ckIsKing = (p: number): boolean => Math.abs(p) === 2;

const CK_CHARS: Record<string, number> = { w: 1, W: 2, b: -1, B: -2, '.': 0 };

/** `board32` es el tablero compacto del firmware (32 caracteres w/W/b/B/.). */
export function parseCheckersBoard(board32: string, turn: 'w' | 'b'): CheckersPosition | null {
  if (board32.length !== 32) return null;
  const board: number[] = [];
  for (const ch of board32) {
    const v = CK_CHARS[ch];
    if (v === undefined) return null;
    board.push(v);
  }
  return { board, turn: turn === 'w' ? 0 : 1 };
}

const CK_BOARD_CHARS: Record<number, string> = { 0: '.', 1: 'w', 2: 'W', [-1]: 'b', [-2]: 'B' };

export function checkersToBoard(pos: CheckersPosition): string {
  return pos.board.map((p) => CK_BOARD_CHARS[p] ?? '.').join('');
}

export interface CheckersMove {
  path: number[]; // casillas oscuras recorridas
  isJump: boolean;
}

function collectJumps(
  board: number[],
  side: Side,
  sq: number,
  piece: number,
  cur: number[],
  out: CheckersMove[],
): boolean {
  let foundAny = false;
  const r = darkRank(sq), f = darkFile(sq);
  for (const [dr, df] of CK_DIRS) {
    if (!ckIsKing(piece) && ((side === 0 && dr < 0) || (side === 1 && dr > 0))) continue;
    const mid = rcToDark(r + dr, f + df);
    const land = rcToDark(r + 2 * dr, f + 2 * df);
    if (mid < 0 || land < 0) continue;
    if (ckSide(board[mid]!) !== (side ^ 1) || board[land] !== 0) continue;
    if (cur.length >= 9) continue;

    const savedMid = board[mid]!;
    const savedSq = board[sq]!;
    board[sq] = 0;
    board[mid] = 0;
    board[land] = piece;
    cur.push(land);

    const lr = r + 2 * dr;
    const crowned = !ckIsKing(piece) && ((side === 0 && lr === 7) || (side === 1 && lr === 0));
    let sub = false;
    if (!crowned) sub = collectJumps(board, side, land, piece, cur, out);
    if (!sub) out.push({ path: cur.slice(), isJump: true });
    foundAny = true;

    cur.pop();
    board[land] = 0;
    board[mid] = savedMid;
    board[sq] = savedSq;
  }
  return foundAny;
}

function legalCheckersMoves(pos: CheckersPosition): CheckersMove[] {
  const out: CheckersMove[] = [];
  const work = pos.board.slice();
  let anyJump = false;
  for (let i = 0; i < 32; i++) {
    if (ckSide(work[i]!) !== pos.turn) continue;
    if (collectJumps(work, pos.turn, i, work[i]!, [i], out)) anyJump = true;
  }
  if (anyJump) return out;

  for (let i = 0; i < 32; i++) {
    const p = pos.board[i]!;
    if (ckSide(p) !== pos.turn) continue;
    const r = darkRank(i), f = darkFile(i);
    for (const [dr, df] of CK_DIRS) {
      if (!ckIsKing(p) && ((pos.turn === 0 && dr < 0) || (pos.turn === 1 && dr > 0))) continue;
      const dst = rcToDark(r + dr, f + df);
      if (dst >= 0 && pos.board[dst] === 0) out.push({ path: [i, dst], isJump: false });
    }
  }
  return out;
}

function applyCheckersUnchecked(pos: CheckersPosition, mv: CheckersMove): CheckersPosition {
  const board = pos.board.slice();
  let p = board[mv.path[0]!]!;
  board[mv.path[0]!] = 0;
  for (let i = 0; i + 1 < mv.path.length; i++) {
    const r1 = darkRank(mv.path[i]!), f1 = darkFile(mv.path[i]!);
    const r2 = darkRank(mv.path[i + 1]!), f2 = darkFile(mv.path[i + 1]!);
    if (Math.abs(r2 - r1) === 2) {
      const mid = rcToDark((r1 + r2) / 2, (f1 + f2) / 2);
      if (mid >= 0) board[mid] = 0;
    }
  }
  const dst = mv.path[mv.path.length - 1]!;
  const dr = darkRank(dst);
  if (p === 1 && dr === 7) p = 2;
  if (p === -1 && dr === 0) p = -2;
  board[dst] = p;
  return { board, turn: (pos.turn ? 0 : 1) as Side };
}

const sqName = (idx: number): string => `${String.fromCharCode(97 + darkFile(idx))}${darkRank(idx) + 1}`;
const pathToString = (path: number[]): string => path.map(sqName).join('');

/** Jugadas legales como camino completo sin separadores (`b6c5`, `a1c3e5`), como las espera el firmware. */
export function checkersLegalMoves(pos: CheckersPosition): string[] {
  return legalCheckersMoves(pos).map((mv) => pathToString(mv.path));
}

export function checkersApplyMove(pos: CheckersPosition, path: string): CheckersPosition | null {
  const mv = legalCheckersMoves(pos).find((m) => pathToString(m.path) === path.toLowerCase());
  return mv ? applyCheckersUnchecked(pos, mv) : null;
}

// ---------------------------------------------------------------------------------------------
// Entrada del usuario -> jugada exacta para el firmware (sin enviar nada)
// ---------------------------------------------------------------------------------------------

export type MoveCheck =
  | { ok: true; move: string }
  | { ok: false; reason: 'illegal' | 'incomplete' | 'ambiguous'; options: string[] };

/**
 * Normaliza lo escrito o tocado a la jugada que acepta el firmware.
 * - Ajedrez: `e2e4`; un peón que corona sin sufijo se corona a dama (`e7e8` -> `e7e8q`).
 * - Damas: se admiten `b6-c5` y `b6xc5`; con salto múltiple basta el origen y el destino si solo hay
 *   un camino, y si el camino escrito es un prefijo de una captura múltiple, pide seguir (`incomplete`).
 */
export function checkMove(kind: 'c' | 'k', position: ChessPosition | CheckersPosition, input: string): MoveCheck {
  const typed = input.trim().toLowerCase();
  if (kind === 'c') {
    const legal = chessLegalMoves(position as ChessPosition);
    const uci = typed.replace(/[-\s]/g, '');
    if (legal.includes(uci)) return { ok: true, move: uci };
    const promoted = legal.filter((m) => m.length === 5 && m.startsWith(uci) && uci.length === 4);
    if (promoted.length > 0) return { ok: true, move: promoted.find((m) => m.endsWith('q')) ?? promoted[0]! };
    return { ok: false, reason: 'illegal', options: [] };
  }

  const legal = checkersLegalMoves(position as CheckersPosition);
  const path = typed.replace(/[-x\s]/g, '');
  if (legal.includes(path)) return { ok: true, move: path };
  // Origen y destino: si un único camino legal los une, es esa captura.
  if (path.length === 4) {
    const matching = legal.filter((m) => m.length > 4 && m.startsWith(path.slice(0, 2)) && m.endsWith(path.slice(2)));
    if (matching.length === 1) return { ok: true, move: matching[0]! };
    if (matching.length > 1) return { ok: false, reason: 'ambiguous', options: matching };
  }
  const longer = legal.filter((m) => m.length > path.length && m.startsWith(path));
  if (path.length >= 4 && longer.length > 0) return { ok: false, reason: 'incomplete', options: longer };
  return { ok: false, reason: 'illegal', options: [] };
}

/** Hash FNV-1a usado por los fixtures para comparar posiciones sin guardarlas enteras. */
export function fnv1a(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i) & 0xff;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
