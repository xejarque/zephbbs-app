/** Notices new mail and new board messages by comparing with the previous look. */
import type { BbsClient, BbsHelloInfo } from 'bbs-core';
import { t } from './i18n.ts';

export interface Look {
  hello: BbsHelloInfo;
  news: string[];
}

export class NewsWatcher {
  private unreadMail: number | undefined;
  private readonly postCounts = new Map<number, number>();

  constructor(private readonly client: BbsClient) {}

  /** The user's own post is not news. */
  posted(boardId: number): void {
    const before = this.postCounts.get(boardId);
    if (before !== undefined) this.postCounts.set(boardId, before + 1);
  }

  /** Two requests. The first look only takes note of what is there. */
  async look(): Promise<Look> {
    const hello = await this.client.hello();
    const boards = await this.client.listBoards();
    const news: string[] = [];
    if (this.unreadMail !== undefined && hello.unreadMail > this.unreadMail) {
      news.push(`✉ ${t('new mail ({n} unread)', { n: hello.unreadMail })}`);
    }
    this.unreadMail = hello.unreadMail;
    for (const { id, name, postCount } of boards) {
      const before = this.postCounts.get(id);
      if (before !== undefined && postCount > before) news.push(`★ ${t('{n} new in {board}', { n: postCount - before, board: name })}`);
      this.postCounts.set(id, postCount);
    }
    return { hello, news };
  }
}
