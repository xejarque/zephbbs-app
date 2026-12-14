import { BoxRenderable, type CliRenderer, type KeyEvent, StyledText, TextRenderable } from '@opentui/core';
import { type BbsClient, type BbsHelloInfo, type BbsNodeTelemetry, CompanionChannelError, GattBbsTransport, PUSH_RF_RX, RepeaterError, type RepeaterFailure, utf8Decode } from 'bbs-core';
import { type MonitorState, monitorBand, monitorRail } from './dashboards.ts';
import { COMPACT_MENU_WIDTH, HEADER_HEIGHT, WIDE_MENU_WIDTH, Header, type Hint, sidebarLines } from './header.ts';
import { layoutDetail, toStyledText } from './detail-render.ts';
import { type Line, center, fitLine, focusLine, spinner, toStyled } from './full-screen.ts';
import { meterLine, sparkline } from './gauges.ts';
import { helpDetail } from './help.ts';
import { hintBar } from './hint-bar.ts';
import { t } from './i18n.ts';
import { capitalize, menuLines, moreMenuRows } from './menu-render.ts';
import { newsPreview } from './news.ts';
import { showCrtEffect } from './crt.ts';
import { currentNode } from './node-service.ts';
import type { Batch, OnPage } from './pages.ts';
import { type InputPrompt, Popup, busyView, inputView, noticeView } from './popup.ts';
import type { RadioSession } from './radio.ts';
import { RADIO_VIEW, radioRows } from './radio-view.ts';
import { keepPlaying, play } from './sound.ts';
import { crtEnabled } from './settings.ts';
import { type Suggestions, completion, moveHighlight } from './suggestions.ts';
import { fit, removeLastGrapheme, scrollOffset, tableColumns, wrap } from './text.ts';
import { theme } from './theme.ts';
import { type Detail, MENU_VIEW, SECTIONS, SETTINGS_VIEW, TOP_VIEWS, type ResourceView, type Row, type ViewAction, findView, homeShortcut, topView } from './views.ts';
import { NewsWatcher } from './watcher.ts';

const MAX_VISIBLE_ROWS = 80;
/** Big terminals get a centred window of this size instead of text stretched edge to edge. */
const MAX_WINDOW_WIDTH = 150;
const MAX_WINDOW_HEIGHT = 48;
const HINT_ROWS = 2;
const TABLE_HEAD_HEIGHT = 2;
const BOX_PADDING = { x: 2, top: 1 };
const ROW_MARKER_WIDTH = 2;
const METER_MIN_WIDTH = 48;
const WAITING_SOUND_MS = 2200;
const SUCCESS_NOTICE_MS = 4000;
const SPINNER_FRAME_MS = 90;
export const BASE_HINTS: Hint[] = [
  ['enter', 'Open'],
  ['esc', 'Back'],
  ['?', 'Help'],
  [':', 'View'],
  ['r', 'Refresh'],
  ['/', 'Filter'],
  ['q', 'Quit'],
];

type Tone = 'info' | 'busy' | 'error';

interface ListState {
  view: ResourceView;
  rows: Row[];
  moreRows: Batch<Row>['more'];
  filter: string;
  selected: number;
  offset: number;
  loadFailed: boolean;
  status: { text: string; tone: Tone };
  navIndex: number;
}

/** A text input shown in a popup (view switch, filter, action arguments). */
interface Prompt extends InputPrompt {
  onChange?: (value: string) => void;
  onSubmit: (value: string) => void;
  onCancel?: () => void;
}

export interface AppOptions {
  /** How often to look for new mail and messages; never by default. */
  watchMs?: number;
  changeBbs?: () => void;
  /** View to open first (name or alias); defaults to the home menu. */
  startView?: string;
  radio?: RadioSession;
}

/** k9s-style navigator: header, resource table and key hints, with popups for input and results. */
export class App {
  private view: ResourceView = MENU_VIEW;
  private readonly history: ListState[] = [];
  private rows: Row[] = [];
  private moreRows: Batch<Row>['more'];
  private filter = '';
  private selected = 0;
  private offset = 0;
  private navFocused = false;
  private navIndex = 0;
  private navOffset = 0;
  private detail: Detail | null = null;
  private detailScroll = 0;
  private detailEnd = 0;
  private followRadio = false;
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
  private stopRadioUpdates?: () => void;
  private stopMonitorUpdates?: () => void;
  private monitorTimer?: ReturnType<typeof setTimeout>;
  private monitorRefresh?: Promise<void>;
  private status: { text: string; tone: Tone } = { text: '', tone: 'info' };
  private hello: BbsHelloInfo | null = null;
  private telemetry: BbsNodeTelemetry | null = null;
  private loadToken = 0;
  private stopped = false;

  private readonly window: BoxRenderable;
  private readonly header: Header;
  private readonly workspace: BoxRenderable;
  private readonly sidebar: TextRenderable;
  private readonly monitorBand: TextRenderable;
  private readonly monitorRail: TextRenderable;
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
    root.justifyContent = 'flex-start';

    this.window = new BoxRenderable(renderer, { id: 'window', flexDirection: 'column', backgroundColor: theme.bg });
    this.header = new Header(renderer);
    this.workspace = new BoxRenderable(renderer, { id: 'workspace', flexDirection: 'row', flexGrow: 1 });
    this.sidebar = new TextRenderable(renderer, { id: 'sidebar', content: '', marginRight: 1, visible: false });
    this.monitorBand = new TextRenderable(renderer, { id: 'monitor-band', content: '', height: 0 });
    this.monitorRail = new TextRenderable(renderer, { id: 'monitor-rail', content: '', visible: false, marginLeft: 1 });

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
      const row = new TextRenderable(renderer, { id: `row-${i}`, content: '', height: 1, visible: false });
      this.tableRows.push(row);
      this.tableBox.add(row);
    }
    this.body = new TextRenderable(renderer, { id: 'body', content: '', fg: theme.fg, visible: false });
    this.tableBox.add(this.body);

    this.crumbLine = new TextRenderable(renderer, { id: 'crumbs', content: '', height: 1 });

    this.hintLine = new TextRenderable(renderer, { id: 'hints', content: '', height: HINT_ROWS });

    this.window.add(this.header.root);
    this.window.add(this.monitorBand);
    this.workspace.add(this.sidebar);
    this.workspace.add(this.tableBox);
    this.workspace.add(this.monitorRail);
    this.window.add(this.workspace);
    this.window.add(this.crumbLine);
    this.window.add(this.hintLine);
    root.add(this.window);
    this.popup = new Popup(renderer);

    this.paint();
    renderer.keyInput.on('keypress', (key: KeyEvent) => this.onKey(key));
    renderer.keyInput.on('paste', ({ bytes }) => {
      if (this.prompt?.maxBytes === undefined) return;
      const text = utf8Decode(bytes).replace(/[\u0000-\u001f\u007f]+/gu, ' ');
      this.typeInto(this.prompt, this.prompt.buffer + text);
      this.render();
    });
    renderer.on('resize', () => this.render());
  }

  async start(): Promise<void> {
    this.view = (this.options.startView && findView(this.options.startView)) || MENU_VIEW;
    this.syncNavigation();
    this.stopRadioUpdates = this.options.radio?.subscribe(() => {
      this.updateRadioRows();
      this.render();
    });
    const transport = this.client.transport;
    if (transport instanceof GattBbsTransport) {
      const rx = transport.onFrame((frame) => { if (frame[0] === PUSH_RF_RX) this.scheduleMonitorRender(); });
      const contacts = transport.onContacts(() => {
        if (this.view.name === 'rooms' && !this.detail && !this.prompt && !this.actionRunning) {
          void this.refreshCurrent();
        }
        this.scheduleMonitorRender();
      });
      const disconnect = transport.onDisconnect(() => this.scheduleMonitorRender());
      this.stopMonitorUpdates = () => { rx(); contacts(); disconnect(); };
    }
    this.render();
    this.refreshHeader();
    const loading = this.loadView(this.view);
    this.refreshLocalMonitor();
    await loading;
    this.render();
    if (this.options.watchMs) this.watch(this.options.watchMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.stopRadioUpdates?.();
    this.stopMonitorUpdates?.();
    clearTimeout(this.monitorTimer);
    this.options.radio?.stop();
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
    this.refreshLocalMonitor();
  }

  private refreshLocalMonitor(): void {
    const transport = this.client.transport;
    if (transport instanceof GattBbsTransport && !this.monitorRefresh) {
      this.monitorRefresh = transport.refreshCompanionTelemetry().finally(() => {
        this.monitorRefresh = undefined;
        this.scheduleMonitorRender();
      });
    }
    const radio = this.options.radio;
    if (radio?.supported && radio.connected && !radio.channels().some((channel) => channel.name)) {
      void radio.refresh().catch(() => undefined);
    }
  }

  private scheduleMonitorRender(): void {
    if (this.stopped || this.monitorTimer) return;
    this.monitorTimer = setTimeout(() => {
      this.monitorTimer = undefined;
      this.render();
    }, 140);
    this.monitorTimer.unref?.();
  }

  // ---- data -------------------------------------------------------------

  private visibleRows(): Row[] {
    if (this.loading) return [];
    const needle = this.filter.trim().toLowerCase();
    if (!needle) return this.rows;
    const section = SECTIONS.includes(this.view);
    return this.rows.filter((row) => row.cells.map((cell) => section ? t(cell) : cell).join(' ').toLowerCase().includes(needle));
  }

  private updateRadioRows(): void {
    const radio = this.options.radio;
    if (!radio || this.view !== RADIO_VIEW || this.loading) return;
    const id = this.visibleRows()[this.selected]?.id;
    this.rows = radioRows(radio);
    const visible = this.visibleRows();
    const next = visible.findIndex((row) => row.id === id);
    this.selected = next < 0 ? Math.max(0, Math.min(this.selected, visible.length - 1)) : next;
  }

  private async loadView(view: ResourceView): Promise<void> {
    const token = ++this.loadToken;
    this.view = view;
    this.detail = null;
    this.moreRows = undefined;
    this.loadFailed = false;
    const message = SECTIONS.includes(view) || view === SETTINGS_VIEW
      ? t('loading {name}…', { name: t(view.name) })
      : t('Waiting for radio · {name}…', { name: t(view.name) });
    this.setLoading({ message, cancellable: false });
    this.setStatus(message, 'busy');
    try {
      const radio = view === RADIO_VIEW ? this.options.radio : undefined;
      let batch: Batch<Row>;
      if (radio) {
        await radio.refresh();
        batch = { entries: radioRows(radio) };
      } else {
        batch = await view.load(this.client, this.pageProgress(token, false));
      }
      if (token !== this.loadToken || this.stopped) return;
      this.setLoading(null);
      this.showRows(batch);
    } catch (err) {
      if (token !== this.loadToken || this.stopped) return;
      this.setLoading(null);
      this.rows = [];
      this.loadFailed = true;
      if (view === RADIO_VIEW) {
        this.updateRadioRows();
        this.setStatus(errorMessage(err), 'error');
      } else {
        this.reportError(errorMessage(err));
      }
    }
  }

  private showRows({ entries, more, failure, notice }: Batch<Row>): void {
    this.rows = entries;
    this.moreRows = more;
    this.selected = Math.min(this.selected, Math.max(0, this.visibleRows().length - 1));
    const count = SECTIONS.includes(this.view) || this.view === SETTINGS_VIEW || this.view === RADIO_VIEW
      ? '' : t('{n} {name}', { n: entries.length, name: t(this.view.name) });
    this.setStatus(notice ?? count, notice ? 'busy' : 'info');
    this.reportPartialRead(failure);
  }

  private reportPartialRead(failure: string | undefined): void {
    if (!failure) return;
    const params = { message: failure };
    this.reportError(this.canReadMore()
      ? t('could not read everything (m to retry): {message}', params)
      : t('could not read everything (r to retry): {message}', params));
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
      if (detail.mailRead && row.accent) {
        row.accent = false;
        row.cells[1] = '';
        if (this.hello) {
          this.hello = { ...this.hello, unreadMail: Math.max(0, this.hello.unreadMail - 1) };
        }
      }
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
    this.navFocused = false;
    this.followRadio = detail.radioChannel !== undefined;
    this.setStatus(detail.title, 'info');
    this.reportPartialRead(detail.failure);
  }

  private refreshHeader(): void {
    const link = this.client.transport;
    if (link instanceof GattBbsTransport && !link.getTargetContact()) return;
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
      maxBytes: action.inputMaxBytes,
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
      if (action.keepView) {
        this.popup.hide();
        this.followRadio = true;
        this.setStatus(message, 'info');
        return;
      }
      // Say it worked right away: reloading the view over the radio takes a few more seconds.
      this.notify('success', message);
      await this.refreshCurrent();
      this.setStatus(message, 'info');
      this.refreshHeader();
    } catch (err) {
      this.reportError(errorMessage(err));
    } finally {
      this.actionRunning = false;
      if (action.keepView) this.render();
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
      if (prompt.maxBytes !== undefined && Buffer.byteLength(prompt.buffer) > prompt.maxBytes) return;
      this.closePrompt();
      prompt.onSubmit(completion(prompt.suggestions, prompt.buffer));
    } else if (key.name === 'tab') {
      this.typeInto(prompt, completion(prompt.suggestions, prompt.buffer));
    } else if (prompt.suggestions && (key.name === 'up' || key.name === 'down')) {
      moveHighlight(prompt.suggestions, prompt.buffer, key.name === 'up' ? -1 : 1);
    } else if (key.name === 'backspace') {
      this.typeInto(prompt, removeLastGrapheme(prompt.buffer));
    } else if (key.sequence && !/[\u0000-\u001f\u007f]/u.test(key.sequence) && !key.ctrl && !key.meta) {
      this.typeInto(prompt, prompt.buffer + key.sequence);
    }
  }

  private typeInto(prompt: Prompt, value: string): void {
    prompt.buffer = value;
    if (prompt.suggestions) prompt.suggestions.highlighted = 0;
    prompt.onChange?.(value);
  }

  private onNormalKey(key: KeyEvent): void {
    if (key.name === 'tab') {
      this.navFocused = !this.navFocused;
      if (this.navFocused) this.navIndex = Math.max(0, TOP_VIEWS.indexOf(topView(this.view)));
      return;
    }
    if (this.navFocused && this.navigateWithKey(key.name)) return;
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
        if (!this.detail) void this.openSelected().then(() => this.render());
        return;
      case 'right':
        if (!this.detail) void this.openSelected().then(() => this.render());
        return;
      case 'escape':
      case 'backspace':
        this.goBack();
        return;
      case 'left':
        return this.moveLeft();
      case 'r':
        if (this.view === MENU_VIEW && !this.detail) this.refreshHeader();
        else void this.refreshCurrent();
        return;
      case 'f4':
        if (this.view === RADIO_VIEW && this.detail) this.goBack();
        else this.navigate(RADIO_VIEW);
        return;
      case 'q':
        return this.onQuit();
      default:
        break;
    }
    this.onSymbolKey(key.sequence);
  }

  private navigateWithKey(key: string): boolean {
    if (['up', 'down', 'j', 'k'].includes(key)) {
      const step = ['down', 'j'].includes(key) ? 1 : -1;
      this.navIndex = Math.max(0, Math.min(this.navIndex + step, TOP_VIEWS.length - 1));
      return true;
    }
    if (key === 'left') return true;
    if (key === 'return' || key === 'right') {
      this.openMenuItem(this.navIndex);
      return true;
    }
    if (key === 'escape' && this.view !== MENU_VIEW) {
      this.navFocused = false;
      return true;
    }
    return false;
  }

  private openMenuItem(index: number): void {
    this.navIndex = index;
    this.navFocused = false;
    const view = TOP_VIEWS[index]!;
    if (view === this.view && this.detail) this.goBack();
    else this.navigate(view);
  }

  private focusMenu(): void {
    this.navFocused = true;
    this.navIndex = Math.max(0, TOP_VIEWS.indexOf(topView(this.view)));
  }

  private moveLeft(): void {
    const parent = topView(this.view);
    if (this.detail || this.filter || this.loading?.cancellable
      || (parent !== this.view && this.history.at(-1)?.view === parent)) this.goBack();
    else if (parent !== this.view) this.switchTo(parent);
    else this.focusMenu();
  }

  private syncNavigation(): void {
    this.navFocused = this.view === MENU_VIEW;
    this.navIndex = Math.max(0, TOP_VIEWS.indexOf(topView(this.view)));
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
    if (this.navFocused && sequence && /^[1-8]$/.test(sequence)) {
      this.openMenuItem(Number(sequence) - 1);
      return;
    }
    if (this.view === MENU_VIEW && !this.detail && !this.filter && sequence) {
      const destination = homeShortcut(sequence);
      if (destination) {
        const index = this.rows.findIndex((row) => row.target === destination.name);
        if (index >= 0) this.navIndex = index;
        this.navigate(destination);
        return;
      }
    }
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
      this.syncNavigation();
    } else if (this.filter) {
      this.setFilter('');
    } else {
      const previous = this.history.pop();
      if (previous) {
        this.loadToken++;
        this.setLoading(null);
        this.view = previous.view;
        this.rows = previous.rows;
        this.moreRows = previous.moreRows;
        this.filter = previous.filter;
        this.selected = previous.selected;
        this.offset = previous.offset;
        this.loadFailed = previous.loadFailed;
        this.status = previous.status;
        this.syncNavigation();
        if (this.view === MENU_VIEW) this.navIndex = previous.navIndex;
        this.updateRadioRows();
      } else if (this.view !== MENU_VIEW) {
        this.switchTo(MENU_VIEW);
      }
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
    if (view.name === 'media' && this.client.transport.mode !== 'mock') return;
    if (view === this.view && !this.detail) return;
    if (view === MENU_VIEW) {
      this.history.length = 0;
    } else {
      const { view: current, rows, moreRows, filter, selected, offset, loadFailed, status, navIndex } = this;
      this.history.push({ view: current, rows, moreRows, filter, selected, offset, loadFailed, status, navIndex });
    }
    this.switchTo(view);
  }

  private switchTo(view: ResourceView): void {
    this.selected = 0;
    this.offset = 0;
    this.filter = '';
    this.rows = [];
    const loading = this.loadView(view);
    this.syncNavigation();
    void loading.then(() => this.render());
  }

  private async refreshCurrent(): Promise<void> {
    const row = this.visibleRows()[this.selected];
    const reopen = Boolean(row && this.detail);
    const scroll = this.detailScroll;
    const view = this.view;
    const loading = this.loadView(view);
    const token = this.loadToken;
    await loading;
    if (token !== this.loadToken || this.stopped) return;
    const index = row ? this.visibleRows().findIndex((entry) => entry.id === row.id) : -1;
    if (index >= 0) {
      this.selected = index;
      if (reopen) {
        await this.openSelected();
        if (this.detail) this.detailScroll = scroll;
      }
    }
    this.render();
  }

  private runCommand(word: string): void {
    if (word === 'q' || word === 'quit') return this.onQuit();
    if (word === 'bbs' && this.options.changeBbs) return this.options.changeBbs();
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
    this.offset = 0;
    this.render();
  }

  private move(delta: number): void {
    if (this.detail) {
      return this.moveTo(Math.max(0, this.detailScroll + delta));
    }
    this.moveTo(this.selected + delta);
  }

  private moveTo(index: number): void {
    if (this.detail) {
      this.detailScroll = index; // rendering clamps it to the last screenful
      if (this.detail.radioChannel !== undefined) this.followRadio = index >= this.detailEnd;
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
    const available = Math.max(1, height - HEADER_HEIGHT - HINT_ROWS - 1);
    const dockedMenu = width >= 80;
    const menuOnly = !dockedMenu && this.navFocused;
    const sidebarWidth = dockedMenu ? (width >= 126 ? WIDE_MENU_WIDTH : COMPACT_MENU_WIDTH) : menuOnly ? width - 2 : 0;
    const remaining = width - (dockedMenu ? sidebarWidth + 1 : 0);
    const wide = remaining >= 92 && available >= 19;
    const railWidth = wide ? Math.min(46, Math.floor(remaining * 0.39)) : 0;
    const workWidth = remaining - (wide ? railWidth + 1 : 0);
    const radio = this.options.radio;
    const channel = this.detail?.radioChannel;
    if (channel !== undefined && this.followRadio && !this.navFocused && !this.prompt && !this.noticeOpen && !this.actionRunning) {
      if (radio?.markRead(channel)) this.updateRadioRows();
    }

    const state = this.monitorState();
    const band = wide ? [] : monitorBand(state, width - 2, available >= 16).slice(0, Math.max(0, available - 4));
    const active = topView(this.view);
    this.header.update(width, state.link, radio?.unread);

    this.window.width = width;
    this.window.height = height;
    this.monitorBand.height = band.length;
    this.monitorBand.visible = band.length > 0;
    this.monitorBand.content = toStyled(band.map((line) => [[' ', theme.dim], ...line]));
    this.sidebar.visible = dockedMenu || menuOnly;
    this.sidebar.width = sidebarWidth;
    if (this.sidebar.visible) {
      const height = available - band.length;
      const preview: Line[] = menuOnly && this.view === MENU_VIEW && height >= TOP_VIEWS.length + 2
        ? [[[' ' + t('Board activity'), theme.key]], [[' ', theme.dim], ...newsPreview()[0]!]] : [];
      const nav = sidebarLines(TOP_VIEWS.map((view, index) => ({
        title: (index + 1) + ' ' + capitalize(t(view.name)),
        current: view === active,
        focused: this.navFocused && index === this.navIndex,
      })), sidebarWidth, height - preview.length, this.navOffset);
      this.navOffset = nav.offset;
      this.sidebar.content = toStyled([...nav.lines, ...preview.map((line) => fitLine(line, sidebarWidth, true))]);
    }
    this.monitorRail.visible = wide;
    this.monitorRail.width = railWidth;
    if (wide) this.monitorRail.content = toStyled(monitorRail(state, railWidth, available));
    this.tableBox.width = workWidth;
    this.tableBox.visible = !menuOnly;
    this.tableBox.borderColor = this.navFocused ? theme.faint : theme.dim;
    const innerWidth = Math.max(1, workWidth - 2 - 2 * BOX_PADDING.x);
    const innerHeight = Math.max(1, available - band.length - 2 - BOX_PADDING.top);

    this.renderContent(innerWidth, innerHeight);
    this.popup.redraw();
    this.renderCrumbs(width);
    this.hintLine.content = toStyled(hintBar(this.hintItems(), width, HINT_ROWS));
    this.renderer.requestRender();
  }

  private monitorState(): MonitorState {
    const transport = this.client.transport;
    const gatt = transport instanceof GattBbsTransport ? transport : undefined;
    const local = gatt?.getCompanionTelemetry() ?? { observedRx: 0 };
    const mode = transport.mode === 'mock' ? t('Demo') : transport.mode;
    const contacts = gatt?.getContacts() ?? currentNode()?.contacts() ?? [];
    const target = gatt?.getTargetContact();
    return {
      companion: { ...local, name: local.name || gatt?.deviceName || (transport.mode === 'mock' ? t('Demo Companion') : undefined) },
      contacts,
      radio: this.options.radio,
      hello: this.hello,
      bbs: this.telemetry,
      stationName: target ? contacts.find((contact) => contact.pkHex === target)?.name : undefined,
      link: mode + ' · ' + t(transport.status),
    };
  }

  private renderContent(width: number, height: number): void {
    if (this.loading) {
      const line: Line = [[spinner(this.spinnerFrame) + '  ', theme.amber], [this.loading.message, theme.value]];
      this.renderMessage(line, width, height);
    } else if (this.detail) {
      this.renderDetail(this.detail, width, height);
    } else if (this.view === MENU_VIEW) {
      const motd = this.hello?.motd ?? '';
      const welcome = motd ? wrap(motd.replace(/\s+/gu, ' '), width)
        .map((text): Line => [[text, theme.value]]) : [];
      const lines: Line[] = [...welcome, ...(welcome.length ? [[]] : []),
        [[t('Board activity'), theme.key]], ...newsPreview()];
      this.renderBody(toStyled(lines.slice(0, height).map((line) => fitLine(line, width, true))), t('menu'), width);
    } else if (this.visibleRows().length === 0) {
      if (this.view === RADIO_VIEW && this.loadFailed) {
        const lines = wrap(this.status.text, width).map((text): Line => [[text, theme.value]]);
        this.renderBody(toStyled(lines.slice(0, height)), t('radio'), width);
      } else {
        this.renderMessage([[this.emptyReason(), theme.dim]], width, height);
      }
    } else if (this.view === SETTINGS_VIEW) {
      this.renderBody(toStyled(this.settingsLines(width, height)), this.listTitle(), width);
    } else if (SECTIONS.includes(this.view)) {
      this.renderBody(toStyled(this.sectionLines(width, height)), this.listTitle(), width);
    } else {
      this.renderTable(width, height);
    }
  }

  private settingsLines(width: number, height: number): Line[] {
    const rows = this.visibleRows();
    const lines: Line[] = [];
    let active = 0;
    rows.forEach((row, i) => {
      if (row.group !== rows[i - 1]?.group) {
        if (i > 0 && height >= rows.length + 5) lines.push([]);
        lines.push([['  ' + (row.group ?? ''), theme.key]]);
      }
      if (i === this.selected) active = lines.length;
      const [label, value] = row.cells;
      const marker = row.accent ? '● ' : '  ';
      const suffix = value ? '  ·  ' + value : '';
      const name = fitLine([[label ?? '', theme.value]], width - 4 - Bun.stringWidth(suffix), true);
      lines.push(focusLine([[marker, theme.amber], ...name,
        [suffix, theme.dim]], !this.navFocused && i === this.selected, width));
    });
    if (lines.length <= height) return lines;
    const room = Math.max(1, height - 1);
    this.offset = scrollOffset(this.offset, active, lines.length, room);
    return [...lines.slice(this.offset, this.offset + room),
      moreMenuRows(this.offset, Math.max(0, lines.length - this.offset - room))];
  }

  private sectionLines(width: number, height: number): Line[] {
    const menu = menuLines(this.visibleRows(), this.navFocused ? -1 : this.selected, width, width >= 38);
    const scrolls = menu.length > height;
    const room = Math.max(1, height - Number(scrolls && height > 1));
    this.offset = scrollOffset(this.offset, this.selected, menu.length, room);
    const content = menu.slice(this.offset, this.offset + room);
    if (scrolls && height > 1) content.push(moreMenuRows(this.offset, menu.length - this.offset - room));
    return content;
  }

  private listTitle(): string {
    const filterTag = this.filter ? ` /${this.filter}` : '';
    const unread = this.moreRows ? '+' : '';
    return ` ${t(this.view.name)} · ${this.visibleRows().length}${unread}${filterTag} `;
  }

  private hintItems(): Hint[] {
    if (this.navFocused) return [['↑↓', t('Move')], ['enter', t('Open')], ['tab', t('Workspace')], ['?', t('Help')]];
    const rows = this.visibleRows();
    const row = rows[this.selected];
    const canOpen = !this.detail && row && (row.target || row.enter || row.onSelect || row.detail || this.view.open);
    const actions = [...(this.detail?.actions ?? []), ...(this.view.actions ?? [])]
      .filter((action) => !action.needsRow || row)
      .map((a): Hint => [a.key, t(a.label)]);
    if (this.options.changeBbs) actions.unshift([':bbs', t('Change BBS')]);
    const more: Hint[] = this.canReadMore() ? [['m', t('load more')]] : [];
    const base = BASE_HINTS
      .filter(([key]) => (key !== 'enter' || canOpen) && (key !== '/' || (!this.detail && rows.length)))
      .map(([key, label]): Hint => [key, key === 'enter' && this.view === SETTINGS_VIEW ? t('Change') : t(label)]);
    const menuHint: Hint = this.detail || topView(this.view) !== this.view ? ['tab', t('Sections')] : ['←', t('Menu')];
    return [...base.slice(0, canOpen ? 2 : 1), ...actions, ...more, menuHint, ...base.slice(canOpen ? 2 : 1)];
  }

  private renderBody(content: string | StyledText, title: string, width: number): void {
    for (const el of this.tableRows) el.visible = false;
    this.tableHead.visible = false;
    this.tableBox.title = ' ' + fit(title.trim(), width).trimEnd() + ' ';
    this.body.visible = true;
    this.body.content = content;
  }

  private emptyReason(): string {
    if (this.loadFailed) return t('Could not load. Press r to try again.');
    if (this.filter) return t('Nothing matches the filter.');
    return this.view === RADIO_VIEW ? t('No configured channels found.') : t('Nothing here yet.');
  }

  /** A single line in the middle of the body, instead of an empty or stale table. */
  private renderMessage(line: Line, width: number, height: number): void {
    const above = Array.from({ length: Math.max(0, Math.floor(height / 2) - 1) }, (): Line => []);
    this.renderBody(toStyled([...above, center(fitLine(line, width), width)]), t(this.view.name), width);
  }

  private renderDetail(detail: Detail, width: number, height: number): void {
    const lines = layoutDetail(detail, width);
    this.detailEnd = Math.max(0, lines.length - height);
    this.detailScroll = detail.radioChannel !== undefined && this.followRadio
      ? this.detailEnd : Math.min(this.detailScroll, this.detailEnd);
    const slice = lines.slice(this.detailScroll, this.detailScroll + height);
    this.renderBody(toStyledText(slice), detail.title, width);
  }

  private renderTable(width: number, height: number): void {
    const rows = this.visibleRows();
    this.tableBox.title = ' ' + fit(this.listTitle().trim(), width - 2).trimEnd() + ' ';
    this.body.visible = false;
    this.tableHead.visible = height > TABLE_HEAD_HEIGHT;
    const columns = tableColumns(this.view.columns.map((column) => ({ ...column, title: t(column.title) })),
      width - ROW_MARKER_WIDTH, rows.map((row) => row.cells));
    this.tableHead.content = toStyled([
      [['  ' + columns.map((column) => fit(t(this.view.columns[column.index]!.title), column.width)).join(' '), theme.amber]],
      [['─'.repeat(width), theme.faint]],
    ]);

    const visible = Math.min(height - (this.tableHead.visible ? TABLE_HEAD_HEIGHT : 0), MAX_VISIBLE_ROWS);
    this.offset = scrollOffset(this.offset, this.selected, rows.length, visible);
    this.tableRows.forEach((el, i) => {
      const row = rows[this.offset + i];
      if (!row || i >= visible) {
        el.visible = false;
        return;
      }
      const isSelected = !this.navFocused && this.offset + i === this.selected;
      const cells = columns.flatMap(({ index, width: cellWidth }, position): Line => {
        const values = row.trends?.[index];
        const cell = values ? sparkline(values, cellWidth) : row.cells[index] ?? '';
        const meter = width >= METER_MIN_WIDTH ? row.meters?.[index] : undefined;
        const showMeter = meter && cellWidth >= meter.length + 2 + Bun.stringWidth(cell);
        const gap: Line = position ? [[' ', theme.dim]] : [];
        const bar: Line = showMeter ? [...meterLine(meter), ['  ', theme.dim]] : [];
        const labelWidth = showMeter ? cellWidth - meter.length - 2 : cellWidth;
        const color = values ? theme.fg : row.accent ? theme.amber : theme.value;
        return [...gap, ...bar, [fit(cell, labelWidth), color]];
      });
      el.visible = true;
      el.content = toStyled([focusLine(cells, isSelected, width)]);
    });
  }

  private renderCrumbs(width: number): void {
    const location = [t(this.view.name), ...(this.detail ? [this.detail.crumb ?? this.detail.title] : []),
      ...(this.filter ? [`/${this.filter}`] : [])].join(' › ');
    const color = this.status.tone === 'error' ? theme.red : this.status.tone === 'busy' ? theme.amber : theme.dim;
    const status = this.status.text === this.detail?.title ? '' : this.status.text;
    const labelWidth = status ? Math.min(Bun.stringWidth(location), Math.floor(width * 0.43)) : Math.max(1, width - 2);
    const line: Line = [[' ' + fit(location, labelWidth).trimEnd(), theme.value]];
    if (status) line.push(['  ·  ', theme.dim], [fit(status, width - labelWidth - 6).trimEnd(), color]);
    this.crumbLine.content = toStyled([fitLine(line, width)]);
  }
}

const REPEATER_FAILURES: Record<RepeaterFailure, () => string> = {
  timeout: () => t('the repeater did not answer'),
  refused: () => t('your Companion refused the request'),
  login: () => t('wrong password, or the repeater did not answer'),
  firmware: () => t('update your Companion firmware to reach repeaters over this connection'),
};

function errorMessage(err: unknown): string {
  const reason = err instanceof CompanionChannelError ? channelError(err)
    : err instanceof RepeaterError ? REPEATER_FAILURES[err.failure]() : err instanceof Error ? err.message : String(err);
  return t('error: {message}', { message: reason });
}

function channelError(error: CompanionChannelError): string {
  switch (error.reason) {
    case 'main-link': return t('Channel chat needs the main BLE connection. The second connection keeps the mobile app on the main link.');
    case 'disconnected': return t('The Companion is disconnected.');
    case 'timeout': return t('The Companion did not answer the channel request.');
    case 'refused': return t('The Companion refused the channel send.');
    case 'unconfirmed': return t('The Companion did not confirm the send. Your draft is saved for this session.');
  }
}
