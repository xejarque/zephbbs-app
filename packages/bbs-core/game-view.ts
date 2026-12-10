// Modelo de vista de una partida de ajedrez o damas: lo que la pantalla dibuja, ya calculado.
// Puro y sin dependencias de UI: las jugadas legales salen del mismo motor que valida el envío.

import { checkersLegalMoves, chessInCheck, chessLegalMoves, parseCheckersBoard, parseChessFen } from './game-rules.ts';
import { type BoardCell, expandCheckersBoard, expandChessFen } from './protocol.ts';

/** Identificador de pieza para el dibujo: bando (w/b) + tipo. Ajedrez p n b r q k; damas c (ficha) d (dama). */
export type PieceId = string;

export interface BoardCellView {
  coord: string;
  dark: boolean;
  piece: PieceId; // '' si la casilla está vacía
  ariaLabel: string;
  isLast: boolean; // origen o destino de la última jugada
  isCheck: boolean; // rey en jaque
  /** Casillas desde las que se puede llegar aquí, separadas por espacios y con espacio a cada lado. */
  reach: string;
  selectable: boolean; // pieza propia con alguna jugada legal
  fileLabel: string; // letra de columna en la fila de abajo
  rankLabel: string; // número de fila en la columna de la izquierda
}

export interface BoardRowView {
  rankLabel: string;
  cells: BoardCellView[];
}

export interface GameView {
  rows: BoardRowView[];
  /** false si el estado no se pudo leer: el tablero no sabe qué es legal y deja elegir cualquier casilla. */
  legalKnown: boolean;
  flipped: boolean;
  myTurn: boolean;
  inCheck: boolean;
  capturedByMe: PieceId[];
  capturedByThem: PieceId[];
  /** Ventaja de material en puntos (ajedrez) o fichas (damas): positivo si vas por delante. */
  advantage: number;
  banner: string;
  bannerTone: 'info' | 'turn' | 'wait' | 'win' | 'lose' | 'draw' | 'check';
}

export interface GameStateInput {
  kind: 'c' | 'k';
  status: number;
  turn: 'w' | 'b';
  mySide: 'w' | 'b';
  lastMove: string;
  fenOrBoard: string;
}

const CHESS_NAMES: Record<string, string> = {
  k: 'rey', q: 'dama', r: 'torre', b: 'alfil', n: 'caballo', p: 'peón',
};
const CHECKERS_NAMES: Record<string, string> = { c: 'ficha', d: 'dama' };

const START_COUNTS: Record<string, number> = { p: 8, n: 2, b: 2, r: 2, q: 1 };
const POINTS: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9 };
const CAPTURE_ORDER = ['q', 'r', 'b', 'n', 'p'];

function pieceIdOf(kind: 'c' | 'k', piece: string): PieceId {
  if (!piece) return '';
  if (kind === 'c') return `${piece === piece.toUpperCase() ? 'w' : 'b'}${piece.toLowerCase()}`;
  return `${piece.toLowerCase()}${piece === piece.toUpperCase() ? 'd' : 'c'}`;
}

function pieceName(kind: 'c' | 'k', id: PieceId): string {
  const type = id[1] ?? '';
  const side = id[0] === 'w' ? 'blanca' : 'negra';
  if (kind === 'c') return `${CHESS_NAMES[type] ?? type} ${id[0] === 'w' ? 'blanco' : 'negro'}`;
  return `${CHECKERS_NAMES[type] ?? type} ${side}`;
}

/** Casillas del camino de la última jugada (`e2e4`, `e7e8q`, `a1c3e5`). */
function lastMoveSquares(lastMove: string): Set<string> {
  const out = new Set<string>();
  const clean = lastMove.toLowerCase().replace(/[-x\s]/g, '');
  for (let i = 0; i + 1 < clean.length; i += 2) {
    const sq = clean.slice(i, i + 2);
    if (/^[a-h][1-8]$/.test(sq)) out.add(sq);
  }
  return out;
}

function countPieces(cells: BoardCell[], kind: 'c' | 'k'): Map<PieceId, number> {
  const counts = new Map<PieceId, number>();
  for (const c of cells) {
    const id = pieceIdOf(kind, c.piece);
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

function capturedPieces(cells: BoardCell[], kind: 'c' | 'k'): { white: PieceId[]; black: PieceId[]; points: number } {
  const counts = countPieces(cells, kind);
  const white: PieceId[] = []; // piezas blancas que ya no están
  const black: PieceId[] = [];
  if (kind === 'c') {
    let points = 0;
    for (const type of CAPTURE_ORDER) {
      const w = counts.get(`w${type}`) ?? 0;
      const b = counts.get(`b${type}`) ?? 0;
      for (let i = w; i < START_COUNTS[type]!; i++) white.push(`w${type}`);
      for (let i = b; i < START_COUNTS[type]!; i++) black.push(`b${type}`);
      points += (w - b) * POINTS[type]!;
    }
    return { white, black, points };
  }
  const whiteLeft = (counts.get('wc') ?? 0) + (counts.get('wd') ?? 0);
  const blackLeft = (counts.get('bc') ?? 0) + (counts.get('bd') ?? 0);
  for (let i = whiteLeft; i < 12; i++) white.push('wc');
  for (let i = blackLeft; i < 12; i++) black.push('bc');
  return { white, black, points: whiteLeft - blackLeft };
}

interface LegalMap {
  reach: Map<string, Set<string>>; // destino -> orígenes
  movable: Set<string>; // orígenes con alguna jugada
}

function legalMapOf(moves: string[], kind: 'c' | 'k'): LegalMap {
  const reach = new Map<string, Set<string>>();
  const movable = new Set<string>();
  for (const m of moves) {
    const from = m.slice(0, 2);
    const to = kind === 'c' ? m.slice(2, 4) : m.slice(-2);
    movable.add(from);
    if (!reach.has(to)) reach.set(to, new Set());
    reach.get(to)!.add(from);
  }
  return { reach, movable };
}

function kingSquare(cells: BoardCell[], side: 'w' | 'b'): string {
  const target = side === 'w' ? 'K' : 'k';
  return cells.find((c) => c.piece === target)?.coord ?? '';
}

export function buildGameView(game: GameStateInput): GameView {
  const cells = game.kind === 'c' ? expandChessFen(game.fenOrBoard) : expandCheckersBoard(game.fenOrBoard);
  const active = game.status === 0;
  const myTurn = active && game.turn === game.mySide;

  let legal: LegalMap | null = null;
  let legalKnown = true;
  let inCheck = false;
  if (game.kind === 'c') {
    const pos = parseChessFen(game.fenOrBoard);
    if (!pos) legalKnown = false;
    else {
      if (myTurn) legal = legalMapOf(chessLegalMoves(pos), 'c');
      inCheck = active && chessInCheck(pos, game.turn === 'w' ? 0 : 1);
    }
  } else {
    const pos = parseCheckersBoard(game.fenOrBoard, game.turn);
    if (!pos) legalKnown = false;
    else if (myTurn) legal = legalMapOf(checkersLegalMoves(pos), 'k');
  }
  if (legalKnown && !legal) legal = { reach: new Map(), movable: new Set() };

  const last = lastMoveSquares(game.lastMove);
  const checkSquare = inCheck ? kingSquare(cells, game.turn) : '';
  const flipped = game.mySide === 'b';

  const toView = (c: BoardCell, firstCol: boolean, bottomRow: boolean): BoardCellView => {
    const piece = pieceIdOf(game.kind, c.piece);
    const mine = piece !== '' && piece[0] === game.mySide;
    return {
      coord: c.coord,
      dark: c.dark,
      piece,
      ariaLabel: piece ? `${c.coord} ${pieceName(game.kind, piece)}` : `${c.coord} vacía`,
      isLast: last.has(c.coord),
      isCheck: c.coord === checkSquare,
      reach: legal ? ` ${[...(legal.reach.get(c.coord) ?? [])].join(' ')} ` : ' ',
      selectable: legalKnown ? (legal?.movable.has(c.coord) ?? false) : mine || piece !== '',
      fileLabel: bottomRow ? c.coord[0]! : '',
      rankLabel: firstCol ? c.coord[1]! : '',
    };
  };

  // `cells` viene de arriba (fila 8) a abajo; con negras se gira medio giro.
  const rows: BoardRowView[] = [];
  for (let r = 0; r < 8; r++) {
    const row = cells.slice(r * 8, (r + 1) * 8);
    const visual = flipped ? [...row].reverse() : row;
    rows.push({
      rankLabel: String(row[0]!.rank + 1),
      cells: visual.map((c, i) => toView(c, i === 0, flipped ? r === 0 : r === 7)),
    });
  }
  if (flipped) rows.reverse();

  const lost = capturedPieces(cells, game.kind);
  const mineIsWhite = game.mySide === 'w';
  const capturedByMe = mineIsWhite ? lost.black : lost.white;
  const capturedByThem = mineIsWhite ? lost.white : lost.black;
  const advantage = mineIsWhite ? lost.points : -lost.points;

  const { banner, bannerTone } = bannerOf(game, myTurn, inCheck);
  return { rows, legalKnown, flipped, myTurn, inCheck, capturedByMe, capturedByThem, advantage, banner, bannerTone };
}

function bannerOf(
  game: GameStateInput,
  myTurn: boolean,
  inCheck: boolean,
): { banner: string; bannerTone: GameView['bannerTone'] } {
  if (game.status === 1 || game.status === 2) {
    const whiteWon = game.status === 1;
    const iWon = whiteWon === (game.mySide === 'w');
    return iWon
      ? { banner: '¡Ganaste la partida!', bannerTone: 'win' }
      : { banner: `Ganan las ${whiteWon ? 'blancas' : 'negras'}`, bannerTone: 'lose' };
  }
  if (game.status === 3) return { banner: 'Tablas', bannerTone: 'draw' };
  if (inCheck) {
    return myTurn
      ? { banner: '¡Jaque! Defendé a tu rey', bannerTone: 'check' }
      : { banner: 'Jaque al rival: esperando su jugada', bannerTone: 'wait' };
  }
  return myTurn
    ? { banner: 'Es tu turno', bannerTone: 'turn' }
    : { banner: 'Esperando la jugada del rival', bannerTone: 'wait' };
}
