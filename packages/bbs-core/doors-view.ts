// Estado de los minijuegos de la BBS (Wordle, Ahorcado, Blackjack) reconstruido a partir de las
// respuestas de texto del firmware (BbsDoors.cpp). El nodo solo contesta una línea por jugada:
// la app recuerda lo que hace falta para dibujar la partida (intentos, letras probadas, totales).

// ---------------------------------------------------------------------------------------------
// Trivia: the question comes in one line, "¿…? a)X b)Y c)Z (/trivia a|b|c)"
// ---------------------------------------------------------------------------------------------

export interface TriviaSession {
  status: DoorStatus;
  question: string;
  options: { id: string; label: string }[];
  picked: string;
  answer: string;
  points: number;
  streak: number;
}

export const newTriviaSession = (): TriviaSession =>
  ({ status: 'idle', question: '', options: [], picked: '', answer: '', points: 0, streak: 0 });

export function applyTriviaReply(s: TriviaSession, sent: string, reply: string): void {
  const asked = /^(.*?) a\)(.*?) b\)(.*?) c\)(.*?)(?: \(\/trivia.*)?$/.exec(reply);
  if (asked) {
    s.status = 'playing';
    s.question = asked[1]!;
    s.options = ['a', 'b', 'c'].map((id, i) => ({ id, label: asked[i + 2]! }));
    s.picked = '';
    s.answer = '';
    return;
  }
  const wrong = /^(?:Fallo|Wrong) \(([abc])\)/.exec(reply);
  if (!wrong && !/^Correct/.test(reply)) return;
  s.picked = sent.toLowerCase();
  s.answer = wrong?.[1] ?? s.picked;
  s.status = wrong ? 'lost' : 'won';
  s.points = Number(/\+(\d+)\s?pts/.exec(reply)?.[1] ?? 0);
  s.streak = Number(/racha:(\d+)/.exec(reply)?.[1] ?? 0);
}

export interface TriviaView {
  status: DoorStatus;
  question: string;
  options: { id: string; label: string; state: KeyState }[];
  message: string;
}

export function triviaView(s: TriviaSession): TriviaView {
  const options = s.options.map(({ id, label }) => ({
    id,
    label,
    state: (s.answer === '' ? 'free' : id === s.answer ? 'hit' : id === s.picked ? 'miss' : 'free') as KeyState,
  }));
  const message = s.status === 'idle' ? 'Preguntas de radio, 5 puntos por acierto.'
    : s.status === 'playing' ? 'Elige una respuesta.'
    : s.status === 'won' ? `¡Correcto! +${s.points} puntos · racha de ${s.streak}`
    : `Era la ${s.answer.toUpperCase()}. La racha vuelve a cero.`;
  return { status: s.status, question: s.question, options, message };
}

export type KeyState = 'hit' | 'near' | 'miss' | 'free';
export type TileState = 'hit' | 'near' | 'miss' | 'draft' | 'empty';
export type DoorStatus = 'idle' | 'playing' | 'won' | 'lost';

export const WORDLE_ROWS = 6;
export const WORDLE_COLS = 5;
export const HANGMAN_LIVES = 6;

// ---------------------------------------------------------------------------------------------
// Wordle
// ---------------------------------------------------------------------------------------------

interface WordleGuess {
  tiles: { ch: string; state: 'hit' | 'near' | 'miss' }[];
}

export interface WordleSession {
  status: DoorStatus;
  guesses: WordleGuess[];
  answer: string;
  points: number;
}

export const newWordleSession = (): WordleSession => ({ status: 'idle', guesses: [], answer: '', points: 0 });

const WORDLE_PATTERN = /(?:\[[A-Z]\]|\([A-Z]\)|_){5}/;

export function applyWordleReply(s: WordleSession, guess: string, reply: string): void {
  if (/^Wordle 5L/.test(reply)) {
    s.status = 'playing';
    s.guesses = [];
    s.answer = '';
    s.points = 0;
    return;
  }
  const match = WORDLE_PATTERN.exec(reply);
  const word = guess.toUpperCase();
  if (!match || word.length !== WORDLE_COLS) return;
  const tiles: WordleGuess['tiles'] = [];
  let at = 0;
  for (let i = 0; i < WORDLE_COLS; i++) {
    const token = match[0][at]!;
    if (token === '[') {
      tiles.push({ ch: match[0][at + 1]!, state: 'hit' });
      at += 3;
    } else if (token === '(') {
      tiles.push({ ch: match[0][at + 1]!, state: 'near' });
      at += 3;
    } else {
      tiles.push({ ch: word[i]!, state: 'miss' });
      at += 1;
    }
  }
  s.guesses.push({ tiles });
  if (/GANAS|WIN/.test(reply)) {
    s.status = 'won';
    s.points = Number(/\+(\d+)\s?pts/.exec(reply)?.[1] ?? 0);
  } else if (/(Era|Word): ?([A-Z]+)/.test(reply)) {
    s.status = 'lost';
    s.answer = /(?:Era|Word): ?([A-Z]+)/.exec(reply)?.[1] ?? '';
  } else {
    s.status = 'playing';
  }
}

export interface WordleKeyView {
  ch: string; // letra, ENTER o BORRAR
  label: string;
  state: KeyState;
  wide: boolean;
}

export interface WordleView {
  status: DoorStatus;
  rows: { tiles: { ch: string; state: TileState }[] }[];
  keyRows: { id: string; keys: WordleKeyView[] }[];
  message: string;
  canSubmit: boolean;
  attempts: number;
}

const KEY_LAYOUT = ['QWERTYUIOP', 'ASDFGHJKL', '>ZXCVBNM<'];
const STATE_RANK: Record<KeyState, number> = { free: 0, miss: 1, near: 2, hit: 3 };

export function wordleView(s: WordleSession, draft: string): WordleView {
  const typed = draft.toUpperCase().replace(/[^A-Z]/g, '').slice(0, WORDLE_COLS);
  const rows: WordleView['rows'] = [];
  for (let r = 0; r < WORDLE_ROWS; r++) {
    const done = s.guesses[r];
    if (done) {
      rows.push({ tiles: done.tiles.map((t) => ({ ch: t.ch, state: t.state })) });
    } else {
      const current = s.status === 'playing' && r === s.guesses.length;
      rows.push({
        tiles: Array.from({ length: WORDLE_COLS }, (_, i) => {
          const ch = current ? (typed[i] ?? '') : '';
          return { ch, state: ch ? ('draft' as const) : ('empty' as const) };
        }),
      });
    }
  }
  const best = new Map<string, KeyState>();
  for (const g of s.guesses) {
    for (const t of g.tiles) {
      if (STATE_RANK[t.state] > STATE_RANK[best.get(t.ch) ?? 'free']) best.set(t.ch, t.state);
    }
  }
  const keyRows = KEY_LAYOUT.map((layout, i) => ({
    id: `row-${i}`,
    keys: [...layout].map((ch): WordleKeyView => {
      if (ch === '>') return { ch: 'ENTER', label: 'Enviar', state: 'free', wide: true };
      if (ch === '<') return { ch: 'BORRAR', label: 'Borrar', state: 'free', wide: true };
      return { ch, label: ch, state: best.get(ch) ?? 'free', wide: false };
    }),
  }));
  const message =
    s.status === 'idle'
      ? 'Adivina la palabra de 5 letras en 6 intentos.'
      : s.status === 'won'
        ? `¡Acertaste en ${s.guesses.length} ${s.guesses.length === 1 ? 'intento' : 'intentos'}!${s.points ? ` +${s.points} puntos` : ''}`
        : s.status === 'lost'
          ? `Se acabaron los intentos. Era ${s.answer || 'otra palabra'}.`
          : `Intento ${Math.min(s.guesses.length + 1, WORDLE_ROWS)} de ${WORDLE_ROWS}`;
  return {
    status: s.status,
    rows,
    keyRows,
    message,
    canSubmit: s.status === 'playing' && typed.length === WORDLE_COLS,
    attempts: s.guesses.length,
  };
}

// ---------------------------------------------------------------------------------------------
// Ahorcado
// ---------------------------------------------------------------------------------------------

export interface HangmanSession {
  status: DoorStatus;
  mask: string;
  lives: number;
  guessed: string[];
  word: string;
}

export const newHangmanSession = (): HangmanSession => ({
  status: 'idle', mask: '', lives: HANGMAN_LIVES, guessed: [], word: '',
});

export function applyHangmanReply(s: HangmanSession, arg: string, reply: string): void {
  const live = /^([A-Z_]+) \((\d+)\) \/hangman/.exec(reply);
  const won = /^(?:GANAS|WIN): ([A-Z]+)/.exec(reply);
  const lost = /^(?:FIN|GAME OVER): ([A-Z]+)/.exec(reply);
  if (!live && !won && !lost) return;
  if (arg.trim() === '') {
    s.guessed = []; // nueva partida
    s.word = '';
  } else {
    const ch = arg.trim()[0]!.toUpperCase();
    if (/[A-Z]/.test(ch) && !s.guessed.includes(ch)) s.guessed.push(ch);
  }
  if (live) {
    s.status = 'playing';
    s.mask = live[1]!;
    s.lives = Number(live[2]);
  } else if (won) {
    s.status = 'won';
    s.word = won[1]!;
    s.mask = won[1]!;
  } else if (lost) {
    s.status = 'lost';
    s.word = lost[1]!;
    s.lives = 0;
  }
}

export interface HangmanView {
  status: DoorStatus;
  slots: { ch: string; shown: boolean }[];
  lives: number;
  stage: number; // 0..6 partes dibujadas
  keyRows: { id: string; keys: { ch: string; state: KeyState }[] }[];
  message: string;
}

const ALPHABET_ROWS = ['ABCDEFGHI', 'JKLMNOPQR', 'STUVWXYZ'];

export function hangmanView(s: HangmanSession): HangmanView {
  const answer = s.status === 'lost' ? s.word : s.mask;
  const inWord = (ch: string): boolean => (s.word || s.mask).includes(ch);
  const slots = [...answer].map((ch) => ({ ch: ch === '_' ? '' : ch, shown: ch !== '_' || s.status === 'lost' }));
  const revealed = s.status === 'lost' ? [...s.word].map((ch) => ({ ch, shown: true })) : slots;
  const keyRows = ALPHABET_ROWS.map((row, i) => ({
    id: `row-${i}`,
    keys: [...row].map((ch) => ({
      ch,
      state: (s.guessed.includes(ch) ? (inWord(ch) ? 'hit' : 'miss') : 'free') as KeyState,
    })),
  }));
  const message =
    s.status === 'idle'
      ? 'Descubre la palabra antes de quedarte sin vidas.'
      : s.status === 'won'
        ? '¡Palabra descubierta! +10 puntos'
        : s.status === 'lost'
          ? `Te quedaste sin vidas. Era ${s.word}.`
          : `${s.lives} ${s.lives === 1 ? 'vida' : 'vidas'}`;
  return {
    status: s.status,
    slots: revealed,
    lives: s.lives,
    stage: HANGMAN_LIVES - s.lives,
    keyRows,
    message,
  };
}

// ---------------------------------------------------------------------------------------------
// Blackjack
// ---------------------------------------------------------------------------------------------

export type BlackjackStatus = 'idle' | 'playing' | 'won' | 'lost' | 'push' | 'bust' | 'blackjack';

export interface BlackjackSession {
  status: BlackjackStatus;
  you: number;
  dealer: number;
  dealerHidden: boolean;
  points: number;
}

export const newBlackjackSession = (): BlackjackSession => ({
  status: 'idle', you: 0, dealer: 0, dealerHidden: false, points: 0,
});

export function applyBlackjackReply(s: BlackjackSession, reply: string): void {
  if (!reply.startsWith('BJ')) return;
  const points = Number(/\+(\d+)\s?pts/.exec(reply)?.[1] ?? 0);
  const totals = /^BJ You:(\d+)(?: D:(\d+)(\+?))?/.exec(reply);
  if (/^BJ 21!/.test(reply)) {
    s.status = 'blackjack';
    s.you = 21;
    s.dealer = 0;
    s.dealerHidden = false;
    s.points = points;
    return;
  }
  if (!totals) return;
  s.you = Number(totals[1]);
  if (totals[2] !== undefined) {
    s.dealer = Number(totals[2]);
    s.dealerHidden = totals[3] === '+';
  }
  s.points = points;
  if (/PASAS|BUST/.test(reply)) s.status = 'bust';
  else if (/PUSH/.test(reply)) s.status = 'push';
  else if (/GANAS|WIN/.test(reply)) s.status = 'won';
  else if (/PIERDES|LOSE/.test(reply)) s.status = 'lost';
  else s.status = 'playing';
}

export interface BlackjackView {
  status: string;
  you: number;
  dealer: number;
  dealerLabel: string;
  message: string;
  tone: 'info' | 'win' | 'lose' | 'draw';
  canDeal: boolean;
  canPlay: boolean;
}

export function blackjackView(s: BlackjackSession): BlackjackView {
  const playing = s.status === 'playing';
  const pts = s.points ? ` +${s.points} puntos` : '';
  const text: Record<BlackjackStatus, [string, BlackjackView['tone']]> = {
    idle: ['Llega a 21 sin pasarte y supera al crupier.', 'info'],
    playing: ['Pide otra carta o plántate.', 'info'],
    won: [`¡Ganaste la mano!${pts}`, 'win'],
    blackjack: [`¡Blackjack!${pts}`, 'win'],
    lost: ['El crupier gana la mano.', 'lose'],
    bust: ['Te pasaste de 21.', 'lose'],
    push: [`Empate con el crupier.${pts}`, 'draw'],
  };
  const [message, tone] = text[s.status];
  return {
    status: s.status,
    you: s.you,
    dealer: s.dealer,
    dealerLabel: s.status === 'idle' || s.status === 'blackjack' ? '–' : `${s.dealer}${s.dealerHidden ? '+' : ''}`,
    message,
    tone,
    canDeal: !playing,
    canPlay: playing,
  };
}
