/**
 * A list asked whole (the wall, a board, the mail list, a room) is asked by first item and answers
 * "<first>/<total items>", with as many items as fill a few messages. This keeps the page numbers the screens
 * use, by remembering where each page of a list started.
 */
export class ItemPages {
  private readonly starts = new Map<string, number[]>();

  /**
   * `fetch` asks for the items from `first` (1 is the first). `totalPages` is exact once the last page is
   * reached; before that it counts on the following pages holding as many items as this one.
   */
  async read<T>(
    list: string,
    page: number,
    fetch: (first: number) => Promise<{ total: number; entries: T[] }>,
  ): Promise<{ page: number; totalPages: number; entries: T[] }> {
    // Page 1 starts over: the list may have changed.
    const starts = page === 1 ? [1] : [...(this.starts.get(list) ?? [1])];
    let current = Math.max(1, Math.min(page, starts.length));
    for (;;) {
      const first = starts[current - 1]!;
      const { total, entries } = await fetch(first);
      // Items were deleted and this page is now past the end.
      if (!entries.length && current > 1) return this.read(list, current - 1, fetch);
      const next = first + entries.length;
      const more = entries.length > 0 && next <= total;
      if (more) starts[current] = next;
      else starts.length = current;
      // Kept after every answer: a walk that fails half way does not ask for these again.
      this.starts.set(list, [...starts]);
      if (current >= page || !more) {
        const following = more ? Math.ceil((total - next + 1) / entries.length) : 0;
        return { page: current, totalPages: current + following, entries };
      }
      current++;
    }
  }
}
