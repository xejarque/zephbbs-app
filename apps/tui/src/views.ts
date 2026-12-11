import { type BbsClient, type BbsPostItem, utf8Decode } from 'bbs-core';
import { type Locale, getLocale, t } from './i18n.ts';
import { type Batch, type OnPage, mapBatch, readPages } from './pages.ts';
import { newsView } from './news.ts';
import { NODE_VIEWS } from './node-views.ts';
import { remembered } from './offline.ts';
import {
  type LanguageChoice,
  chooseLanguage,
  chooseTheme,
  crtEnabled,
  enableCrt,
  isLanguageOverridden,
  languageChoice,
  systemLocale,
  themeChoice,
} from './settings.ts';
import type { Column } from './text.ts';
import { THEME_NAMES, type ThemeName } from './theme.ts';

/** One message in a detail view: a header (who, which one, marks) above its text. */
export interface Message {
  /** Short reversed badge, e.g. "#3". */
  badge?: string;
  /** Dim word before the author, e.g. "from". */
  authorLabel?: string;
  author: string;
  /** Extra marks after the author, e.g. "★ pinned". */
  flags?: string[];
  /** Draws the message in amber (pinned, unread...). */
  accent?: boolean;
  text: string;
}

/** Either a list of structured `messages` or a plain `body`. */
export interface Detail {
  title: string;
  body?: string;
  /** `body` holds ANSI escape sequences: render its colours instead of wrapping it as prose. */
  ansi?: boolean;
  messages?: Message[];
  actions?: ViewAction[];
  /** Reads the following pages; the result holds everything read so far. */
  more?: (onPage: OnPage) => Promise<Detail>;
  /** Why reading stopped early, when the BBS failed halfway. */
  failure?: string;
}

export interface Row {
  id: number | string;
  cells: string[];
  /** Highlights the row in amber (unread mail, your turn...). */
  accent?: boolean;
  /** Pre-built detail; when present, opening the row needs no network round trip. */
  detail?: Detail;
  /** Name of the view that opening this row navigates to (home menu). */
  target?: string;
  /** Single key that opens this row directly. */
  hotkey?: string;
  /** Key of the view action that choosing this row starts. */
  enter?: string;
  /** Runs when the row is chosen (settings); returns the status message. */
  onSelect?: () => string;
}

/**
 * A keyboard action on a view (post, send mail, delete...).
 * `label` and `prompts` are i18n keys: the app translates them when it renders.
 */
export interface ViewAction {
  key: string;
  label: string;
  needsRow: boolean;
  /** One prompt per answer collected before `run`; empty means run immediately. */
  prompts: string[];
  /** The first answer is a password. */
  secret?: boolean;
  /** Text the first prompt starts with. */
  initial?: (row: Row | undefined) => string;
  /** Autocomplete values for the prompt at the same position. */
  suggestions?: (((client: BbsClient) => Promise<string[]>) | undefined)[];
  confirmation?: (answers: string[]) => string;
  /** Returns the (already translated) status message, or null when the user cancelled. */
  run(client: BbsClient, row: Row | undefined, answers: string[]): Promise<string | null>;
}

/** `name`, `description` and column titles are i18n keys; `aliases` are accepted commands. */
export interface ResourceView {
  name: string;
  /** Key in the home menu; by default its position. */
  hotkey?: string;
  description: string;
  aliases: string[];
  columns: Column[];
  actions?: ViewAction[];
  load(client: BbsClient, onPage?: OnPage): Promise<Batch<Row>>;
  open?(client: BbsClient, row: Row, onPage?: OnPage): Promise<Detail>;
}

const isYes = (answer: string | undefined): boolean => /^(y|yes|s|si|sí)$/i.test(answer?.trim() ?? '');

function boardDetail(board: Row, posts: Batch<BbsPostItem>, sysOp: boolean): Detail {
  const { entries, more, failure } = posts;
  const boardName = board.cells[1]!;
  const title = t('board / {name}', { name: boardName });
  if (entries.length === 0) return { title, body: t('(empty board)') };
  const detail: Detail = {
    title,
    messages: entries.map((p) => ({
      badge: `#${p.seq}`,
      author: `@${p.author}`,
      flags: p.pinned ? [`★ ${t('pinned')}`] : [],
      accent: p.pinned,
      text: p.text,
    })),
    failure,
    more: more && (async (onPage) => boardDetail(board, await more(onPage), sysOp)),
  };
  if (!sysOp) return detail;
  const selectedPost = (input: string | undefined) => {
    const id = input?.trim().replace(/^#/, '');
    const post = entries.find((item) => String(item.seq) === id);
    if (!post) throw new Error(t('Choose a post number shown in this board.'));
    return post;
  };
  return {
    ...detail,
    actions: [{
      key: 'd',
      label: t('delete post'),
      needsRow: false,
      prompts: [t('Post number')],
      confirmation: ([id]) => t('Delete post #{id} from {board}? (y/N)', {
        id: selectedPost(id).seq,
        board: boardName,
      }),
      async run(client, _row, [id, answer]) {
        if (!isYes(answer)) return null;
        const post = selectedPost(id);
        await client.deleteBoardPost(Number(board.id), post.seq);
        return t('post #{id} deleted', { id: post.seq });
      },
    }],
  };
}

/** Whole messages take several radio packets each page, so a board is read a few at a time. */
const POSTS_PER_BATCH = 10;

const boards: ResourceView = {
  name: 'boards',
  description: 'Message boards: read and post',
  aliases: ['b', 'board', 'tablones', 'tablón', 'tablon', 'foros'],
  columns: [
    { title: 'ID', width: 4 },
    { title: 'NAME', width: 0 },
    { title: 'POSTS', width: 6 },
  ],
  actions: [
    {
      key: 'p',
      label: 'post',
      needsRow: true,
      prompts: ['Your message'],
      async run(client, row, [message]) {
        if (!message?.trim()) return null;
        const seq = await client.postBoard(Number(row!.id), message.trim());
        return t('posted #{seq} to {board}', { seq, board: row!.cells[1]! });
      },
    },
  ],
  async load(client) {
    const items = await client.listBoards();
    return { entries: items.map((b) => ({ id: b.id, cells: [String(b.id), b.name, String(b.postCount)] })) };
  },
  async open(client, row, onPage) {
    const posts = await readPages((page) => client.readBoardPage(Number(row.id), page), onPage, 1, [], POSTS_PER_BATCH);
    const sysOp = posts.entries.length > 0 && (await client.isSysOp().catch(() => false));
    return boardDetail(row, posts, sysOp);
  },
};

const bulletins: ResourceView = {
  name: 'bulletins',
  description: 'Official notices and BBS rules',
  aliases: ['bul', 'news', 'boletines', 'boletin', 'boletín'],
  columns: [
    { title: 'ID', width: 4 },
    { title: 'KEY', width: 12 },
    { title: 'TITLE', width: 0 },
  ],
  async load(client, onPage) {
    const items = await readPages((page) => client.listBulletinsPage(page), onPage);
    return mapBatch(items, (b) => ({ id: b.id, cells: [String(b.id), b.key, b.title] }));
  },
  async open(client, row) {
    const b = await client.readBulletin(Number(row.id));
    const messages = [{ badge: `#${b.id}`, author: b.title, text: b.body }];
    return { title: t('bulletin / {title}', { title: b.title }), messages };
  },
};

const mail: ResourceView = {
  name: 'mail',
  description: 'Private mail: read, send, delete',
  aliases: ['m', 'inbox', 'correo', 'buzon', 'buzón'],
  columns: [
    { title: 'ID', width: 4 },
    { title: '', width: 1 },
    { title: 'FROM', width: 14 },
    { title: 'PREVIEW', width: 0 },
  ],
  actions: [
    {
      key: 'n',
      label: 'new',
      needsRow: false,
      prompts: ['To (user)', 'Message'],
      suggestions: [async (client) => (await readPages((page) => client.listUsersPage(page))).entries.map((u) => u.handle)],
      async run(client, _row, [target, message]) {
        if (!target?.trim() || !message?.trim()) return null;
        const id = await client.sendMail(target.trim(), message.trim());
        return t('mail #{id} sent to {target}', { id, target: target.trim() });
      },
    },
    {
      key: 'd',
      label: 'delete',
      needsRow: true,
      prompts: ['Delete this mail? (y/N)'],
      async run(client, row, [answer]) {
        if (!isYes(answer)) return null;
        await client.deleteMail(Number(row!.id));
        return t('mail #{id} deleted', { id: String(row!.id) });
      },
    },
  ],
  async load(client, onPage) {
    const items = await readPages((page) => client.listMailPage(page), onPage);
    return mapBatch(items, (m) => ({
      id: m.id,
      accent: m.unread,
      cells: [String(m.id), m.unread ? '*' : '', m.from, m.preview],
    }));
  },
  async open(client, row) {
    const m = await client.readMail(Number(row.id));
    const messages = [{ badge: `#${m.id}`, authorLabel: t('from'), author: m.from, text: m.body }];
    return { title: t('mail / {from}', { from: m.from }), messages };
  },
};

const users: ResourceView = {
  name: 'users',
  description: 'Registered BBS users',
  aliases: ['u', 'who', 'usuarios'],
  columns: [
    { title: 'HANDLE', width: 0 },
    { title: 'ROLE', width: 8 },
  ],
  async load(client, onPage) {
    const items = await readPages((page) => client.listUsersPage(page), onPage);
    return mapBatch(items, (u) => ({ id: u.handle, cells: [u.handle, u.isSysOp ? t('SYSOP') : t('user')] }));
  },
};

const media: ResourceView = {
  name: 'media',
  description: 'ANSI art and media gallery',
  aliases: ['ansi', 'art', 'medios', 'arte'],
  columns: [
    { title: 'ID', width: 4 },
    { title: 'KIND', width: 5 },
    { title: 'SIZE', width: 8 },
    { title: 'TITLE', width: 0 },
  ],
  actions: [
    {
      key: 'd',
      label: 'delete',
      needsRow: true,
      prompts: ['Delete this item? (y/N)'],
      async run(client, row, [answer]) {
        if (!isYes(answer)) return null;
        await client.mediaDelete(Number(row!.id));
        return t('media #{id} deleted', { id: String(row!.id) });
      },
    },
  ],
  async load(client, onPage) {
    const items = await readPages(async (page) => {
      const { totalPages, items } = await client.mediaListPage(page);
      return { totalPages, entries: items };
    }, onPage);
    return mapBatch(items, (m) => ({
      id: m.id,
      cells: [String(m.id), m.kind, `${m.sizeBytes} B`, m.title],
    }));
  },
  async open(client, row) {
    const dl = await client.mediaDownload(Number(row.id));
    const crc = dl.crcOk
      ? t('crc ok')
      : t('crc MISMATCH ({actual} != {expected})', { actual: dl.actualCrcHex, expected: dl.info.crcHex });
    const title = t('media / {title} · {author} · {crc}', { title: dl.info.title, author: dl.info.author, crc });
    if (dl.info.kind !== 'ansi') {
      return { title, body: t('{kind} item, {size} bytes. Preview is only available for ANSI art.', { kind: dl.info.kind, size: dl.bytes.length }) };
    }
    return { title, body: utf8Decode(dl.bytes), ansi: true };
  },
};

const feeds: ResourceView = {
  name: 'feeds',
  description: 'Weather, solar and news feeds',
  aliases: ['f', 'wx', 'datos', 'tiempo'],
  columns: [
    { title: 'FEED', width: 8 },
    { title: 'SUMMARY', width: 0 },
  ],
  async load(client) {
    const f = await client.feeds();
    const rows: Row[] = [];
    const w = f.weather;
    if (w.valid) {
      const parts = [
        `${(w.tempTenthsC / 10).toFixed(1)}°C`,
        t('hum {value}%', { value: w.humidity }),
        t('wind {value} km/h', { value: (w.windTenthsKmh / 10).toFixed(1) }),
        t('rain {value}%', { value: w.precipPct }),
      ];
      rows.push({
        id: 'weather',
        cells: [t('weather'), `${w.location}: ${parts.join('  ')}`],
        detail: { title: t('feeds / weather @ {location}', { location: w.location }), body: parts.join('\n') },
      });
    }
    const s = f.solar;
    if (s.valid) {
      const parts = [`SFI ${s.sfi}`, `SN ${s.sunspots}`, `A ${s.aIndex}`, `K ${s.kIndex}`, `X-ray ${s.xray}`];
      rows.push({
        id: 'solar',
        cells: [t('solar'), parts.join('  ')],
        detail: {
          title: t('feeds / solar'),
          body: `${parts.join('\n')}\n\n${t('Bands')}\n80m ${s.band80m}\n20m ${s.band20m}\n15m ${s.band15m}`,
        },
      });
    }
    for (const h of f.news.headlines) {
      rows.push({
        id: `news-${h.id}`,
        cells: [t('news'), h.title],
        detail: { title: t('feeds / news ({source})', { source: f.news.source }), body: h.title },
      });
    }
    return { entries: rows };
  },
};

const hof: ResourceView = {
  name: 'hof',
  description: 'Hall of fame: top scores',
  aliases: ['scores', 'records', 'récords'],
  columns: [
    { title: '#', width: 3 },
    { title: 'HANDLE', width: 0 },
    { title: 'SCORE', width: 7 },
  ],
  async load(client) {
    const items = await client.listHof();
    return { entries: items.map((e, i) => ({ id: e.handle, cells: [String(i + 1), e.handle, String(e.score)] })) };
  },
};

const LANGUAGE_NAMES: Record<Locale, string> = { es: 'Español', en: 'English' };
const LANGUAGE_CHOICES: LanguageChoice[] = ['auto', 'es', 'en'];

function selectLanguage(choice: LanguageChoice): string {
  try {
    chooseLanguage(choice);
  } catch (err) {
    return t('could not save settings: {message}', { message: err instanceof Error ? err.message : String(err) });
  }
  const message = t('language set to {language}', { language: LANGUAGE_NAMES[getLocale()] });
  return isLanguageOverridden() ? `${message} · ${t('--lang / ZEPHBBS_LANG still override it on startup')}` : message;
}

/** Runs a settings change and says how it went. */
function applying(change: () => void, done: string): string {
  try {
    change();
  } catch (err) {
    return t('could not save settings: {message}', { message: err instanceof Error ? err.message : String(err) });
  }
  return done;
}

const THEME_LABELS: Record<ThemeName, () => string> = {
  phosphor: () => t('Green phosphor'),
  amber: () => t('Amber'),
  ice: () => t('Ice blue'),
  synthwave: () => t('Synthwave'),
  paper: () => t('White'),
};

function themeRows(): Row[] {
  return THEME_NAMES.map((name) => {
    const active = name === themeChoice();
    return {
      id: `theme:${name}`,
      accent: active,
      cells: [active ? '●' : '', t('Theme'), THEME_LABELS[name]()],
      onSelect: () => applying(() => chooseTheme(name), t('theme: {name}', { name: THEME_LABELS[name]() })),
    };
  });
}

function crtRow(): Row {
  const on = crtEnabled();
  return {
    id: 'crt',
    accent: on,
    cells: [on ? '●' : '', t('CRT effect'), on ? t('On') : t('Off')],
    onSelect: () => applying(() => enableCrt(!on), on ? t('CRT effect off') : t('CRT effect on')),
  };
}

const settings: ResourceView = {
  name: 'settings',
  description: 'Settings: language and preferences',
  aliases: ['config', 'prefs', 'ajustes', 'configuración', 'configuracion', 'idioma', 'language', 'lang'],
  columns: [
    { title: '', width: 1 },
    { title: 'SETTING', width: 12 },
    { title: 'VALUE', width: 0 },
  ],
  async load() {
    const current = languageChoice();
    const entries = LANGUAGE_CHOICES.map((choice) => ({
      id: choice,
      accent: choice === current,
      onSelect: () => selectLanguage(choice),
      cells: [
        choice === current ? '●' : '',
        t('Language'),
        choice === 'auto'
          ? t('Auto (system: {language})', { language: LANGUAGE_NAMES[systemLocale()] })
          : LANGUAGE_NAMES[choice],
      ],
    }));
    return { entries: [...entries, ...themeRows(), crtRow()] };
  },
};

const savedBoards = remembered(boards);

/** Choosing a message in "latest" opens its board, where the texts are whole. */
const latest: ResourceView = {
  ...newsView,
  open: (client, row, onPage) => savedBoards.open!(client, { id: row.id, cells: [String(row.id), row.cells[0]!] }, onPage),
};

export const VIEWS: ResourceView[] = [
  savedBoards,
  remembered(bulletins),
  remembered(mail),
  media,
  remembered(feeds),
  remembered(hof),
  remembered(users),
  settings,
  latest,
  ...NODE_VIEWS,
];

/** Home screen: one row per destination; Enter or its number key jumps there. */
export const MENU_VIEW: ResourceView = {
  name: 'menu',
  description: 'Home: choose where to go',
  aliases: ['home', 'inicio'],
  columns: [
    { title: 'KEY', width: 6 },
    { title: 'GO TO', width: 12 },
    { title: 'DESCRIPTION', width: 0 },
  ],
  async load() {
    const entries = VIEWS.map((v, i) => {
      const hotkey = v.hotkey ?? String(i + 1);
      return { id: v.name, target: v.name, hotkey, cells: [hotkey, t(v.name), t(v.description)] };
    });
    return { entries };
  },
};

export function findView(word: string): ResourceView | undefined {
  const key = word.toLowerCase();
  return [...VIEWS, MENU_VIEW].find((v) => v.name === key || v.aliases.includes(key) || t(v.name) === key);
}
