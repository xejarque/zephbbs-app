import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestRenderer } from '@opentui/core/testing';
import { BbsClient, MockTransport } from 'bbs-core';
import { App, type AppOptions } from './app.ts';
import { BOOT_FRAMES, bootLines } from './boot-screen.ts';
import { remembered } from './offline.ts';
import { type Batch, readPages } from './pages.ts';
import { ReadingCache, readingCache, useReadingCache } from './reading-cache.ts';
import { chooseTheme, crtEnabled, initSettings, themeChoice } from './settings.ts';
import { DEFAULT_THEME, PALETTES, applyTheme, theme } from './theme.ts';
import type { Row } from './views.ts';
import { NewsWatcher } from './watcher.ts';

const tempFile = (name: string) => join(mkdtempSync(join(tmpdir(), 'zephbbs-extras-')), name);

/** A mock BBS that can stop answering, like a radio out of range. */
class FlakyTransport extends MockTransport {
  silent = false;

  override async sendLine(line: string): Promise<void> {
    if (this.silent) throw new Error('no answer');
    return super.sendLine(line);
  }
}

async function boot(options: AppOptions = {}, size = { width: 100, height: 32 }) {
  const configPath = tempFile('config.json');
  initSettings({ path: configPath, env: {}, system: () => 'en' });
  const { renderer, mockInput, renderOnce, captureCharFrame } = await createTestRenderer(size);
  const transport = new FlakyTransport();
  const client = new BbsClient(transport);
  await client.connect();
  const app = new App(renderer, client, () => {}, { startView: 'menu', ...options });
  await app.start();
  const frame = async () => {
    await new Promise((r) => setTimeout(r, 60));
    await renderOnce();
    return captureCharFrame();
  };
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      if (key === 'enter') mockInput.pressEnter();
      else if (key === 'escape') mockInput.pressEscape();
      else if (key === 'down') mockInput.pressArrow('down');
      else await mockInput.typeText(key);
      await frame();
    }
    return frame();
  };
  return { app, renderer, transport, client, press, frame, configPath };
}

let current: Awaited<ReturnType<typeof boot>> | null = null;
afterEach(() => {
  current?.app.stop();
  current?.renderer.destroy();
  current = null;
  useReadingCache(null);
  applyTheme(DEFAULT_THEME);
});

async function boots(...args: Parameters<typeof boot>) {
  current = await boot(...args);
  return current;
}

describe('latest messages', () => {
  test('lists messages of the boards and opens one', async () => {
    const ui = await boots();
    const list = await ui.press('n');
    expect(list).toContain('general');
    expect(list).toContain('Welcome');
    expect(await ui.press('enter')).toContain('board / general');
  });

  test('the home screen shows them once read', async () => {
    useReadingCache(new ReadingCache());
    const ui = await boots({}, { width: 150, height: 45 });
    expect(await ui.frame()).toContain('Check for recent messages');
    const home = await ui.press('n', 'escape');
    expect(home).toContain('4 Latest');
    expect(home).toContain('Saved copy');
    expect(home).not.toContain('Check for recent messages');
  });
});

describe('saved copies', () => {
  test('a board read before can be read again without an answer', async () => {
    useReadingCache(new ReadingCache(tempFile('cache.json')));
    const ui = await boots();
    expect(await ui.press('1', 'enter')).toContain('Welcome to ZephCore');
    ui.transport.silent = true;
    const again = await ui.press('escape', 'escape', '1');
    expect(again).toContain('general');
    expect(again).toContain('saved copy');
    expect(await ui.press('enter')).toContain('Welcome to ZephCore');
  });

  test('private mail stays in this session and old disk copies are discarded', () => {
    const path = tempFile('cache.json');
    const old = { at: 1, value: 'private' };
    writeFileSync(path, JSON.stringify({ 'rows:mail': old, 'detail:mail:1': old, 'rows:boards': { at: 1, value: [1] } }));
    const cache = new ReadingCache(path);
    expect(cache.read('rows:mail')).toBeUndefined();
    expect(cache.read('detail:mail:1')).toBeUndefined();
    expect(readFileSync(path, 'utf8')).not.toContain('private');
    for (const key of ['rows:mail', 'detail:mail:2']) {
      cache.save(key, 'private');
      expect(cache.read(key)?.value).toBe('private');
    }
    cache.save('rows:feeds', []);
    expect(readFileSync(path, 'utf8')).not.toContain('private');
    expect(new ReadingCache(path).read('rows:boards')?.value).toEqual([1]);
  });

  test('copies survive a restart', () => {
    const path = tempFile('cache.json');
    new ReadingCache(path).save('rows:boards', [1]);
    expect(new ReadingCache(path).read<number[]>('rows:boards')?.value).toEqual([1]);
  });

  test('a reading cut short keeps the fuller copy, and a refusal is not taken for silence', async () => {
    useReadingCache(new ReadingCache());
    const row = (id: number): Row => ({ id, cells: [String(id)] });
    let answer = async (): Promise<Batch<Row>> => ({ entries: [row(1), row(2), row(3)] });
    const view = remembered({ name: 'x', description: '', aliases: [], columns: [], load: () => answer() });
    const client = new BbsClient(new MockTransport());
    await view.load(client);
    answer = async () => ({ entries: [row(1)], failure: 'timeout' });
    expect((await view.load(client)).entries).toHaveLength(1);
    answer = async () => { throw new Error('no answer'); };
    expect((await view.load(client)).entries).toHaveLength(3);
    answer = async () => { throw new Error('LIST failed: BANNED'); };
    expect(view.load(client)).rejects.toThrow('BANNED');
  });

  test('stopping halfway keeps the fuller copy', async () => {
    useReadingCache(new ReadingCache());
    const view = remembered({ name: 'x', description: '', aliases: [], columns: [],
      load: (_client, onPage) => readPages(async (page) => ({ totalPages: 3, entries: [{ id: page, cells: [] }] }), onPage) });
    const client = new BbsClient(new MockTransport());
    await view.load(client);
    await view.load(client, () => false);
    expect(readingCache()?.read<Row[]>('rows:x')?.value).toHaveLength(3);
  });

  test('with nothing saved the error is shown', async () => {
    useReadingCache(new ReadingCache());
    const ui = await boots();
    ui.transport.silent = true;
    expect(await ui.press('1')).toContain('no answer');
  });
});

describe('news watcher', () => {
  test('says nothing the first time, then reports new messages', async () => {
    const client = new BbsClient(new MockTransport());
    await client.connect();
    const watcher = new NewsWatcher(client);
    expect((await watcher.look()).news).toEqual([]);
    await client.postBoard(1, 'hola');
    expect((await watcher.look()).news.join()).toContain('1 new in general');
  });

  test('the app announces them', async () => {
    const ui = await boots({ watchMs: 40 });
    // Let it take its first look before something new appears.
    await ui.frame();
    await ui.client.postBoard(1, 'hola');
    expect(await ui.frame()).toContain('new in general');
  });
});

test('a post of your own is not announced as news', async () => {
  const ui = await boots({ startView: 'boards', watchMs: 40 });
  await ui.frame();
  await ui.press('p', 'mine', 'enter', 'escape');
  await ui.frame();
  expect(await ui.frame()).not.toContain('new in general');
  await ui.client.postBoard(1, 'theirs');
  expect(await ui.frame()).toContain('1 new in general');
});

describe('themes', () => {
  test('choosing one in settings changes the colours and is remembered', async () => {
    const ui = await boots({ startView: 'settings' });
    await ui.press('down', 'down', 'down', 'down', 'enter');
    expect(themeChoice()).toBe('amber');
    expect(theme.fg).toBe(PALETTES.amber.fg);
    expect(JSON.parse(readFileSync(ui.configPath, 'utf8'))).toEqual({ language: 'auto', theme: 'amber' });
  });

  test('a saved theme is applied at startup', () => {
    const path = tempFile('config.json');
    initSettings({ path, env: {} });
    chooseTheme('ice');
    applyTheme(DEFAULT_THEME);
    initSettings({ path, env: {} });
    expect(theme.fg).toBe(PALETTES.ice.fg);
  });

  test('the CRT effect can be switched on and draws without breaking the screen', async () => {
    const ui = await boots({ startView: 'settings' });
    const frame = await ui.press('down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'enter');
    expect(crtEnabled()).toBe(true);
    expect(frame).toContain('CRT effect');
  });
});

describe('boot animation', () => {
  const text = (frame: number) => bootLines(frame, 80).map((line) => line.map(([part]) => part).join('')).join('\n');

  test('builds up frame by frame without changing height', () => {
    expect(text(0)).not.toContain('CONNECT');
    expect(text(BOOT_FRAMES)).toContain('CONNECT');
    expect(bootLines(0, 80)).toHaveLength(bootLines(BOOT_FRAMES, 80).length);
  });
});
