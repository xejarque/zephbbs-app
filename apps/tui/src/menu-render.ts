import { type Line, focusLine } from './full-screen.ts';
import { t } from './i18n.ts';
import { fit } from './text.ts';
import { theme } from './theme.ts';
import type { Row } from './views.ts';

export const capitalize = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

export function menuLines(rows: Row[], selected: number, width: number, descriptions: boolean): Line[] {
  return rows.map(({ cells }, index) => {
    const [key = '', name = '', description = ''] = cells;
    const detail = descriptions ? fit(t(description), width - 20).trimEnd() : '';
    return focusLine([
      [fit(key, 3), theme.key],
      [fit(capitalize(t(name)) + (key ? '' : '  ›'), 15), theme.value],
      [detail, theme.dim],
    ], index === selected, width);
  });
}

export function moreMenuRows(above: number, below: number): Line {
  const hint = below > 0 ? `▼ ${t('{n} more below', { n: below })}` : `▲ ${t('{n} more above', { n: above })}`;
  return [[`  ${hint}`, theme.dim]];
}
