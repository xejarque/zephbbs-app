/** The BBS answers a couple of entries at a time (a LoRa packet is tiny), so lists come in pages. */
import { explain } from './errors.ts';

export interface Page<T> {
  totalPages: number;
  entries: T[];
}

/** Told before asking for each further page; answering false stops the reading. */
export type OnPage = (page: number, totalPages: number) => boolean;

/** Everything read so far, and how to read on while there are pages left. */
export interface Batch<T> {
  entries: T[];
  more?: (onPage: OnPage) => Promise<Batch<T>>;
  /** Why reading stopped early, when the BBS failed halfway. */
  failure?: string;
  /** Something to tell about these entries, e.g. that they are a saved copy. */
  notice?: string;
}

/** The BBS allows 12 requests per 30 s, so one go reads only this many pages. */
export const PAGES_PER_BATCH = 5;

export async function readPages<T>(
  readPage: (page: number) => Promise<Page<T>>,
  onPage: OnPage = () => true,
  from = 1,
  alreadyRead: T[] = [],
  /** Stop once this many new entries are in, even with page requests to spare. */
  enough = Number.POSITIVE_INFINITY,
): Promise<Batch<T>> {
  const entries = [...alreadyRead];
  const resumeAt = (page: number) => (next: OnPage) => readPages(readPage, next, page, entries, enough);
  let totalPages = from;
  let page = from;
  for (; page <= totalPages && page < from + PAGES_PER_BATCH && entries.length - alreadyRead.length < enough; page++) {
    if (page > from && !onPage(page, totalPages)) break;
    try {
      const reply = await readPage(page);
      entries.push(...reply.entries);
      totalPages = reply.totalPages;
    } catch (err) {
      // With nothing on screen yet this is a plain failure; later on, keep what was read.
      if (page === 1) throw err;
      return { entries, more: resumeAt(page), failure: explain(err) };
    }
  }
  return page <= totalPages ? { entries, more: resumeAt(page) } : { entries };
}

export function mapBatch<T, U>({ entries, more, failure }: Batch<T>, toItem: (entry: T) => U): Batch<U> {
  return {
    entries: entries.map(toItem),
    failure,
    more: more && (async (onPage) => mapBatch(await more(onPage), toItem)),
  };
}
