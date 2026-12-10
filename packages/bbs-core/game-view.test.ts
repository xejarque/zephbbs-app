import { describe, expect, test } from 'bun:test';
import { buildGameView, type GameStateInput } from './game-view.ts';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const chess = (over: Partial<GameStateInput> = {}): GameStateInput => ({
  kind: 'c', status: 0, turn: 'w', mySide: 'w', lastMove: '-', fenOrBoard: START, ...over,
});
const cell = (v: ReturnType<typeof buildGameView>, coord: string) =>
  v.rows.flatMap((r) => r.cells).find((c) => c.coord === coord)!;

describe('vista del tablero de ajedrez', () => {
  test('tu turno: solo se pueden elegir tus piezas con jugadas y se marcan los destinos', () => {
    const v = buildGameView(chess());
    expect(v.myTurn).toBe(true);
    expect(cell(v, 'e2').selectable).toBe(true);
    expect(cell(v, 'e1').selectable).toBe(false); // el rey está encerrado
    expect(cell(v, 'e7').selectable).toBe(false); // pieza rival
    expect(cell(v, 'e4').reach).toBe(' e2 ');
    expect(cell(v, 'f3').reach.split(' ').filter(Boolean).sort()).toEqual(['f2', 'g1']);
    expect(cell(v, 'e5').reach.trim()).toBe('');
  });

  test('turno del rival: nada se puede elegir ni tiene destinos', () => {
    const v = buildGameView(chess({ turn: 'b' }));
    expect(v.myTurn).toBe(false);
    expect(v.rows.flatMap((r) => r.cells).some((c) => c.selectable)).toBe(false);
    expect(v.banner).toBe('Esperando la jugada del rival');
  });

  test('con negras el tablero se gira y las coordenadas siguen al borde', () => {
    const v = buildGameView(chess({ mySide: 'b', turn: 'b' }));
    expect(v.flipped).toBe(true);
    expect(v.rows[0]!.cells[0]!.coord).toBe('h1');
    expect(v.rows[7]!.cells[7]!.coord).toBe('a8');
    expect(v.rows[7]!.cells.map((c) => c.fileLabel).join('')).toBe('hgfedcba');
    expect(v.rows[0]!.cells.map((c) => c.fileLabel).join('')).toBe('');
    expect(v.rows[0]!.cells[0]!.rankLabel).toBe('1');
  });

  test('marca la última jugada, el jaque y describe las piezas', () => {
    const fen = '4k3/8/8/8/8/8/4R3/4K3 b - - 1 1';
    const v = buildGameView(chess({ fenOrBoard: fen, turn: 'b', mySide: 'b', lastMove: 'e1e2' }));
    expect(v.inCheck).toBe(true);
    expect(cell(v, 'e8').isCheck).toBe(true);
    expect(cell(v, 'e2').isLast && cell(v, 'e1').isLast).toBe(true);
    expect(cell(v, 'e2').ariaLabel).toBe('e2 torre blanco');
    expect(v.bannerTone).toBe('check');
  });

  test('capturadas y ventaja de material', () => {
    // Las blancas han perdido un caballo; las negras, una dama y un peón.
    const fen = 'rnb1kbnr/ppp1pppp/8/8/8/8/PPPPPPPP/R1BQKBNR w KQkq - 0 1';
    const v = buildGameView(chess({ fenOrBoard: fen }));
    expect(v.capturedByMe).toEqual(['bq', 'bp']);
    expect(v.capturedByThem).toEqual(['wn']);
    expect(v.advantage).toBe(9 + 1 - 3);
  });

  test('fin de partida: mensajes para quien gana y quien pierde', () => {
    expect(buildGameView(chess({ status: 1 })).banner).toBe('¡Ganaste la partida!');
    expect(buildGameView(chess({ status: 2 })).banner).toBe('Ganan las negras');
    expect(buildGameView(chess({ status: 3 })).bannerTone).toBe('draw');
    expect(buildGameView(chess({ status: 1 })).rows.flatMap((r) => r.cells).some((c) => c.selectable)).toBe(false);
  });

  test('un estado ilegible no bloquea: deja elegir cualquier pieza', () => {
    const v = buildGameView(chess({ fenOrBoard: 'basura' }));
    expect(v.legalKnown).toBe(false);
  });
});

describe('vista del tablero de damas', () => {
  const start = 'wwwwwwwwwwww........bbbbbbbbbbbb';
  test('destinos de una ficha y orientación', () => {
    const v = buildGameView({ kind: 'k', status: 0, turn: 'w', mySide: 'w', lastMove: '-', fenOrBoard: start });
    expect(cell(v, 'a3').selectable).toBe(true);
    expect(cell(v, 'b4').reach).toBe(' a3 c3 ');
    expect(cell(v, 'a3').ariaLabel).toBe('a3 ficha blanca');
    expect(v.advantage).toBe(0);
  });

  test('captura obligatoria: solo se puede elegir la ficha que captura', () => {
    const board = 'w...b.....w.....................';
    const v = buildGameView({ kind: 'k', status: 0, turn: 'w', mySide: 'w', lastMove: '-', fenOrBoard: board });
    expect(cell(v, 'a1').selectable).toBe(true);
    expect(cell(v, 'e3').selectable).toBe(false);
    expect(cell(v, 'c3').reach).toBe(' a1 ');
  });

  test('salto múltiple: el destino es la casilla final y la última jugada marca todo el camino', () => {
    const board = 'w...b........b........b.........';
    const v = buildGameView({ kind: 'k', status: 0, turn: 'w', mySide: 'w', lastMove: 'a1c3e5', fenOrBoard: board });
    expect(cell(v, 'g7').reach).toBe(' a1 ');
    expect(cell(v, 'c3').reach.trim()).toBe(''); // c3 es un paso intermedio, no un destino
    expect(['a1', 'c3', 'e5'].every((sq) => cell(v, sq).isLast)).toBe(true);
  });
});
