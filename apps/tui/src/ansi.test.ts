import { describe, expect, test } from 'bun:test';
import { clipLine, parseAnsi } from './ansi.ts';
import { layoutDetail } from './detail-render.ts';
import { theme } from './theme.ts';

const E = '\x1b[';

describe('parseAnsi', () => {
  test('plain text keeps the theme colour and splits lines', () => {
    expect(parseAnsi('ab\ncd')).toEqual([[{ text: 'ab', fg: theme.fg }], [{ text: 'cd', fg: theme.fg }]]);
  });

  test('16-colour foreground and background, then reset', () => {
    const [line] = parseAnsi(`${E}31mred${E}0m ${E}30;42mok${E}0m`);
    expect(line).toEqual([
      { text: 'red', fg: '#aa0000' },
      { text: ' ', fg: theme.fg },
      { text: 'ok', fg: '#000000', bg: '#00aa00' },
    ]);
  });

  test('bold brightens the normal colours', () => {
    expect(parseAnsi(`${E}1;32mx`)[0]![0]!.fg).toBe('#55ff55');
  });

  test('256-colour and truecolor', () => {
    expect(parseAnsi(`${E}38;5;196mx`)[0]![0]!.fg).toBe('#ff0000');
    expect(parseAnsi(`${E}38;2;10;20;30mx`)[0]![0]!.fg).toBe('#0a141e');
    expect(parseAnsi(`${E}48;5;232mx`)[0]![0]!.bg).toBe('#080808');
  });

  test('style carries across lines and non-colour sequences are dropped', () => {
    const lines = parseAnsi(`${E}33ma\nb${E}2J${E}H`);
    expect(lines.map((l) => l.map((s) => s.text).join(''))).toEqual(['a', 'b']);
    expect(lines[1]![0]!.fg).toBe('#aa5500');
  });

  test('trailing blank lines are trimmed', () => {
    expect(parseAnsi('a\n\n')).toHaveLength(1);
  });
});

describe('ANSI details', () => {
  test('clipLine cuts across spans', () => {
    const line = clipLine([{ text: 'abc', fg: 'x' }, { text: 'def', fg: 'y' }], 4);
    expect(line.map((s) => s.text)).toEqual(['abc', 'd']);
  });

  test('layoutDetail clips instead of wrapping', () => {
    const lines = layoutDetail({ title: 't', body: `${E}31m${'#'.repeat(50)}`, ansi: true }, 20);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.map((s) => s.text).join('')).toHaveLength(19);
  });
});
