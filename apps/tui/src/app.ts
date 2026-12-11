import { BoxRenderable, type CliRenderer, type KeyEvent, StyledText, TextRenderable, bg, fg } from '@opentui/core';
import { type BbsClient, type BbsHelloInfo, type BbsNodeTelemetry, RepeaterError, type RepeaterFailure } from 'bbs-core';
import { HEADER_HEIGHT, Header, type Hint } from './header.ts';
import { layoutDetail, toStyledText } from './detail-render.ts';
import { type Line, center, spinner, toStyled } from './full-screen.ts';
import { helpDetail } from './help.ts';
import { hintBar } from './hint-bar.ts';
import { t } from './i18n.ts';
import { menuLines } from './menu-render.ts';
import { newsPanel } from './news.ts';
import { showCrtEffect } from './crt.ts';
import { currentNode } from './node-service.ts';
import { nodeSummary, sideBySide } from './node-summary.ts';
import type { Batch, OnPage } from './pages.ts';
import { type InputPrompt, Popup, busyView, inputView, noticeView } from './popup.ts';
import { keepPlaying, play } from './sound.ts';
import { crtEnabled } from './settings.ts';
import { type Suggestions, completion, moveHighlight } from './suggestions.ts';
import { contentWidth, fit, formatRow } from './text.ts';
import { theme } from './theme.ts';
import { type Detail, MENU_VIEW, type ResourceView, type Row, VIEWS, type ViewAction, findView } from './views.ts';
import { NewsWatcher } from './watcher.ts';

const MAX_VISIBLE_ROWS = 80;
/** Big terminals get a centred window of this size instead of text stretched edge to edge. */
const MAX_WINDOW_WIDTH = 150;
const MAX_WINDOW_HEIGHT = 48;
/** The home menu keeps this width; the panels use what is left, when it is enough. */
const HOME_MENU_WIDTH = 72;
const HOME_GAP = 2;
const PANEL_WIDTH = { min: 40, max: 64 };
const HINT_ROWS = 2;
const FOOTER_HEIGHT = 1 + HINT_ROWS;
const TABLE_HEAD_HEIGHT = 2;
const BOX_PADDING = { x: 2, top: 1 };
const ROW_MARKER_WIDTH = 2;
const WAITING_SOUND_MS = 2200;
const SUCCESS_NOTICE_MS = 4000;
const SPINNER_FRAME_MS = 90;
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

/** A text input shown in a popup (view switch, filter, action arguments). */
interface Prompt extends InputPrompt {
  onChange?: (value: string) => void;
  onSubmit: (value: string) => void;
  onCancel?: () => void;
}

export interface AppOptions {
  /** How often to look for new mail and messages; never by default. */
  watchMs?: number;
  /** View to open first (name or alias); defaults to the home menu. */
  startView?: string;
}

/** k9s-style navigator: header, resource table and key hints, with popups for input and results. */
export class App {
  private view: ResourceView = MENU_VIEW;
  private readonly history: ResourceView[] = [];
  private rows: Row[] = [];
  private moreRows: Batch<Row>['more'];
  private filter = '';
  private selected = 0;
  private detail: Detail | null = null;
  private detailScroll = 0;
  private actionRunning = false;
  private prompt: Prompt | null = null;
  /** What the radio is being asked for right now; the body shows a spinner meanwhile. */
  private loading: { message: string; cancellable: boolean } | null = null;
  private loadFailed = false;
  private spinnerFrame = 0;
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private stopWaitingSound: (() => void) | null = null;
  private noticeOpen = false;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private status: { text: string; tone: Tone } = { text: '', tone: 'info' };
  private hello: BbsHelloInfo | null = null;
  private telemetry: BbsNodeTelemetry | null = null;
  private loadToken = 0;
  private stopped = false;

  private readonly window: BoxRenderable;
  private readonly header: Header;
  private readonly tableBox: BoxRenderable;
  private readonly tableHead: TextRenderable;
  private readonly tableRows: TextRenderable[] = [];
  private readonly body: TextRenderable;
  private readonly crumbLine: TextRenderable;
  private readonly hintLine: TextRenderable;
  private readonly popup: Popup;

  constructor(
    private readonly renderer: CliRenderer,
    private readonly client: BbsClient,
    private readonly onQuit: () => void,
    private readonly options: AppOptions = {},
  ) {
    const root = renderer.root;
    root.flexDirection = 'column';
    root.alignItems = 'center';
    root.justifyContent = 'center';

    this.window = new BoxRenderable(renderer, { id: 'window', flexDirection: 'column', backgroundColor: theme.bg });
    this.header = new Header(renderer);

    this.tableBox = new BoxRenderable(renderer, {
      id: 'table-box',
      flexGrow: 1,
      flexDirection: 'column',
      border: true,
      borderStyle: 'rounded',
      borderColor: theme.dim,
      paddingLeft: BOX_PADDING.x,
      paddingRight: BOX_PADDING.x,
      paddingTop: BOX_PADDING.top,
      backgroundColor: theme.bg,
      titleAlignment: 'center',
    });
    this.tableHead = new TextRenderable(renderer, { id: 'table-head', content: '', height: TABLE_HEAD_HEIGHT });
    this.tableBox.add(this.tableHead);
    for (let i = 0; i < MAX_VISIBLE_ROWS; i++) {
      const row = new TextRenderable(renderer, { id: `row-${i}`, content: '', fg: theme.fg, visible: false });
      this.tableRows.push(row);
      this.tableBox.add(row);
    }
    this.body = new TextRenderable(renderer, { id: 'body', content: '', fg: theme.fg, visible: false });
    this.tableBox.add(this.body);

    this.crumbLine = new TextRenderable(renderer, { id: 'crumbs', content: '', height: 1 });

    this.hintLine = new TextRenderable(renderer, { id: 'hints', content: '', height: HINT_ROWS });

    this.window.add(this.header.root);
    this.window.add(this.tableBox);
    this.window.add(this.crumbLine);
    this.window.add(this.hintLine);
    root.add(this.window);
    this.popup = new Popup(renderer);

    this.paint();
    renderer.keyInput.on('keypress', (key: KeyEvent) => this.onKey(key));
    renderer.on('resize', () => this.render());
  }

  async start(): Promise<void> {
    this.view = (this.options.startView && findView(this.options.startView)) || MENU_VIEW;
    this.render();
    this.refreshHeader();
    await this.loadView(this.view);
    this.render();
    if (this.options.watchMs) this.watch(this.options.watchMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.setLoading(null);
    this.closeNotice();
    this.popup.hide();
  }

  /** Applies the theme to what does not redraw itself. */
  private paint(): void {
    this.window.backgroundColor = theme.bg;
    this.tableBox.backgroundColor = theme.bg;
    this.tableBox.borderColor = theme.dim;
    this.body.fg = theme.fg;
    this.header.paint();
    this.popup.paint();
    this.renderer.setBackgroundColor(theme.bg);
    showCrtEffect(this.renderer, crtEnabled());
  }

  // ---- news -------------------------------------------------------------

  private watch(everyMs: number): void {
    const watcher = new NewsWatcher(this.client);
    const look = () => void this.lookForNews(watcher);
    look();
    this.watchTimer = setInterval(look, everyMs);
    this.watchTimer.unref?.();
  }

  /** Stays out of the way: not while the user waits or types, and silent if the radio does not answer. */
  private async lookForNews(watcher: NewsWatcher): Promise<void> {
    if (this.loading || this.prompt || this.actionRunning) return;
    const look = await watcher.look().catch(() => null);
    if (!look || this.stopped) return;
    this.hello = look.hello;
    if (look.news.length > 0) {
      play('success');
      this.setStatus(look.news.join('  '), 'busy');
    }
    this.render();
  }

  // ---- data -------------------------------------------------------------

  private visibleRows(): Row[] {
    if (this.loading) return [];
    const needle = this.filter.trim().toLowerCase();
    if (!needle) return this.rows;
    return this.rows.filter((r) => r.cells.join(' ').toLowerCase().includes(needle));
  }

  private async loadView(view: ResourceView): Promise<void> {
    const token = ++this.loadToken;
    this.view = view;
    this.detail = null;
    this.moreRows = undefined;
    this.loadFailed = false;
    const message = t('loading {name}…', { name: t(view.name) });
    this.setLoading({ message, cancellable: false });
    this.setStatus(message, 'busy');
    try {
      const batch = await view.load(this.client, this.pageProgress(token, false));
      if (token !== this.loadToken || this.stopped) return;
      this.setLoading(null);
      this.showRows(batch);
    } catch (err) {
      if (token !== this.loadToken || this.stopped) return;
      this.setLoading(null);
      this.rows = [];
      this.loadFailed = true;
      this.reportError(errorMessage(err));
    }
  }

  private showRows({ entries, more, failure, notice }: Batch<Row>): void {
    this.rows = entries;
    this.moreRows = more;
    this.selected = Math.min(this.selected, Math.max(0, this.visibleRows().length - 1));
    this.setStatus(notice ?? t('{n} {name}', { n: entries.length, name: t(this.view.name) }), notice ? 'busy' : 'info');
    this.reportPartialRead(failure);
  }

  private reportPartialRead(failure: string | undefined): void {
    if (failure) this.reportError(t('could not read everything (m to retry): {message}', { message: failure }));
  }

  /** Shows which page is on its way, and stops the reading once nobody waits for it. */
  private pageProgress(token: number, cancellable: boolean): OnPage {
    return (page, total) => {
      if (token !== this.loadToken || this.stopped) return false;
      this.setLoading({ message: t('reading {page} of {total}…', { page, total }), cancellable });
      this.render();
      return true;
    };
  }

  private canReadMore(): boolean {
    return !this.loading && Boolean(this.detail ? this.detail.more : this.moreRows);
  }

  private async readMore(): Promise<void> {
    if (this.detail?.more) {
      await this.extend(this.detail.more, (detail) => {
        this.detail = detail;
        this.reportPartialRead(detail.failure);
      });
    } else if (this.moreRows) {
      await this.extend(this.moreRows, (batch) => this.showRows(batch));
    }
  }

  /** Reads further pages; esc cancels and keeps what was already on screen. */
  private async extend<T>(read: (onPage: OnPage) => Promise<T>, show: (result: T) => void): Promise<void> {
    const token = ++this.loadToken;
    this.setLoading({ message: t('reading more…'), cancellable: true });
    try {
      const result = await read(this.pageProgress(token, true));
      if (token !== this.loadToken || this.stopped) return;
      this.setLoading(null);
      show(result);
    } catch (err) {
      if (token !== this.loadToken || this.stopped) return;
      this.setLoading(null);
      this.reportError(errorMessage(err));
    }
  }

  private async openSelected(): Promise<void> {
    const row = this.visibleRows()[this.selected];
    if (!row) return;
    if (row.enter) {
      const action = this.view.actions?.find((a) => a.key === row.enter);
      if (action) this.startAction(action);
      return;
    }
    const target = row.target ? findView(row.target) : undefined;
    if (target) {
      this.navigate(target);
      return;
    }
    if (row.onSelect) {
      const message = row.onSelect();
      // A setting may have changed the colours.
      this.paint();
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
    this.setLoading({ message: t('reading…'), cancellable: true });
    this.setStatus(t('reading…'), 'busy');
    try {
      const detail = await this.view.open(this.client, row, this.pageProgress(token, true));
      if (token !== this.loadToken || this.stopped) return;
      this.showDetail(detail);
    } catch (err) {
      if (token !== this.loadToken || this.stopped) return;
      this.setLoading(null);
      this.reportError(errorMessage(err));
    }
  }

  private showDetail(detail: Detail): void {
    this.setLoading(null);
    this.detail = detail;
    this.detailScroll = 0;
    this.setStatus(detail.title, 'info');
    this.reportPartialRead(detail.failure);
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
      this.reportError(t('nothing selected'));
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
        this.reportError(errorMessage(err));
        return;
      }
    }
    if (label === undefined) {
      void this.runAction(action, row, answers);
      return;
    }
    const suggest = action.suggestions?.[answers.length];
    this.openPrompt({
      title: t(action.label),
      label: t(label),
      buffer: answers.length === 0 ? (action.initial?.(row) ?? '') : '',
      secret: action.secret && answers.length === 0,
      suggestions: suggest ? this.loadSuggestions(suggest) : undefined,
      onSubmit: (value) => this.collectAnswers(action, row, [...answers, value]),
      onCancel: () => this.setStatus(t('cancelled'), 'info'),
    });
  }

  /** Starts empty and fills in when the BBS answers; if it can't, the user just types. */
  private loadSuggestions(load: (client: BbsClient) => Promise<string[]>): Suggestions {
    const suggestions: Suggestions = { options: null, highlighted: 0 };
    void load(this.client)
      .catch(() => [])
      .then((options) => {
        suggestions.options = options;
        this.render();
      });
    return suggestions;
  }

  private async runAction(action: ViewAction, row: Row | undefined, answers: string[]): Promise<void> {
    this.actionRunning = true;
    this.setStatus(t('{label}…', { label: t(action.label) }), 'busy');
    this.popup.show(busyView(t(action.label)));
    play('loading');
    try {
      const message = await action.run(this.client, row, answers);
      if (message === null) {
        this.popup.hide();
        this.setStatus(t('cancelled'), 'info');
        return;
      }
      // Say it worked right away: reloading the view over the radio takes a few more seconds.
      this.notify('success', message);
      const reopen = this.detail !== null;
      await this.loadView(this.view);
      if (reopen) await this.openSelected();
      this.setStatus(message, 'info');
      this.refreshHeader();
    } catch (err) {
      this.reportError(errorMessage(err));
    } finally {
      this.actionRunning = false;
    }
  }

  // ---- input ------------------------------------------------------------

  private onKey(key: KeyEvent): void {
    if (this.noticeOpen) {
      // Any key closes a notice; enter and esc do nothing else, the rest also act as usual.
      this.closeNotice();
      if (key.name === 'return' || key.name === 'escape') return;
    }
    if (this.actionRunning) return;
    if (this.prompt) {
      this.onPromptKey(key, this.prompt);
    } else {
      this.onNormalKey(key);
    }
    this.render();
  }

  private openPrompt(prompt: Prompt): void {
    this.closeNotice();
    this.prompt = prompt;
    this.popup.show(inputView(prompt));
    this.render();
  }

  private closePrompt(): Prompt | null {
    const closed = this.prompt;
    this.prompt = null;
    this.popup.hide();
    return closed;
  }

  private onPromptKey(key: KeyEvent, prompt: Prompt): void {
    if (key.name === 'escape') {
      this.closePrompt();
      prompt.onCancel?.();
    } else if (key.name === 'return') {
      this.closePrompt();
      prompt.onSubmit(completion(prompt.suggestions, prompt.buffer));
    } else if (key.name === 'tab') {
      this.typeInto(prompt, completion(prompt.suggestions, prompt.buffer));
    } else if (prompt.suggestions && (key.name === 'up' || key.name === 'down')) {
      moveHighlight(prompt.suggestions, prompt.buffer, key.name === 'up' ? -1 : 1);
    } else if (key.name === 'backspace') {
      this.typeInto(prompt, prompt.buffer.slice(0, -1));
    } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
      this.typeInto(prompt, prompt.buffer + key.sequence);
    }
  }

  private typeInto(prompt: Prompt, value: string): void {
    prompt.buffer = value;
    if (prompt.suggestions) prompt.suggestions.highlighted = 0;
    prompt.onChange?.(value);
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
      this.openPrompt({
        title: t('View'),
        label: t('Which view? (boards, mail, users…)'),
        buffer: '',
        onSubmit: (v) => this.runCommand(v.trim()),
      });
    } else if (sequence === '/') {
      this.openPrompt({
        title: t('Filter'),
        label: t('Show rows containing'),
        placement: 'bottom',
        buffer: this.filter,
        onChange: (v) => this.setFilter(v),
        onSubmit: () => undefined,
        onCancel: () => this.setFilter(''),
      });
    } else if (sequence === 'm' && this.canReadMore()) {
      void this.readMore().then(() => this.render());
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
    if (this.loading?.cancellable) {
      this.cancelReading();
    } else if (this.detail) {
      this.detail = null;
    } else if (this.filter) {
      this.setFilter('');
    } else {
      const previous = this.history.pop();
      if (previous) this.switchTo(previous);
    }
  }

  /** Esc while a detail is on its way: forget the answer and stay on the list. */
  private cancelReading(): void {
    this.loadToken++;
    this.setLoading(null);
    this.setStatus(t('cancelled'), 'info');
  }

  private setLoading(loading: App['loading']): void {
    this.loading = loading;
    if (!loading) {
      if (this.spinnerTimer) clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
      this.stopWaitingSound?.();
      this.stopWaitingSound = null;
      return;
    }
    this.stopWaitingSound ??= keepPlaying('loading', WAITING_SOUND_MS);
    this.spinnerTimer ??= setInterval(() => {
      this.spinnerFrame++;
      this.render();
    }, SPINNER_FRAME_MS);
    this.spinnerTimer.unref?.();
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
      this.reportError(t('unknown view: {word} (try ?)', { word }));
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
    if (this.detail) {
      this.detailScroll = index; // rendering clamps it to the last screenful
      return;
    }
    this.selected = Math.max(0, Math.min(index, this.visibleRows().length - 1));
  }

  private setStatus(text: string, tone: Tone): void {
    this.status = { text, tone };
    this.render();
  }

  /** Errors go to the status bar and, unless the user is typing, to a popup. */
  private reportError(message: string): void {
    this.setStatus(message, 'error');
    this.notify('error', message);
  }

  private notify(kind: 'success' | 'error', message: string): void {
    if (this.stopped || this.prompt) return;
    this.closeNotice();
    this.noticeOpen = true;
    play(kind);
    this.popup.show(noticeView(kind, message));
    if (kind === 'error') return;
    this.noticeTimer = setTimeout(() => this.closeNotice(), SUCCESS_NOTICE_MS);
    this.noticeTimer.unref?.();
  }

  private closeNotice(): void {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
    if (!this.noticeOpen) return;
    this.noticeOpen = false;
    this.popup.hide();
  }

  // ---- rendering --------------------------------------------------------

  private windowSize(): { width: number; height: number } {
    return {
      width: Math.min(this.renderer.width, MAX_WINDOW_WIDTH),
      height: Math.min(this.renderer.height, MAX_WINDOW_HEIGHT),
    };
  }

  private render(): void {
    if (this.stopped) return;
    const { width, height } = this.windowSize();
    this.window.width = width;
    this.window.height = height;
    const innerWidth = Math.max(10, width - 2 - 2 * BOX_PADDING.x);
    const innerHeight = Math.max(1, height - HEADER_HEIGHT - FOOTER_HEIGHT - 2 - BOX_PADDING.top);

    this.header.update({
      hello: this.hello,
      telemetry: this.telemetry,
      link: `${this.client.transport.mode} · ${t(this.client.transport.status)}`,
      width,
    });
    this.renderContent(innerWidth, innerHeight);
    this.popup.redraw();
    this.renderCrumbs();
    this.hintLine.content = toStyled(hintBar(this.hintItems(), width, HINT_ROWS));
    this.renderer.requestRender();
  }

  private renderContent(width: number, height: number): void {
    if (this.loading) {
      const line: Line = [[`${spinner(this.spinnerFrame)}  `, theme.amber], [this.loading.message, theme.value]];
      this.renderMessage(line, width, height);
    } else if (this.detail) {
      this.renderDetail(this.detail, width, height);
    } else if (this.visibleRows().length === 0) {
      this.renderMessage([[this.emptyReason(), theme.dim]], width, height);
    } else if (this.view === MENU_VIEW) {
      this.renderBody(toStyled(this.homeLines(width, height)), this.listTitle());
    } else {
      this.renderTable(width, height);
    }
  }

  /** The menu, with the repeater and the latest messages beside it on wide terminals. */
  private homeLines(width: number, height: number): Line[] {
    const room = width - HOME_MENU_WIDTH - HOME_GAP;
    if (room < PANEL_WIDTH.min) return menuLines(this.visibleRows(), this.selected, width, height);
    const menu = menuLines(this.visibleRows(), this.selected, HOME_MENU_WIDTH, height);
    return sideBySide(menu, this.homePanels(Math.min(room, PANEL_WIDTH.max)).slice(0, height), HOME_MENU_WIDTH + HOME_GAP);
  }

  private homePanels(width: number): Line[] {
    const service = currentNode();
    return [...(service ? nodeSummary(service, width) : []), ...newsPanel(width)];
  }

  private listTitle(): string {
    const filterTag = this.filter ? ` /${this.filter}` : '';
    const unread = this.moreRows ? '+' : '';
    return ` ${t(this.view.name)} · ${this.visibleRows().length}${unread}${filterTag} `;
  }

  private hintItems(): Hint[] {
    const actions = [...(this.detail?.actions ?? []), ...(this.view.actions ?? [])].map((a): Hint => [a.key, t(a.label)]);
    const more: Hint[] = this.canReadMore() ? [['m', t('load more')]] : [];
    return [...more, ...actions, ...BASE_HINTS.map(([key, label]): Hint => [key, t(label)])];
  }

  private renderBody(content: string | StyledText, title: string): void {
    for (const el of this.tableRows) el.visible = false;
    this.tableHead.visible = false;
    this.tableBox.title = title;
    this.body.visible = true;
    this.body.content = content;
  }

  private emptyReason(): string {
    if (this.loadFailed) return t('Could not load. Press r to try again.');
    return this.filter ? t('Nothing matches the filter.') : t('Nothing here yet.');
  }

  /** A single line in the middle of the body, instead of an empty or stale table. */
  private renderMessage(line: Line, width: number, height: number): void {
    const above = Array.from({ length: Math.max(0, Math.floor(height / 2) - 1) }, (): Line => []);
    this.renderBody(toStyled([...above, center(line, width)]), ` ${t(this.view.name)} `);
  }

  private renderDetail(detail: Detail, width: number, height: number): void {
    const lines = layoutDetail(detail, width);
    this.detailScroll = Math.min(this.detailScroll, Math.max(0, lines.length - height));
    const slice = lines.slice(this.detailScroll, this.detailScroll + height);
    this.renderBody(toStyledText(slice), ` ${detail.title} `);
  }

  private renderTable(width: number, height: number): void {
    const rows = this.visibleRows();
    this.tableBox.title = this.listTitle();
    this.body.visible = false;
    this.tableHead.visible = true;
    const titles = this.view.columns.map((c) => t(c.title));
    const needed = contentWidth(this.view.columns.map((c, i) => ({ ...c, title: titles[i]! })), rows.map((r) => r.cells));
    const cellsWidth = Math.min(width - ROW_MARKER_WIDTH, needed);
    this.tableHead.content = toStyled([
      [['  ' + formatRow(titles, this.view.columns, cellsWidth), theme.amber]],
      [['─'.repeat(width), theme.faint]],
    ]);

    const visible = Math.min(height - TABLE_HEAD_HEIGHT, MAX_VISIBLE_ROWS);
    const offset = Math.max(0, Math.min(this.selected - visible + 1, Math.max(0, rows.length - visible)));
    this.tableRows.forEach((el, i) => {
      const row = rows[offset + i];
      if (!row || i >= visible) {
        el.visible = false;
        return;
      }
      const isSelected = offset + i === this.selected;
      el.visible = true;
      el.content = fit((isSelected ? '▸ ' : '  ') + formatRow(row.cells, this.view.columns, cellsWidth), width);
      el.fg = isSelected ? theme.selectedFg : row.accent ? theme.amber : theme.fg;
      el.bg = isSelected ? theme.selectedBg : theme.bg;
    });
  }

  private renderCrumbs(): void {
    const crumbs = [t(this.view.name), ...(this.detail ? [this.detail.title] : []), ...(this.filter ? [`/${this.filter}`] : [])];
    const tags = crumbs.map((c) => bg(theme.amber)(fg(theme.bg)(` <${c}> `)));
    const color = this.status.tone === 'error' ? theme.red : this.status.tone === 'busy' ? theme.amber : theme.dim;
    this.crumbLine.content = new StyledText([...tags, fg(color)(`  ${this.status.text}`)]);
  }
}

const REPEATER_FAILURES: Record<RepeaterFailure, () => string> = {
  timeout: () => t('the repeater did not answer'),
  refused: () => t('your Companion refused the request'),
  login: () => t('wrong password, or the repeater did not answer'),
  firmware: () => t('update your Companion firmware to reach repeaters over this connection'),
};

function errorMessage(err: unknown): string {
  const reason = err instanceof RepeaterError ? REPEATER_FAILURES[err.failure]() : err instanceof Error ? err.message : String(err);
  return t('error: {message}', { message: reason });
}
