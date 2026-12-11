import { theme } from './theme.ts';
import { clip } from './text.ts';

export interface AnsiSpan {
  text: string;
  fg: string;
  bg?: string;
}

// Classic VGA-ish palette: index 0-7 normal, 8-15 bright.
const BASE_COLORS = [
  '#000000', '#aa0000', '#00aa00', '#aa5500', '#0000aa', '#aa00aa', '#00aaaa', '#aaaaaa',
  '#555555', '#ff5555', '#55ff55', '#ffff55', '#5555ff', '#ff55ff', '#55ffff', '#ffffff',
];

const hex = (n: number): string => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');

function color256(n: number): string {
  if (n < 16) return BASE_COLORS[n]!;
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `#${hex(v)}${hex(v)}${hex(v)}`;
  }
  const i = n - 16;
  const level = (c: number): number => (c === 0 ? 0 : 55 + c * 40);
  return `#${hex(level(Math.floor(i / 36)))}${hex(level(Math.floor(i / 6) % 6))}${hex(level(i % 6))}`;
}

interface Style {
  fg: string | null;
  bg: string | null;
  bold: boolean;
  dim: boolean;
  reverse: boolean;
}

const RESET: Style = { fg: null, bg: null, bold: false, dim: false, reverse: false };

/** Applies one SGR parameter list (`1;33;44`) to a style. Unknown codes are ignored. */
function applySgr(style: Style, params: number[]): Style {
  const next = { ...style };
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    if (p === 0) Object.assign(next, RESET);
    else if (p === 1) next.bold = true;
    else if (p === 2) next.dim = true;
    else if (p === 7) next.reverse = true;
    else if (p === 22) (next.bold = false), (next.dim = false);
    else if (p === 27) next.reverse = false;
    else if (p >= 30 && p <= 37) next.fg = String(p - 30);
    else if (p >= 90 && p <= 97) next.fg = String(p - 90 + 8);
    else if (p >= 40 && p <= 47) next.bg = String(p - 40);
    else if (p >= 100 && p <= 107) next.bg = String(p - 100 + 8);
    else if (p === 39) next.fg = null;
    else if (p === 49) next.bg = null;
    else if (p === 38 || p === 48) {
      const target = p === 38 ? 'fg' : 'bg';
      if (params[i + 1] === 5) {
        next[target] = color256(params[i + 2] ?? 0);
        i += 2;
      } else if (params[i + 1] === 2) {
        next[target] = `#${hex(params[i + 2] ?? 0)}${hex(params[i + 3] ?? 0)}${hex(params[i + 4] ?? 0)}`;
        i += 4;
      }
    }
  }
  return next;
}

function resolve(style: Style): { fg: string; bg?: string } {
  const named = (value: string | null, fallback: string | undefined): string | undefined =>
    value === null ? fallback : value.startsWith('#') ? value : BASE_COLORS[Number(value)];
  let fg = named(style.fg, undefined);
  // Bold brightens the 8 normal colours, as terminals do.
  if (style.bold && style.fg !== null && !style.fg.startsWith('#') && Number(style.fg) < 8) {
    fg = BASE_COLORS[Number(style.fg) + 8];
  }
  let bg = named(style.bg, undefined);
  let out = fg ?? theme.fg;
  if (style.dim && fg) out = fg;
  if (style.reverse) {
    const swapped = bg ?? theme.bg;
    bg = out;
    out = swapped;
  }
  return bg ? { fg: out, bg } : { fg: out };
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escape sequences
const ESCAPE = /\x1b\[([0-9;?]*)([ -/]*[@-~])/g;

/** Converts ANSI text to styled spans per line; only SGR (`m`) sequences are interpreted. */
export function parseAnsi(text: string): AnsiSpan[][] {
  const lines: AnsiSpan[][] = [[]];
  let style = RESET;
  const push = (chunk: string): void => {
    const line = lines[lines.length - 1]!;
    if (chunk) line.push({ text: chunk, ...resolve(style) });
  };
  for (const raw of text.replaceAll('\r', '').split('\n')) {
    if (lines[lines.length - 1]!.length > 0 || lines.length > 1) lines.push([]);
    let last = 0;
    for (const m of raw.matchAll(ESCAPE)) {
      push(raw.slice(last, m.index));
      last = m.index + m[0].length;
      if (m[2] === 'm') style = applySgr(style, (m[1] || '0').split(';').map((n) => Number(n) || 0));
    }
    push(raw.slice(last));
  }
  while (lines.length > 1 && lines[lines.length - 1]!.length === 0) lines.pop();
  return lines;
}

/** Cuts a styled line at `width` characters (ANSI art is fixed-layout, so it is clipped, not wrapped). */
export function clipLine(line: AnsiSpan[], width: number): AnsiSpan[] {
  const out: AnsiSpan[] = [];
  let left = width;
  for (const span of line) {
    if (left <= 0) break;
    const text = clip(span.text, left);
    if (text) out.push({ ...span, text });
    if (text !== span.text) break;
    left -= Bun.stringWidth(text);
  }
  return out;
}
