import { type Line, fitLine, lineWidth } from './full-screen.ts';
import { clip } from './text.ts';
import { theme } from './theme.ts';

/** A titled box made of text, for the home screen. Rows must already fit in `width - 4`. */
export function panel(title: string, rows: Line[], width: number, focused = false): Line[] {
  const heading = clip(`╭─ ${title} `, width - 1);
  const inner = Math.max(0, width - 4);
  const edge = focused ? theme.amber : theme.dim;
  return [
    [[heading + '─'.repeat(Math.max(0, width - Bun.stringWidth(heading) - 1)) + '╮', edge]],
    ...rows.map((row): Line => {
      const fitted = fitLine(row, inner, true);
      const content: Line = [...fitted, [' '.repeat(Math.max(0, inner - lineWidth(fitted))), theme.bg]];
      return [['│ ', edge], ...(focused ? content.map(([text, color]): Line[number] => [text, color, theme.selectedBg]) : content), [' │', edge]];
    }),
    [[`╰${'─'.repeat(width - 2)}╯`, edge]],
  ];
}
