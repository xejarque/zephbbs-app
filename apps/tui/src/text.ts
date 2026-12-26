const graphemes = new Intl.Segmenter();

/** Names and messages from the radio: control and direction characters must not reach the terminal. */
export const plain = (value: string): string => value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ');

export function removeLastGrapheme(text: string): string {
  if (!text) return text;
  return text.slice(0, graphemes.segment(text).containing(text.length - 1)!.index);
}

export function clip(text: string, width: number): string {
  if (width <= 0) return '';
  if (Bun.stringWidth(text) <= width) return text;
  let result = '';
  let used = 0;
  for (const { segment } of graphemes.segment(text)) {
    used += Bun.stringWidth(segment);
    if (used > width) break;
    result += segment;
  }
  return result;
}

export function fit(text: string, width: number): string {
  if (width <= 0) return '';
  const fitted = Bun.stringWidth(text) > width ? clip(text, width - 1) + '…' : text;
  return fitted + ' '.repeat(width - Bun.stringWidth(fitted));
}

/** Wraps prose to terminal columns, preserving lines that already fit. */
export function wrap(text: string, width: number): string[] {
  width = Math.max(1, width);
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    if (Bun.stringWidth(paragraph) <= width) {
      lines.push(paragraph);
      continue;
    }
    const indent = clip(/^\s*/.exec(paragraph)![0], Math.floor(width / 3));
    let current = indent;
    for (const word of paragraph.trim().split(/\s+/)) {
      if (current !== indent && Bun.stringWidth(current + ' ' + word) > width) {
        lines.push(current);
        current = indent;
      }
      if (current !== indent) current += ' ';
      let rest = word;
      while (Bun.stringWidth(current + rest) > width) {
        const part = clip(rest, width - Bun.stringWidth(current));
        if (part) {
          lines.push(current + part);
          rest = rest.slice(part.length);
        } else {
          lines.push('…');
          rest = rest.slice(graphemes.segment(rest).containing(0)!.segment.length);
        }
        current = indent;
      }
      current += rest;
    }
    if (current !== indent || !paragraph.trim()) lines.push(current);
  }
  return lines;
}

export interface Column {
  title: string;
  /** Fixed width; zero shares the available space. */
  width: number;
  hideBelow?: number;
}

export function tableColumns(columns: Column[], width: number, rows: string[][]): { index: number; width: number }[] {
  const visible = columns
    .map((column, index) => ({ index, width: column.width, hideBelow: column.hideBelow }))
    .filter((column) => width >= (column.hideBelow ?? 0));
  const budget = Math.max(0, width - visible.length + 1);
  const fixed = visible.reduce((sum, column) => sum + column.width, 0);
  const flexible = visible.filter((column) => !column.width).length;
  const flexWidth = flexible ? Math.min(20, Math.floor(budget / visible.length)) : 0;
  const scale = fixed ? Math.min(1, (budget - flexWidth * flexible) / fixed) : 1;
  const remaining = budget - visible.reduce((sum, column) => sum + Math.floor(column.width * scale), 0);
  return visible.map((column) => {
    if (column.width) return { index: column.index, width: Math.floor(column.width * scale) };
    const natural = Math.max(Bun.stringWidth(columns[column.index]!.title),
      ...rows.map((row) => Bun.stringWidth(row[column.index] ?? ''))) + 2;
    return { index: column.index, width: Math.min(natural, Math.floor(remaining / flexible)) };
  });
}

export function scrollOffset(offset: number, selected: number, count: number, room: number): number {
  return Math.max(0, Math.min(Math.max(offset, selected - room + 1), selected, count - room));
}
