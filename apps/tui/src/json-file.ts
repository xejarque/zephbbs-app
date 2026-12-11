import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function readJson<T>(path: string | undefined): T | undefined {
  if (!path) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** For data that is only a convenience (caches, history): failing to save it must not break anything. */
export function writeJson(path: string | undefined, value: unknown): void {
  if (!path) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    // It may hold private mail, so only its owner can read it.
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  } catch {
    // nothing to do
  }
}
