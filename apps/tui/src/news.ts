/** The latest messages of every board, in one list and in a panel on the home screen. */
import type { BbsBoardSummary, BbsClient, BbsPostItem } from 'bbs-core';
import type { Line } from './full-screen.ts';
import { t } from './i18n.ts';
import { panel } from './panel.ts';
import type { OnPage } from './pages.ts';
import { readingCache } from './reading-cache.ts';
import { fit } from './text.ts';
import { theme } from './theme.ts';
import type { ResourceView, Row } from './views.ts';

export interface NewsItem {
  boardId: number;
  board: string;
  post: BbsPostItem;
}

const NEWS_KEY = 'news';
/** The panel has to leave room for the others. */
const PANEL_ITEMS = 6;
const BOARD_WIDTH = 10;
const AUTHOR_WIDTH = 10;

/** One short request per board with messages: the radio only lets us ask a few things at a time. */
async function readNews(client: BbsClient, onPage: OnPage): Promise<{ items: NewsItem[]; failure?: string }> {
  const boards: BbsBoardSummary[] = (await client.listBoards()).filter((b) => b.postCount > 0);
  const items: NewsItem[] = [];
  for (const [i, board] of boards.entries()) {
    if (!onPage(i + 1, boards.length)) break;
    try {
      const { entries } = await client.readBoardPage(board.id, 1, undefined, { preview: true });
      const newestFirst = [...entries].sort((a, b) => b.seq - a.seq);
      items.push(...newestFirst.map((post) => ({ boardId: board.id, board: board.name, post })));
    } catch (err) {
      if (items.length === 0) throw err;
      return { items, failure: err instanceof Error ? err.message : String(err) };
    }
  }
  return { items };
}

const newsRow = ({ boardId, board, post }: NewsItem): Row => ({
  id: boardId,
  accent: post.pinned,
  cells: [board, `@${post.author}`, post.text],
});

export const newsView: ResourceView = {
  name: 'latest',
  hotkey: 'n',
  description: 'The latest messages of every board',
  aliases: ['novedades', 'recent', 'recientes'],
  columns: [
    { title: 'BOARD', width: 14 },
    { title: 'AUTHOR', width: 12 },
    { title: 'MESSAGE', width: 0 },
  ],
  async load(client, onPage = () => true) {
    const { items, failure } = await readNews(client, onPage);
    readingCache()?.save(NEWS_KEY, items);
    return { entries: items.map(newsRow), failure };
  },
};

/** Shows what was read last time, so opening the app costs no radio time. */
export function newsPanel(width: number): Line[] {
  const items = readingCache()?.read<NewsItem[]>(NEWS_KEY)?.value ?? [];
  const textWidth = width - 4 - BOARD_WIDTH - AUTHOR_WIDTH - 2;
  const rows = items.slice(0, PANEL_ITEMS).map(({ board, post }): Line => [
    [`${fit(board, BOARD_WIDTH)} `, theme.amber],
    [`${fit(`@${post.author}`, AUTHOR_WIDTH)} `, theme.dim],
    [fit(post.text, textWidth).trimEnd(), theme.fg],
  ]);
  const empty: Line[] = [[[fit(t('Open "latest" (key n) to see them here.'), width - 4).trimEnd(), theme.dim]]];
  return panel(t('latest messages'), rows.length ? rows : empty, width);
}
