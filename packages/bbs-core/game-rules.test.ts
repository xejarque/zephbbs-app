import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  checkMove,
  checkersApplyMove,
  checkersLegalMoves,
  checkersToBoard,
  chessApplyMove,
  chessLegalMoves,
  chessToFen,
  fnv1a,
  parseCheckersBoard,
  parseChessFen,
} from './game-rules';

interface Fixture {
  k: 'c' | 'k';
  pos: string;
  moves: Record<string, [string, number]>;
}

// Generado con el motor real del firmware: packages/bbs-core/rules-fixtures/generate.sh
const fixtures: Fixture[] = readFileSync(new URL('./rules-fixtures/rules.jsonl', import.meta.url), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Fixture);

describe('reglas idénticas al firmware (test diferencial)', () => {
  test('ajedrez: mismas jugadas legales y misma posición resultante en cada posición', () => {
    const chess = fixtures.filter((f) => f.k === 'c');
    expect(chess.length).toBeGreaterThan(1000);
    for (const fx of chess) {
      const pos = parseChessFen(fx.pos)!;
      expect(chessToFen(pos)).toBe(fx.pos);
      expect(chessLegalMoves(pos).sort()).toEqual(Object.keys(fx.moves).sort());
      for (const [move, [hash]] of Object.entries(fx.moves)) {
        expect(fnv1a(chessToFen(chessApplyMove(pos, move)!))).toBe(hash!);
      }
    }
  });

  test('damas: mismos caminos legales y misma posición resultante en cada posición', () => {
    const checkers = fixtures.filter((f) => f.k === 'k');
    expect(checkers.length).toBeGreaterThan(500);
    for (const fx of checkers) {
      const [board, turn] = fx.pos.split(' ') as [string, 'w' | 'b'];
      const pos = parseCheckersBoard(board, turn)!;
      expect(checkersLegalMoves(pos).sort()).toEqual(Object.keys(fx.moves).sort());
      for (const [move, [hash]] of Object.entries(fx.moves)) {
        const next = checkersApplyMove(pos, move)!;
        expect(fnv1a(`${checkersToBoard(next)} ${next.turn === 0 ? 'w' : 'b'}`)).toBe(hash!);
      }
    }
  });

  test('los fixtures cubren enroque, captura al paso, promoción y salto múltiple', () => {
    const chessMoves = fixtures.filter((f) => f.k === 'c').flatMap((f) => Object.keys(f.moves));
    expect(chessMoves.some((m) => m === 'e1g1' || m === 'e1c1' || m === 'e8g8' || m === 'e8c8')).toBe(true);
    expect(chessMoves.some((m) => m.length === 5)).toBe(true);
    const epPositions = fixtures.filter((f) => f.k === 'c' && f.pos.split(' ')[3] !== '-');
    expect(epPositions.length).toBeGreaterThan(0);
    const ckMoves = fixtures.filter((f) => f.k === 'k').flatMap((f) => Object.keys(f.moves));
    expect(ckMoves.some((m) => m.length >= 6)).toBe(true);
  });
});

describe('checkMove: lo escrito o tocado -> jugada exacta del firmware', () => {
  const start = parseChessFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1')!;

  test('rechaza sin enviar un movimiento ilegal de ajedrez', () => {
    expect(checkMove('c', start, 'e2e5')).toEqual({ ok: false, reason: 'illegal', options: [] });
    expect(checkMove('c', start, 'e7e5')).toEqual({ ok: false, reason: 'illegal', options: [] });
  });

  test('acepta una jugada legal y la normaliza', () => {
    expect(checkMove('c', start, 'E2E4')).toEqual({ ok: true, move: 'e2e4' });
    expect(checkMove('c', start, 'e2-e4')).toEqual({ ok: true, move: 'e2e4' });
  });

  test('corona a dama cuando falta el sufijo de promoción', () => {
    const pos = parseChessFen('4k3/3P4/8/8/8/8/8/4K3 w - - 0 1')!;
    expect(checkMove('c', pos, 'd7d8')).toEqual({ ok: true, move: 'd7d8q' });
    expect(checkMove('c', pos, 'd7d8n')).toEqual({ ok: true, move: 'd7d8n' });
  });

  test('damas: quita el guion y exige el camino que espera el firmware', () => {
    const pos = parseCheckersBoard('wwwwwwwwwwww........bbbbbbbbbbbb', 'w')!;
    expect(checkMove('k', pos, 'a3-b4')).toEqual({ ok: true, move: 'a3b4' });
    expect(checkMove('k', pos, 'a3-a4')).toEqual({ ok: false, reason: 'illegal', options: [] });
  });

  test('damas: con captura obligatoria no deja un paso simple', () => {
    // a1 puede capturar b2 (aterriza en c3); e3-f4 sería un paso simple, pero no se permite.
    const pos = parseCheckersBoard('w...b.....w.....................', 'w')!;
    expect(checkMove('k', pos, 'e3-f4')).toEqual({ ok: false, reason: 'illegal', options: [] });
    expect(checkMove('k', pos, 'a1-c3')).toEqual({ ok: true, move: 'a1c3' });
  });

  test('damas: salto múltiple admite origen y destino, o pide seguir si el camino está a medias', () => {
    const pos = parseCheckersBoard('w...b........b........b.........', 'w')!;
    expect(checkMove('k', pos, 'a1g7')).toEqual({ ok: true, move: 'a1c3e5g7' });
    expect(checkMove('k', pos, 'a1c3')).toMatchObject({ ok: false, reason: 'incomplete', options: ['a1c3e5g7'] });
  });
});
