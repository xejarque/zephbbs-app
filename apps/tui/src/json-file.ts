import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function readJson<T>(path: string | undefined): T | undefined {
  if (!path) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Replaces the file in one step, so a crash halfway leaves the previous one whole. */
export function replaceFile(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  let target = path;
  try {
    target = realpathSync(path); // keeps a symlinked config file as a link
  } catch {
    // It does not exist yet.
  }
  const draft = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(draft, content, { mode });
    renameSync(draft, target);
  } catch (err) {
    rmSync(draft, { force: true });
    throw err;
  }
}

/** For data that is only a convenience (caches, history): failing to save it must not break anything. */
export function writeJson(path: string | undefined, value: unknown): void {
  if (!path) return;
  try {
    // It may hold private messages, so only its owner can read it.
    replaceFile(path, JSON.stringify(value), 0o600);
  } catch {
    // nothing to do
  }
}
