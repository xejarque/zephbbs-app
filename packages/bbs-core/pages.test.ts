import { describe, expect, test } from 'bun:test';
import { ItemPages } from './pages.ts';

/** A list of `items`, answering with at most `sizes(first)` of them, as a node does with what fits. */
function list(items: number[], sizes: (first: number) => number) {
  const asked: number[] = [];
  return {
    asked,
    fetch: async (first: number) => {
      asked.push(first);
      return { total: items.length, entries: items.slice(first - 1, first - 1 + sizes(first)) };
    },
  };
}
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe('ItemPages', () => {
  test('walking the pages gives every item once, whatever each answer holds', async () => {
    const source = list(range(20), (first) => 1 + (first % 7));
    const pages = new ItemPages();
    const seen: number[] = [];
    let page = 1;
    let result = await pages.read('wall', page, source.fetch);
    seen.push(...result.entries);
    while (result.page < result.totalPages) {
      result = await pages.read('wall', ++page, source.fetch);
      seen.push(...result.entries);
    }
    expect(seen).toEqual(range(20));
    expect(result.page).toBe(result.totalPages);
  });

  test('going back asks for the same items, in one request', async () => {
    const source = list(range(10), () => 3);
    const pages = new ItemPages();
    await pages.read('wall', 1, source.fetch);
    await pages.read('wall', 2, source.fetch);
    await pages.read('wall', 3, source.fetch);
    source.asked.length = 0;
    expect(await pages.read('wall', 2, source.fetch)).toEqual({ page: 2, totalPages: 4, entries: [4, 5, 6] });
    expect(source.asked).toEqual([4]);
  });

  test('a page asked directly is reached through the ones before it', async () => {
    const source = list(range(10), () => 3);
    expect(await new ItemPages().read('wall', 3, source.fetch)).toEqual({ page: 3, totalPages: 4, entries: [7, 8, 9] });
    expect(source.asked).toEqual([1, 4, 7]);
  });

  test('past the end gives the last page', async () => {
    const source = list(range(5), () => 3);
    expect(await new ItemPages().read('wall', 9, source.fetch)).toEqual({ page: 2, totalPages: 2, entries: [4, 5] });
  });

  test('a page emptied by deletions falls back to the one before', async () => {
    const items = range(6);
    const source = list(items, () => 3);
    const pages = new ItemPages();
    await pages.read('mail', 1, source.fetch);
    await pages.read('mail', 2, source.fetch);
    items.length = 3;
    expect(await pages.read('mail', 2, source.fetch)).toEqual({ page: 1, totalPages: 1, entries: [1, 2, 3] });
  });

  test('an empty list is one empty page, and lists do not share their pages', async () => {
    const pages = new ItemPages();
    expect(await pages.read('room', 1, list([], () => 3).fetch)).toEqual({ page: 1, totalPages: 1, entries: [] });
    await pages.read('board:1', 1, list(range(8), () => 4).fetch);
    const other = list(range(8), () => 4);
    await pages.read('board:2', 2, other.fetch);
    expect(other.asked).toEqual([1, 5]);
  });

  test('a walk that fails half way keeps what it learned', async () => {
    const source = list(range(12), () => 3);
    const pages = new ItemPages();
    const failing = async (first: number) => {
      if (first === 7) throw new Error('no reply');
      return source.fetch(first);
    };
    await expect(pages.read('wall', 4, failing)).rejects.toThrow('no reply');
    source.asked.length = 0;
    await pages.read('wall', 4, source.fetch);
    expect(source.asked).toEqual([7, 10]);
  });
});
