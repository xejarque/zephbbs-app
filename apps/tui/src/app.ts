import { BoxRenderable, type CliRenderer, type KeyEvent, StyledText, TextRenderable, bg, fg } from '@opentui/core';
import type { BbsClient, BbsHelloInfo, BbsNodeTelemetry } from 'bbs-core';
import { HEADER_HEIGHT, Header, type Hint } from './header.ts';
import { layoutDetail, toStyledText } from './detail-render.ts';
import { helpDetail } from './help.ts';
import { t } from './i18n.ts';
import { SPLASH_MS, splashScreen } from './splash.ts';
import { fit, formatRow } from './text.ts';
import { theme } from './theme.ts';
import { type Detail, MENU_VIEW, type ResourceView, type Row, VIEWS, type ViewAction, findView } from './views.ts';

const MAX_VISIBLE_ROWS = 80;
const CURSOR_BLINK_MS = 530;
export const BASE_HINTS: Hint[] = [
  ['enter', 'Open'],
  ['esc', 'Back'],
  ['?', 'Help'],
  [':', 'View'],
  ['q', 'Quit'],
  ['/', 'Filter'],
  ['r', 'Refresh'],
];

type Tone = 'info' | 'busy' | 'error';

/** A single-line text input shown at the bottom (view switch, filter, action arguments). */
interface Prompt {
  label: string;
  buffer: string;
  onChange?: (value: string) => void;
  onSubmit: (value: string) => void;
  onCancel?: () => void;
}

export interface AppOptions {
  splash?: boolean;
  /** View to open first (name or alias); defaults to the home menu. */
  startView?: string;
}

/** k9s-style navigator: header, resource table, prompt line and key hints. */
export class App {
  private view: ResourceView = MENU_VIEW;
  private readonly history: ResourceView[] = [];
  private rows: Row[] = [];
  private filter = '';
  private selected = 0;
  private detail: Detail | null = null;
  private detailScroll = 0;
  private actionRunning = false;
  private prompt: Prompt | null = null;
  private cursorOn = true;
  private splash: string | null = null;
  private status: { text: string; tone: Tone } = { text: '', tone: 'info' };
  private hello: BbsHelloInfo | null = null;
  private telemetry: BbsNodeTelemetry | null = null;
  private loadToken = 0;
  private stopped = false;
  private blinkTimer: ReturnType<typeof setInterval> | null = null;

  private readonly header: Header;
  private readonly tableBox: BoxRenderable;
  private readonly tableHead: TextRenderable;
  private readonly tableRows: TextRenderable[] = [];
  private readonly body: TextRenderable;
  private readonly promptLine: TextRenderable;
  private readonly crumbLine: TextRenderable;

  constructor(
    private readonly renderer: CliRenderer,
    private readonly client: BbsClient,
    private readonly onQuit: () => void,
    private readonly options: AppOptions = {},
  ) {
    const root = renderer.root;
    root.flexDirection = 'column';

    this.header = new Header(renderer);

    this.tableBox = new BoxRenderable(renderer, {
      id: 'table-box',
      flexGrow: 1,
      flexDirection: 'column',
      border: true,
      borderStyle: 'single',
      borderColor: theme.dim,
      backgroundColor: theme.bg,
      titleAlignment: 'center',
    });
    this.tableHead = new TextRenderable(renderer, { id: 'table-head', content: '', fg: theme.amber });
    this.tableBox.add(this.tableHead);
    for (let i = 0; i < MAX_VISIBLE_ROWS; i++) {
      const row = new TextRenderable(renderer, { id: `row-${i}`, content: '', fg: theme.fg, visible: false });
      this.tableRows.push(row);
      this.tableBox.add(row);
    }
    this.body = new TextRenderable(renderer, { id: 'body', content: '', fg: theme.fg, visible: false });
    this.tableBox.add(this.body);

    this.promptLine = new TextRenderable(renderer, { id: 'prompt', content: '', fg: theme.fg, height: 1, visible: false });
    this.crumbLine = new TextRenderable(renderer, { id: 'crumbs', content: '', height: 1 });

    root.add(this.header.root);
    root.add(this.promptLine);
    root.add(this.tableBox);
    root.add(this.crumbLine);

    renderer.setBackgroundColor(theme.bg);
    renderer.keyInput.on('keypress', (key: KeyEvent) => this.onKey(key));
    renderer.on('resize', () => this.render());
  }

  async start(): Promise<void> {
    this.blinkTimer = setInterval(() => this.blink(), CURSOR_BLINK_MS);
    this.blinkTimer.unref?.();

    this.view = (this.options.startView && findView(this.options.startView)) || MENU_VIEW;
    const showSplash = this.options.splash ?? true;
    if (showSplash) {
      this.splash = splashScreen(this.renderer.width, this.renderer.height - HEADER_HEIGHT - 6, this.client.transport.mode);
    }
    this.render();
    this.refreshHeader();
    await Promise.all([
      this.loadView(this.view),
      showSplash ? new Promise((resolve) => setTimeout(resolve, SPLASH_MS)) : Promise.resolve(),
    ]);
    this.splash = null;
    this.render();
  }

  stop(): void {
    this.stopped = true;
    if (this.blinkTimer) clearInterval(this.blinkTimer);
  }

  // ---- data -------------------------------------------------------------

  private visibleRows(): Row[] {
    const needle = this.filter.trim().toLowerCase();
    if (!needle) return this.rows;
    return this.rows.filter((r) => r.cells.join(' ').toLowerCase().includes(needle));
  }

  private async loadView(view: ResourceView): Promise<void> {
    const token = ++this.loadToken;
    this.view = view;
    this.detail = null;
    this.setStatus(t('loading {name}…', { name: t(view.name) }), 'busy');
    try {
      const rows = await view.load(this.client);
      if (token !== this.loadToken || this.stopped) return;
      this.rows = rows;
      this.selected = Math.min(this.selected, Math.max(0, this.visibleRows().length - 1));
      this.setStatus(t('{n} {name}', { n: rows.length, name: t(view.name) }), 'info');
    } catch (err) {
      if (token !== this.loadToken || this.stopped) return;
      this.rows = [];
      this.setStatus(errorMessage(err), 'error');
    }
  }

  private async openSelected(): Promise<void> {
    const row = this.visibleRows()[this.selected];
    if (!row) return;
    const target = row.target ? findView(row.target) : undefined;
    if (target) {
      this.navigate(target);
      return;
    }
    if (row.onSelect) {
      const message = row.onSelect();
      await this.loadView(this.view);
      this.setStatus(message, 'info');
      return;
    }
    if (row.detail) {
      this.showDetail(row.detail);
      return;
    }
    if (!this.view.open) return;
    const token = ++this.loadToken;
    this.setStatus(t('reading…'), 'busy');
    try {
      const detail = await this.view.open(this.client, row);
      if (token !== this.loadToken || this.stopped) return;
      this.showDetail(detail);
    } catch (err) {
      if (token !== this.loadToken || this.stopped) return;
      this.setStatus(errorMessage(err), 'error');
    }
  }

  private showDetail(detail: Detail): void {
    this.detail = detail;
    this.detailScroll = 0;
    this.setStatus(detail.title, 'info');
  }

  private refreshHeader(): void {
    void this.loadHeaderInfo().finally(() => this.render());
  }

  /** HELLO then NODE; a failure is reported instead of leaving the header blank without a reason. */
  private async loadHeaderInfo(): Promise<void> {
    try {
      this.hello = await this.client.hello();
      this.telemetry = await this.client.nodeInfo();
    } catch (err) {
      if (!this.stopped) this.setStatus(errorMessage(err), 'error');
    }
  }

  // ---- actions ----------------------------------------------------------

  private startAction(action: ViewAction): void {
    const row = this.visibleRows()[this.selected];
    if (action.needsRow && !row) {
      this.setStatus(t('nothing selected'), 'error');
      return;
    }
    this.collectAnswers(action, row, []);
  }

  private collectAnswers(action: ViewAction, row: Row | undefined, answers: string[]): void {
    let label = action.prompts[answers.length];
    if (action.confirmation && answers.length === action.prompts.length) {
      try {
        label = action.confirmation(answers);
      } catch (err) {
        this.setStatus(errorMessage(err), 'error');
        return;
      }
    }
    if (label === undefined) {
      void this.runAction(action, row, answers);
      return;
    }
    this.openPrompt({
      label: t(label),
      buffer: '',
      onSubmit: (value) => this.collectAnswers(action, row, [...answers, value]),
      onCancel: () => this.setStatus(t('cancelled'), 'info'),
    });
  }

  private async runAction(action: ViewAction, row: Row | undefined, answers: string[]): Promise<void> {
    this.actionRunning = true;
    this.setStatus(t('{label}…', { label: t(action.label) }), 'busy');
    try {
      const message = await action.run(this.client, row, answers);
      if (message === null) {
        this.setStatus(t('cancelled'), 'info');
        return;
      }
      const reopen = this.detail !== null;
      await this.loadView(this.view);
      if (reopen) await this.openSelected();
      this.setStatus(message, 'info');
      this.refreshHeader();
    } catch (err) {
      this.setStatus(errorMessage(err), 'error');
    } finally {
      this.actionRunning = false;
    }
  }

  // ---- input ------------------------------------------------------------

  private onKey(key: KeyEvent): void {
    if (this.actionRunning) return;
    if (this.splash) {
      this.splash = null;
    } else if (this.prompt) {
      this.onPromptKey(key, this.prompt);
    } else {
      this.onNormalKey(key);
    }
    this.render();
  }

  private openPrompt(prompt: Prompt): void {
    this.prompt = prompt;
    this.cursorOn = true;
    this.render();
  }

  private closePrompt(): Prompt | null {
    const closed = this.prompt;
    this.prompt = null;
    return closed;
  }

  private onPromptKey(key: KeyEvent, prompt: Prompt): void {
    if (key.name === 'escape') {
      this.closePrompt();
      prompt.onCancel?.();
    } else if (key.name === 'return') {
      this.closePrompt();
      prompt.onSubmit(prompt.buffer);
    } else if (key.name === 'backspace') {
      prompt.buffer = prompt.buffer.slice(0, -1);
      prompt.onChange?.(prompt.buffer);
    } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
      prompt.buffer += key.sequence;
      prompt.onChange?.(prompt.buffer);
    }
  }

  private onNormalKey(key: KeyEvent): void {
    switch (key.name) {
      case 'j':
      case 'down':
        return this.move(1);
      case 'k':
      case 'up':
        return this.move(-1);
      case 'pagedown':
        return this.move(10);
      case 'pageup':
        return this.move(-10);
      case 'g':
        return this.moveTo(key.shift ? Number.MAX_SAFE_INTEGER : 0);
      case 'home':
        return this.moveTo(0);
      case 'end':
        return this.moveTo(Number.MAX_SAFE_INTEGER);
      case 'return':
      case 'right':
        if (!this.detail) void this.openSelected().then(() => this.render());
        return;
      case 'escape':
      case 'backspace':
      case 'left':
        this.goBack();
        return;
      case 'r':
        void this.loadView(this.view).then(() => this.render());
        return;
      case 'q':
        return this.onQuit();
      default:
        break;
    }
    this.onSymbolKey(key.sequence);
  }

  private onSymbolKey(sequence: string | undefined): void {
    if (sequence === ':') {
      this.openPrompt({ label: ':', buffer: '', onSubmit: (v) => this.runCommand(v.trim()) });
    } else if (sequence === '/') {
      this.openPrompt({
        label: '/',
        buffer: this.filter,
        onChange: (v) => this.setFilter(v),
        onSubmit: () => undefined,
        onCancel: () => this.setFilter(''),
      });
    } else if (sequence === '?') {
      this.showDetail(helpDetail());
    } else {
      this.onActionKey(sequence);
    }
  }

  private onActionKey(sequence: string | undefined): void {
    const hotRow = this.visibleRows().findIndex((r) => r.hotkey !== undefined && r.hotkey === sequence);
    if (hotRow >= 0) {
      this.selected = hotRow;
      void this.openSelected().then(() => this.render());
      return;
    }
    const action = this.detail?.actions?.find((a) => a.key === sequence) ?? this.view.actions?.find((a) => a.key === sequence);
    if (action) this.startAction(action);
  }

  private goBack(): void {
    if (this.detail) {
      this.detail = null;
    } else if (this.filter) {
      this.setFilter('');
    } else {
      const previous = this.history.pop();
      if (previous) this.switchTo(previous);
    }
  }

  /** Opens a view, remembering the current one so Esc can come back. */
  private navigate(view: ResourceView): void {
    if (view === this.view) return;
    this.history.push(this.view);
    this.switchTo(view);
  }

  private switchTo(view: ResourceView): void {
    this.selected = 0;
    this.filter = '';
    void this.loadView(view).then(() => this.render());
  }

  private runCommand(word: string): void {
    if (word === 'q' || word === 'quit') return this.onQuit();
    const view = findView(word);
    if (!view) {
      this.setStatus(t('unknown view: {word} (try ?)', { word }), 'error');
      return;
    }
    this.navigate(view);
  }

  private setFilter(value: string): void {
    this.filter = value;
    this.selected = 0;
    this.render();
  }

  private move(delta: number): void {
    if (this.detail) {
      this.detailScroll = Math.max(0, this.detailScroll + delta);
      return;
    }
    this.moveTo(this.selected + delta);
  }

  private moveTo(index: number): void {
    this.selected = Math.max(0, Math.min(index, this.visibleRows().length - 1));
  }

  private setStatus(text: string, tone: Tone): void {
    this.status = { text, tone };
    this.render();
  }

  private blink(): void {
    if (this.stopped || !this.prompt) return;
    this.cursorOn = !this.cursorOn;
    this.renderPrompt();
    this.renderer.requestRender();
  }

  // ---- rendering --------------------------------------------------------

  private render(): void {
    if (this.stopped) return;
    const innerWidth = Math.max(10, this.renderer.width - 2);
    const promptRows = this.prompt ? 1 : 0;
    const tableHeight = Math.max(1, this.renderer.height - HEADER_HEIGHT - 2 - 1 - promptRows);

    this.header.update({
      hello: this.hello,
      telemetry: this.telemetry,
      link: `${this.client.transport.mode} · ${t(this.client.transport.status)}`,
      hints: this.hintItems(),
      width: this.renderer.width,
    });
    if (this.splash) {
      this.renderBody(this.splash, '');
    } else if (this.detail) {
      this.renderDetail(this.detail, innerWidth, tableHeight);
    } else {
      this.renderTable(innerWidth, tableHeight);
    }
    this.renderPrompt();
    this.renderCrumbs();
    this.renderer.requestRender();
  }

  private hintItems(): Hint[] {
    const actions = [...(this.detail?.actions ?? []), ...(this.view.actions ?? [])].map((a): Hint => [a.key, t(a.label)]);
    return [...actions, ...BASE_HINTS.map(([key, label]): Hint => [key, t(label)])];
  }

  private renderBody(content: string | StyledText, title: string): void {
    for (const el of this.tableRows) el.visible = false;
    this.tableHead.visible = false;
    this.tableBox.title = title;
    this.body.visible = true;
    this.body.content = content;
  }

  private renderDetail(detail: Detail, width: number, height: number): void {
    const lines = layoutDetail(detail, width);
    this.detailScroll = Math.min(this.detailScroll, Math.max(0, lines.length - height));
    const slice = lines.slice(this.detailScroll, this.detailScroll + height);
    this.renderBody(toStyledText(slice), ` ${detail.title} `);
  }

  private renderTable(width: number, height: number): void {
    const rows = this.visibleRows();
    const filterTag = this.filter ? ` /${this.filter}` : '';
    this.tableBox.title = ` ${t(this.view.name)}(${t('all')})[${rows.length}]${filterTag} `;
    this.body.visible = false;
    this.tableHead.visible = true;
    this.tableHead.content = formatRow(
      this.view.columns.map((c) => t(c.title)),
      this.view.columns,
      width,
    );

    const visible = Math.min(height - 1, MAX_VISIBLE_ROWS);
    const offset = Math.max(0, Math.min(this.selected - visible + 1, Math.max(0, rows.length - visible)));
    this.tableRows.forEach((el, i) => {
      const row = rows[offset + i];
      if (!row || i >= visible) {
        el.visible = false;
        return;
      }
      const isSelected = offset + i === this.selected;
      el.visible = true;
      el.content = formatRow(row.cells, this.view.columns, width);
      el.fg = isSelected ? theme.selectedFg : row.accent ? theme.amber : theme.fg;
      el.bg = isSelected ? theme.selectedBg : theme.bg;
    });
  }

  private renderPrompt(): void {
    this.promptLine.visible = this.prompt !== null;
    if (!this.prompt) return;
    const cursor = this.cursorOn ? '█' : ' ';
    this.promptLine.content = fit(` ${this.prompt.label}${this.prompt.buffer}${cursor}`, this.renderer.width);
  }

  private renderCrumbs(): void {
    const crumbs = [t(this.view.name), ...(this.detail ? [this.detail.title] : []), ...(this.filter ? [`/${this.filter}`] : [])];
    const tags = crumbs.map((c) => bg(theme.amber)(fg(theme.bg)(` <${c}> `)));
    const color = this.status.tone === 'error' ? theme.red : this.status.tone === 'busy' ? theme.amber : theme.dim;
    this.crumbLine.content = new StyledText([...tags, fg(color)(`  ${this.status.text}`)]);
  }
}

function errorMessage(err: unknown): string {
  return t('error: {message}', { message: err instanceof Error ? err.message : String(err) });
}
