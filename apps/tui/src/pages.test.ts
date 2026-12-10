import { describe, expect, test } from 'bun:test';
import { PAGES_PER_BATCH, mapBatch, readPages } from './pages.ts';

/** A BBS list of `totalPages` pages with one entry each; `failAt` makes that page time out once. */
function bbsList(totalPages: number, failAt?: number) {
  const asked: number[] = [];
  let pendingFailure = failAt;
  const readPage = async (page: number) => {
    asked.push(page);
    if (page === pendingFailure) {
      pendingFailure = undefined;
      throw new Error('timeout');
    }
    return { totalPages, entries: [`entry ${page}`] };
  };
  return { asked, readPage };
}

const always = () => true;

describe('readPages', () => {
  test('reads every page, not just the first one', async () => {
    const list = bbsList(3);
    const batch = await readPages(list.readPage);
    expect(batch.entries).toEqual(['entry 1', 'entry 2', 'entry 3']);
    expect(batch.more).toBeUndefined();
  });

  test('stops after one batch and reads on when asked', async () => {
    const list = bbsList(PAGES_PER_BATCH + 2);
    const first = await readPages(list.readPage);
    expect(first.entries).toHaveLength(PAGES_PER_BATCH);
    const rest = await first.more!(always);
    expect(rest.entries).toHaveLength(PAGES_PER_BATCH + 2);
    expect(rest.more).toBeUndefined();
    expect(list.asked).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  test('announces each further page', async () => {
    const announced: string[] = [];
    await readPages(bbsList(3).readPage, (page, total) => announced.push(`${page}/${total}`) > 0);
    expect(announced).toEqual(['2/3', '3/3']);
  });

  test('sends nothing else once told to stop', async () => {
    const list = bbsList(4);
    await readPages(list.readPage, () => false);
    expect(list.asked).toEqual([1]);
  });

  test('keeps what it read when a later page fails, and can retry it', async () => {
    const list = bbsList(3, 2);
    const partial = await readPages(list.readPage);
    expect(partial.entries).toEqual(['entry 1']);
    expect(partial.failure).toBe('timeout');
    expect((await partial.more!(always)).entries).toEqual(['entry 1', 'entry 2', 'entry 3']);
  });

  test('fails outright when even the first page fails', async () => {
    await expect(readPages(bbsList(3, 1).readPage)).rejects.toThrow('timeout');
  });

  test('mapBatch also maps what is read later', async () => {
    const batch = mapBatch(await readPages(bbsList(PAGES_PER_BATCH + 1).readPage), (e) => e.toUpperCase());
    expect((await batch.more!(always)).entries.at(-1)).toBe('ENTRY 6');
  });
});
