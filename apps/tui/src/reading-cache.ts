/** What was last read from the BBS, to show it again when the radio does not answer. */
import { readJson, writeJson } from './json-file.ts';

export interface Saved<T> {
  at: number;
  value: T;
}

export class ReadingCache {
  private readonly entries: Record<string, Saved<unknown>>;

  /** Without a path it lasts as long as the app. */
  constructor(private readonly path?: string) {
    this.entries = readJson<Record<string, Saved<unknown>>>(path) ?? {};
  }

  save(key: string, value: unknown): void {
    this.entries[key] = { at: Date.now(), value };
    writeJson(this.path, this.entries);
  }

  read<T>(key: string): Saved<T> | undefined {
    return this.entries[key] as Saved<T> | undefined;
  }
}

let current: ReadingCache | null = null;

export function useReadingCache(cache: ReadingCache | null): void {
  current = cache;
}

export const readingCache = (): ReadingCache | null => current;
