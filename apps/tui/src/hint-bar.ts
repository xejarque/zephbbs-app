import type { Hint } from './header.ts';
import type { Line } from './full-screen.ts';
import { theme } from './theme.ts';

const GAP = 3;

/** Key hints flowing left to right, wrapping into at most `maxRows` rows. */
export function hintBar(hints: Hint[], width: number, maxRows: number): Line[] {
  const rows: Line[] = [[]];
  let used = 0;
  for (const [key, description] of hints) {
    const size = Bun.stringWidth(`<${key}> ${description}`) + GAP;
    if (used + size > width && used > 0) {
      rows.push([]);
      used = 0;
    }
    rows.at(-1)!.push([` <${key}>`, theme.key], [` ${description}`, theme.dim], [' ', theme.bg]);
    used += size;
  }
  return rows.slice(0, maxRows);
}
