import { describe, expect, test } from 'bun:test';
import { BbsClient, BbsMoveError, MockTransport } from './index.ts';

/** Mock transport that records every frame the client puts on the air. */
class RecordingTransport extends MockTransport {
  readonly sent: string[] = [];
  override async sendLine(line: string): Promise<void> {
    this.sent.push(line);
    return super.sendLine(line);
  }
  moveFrames(): string[] {
    return this.sent.filter((l) => l.includes(':GAME_MOVE') || l.includes('GAME_MOVE:'));
  }
}

async function startedGame(kind: 'c' | 'k') {
  const transport = new RecordingTransport();
  const client = new BbsClient(transport);
  const game = await client.newGame(kind, 'bot', 'w');
  return { transport, client, game };
}

describe('la app valida las jugadas antes de gastar aire de LoRa', () => {
  test('una jugada ilegal de ajedrez no se envía y explica el motivo', async () => {
    const { transport, client, game } = await startedGame('c');
    await expect(client.gameMove('c', game.id, 'e2e5')).rejects.toBeInstanceOf(BbsMoveError);
    await expect(client.gameMove('c', game.id, 'e2e5')).rejects.toThrow('Jugada ilegal');
    expect(transport.moveFrames()).toEqual([]);
  });

  test('mover una pieza rival o inexistente tampoco se envía', async () => {
    const { transport, client, game } = await startedGame('c');
    await expect(client.gameMove('c', game.id, 'e7e5')).rejects.toBeInstanceOf(BbsMoveError);
    await expect(client.gameMove('c', game.id, 'e4e5')).rejects.toBeInstanceOf(BbsMoveError);
    expect(transport.moveFrames()).toEqual([]);
  });

  test('una jugada legal se envía una sola vez y el bot de la demo responde', async () => {
    const { transport, client, game } = await startedGame('c');
    const after = await client.gameMove('c', game.id, 'e2e4');
    expect(after.lastMove).toBe('e2e4');
    expect(transport.moveFrames().length).toBe(1);
    const refreshed = await client.gameState('c', game.id);
    expect(refreshed.turn).toBe('w');
    expect(refreshed.lastMove).not.toBe('e2e4');
  });

  test('fuera de turno no se envía nada', async () => {
    const transport = new RecordingTransport();
    const client = new BbsClient(transport);
    const game = await client.newGame('c', 'EA3ZEP', 'w'); // sin bot: tras mover le toca al rival
    await client.gameMove('c', game.id, 'e2e4');
    await client.gameState('c', game.id);
    transport.sent.length = 0;
    await expect(client.gameMove('c', game.id, 'd2d4')).rejects.toThrow('No es tu turno');
    expect(transport.moveFrames()).toEqual([]);
  });

  test('damas: el guion se quita y el firmware recibe el camino sin separadores', async () => {
    const { transport, client, game } = await startedGame('k');
    await client.gameMove('k', game.id, 'a3-b4');
    expect(transport.moveFrames().length).toBe(1);
    expect(transport.moveFrames()[0]).toContain('a3b4');
    expect(transport.moveFrames()[0]).not.toContain('a3-b4');
  });

  test('damas: un paso ilegal no se envía', async () => {
    const { transport, client, game } = await startedGame('k');
    await expect(client.gameMove('k', game.id, 'a3-a4')).rejects.toBeInstanceOf(BbsMoveError);
    await expect(client.gameMove('k', game.id, 'a3-c5')).rejects.toBeInstanceOf(BbsMoveError);
    expect(transport.moveFrames()).toEqual([]);
  });

  test('si el firmware rechaza una jugada que la app creía legal, avisa en español y no reintenta', async () => {
    const transport = new RecordingTransport();
    const client = new BbsClient(transport);
    const game = await client.newGame('c', 'bot', 'w');
    // El mock corrige su estado a escondidas: la app aún cree que e2e4 es legal.
    (transport as unknown as { games: Map<string, { fenOrBoard: string }> }).games.get('c1')!.fenOrBoard =
      'rnbqkbnr/pppppppp/8/8/8/4P3/PPPP1PPP/RNBQKBNR w KQkq - 0 1';
    await expect(client.gameMove('c', game.id, 'e2e4')).rejects.toThrow('La BBS rechazó la jugada por ilegal.');
    expect(transport.moveFrames().length).toBe(1);
  });

  test('en ajedrez el cliente toma tu bando del 4.º campo de GAME_STATE', async () => {
    const transport = new RecordingTransport();
    const client = new BbsClient(transport);
    const game = await client.newGame('c', 'EA3ZEP', 'b');
    expect(game.mySide).toBe('b');
  });
});
