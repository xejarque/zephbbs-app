export function fit(text: string, width: number): string {
  if (width <= 0) return '';
  if (text.length > width) return width > 1 ? `${text.slice(0, width - 1)}…` : text.slice(0, width);
  return text.padEnd(width);
}

/** Wraps text to `width`, keeping lines that already fit untouched (art, aligned columns). */
export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    if (paragraph.length <= width) {
      lines.push(paragraph);
      continue;
    }
    const indent = /^\s*/.exec(paragraph)![0];
    let current = '';
    for (const word of paragraph.trim().split(/\s+/)) {
      if (current && current.length + 1 + word.length > width) {
        lines.push(current);
        current = indent + word;
      } else {
        current = current ? `${current} ${word}` : indent + word;
      }
    }
    lines.push(current);
  }
  return lines;
}

export interface Column {
  title: string;
  /** Fixed width; 0 means "take the remaining space". */
  width: number;
}

export function formatRow(cells: string[], columns: Column[], totalWidth: number): string {
  const fixed = columns.reduce((sum, c) => sum + c.width, 0);
  const gaps = columns.length - 1;
  const flex = Math.max(0, totalWidth - fixed - gaps);
  return columns.map((c, i) => fit(cells[i] ?? '', c.width || flex)).join(' ');
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escape sequences
const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}
