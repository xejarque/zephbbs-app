/** ANSI art as coloured runs of text. Only colour sequences are interpreted; any other is dropped. */

export interface AnsiRun {
  text: string;
  fg: string;
  bg: string;
}

// The 16 colours of a VGA text screen.
const VGA = [
  '#000000', '#aa0000', '#00aa00', '#aa5500', '#0000aa', '#aa00aa', '#00aaaa', '#aaaaaa',
  '#555555', '#ff5555', '#55ff55', '#ffff55', '#5555ff', '#ff55ff', '#55ffff', '#ffffff',
];

const hex = (n: number): string => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');

function palette256(n: number): string {
  if (n < 16) return VGA[n] ?? '#aaaaaa';
  if (n >= 232) return '#' + hex(8 + (n - 232) * 10).repeat(3);
  const level = (c: number): number => (c === 0 ? 0 : 55 + c * 40);
  const i = n - 16;
  return '#' + hex(level(Math.floor(i / 36))) + hex(level(Math.floor(i / 6) % 6)) + hex(level(i % 6));
}

interface Style {
  /** 0 to 7 for a basic colour, which bold brightens; a hex string for any other. */
  fg: number | string;
  bg: string;
  bold: boolean;
  reverse: boolean;
}

const plain = (): Style => ({ fg: 7, bg: '#000000', bold: false, reverse: false });

function applySgr(style: Style, params: number[]): Style {
  let next = { ...style };
  for (let i = 0; i < params.length; i++) {
    const p = params[i] ?? 0;
    if (p === 0) next = plain();
    else if (p === 1) next.bold = true;
    else if (p === 22) next.bold = false;
    else if (p === 7) next.reverse = true;
    else if (p === 27) next.reverse = false;
    else if (p >= 30 && p <= 37) next.fg = p - 30;
    else if (p === 39) next.fg = 7;
    else if (p >= 90 && p <= 97) next.fg = VGA[p - 82] ?? '#ffffff';
    else if (p >= 40 && p <= 47) next.bg = VGA[p - 40] ?? '#000000';
    else if (p === 49) next.bg = '#000000';
    else if (p >= 100 && p <= 107) next.bg = VGA[p - 92] ?? '#000000';
    else if (p === 38 || p === 48) {
      const target = p === 38 ? 'fg' : 'bg';
      if (params[i + 1] === 5) {
        next[target] = palette256(params[i + 2] ?? 0);
        i += 2;
      } else if (params[i + 1] === 2) {
        next[target] = '#' + hex(params[i + 2] ?? 0) + hex(params[i + 3] ?? 0) + hex(params[i + 4] ?? 0);
        i += 4;
      }
    }
  }
  return next;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escape sequences
const ESCAPE = /\x1b\[([0-9;?]*)[ -/]*([@-~])/g;

/** One list of runs per line, the colours carried from each line to the next. */
export function ansiArtLines(text: string): AnsiRun[][] {
  let style = plain();
  const run = (chunk: string): AnsiRun => {
    const fg = typeof style.fg === 'string' ? style.fg : VGA[style.fg + (style.bold ? 8 : 0)] ?? '#aaaaaa';
    return style.reverse ? { text: chunk, fg: style.bg, bg: fg } : { text: chunk, fg, bg: style.bg };
  };
  return text.replaceAll('\r', '').split('\n').map((line) => {
    const runs: AnsiRun[] = [];
    let last = 0;
    for (const match of line.matchAll(ESCAPE)) {
      if (match.index > last) runs.push(run(line.slice(last, match.index)));
      last = match.index + match[0].length;
      if (match[2] === 'm') style = applySgr(style, (match[1] || '0').split(';').map(Number));
    }
    if (last < line.length || runs.length === 0) runs.push(run(line.slice(last) || ' '));
    return runs;
  });
}
