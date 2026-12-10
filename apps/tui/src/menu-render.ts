import type { Line } from './full-screen.ts';
import { theme } from './theme.ts';
import type { Row } from './views.ts';

const NAME_WIDTH = 13;

const capitalize = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

function menuItem({ cells }: Row, selected: boolean, width: number): Line {
  const [key = '', name = '', description = ''] = cells;
  const label = capitalize(name).padEnd(NAME_WIDTH);
  if (selected) {
    return [[` ▸ ${key}   ${label}${description}`.padEnd(width), theme.selectedFg, theme.selectedBg]];
  }
  return [[`   ${key}   `, theme.amber], [label, theme.fg], [description, theme.dim]];
}

/** The home menu: one entry per line, with air between them when there is room. */
export function menuLines(rows: Row[], selected: number, width: number, height: number): Line[] {
  const spaced = height >= rows.length * 2 - 1;
  const lines = rows.flatMap((row, i): Line[] => {
    const item = menuItem(row, i === selected, width);
    return spaced && i < rows.length - 1 ? [item, []] : [item];
  });
  if (spaced) return lines;
  const first = Math.max(0, selected - height + 1);
  return lines.slice(first, first + height);
}
