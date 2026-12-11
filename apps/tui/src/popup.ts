import { BoxRenderable, type CliRenderer, TextRenderable } from '@opentui/core';
import { type Line, center, fitLine, focusLine, spinner, toStyled } from './full-screen.ts';
import { t } from './i18n.ts';
import { type Suggestions, matching } from './suggestions.ts';
import { fit, scrollOffset, wrap } from './text.ts';
import { theme } from './theme.ts';

const MAX_WIDTH = 64;
const MAX_FIELD_ROWS = 5;
const MAX_SUGGESTIONS = 6;
const FRAME_MS = 90;
const CURSOR_BLINK_FRAMES = 6;

export interface PopupView {
  title: string;
  color: string;
  /** `bottom` leaves the rows above in sight, for a filter that narrows them as you type. */
  placement?: 'center' | 'bottom';
  lines(frame: number, width: number, height: number): Line[];
}

export interface InputPrompt {
  title: string;
  label: string;
  buffer: string;
  maxBytes?: number;
  /** Passwords: shown as dots. */
  secret?: boolean;
  placement?: PopupView['placement'];
  suggestions?: Suggestions;
}

/** A framed box with a drop shadow floating over the app; it redraws itself while visible. */
export class Popup {
  private readonly shadow: BoxRenderable;
  private readonly box: BoxRenderable;
  private readonly text: TextRenderable;
  private view: PopupView | null = null;
  private frame = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly renderer: CliRenderer) {
    this.shadow = new BoxRenderable(renderer, { id: 'popup-shadow', position: 'absolute', zIndex: 10, backgroundColor: theme.shadow, visible: false });
    this.box = new BoxRenderable(renderer, {
      id: 'popup',
      position: 'absolute',
      zIndex: 11,
      border: true,
      borderStyle: 'double',
      backgroundColor: theme.panel,
      titleAlignment: 'center',
      visible: false,
    });
    this.text = new TextRenderable(renderer, { id: 'popup-text', content: '' });
    this.box.add(this.text);
    renderer.root.add(this.shadow);
    renderer.root.add(this.box);
    renderer.on('resize', () => this.redraw());
  }

  paint(): void {
    this.shadow.backgroundColor = theme.shadow;
    this.box.backgroundColor = theme.panel;
  }

  show(view: PopupView): void {
    this.view = view;
    this.frame = 0;
    this.timer ??= setInterval(() => {
      this.frame++;
      this.redraw();
    }, FRAME_MS);
    this.timer.unref?.();
    this.redraw();
  }

  hide(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.view = null;
    this.box.visible = false;
    this.shadow.visible = false;
    this.renderer.requestRender();
  }

  redraw(): void {
    if (!this.view) return;
    const width = Math.max(12, Math.min(MAX_WIDTH, this.renderer.width - 4));
    const room = Math.max(1, this.renderer.height - 2);
    const lines = this.view.lines(this.frame, width - 2, room).map((line) => fitLine(line, width - 2));
    const height = lines.length + 2;
    const left = Math.max(0, Math.floor((this.renderer.width - width) / 2));
    const free = this.renderer.height - height;
    const top = Math.max(0, this.view.placement === 'bottom' ? free - 2 : Math.floor(free / 2));

    const title = fit(this.view.title, width - 4).trimEnd();
    Object.assign(this.box, { left, top, width, height, title, borderColor: this.view.color, visible: true });
    Object.assign(this.shadow, { left: left + 2, top: top + 1, width, height, visible: true });
    this.text.content = toStyled(lines);
    this.renderer.requestRender();
  }
}

/** Splits text into rows of at most `width` terminal columns. */
const graphemes = new Intl.Segmenter();

function chunk(text: string, width: number): string[] {
  const rows = [''];
  for (const { segment: char } of graphemes.segment(text)) {
    if (Bun.stringWidth(rows.at(-1)! + char) > width) rows.push('');
    rows[rows.length - 1] += char;
  }
  return rows;
}

/** The text box being typed into; long messages wrap and the last rows stay in sight. */
function field(text: string, width: number, height: number): Line[] {
  const edge = '─'.repeat(width + 2);
  const rows = chunk(text, width).slice(-height);
  return [
    [[`  ╭${edge}╮`, theme.dim]],
    ...rows.map((row): Line => [['  │ ', theme.dim], [row + ' '.repeat(width - Bun.stringWidth(row)), theme.fg], [' │', theme.dim]]),
    [[`  ╰${edge}╯`, theme.dim]],
  ];
}

/** The matches under the field, scrolled so the highlighted one stays in sight. */
function suggestionLines(suggestions: Suggestions, typed: string, frame: number, width: number, limit: number): Line[] {
  if (!limit) return [];
  const { options, highlighted } = suggestions;
  if (!options) return [[[`  ${spinner(frame)}  `, theme.amber], [t('Looking up users…'), theme.dim]]];
  const matches = matching(options, typed);
  if (matches.length === 0) return [[[`  ${t('No user matches; it will be sent as typed.')}`, theme.dim]]];
  const first = scrollOffset(suggestions.offset ?? 0, highlighted, matches.length, limit);
  suggestions.offset = first;
  return matches.slice(first, first + limit).map((name, i): Line =>
    [['  ', theme.panel], ...focusLine([[name, theme.value]], first + i === highlighted, width - 4)],
  );
}

export function inputView(prompt: InputPrompt): PopupView {
  return {
    title: ` ${prompt.title} `,
    color: theme.amber,
    placement: prompt.placement,
    lines: (frame, width, height) => {
      const cursor = Math.floor(frame / CURSOR_BLINK_FRAMES) % 2 === 0 ? '█' : ' ';
      const text = (prompt.secret ? '•'.repeat(prompt.buffer.length) : prompt.buffer) + cursor;
      const controls = t('enter accept · esc cancel');
      const completion = t('↑↓ choose · tab complete · enter accept · esc cancel');
      const footer = wrap(prompt.suggestions && Bun.stringWidth(completion) <= width ? completion : controls, width)
        .map((row): Line => center([[row, theme.value]], width));
      if (prompt.maxBytes !== undefined) {
        const used = Buffer.byteLength(prompt.buffer);
        const counter = t('{used}/{max} bytes', { used, max: prompt.maxBytes });
        footer.unshift(center([[counter, used > prompt.maxBytes ? theme.red : theme.dim]], width));
      }
      const label = wrap(prompt.label, width - 4).slice(0, Math.max(1, height - footer.length - 3))
        .map((row): Line => [[`  ${row}`, theme.value]]);
      const fieldWidth = Math.max(2, width - 8);
      if (height < footer.length + label.length + 3) {
        const editor: Line = [[chunk(text, width).at(-1)!, theme.value]];
        return [...label.slice(0, Math.max(0, height - footer.length - 1)), editor, ...footer].slice(-height);
      }
      const fieldHeight = Math.min(MAX_FIELD_ROWS, chunk(text, fieldWidth).length, height - footer.length - label.length - 2);
      const editor = field(text, fieldWidth, fieldHeight);
      const spare = height - label.length - editor.length - footer.length;
      const suggestions = prompt.suggestions
        ? suggestionLines(prompt.suggestions, prompt.buffer, frame, width, Math.min(MAX_SUGGESTIONS, spare)) : [];
      const padding: Line[] = spare - suggestions.length >= 2 ? [[]] : [];
      return [...padding, ...label, ...editor, ...suggestions, ...padding, ...footer];
    },
  };
}

export function busyView(title: string): PopupView {
  return {
    title: ` ${title} `,
    color: theme.amber,
    lines: (frame, width) => [
      [],
      center([[`${spinner(frame)}  `, theme.amber], [t('Sending over the radio…'), theme.value]], width),
      [],
    ],
  };
}

export function noticeView(kind: 'success' | 'error', message: string): PopupView {
  const ok = kind === 'success';
  const color = ok ? theme.fg : theme.red;
  return {
    title: ` ${ok ? t('Done') : t('Error')} `,
    color,
    lines: (_frame, width, height) => {
      const body = wrap(message, width - 4).slice(0, Math.max(1, height - 2))
        .map((row) => center([[row, theme.value]], width));
      const space: Line[] = height >= body.length + 5 ? [[]] : [];
      return [...space, center([[ok ? '✓' : '✗', color]], width), ...body, ...space,
        center([[t('press a key to close'), theme.value]], width)].slice(-height);
    },
  };
}
