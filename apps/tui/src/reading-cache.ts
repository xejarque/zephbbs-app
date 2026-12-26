/** What was last read from the BBS, to show it again when the radio does not answer. */
import { readJson, writeJson } from './json-file.ts';

export interface Saved<T> {
  at: number;
  value: T;
}

const isMail = (key: string) => key === 'rows:mail' || key.startsWith('detail:mail:');

export class ReadingCache {
  private readonly mail = new Map<string, Saved<unknown>>();
  private readonly entries: Record<string, Saved<unknown>>;

  /** Without a path it lasts as long as the app. */
  constructor(private readonly path?: string) {
    this.entries = readJson<Record<string, Saved<unknown>>>(path) ?? {};
    // Older caches shared mail between Companions using the same BBS.
    const legacy = Object.keys(this.entries).filter(isMail);
    for (const key of legacy) delete this.entries[key];
    if (legacy.length) writeJson(path, this.entries);
  }

  save(key: string, value: unknown): void {
    const saved = { at: Date.now(), value };
    if (isMail(key)) {
      this.mail.set(key, saved);
      return;
    }
    this.entries[key] = saved;
    writeJson(this.path, this.entries);
  }

  /** For a reading that was cut short: it never replaces a fuller copy. */
  savePartial(key: string, value: unknown, size: (value: never) => number): void {
    const saved = this.read<never>(key);
    if (!saved || size(value as never) >= size(saved.value)) this.save(key, value);
  }

  read<T>(key: string): Saved<T> | undefined {
    return (isMail(key) ? this.mail.get(key) : this.entries[key]) as Saved<T> | undefined;
  }
}

let current: ReadingCache | null = null;

export function useReadingCache(cache: ReadingCache | null): void {
  current = cache;
}

export const readingCache = (): ReadingCache | null => current;
