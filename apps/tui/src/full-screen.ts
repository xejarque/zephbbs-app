import { BoxRenderable, type CliRenderer, type KeyEvent, StyledText, TextRenderable, bg, fg } from '@opentui/core';
import { LOGO, theme } from './theme.ts';
import { clip } from './text.ts';

export type Part = readonly [text: string, color: string, background?: string];
export type Line = Part[];

/** What a full-screen view draws on each animation frame, and how it reacts to keys. */
export interface ScreenView {
  lines(frame: number, width: number, height: number): Line[];
  onKey?(key: KeyEvent): void;
}

const FRAME_MS = 90;
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export const spinner = (frame: number): string => SPINNER[frame % SPINNER.length]!;

export const lineWidth = (line: Line): number => line.reduce((sum, [text]) => sum + Bun.stringWidth(text), 0);
const margin = (columns: number): Part => [' '.repeat(Math.max(0, Math.floor(columns))), theme.bg];

export function fitLine(line: Line, width: number, ellipsis = false): Line {
  if (width <= 0) return [];
  const truncate = ellipsis && lineWidth(line) > width;
  if (truncate) width--;
  const result: Line = [];
  for (const [text, color, background] of line) {
    const clipped = clip(text, width);
    result.push([clipped, color, background]);
    width -= Bun.stringWidth(clipped);
    if (clipped !== text || width <= 0) break;
  }
  if (truncate) result.push(['…', result.at(-1)?.[1] ?? theme.dim]);
  return result;
}

export function focusLine(line: Line, selected: boolean, width: number): Line {
  const fitted = fitLine([[selected ? '▸ ' : '  ', theme.amber], ...line], width);
  if (!selected) return fitted;
  fitted.push(margin(width - lineWidth(fitted)));
  return fitted.map(([text, color]) => [text, color, theme.selectedBg]);
}

export function center(line: Line, width: number): Line {
  return [margin((width - lineWidth(line)) / 2), ...line];
}

/** Centres a group of lines as one block, so their left edges stay aligned. */
export function centerBlock(lines: Line[], width: number): Line[] {
  const left = margin((width - Math.max(0, ...lines.map(lineWidth))) / 2);
  return lines.map((line) => [left, ...line]);
}

export function logoLines(width: number): Line[] {
  return LOGO.map((row, i) => center([[row, i === LOGO.length - 1 ? theme.dim : theme.amber]], width));
}

export function toStyled(lines: Line[]): StyledText {
  const parts = lines.flatMap((line): Line => [...line, ['\n', theme.bg]]);
  return new StyledText(parts.map(([text, color, background]) => (background ? bg(background)(fg(color)(text)) : fg(color)(text))));
}

/** Raw mode turns ctrl+c into a key: `quit` hangs up before leaving, on every screen. */
export function onCtrlC(renderer: CliRenderer, quit: () => void): void {
  renderer.keyInput.on('keypress', (key: KeyEvent) => {
    if (key.ctrl && key.name === 'c') quit();
  });
}

/** Owns the terminal until the main app starts: shows one animated view at a time. */
export class FullScreen {
  private readonly box: BoxRenderable;
  private readonly text: TextRenderable;
  private readonly timer: ReturnType<typeof setInterval>;
  private view: ScreenView | null = null;
  private frame = 0;

  private readonly onKey = (key: KeyEvent): void => {
    this.view?.onKey?.(key);
    this.draw();
  };
  private readonly onResize = (): void => this.draw();

  constructor(private readonly renderer: CliRenderer) {
    this.box = new BoxRenderable(renderer, { id: 'full-screen', flexGrow: 1, backgroundColor: theme.bg });
    this.text = new TextRenderable(renderer, { id: 'full-screen-text', content: '', fg: theme.fg });
    this.box.add(this.text);
    renderer.root.flexDirection = 'column';
    renderer.root.add(this.box);
    renderer.setBackgroundColor(theme.bg);
    renderer.keyInput.on('keypress', this.onKey);
    renderer.on('resize', this.onResize);
    this.timer = setInterval(() => {
      this.frame++;
      this.draw();
    }, FRAME_MS);
    this.timer.unref?.();
  }

  show(view: ScreenView): void {
    this.view = view;
    this.draw();
  }

  /** Releases the terminal so the main app can take it. */
  close(): void {
    this.view = null;
    clearInterval(this.timer);
    this.renderer.keyInput.off('keypress', this.onKey);
    this.renderer.off('resize', this.onResize);
    this.renderer.root.remove(this.box);
    this.box.destroyRecursively();
  }

  private draw(): void {
    if (!this.view) return;
    const lines = this.view.lines(this.frame, this.renderer.width, this.renderer.height)
      .map((line) => fitLine(line, this.renderer.width));
    const top = Math.max(0, Math.floor((this.renderer.height - lines.length) / 2) - 1);
    this.text.content = toStyled([...Array.from({ length: top }, (): Line => []), ...lines]);
    this.renderer.requestRender();
  }
}
