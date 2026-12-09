import { describe, expect, test } from 'bun:test';
import {
  applyBlackjackReply,
  applyHangmanReply,
  applyWordleReply,
  blackjackView,
  hangmanView,
  newBlackjackSession,
  newHangmanSession,
  newWordleSession,
  wordleView,
} from './doors-view.ts';

describe('Wordle', () => {
  test('arranca con la respuesta de inicio del firmware y pinta cada intento con sus letras', () => {
    const s = newWordleSession();
    applyWordleReply(s, '', 'Wordle 5L (6 intentos). Envia: /wordle RADIO');
    expect(s.status).toBe('playing');
    applyWordleReply(s, 'ratio', 'Wordle 1/6: [R][A](T)(I)_');
    const v = wordleView(s, 'ca');
    expect(v.rows[0]!.tiles.map((t) => `${t.ch}${t.state[0]}`)).toEqual(['Rh', 'Ah', 'Tn', 'In', 'Om']);
    expect(v.rows[1]!.tiles.map((t) => t.ch).join('')).toBe('CA'); // borrador en la fila actual
    expect(v.rows[1]!.tiles[0]!.state).toBe('draft');
    expect(v.rows[2]!.tiles.every((t) => t.state === 'empty')).toBe(true);
    expect(v.message).toBe('Intento 2 de 6');
  });

  test('las letras ausentes se toman de lo que escribiste y las teclas guardan su mejor estado', () => {
    const s = newWordleSession();
    applyWordleReply(s, '', 'Wordle 5L (6 intentos). Envia: /wordle RADIO');
    applyWordleReply(s, 'ARENA', 'Wordle 1/6: (A)(R)____');
    applyWordleReply(s, 'RAROS', 'Wordle 2/6: [R][A]___');
    const keys = wordleView(s, '').keyRows.flatMap((r) => r.keys);
    expect(keys.find((k) => k.ch === 'R')!.state).toBe('hit');
    expect(keys.find((k) => k.ch === 'E')!.state).toBe('miss');
    expect(keys.find((k) => k.ch === 'Z')!.state).toBe('free');
  });

  test('victoria, derrota y envío solo con 5 letras', () => {
    const s = newWordleSession();
    applyWordleReply(s, '', 'Wordle 5L (6 intentos). Envia: /wordle RADIO');
    expect(wordleView(s, 'RADI').canSubmit).toBe(false);
    expect(wordleView(s, 'RADIO').canSubmit).toBe(true);
    applyWordleReply(s, 'RADIO', '[R][A][D][I][O] GANAS (1/6) +15pts!');
    expect(s.status).toBe('won');
    expect(wordleView(s, '').message).toBe('¡Acertaste en 1 intento! +15 puntos');
    expect(wordleView(s, 'RADIO').canSubmit).toBe(false);

    const l = newWordleSession();
    applyWordleReply(l, '', 'Wordle 5L (6 intentos). Envia: /wordle RADIO');
    applyWordleReply(l, 'ABCDE', '(A)____ Era: RADIO');
    expect(l.status).toBe('lost');
    expect(l.answer).toBe('RADIO');
  });
});

describe('Ahorcado', () => {
  test('máscara, vidas y letras probadas', () => {
    const s = newHangmanSession();
    applyHangmanReply(s, '', '_______ (6) /hangman <L>');
    applyHangmanReply(s, 'a', '_A_____ (6) /hangman <L>');
    applyHangmanReply(s, 'x', '_A_____ (5) /hangman <L>');
    const v = hangmanView(s);
    expect(v.slots.length).toBe(7);
    expect(v.slots.map((x) => x.ch).join('')).toBe('A'); // las letras sin descubrir van vacías
    expect(v.lives).toBe(5);
    expect(v.stage).toBe(1);
    const keys = v.keyRows.flatMap((r) => r.keys);
    expect(keys.find((k) => k.ch === 'A')!.state).toBe('hit');
    expect(keys.find((k) => k.ch === 'X')!.state).toBe('miss');
    expect(keys.find((k) => k.ch === 'B')!.state).toBe('free');
  });

  test('victoria y derrota enseñan la palabra', () => {
    const w = newHangmanSession();
    applyHangmanReply(w, '', 'R___ (6) /hangman <L>');
    applyHangmanReply(w, 'o', 'GANAS: ROSA +10pts!');
    expect(w.status).toBe('won');
    expect(hangmanView(w).message).toContain('+10 puntos');
    const l = newHangmanSession();
    applyHangmanReply(l, '', 'R___ (6) /hangman <L>');
    applyHangmanReply(l, 'z', 'FIN: ROSA');
    expect(l.status).toBe('lost');
    expect(hangmanView(l).slots.map((x) => x.ch).join('')).toBe('ROSA');
    expect(hangmanView(l).stage).toBe(6);
  });
});

describe('Blackjack', () => {
  test('mano en juego, pasarse, ganar, empatar y perder', () => {
    const s = newBlackjackSession();
    applyBlackjackReply(s, 'BJ You:14 D:9+ (/bj hit|stand)');
    expect(blackjackView(s)).toMatchObject({ you: 14, dealerLabel: '9+', canPlay: true, canDeal: false });
    applyBlackjackReply(s, 'BJ You:23 PASAS');
    expect(s.status).toBe('bust');
    expect(blackjackView(s).tone).toBe('lose');
    expect(blackjackView(s).canDeal).toBe(true);

    applyBlackjackReply(s, 'BJ You:19 D:17 GANAS +10pts!');
    expect(blackjackView(s)).toMatchObject({ tone: 'win', dealerLabel: '17', message: '¡Ganaste la mano! +10 puntos' });
    applyBlackjackReply(s, 'BJ You:18 D:18 PUSH +5pts');
    expect(blackjackView(s).tone).toBe('draw');
    applyBlackjackReply(s, 'BJ You:16 D:20 PIERDES');
    expect(s.status).toBe('lost');
    applyBlackjackReply(s, 'BJ 21! +15pts!');
    expect(blackjackView(s).message).toBe('¡Blackjack! +15 puntos');
  });
});
