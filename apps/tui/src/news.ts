/** The latest messages of every board, in one list and in a panel on the home screen. */
import type { BbsBoardSummary, BbsClient, BbsPostItem } from 'bbs-core';
import { explain } from './errors.ts';
import type { Line } from './full-screen.ts';
import { ago } from './gauges.ts';
import { t } from './i18n.ts';
import type { OnPage } from './pages.ts';
import { readingCache } from './reading-cache.ts';
import { theme } from './theme.ts';
import type { ResourceView, Row } from './views.ts';

export interface NewsItem {
  boardId: number;
  board: string;
  post: BbsPostItem;
}

const NEWS_KEY = 'news';

/** One short request per board with messages: the radio only lets us ask a few things at a time. */
async function readNews(client: BbsClient, onPage: OnPage): Promise<{ items: NewsItem[]; partial?: boolean; failure?: string }> {
  const boards: BbsBoardSummary[] = (await client.listBoards()).filter((b) => b.postCount > 0);
  const items: NewsItem[] = [];
  for (const [i, board] of boards.entries()) {
    if (!onPage(i + 1, boards.length)) return { items, partial: true };
    try {
      const { entries } = await client.readBoardPage(board.id, 1, undefined, { preview: true });
      const newestFirst = [...entries].sort((a, b) => b.seq - a.seq);
      items.push(...newestFirst.map((post) => ({ boardId: board.id, board: board.name, post })));
    } catch (err) {
      if (items.length === 0) throw err;
      return { items, partial: true, failure: explain(err) };
    }
  }
  return { items };
}

const newsRow = ({ boardId, board, post }: NewsItem): Row => ({
  id: `${boardId}:${post.seq}`,
  accent: post.pinned,
  cells: [board, `@${post.author}`, post.pinned ? `★ ${post.text}` : post.text],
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
    const { items, partial, failure } = await readNews(client, onPage);
    if (partial) readingCache()?.savePartial(NEWS_KEY, items, (saved: NewsItem[]) => saved.length);
    else readingCache()?.save(NEWS_KEY, items);
    return { entries: items.map(newsRow), failure };
  },
};

/** Shows what was read last time, so opening the app costs no radio time. */
export function newsPreview(): Line[] {
  const saved = readingCache()?.read<NewsItem[]>(NEWS_KEY);
  if (!saved) {
    return [[[t('Check for recent messages'), theme.dim]]];
  }
  const age = ago(Math.max(0, Math.floor((Date.now() - saved.at) / 1000)));
  const item = saved.value[0];
  return [
    item ? [[`${item.board} · @${item.post.author}  `, theme.amber],
      [item.post.text.replace(/\s+/g, ' '), theme.value]] : [[t('Nothing here yet.'), theme.dim]],
    [[t('Saved copy · {age}', { age }), theme.dim]],
  ];
}
