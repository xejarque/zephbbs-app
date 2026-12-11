import type { Line } from './full-screen.ts';
import { theme } from './theme.ts';

/** A titled box made of text, for the home screen. Rows must already fit in `width - 4`. */
export function panel(title: string, rows: Line[], width: number): Line[] {
  const heading = `╭─ ${title} `;
  const inner = width - 4;
  return [
    [[heading + '─'.repeat(Math.max(0, width - heading.length - 1)) + '╮', theme.dim]],
    ...rows.map((row): Line => {
      const used = row.reduce((sum, [text]) => sum + Bun.stringWidth(text), 0);
      return [['│ ', theme.dim], ...row, [' '.repeat(Math.max(0, inner - used)), theme.bg], [' │', theme.dim]];
    }),
    [[`╰${'─'.repeat(width - 2)}╯`, theme.dim]],
  ];
}
