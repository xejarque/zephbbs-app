import type { Line } from './full-screen.ts';
import { t } from './i18n.ts';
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
  if (spaced || rows.length <= height) return lines;
  return scrolled(lines, selected, height);
}

/** Keeps the selection in view and uses the last line to say that there is more. */
function scrolled(lines: Line[], selected: number, height: number): Line[] {
  const room = height - 1;
  const first = Math.max(0, selected - room + 1);
  const below = lines.length - first - room;
  const hint = below > 0 ? `▼ ${t('{n} more below', { n: below })}` : `▲ ${t('{n} more above', { n: first })}`;
  return [...lines.slice(first, first + room), [[`   ${hint}`, theme.dim]]];
}
