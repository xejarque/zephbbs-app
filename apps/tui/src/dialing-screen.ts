import { type Line, center, centerBlock, logoLines, spinner } from './full-screen.ts';
import { t } from './i18n.ts';
import { theme } from './theme.ts';
import { wrap } from './text.ts';

export type DialOutcome = 'ringing' | 'connected' | 'noCarrier';

export interface DialModel {
  bbs: string;
  route: string;
  companion: string;
  outcome: DialOutcome;
  elapsedSecs: number;
  timeoutSecs: number;
}

const TRACK_WIDTH = 30;
const waveColors = (): string[] => [theme.fg, theme.dim, theme.faint];
const BAR_WIDTH = 30;
const STATION_WIDTH = 9;

/** A packet bouncing between both radios, trailing waves behind it. */
function ringingTrack(frame: number): Line {
  const cycle = frame % (TRACK_WIDTH * 2);
  const outbound = cycle < TRACK_WIDTH;
  const head = outbound ? cycle : TRACK_WIDTH * 2 - 1 - cycle;
  return Array.from({ length: TRACK_WIDTH }, (_, i): Line[number] => {
    const behind = outbound ? head - i : i - head;
    if (behind === 0) return ['●', theme.amber];
    const wave = waveColors()[behind - 1];
    return wave ? [outbound ? ')' : '(', wave] : ['·', theme.faint];
  });
}

function radioTrack(outcome: DialOutcome, frame: number): Line {
  if (outcome === 'connected') return [['━'.repeat(TRACK_WIDTH), theme.fg]];
  if (outcome === 'ringing') return ringingTrack(frame);
  const half = '╌'.repeat((TRACK_WIDTH - 3) / 2);
  return [[half, theme.faint], [' ✗ ', theme.red], [`${half}╌`, theme.faint]];
}

function centerIn(text: string, width: number): string {
  const left = Math.floor((width - Bun.stringWidth(text)) / 2);
  return ' '.repeat(left) + text + ' '.repeat(width - left - Bun.stringWidth(text));
}

/** Two radios with antennas and the link between them. */
function stations({ outcome }: DialModel, frame: number): Line[] {
  const remote = outcome === 'noCarrier' ? theme.red : outcome === 'connected' ? theme.fg : theme.dim;
  const gap = ' '.repeat(TRACK_WIDTH + 2);
  const row = (left: string, right: string): Line => [[left, theme.fg], [gap, theme.bg], [right, remote]];
  const inside = STATION_WIDTH - 2;
  return [
    row('    Y    ', '    Y    '),
    row('╭───┴───╮', '╭───┴───╮'),
    [
      [`│${centerIn(t('YOU'), inside)}│`, theme.fg],
      [' ', theme.bg],
      ...radioTrack(outcome, frame),
      [' ', theme.bg],
      [`│${centerIn('BBS', inside)}│`, remote],
    ],
    row('╰───────╯', '╰───────╯'),
  ];
}

function timeBar({ elapsedSecs, timeoutSecs }: DialModel): Line {
  const filled = Math.min(BAR_WIDTH, Math.floor((elapsedSecs / timeoutSecs) * BAR_WIDTH));
  return [['▰'.repeat(filled), theme.amber], ['▱'.repeat(BAR_WIDTH - filled), theme.faint]];
}

function outcomeLines(model: DialModel, frame: number): Line[] {
  if (model.outcome === 'connected') {
    return [[['✓  CONNECT 9600/LORA', theme.fg]], [[t('Talking to {name}.', { name: model.bbs }), theme.value]]];
  }
  if (model.outcome === 'noCarrier') {
    return [
      [['NO CARRIER', theme.red]],
      [[t('The BBS did not answer in {s}s. Is it switched on and in range?', { s: model.timeoutSecs }), theme.value]],
      [],
      [[t('enter retry · esc back to the list'), theme.dim]],
    ];
  }
  return [
    [[`${spinner(frame)}  ${t('CALLING…')}  ${Math.min(Math.floor(model.elapsedSecs), model.timeoutSecs)}s / ${model.timeoutSecs}s`, theme.amber]],
    timeBar(model),
    [],
    [[t('esc cancel'), theme.dim]],
  ];
}

export function dialingLines(model: DialModel, frame: number, width: number, height = 28): Line[] {
  const compact = height < 24;
  const outcome = outcomeLines(model, frame).flatMap((line) => {
    if (line.length !== 1) return [line];
    const [text, color] = line[0]!;
    return wrap(text, width).map((row): Line => [[row, color]]);
  });
  return [
    ...(compact ? [center([['ZBBS', theme.amber]], width)] : logoLines(width)),
    [],
    center([[`ATDT ${model.bbs}`, theme.value]], width),
    [],
    ...(height >= 18 && width >= 50 ? centerBlock(stations(model, frame), width) : []),
    center([[`${model.companion}  →  ${model.bbs} (${model.route})`, theme.dim]], width),
    [],
    ...outcome.map((line) => center(line, width)),
  ];
}
