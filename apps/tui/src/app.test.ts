import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestRenderer } from '@opentui/core/testing';
import { BbsClient, MockTransport } from 'bbs-core';
import { App } from './app.ts';
import { initSettings } from './settings.ts';

interface BootOptions { splash?: boolean; startView?: string; locale?: 'en' | 'es'; transport?: MockTransport }

async function boot(options: BootOptions = {}) {
  const configPath = join(mkdtempSync(join(tmpdir(), 'zephbbs-tui-test-')), 'config.json');
  const locale = options.locale ?? 'en';
  initSettings({ path: configPath, env: {}, system: () => locale });
  const { renderer, mockInput, renderOnce, captureCharFrame } = await createTestRenderer({
    width: 100,
    height: 28,
  });
  const client = new BbsClient(options.transport ?? new MockTransport());
  await client.connect();
  let quit = false;
  const app = new App(
    renderer,
    client,
    () => {
      quit = true;
    },
    { splash: options.splash ?? false, startView: options.startView ?? 'boards' },
  );
  const started = app.start();
  if (!options.splash) await started;
  const frame = async () => {
    await new Promise((r) => setTimeout(r, 30));
    await renderOnce();
    return captureCharFrame();
  };
  const type = async (text: string) => {
    await mockInput.typeText(text);
  };
  return { app, renderer, mockInput, frame, type, started, configPath, wasQuit: () => quit };
}

let current: Awaited<ReturnType<typeof boot>> | null = null;
afterEach(() => {
  current?.app.stop();
  current?.renderer.destroy();
  current = null;
});

async function boots(options?: BootOptions) {
  current = await boot(options);
  return current;
}

describe('navigation', () => {
  test('shows boards from the mock BBS', async () => {
    const t = await boots();
    const frame = await t.frame();
    expect(frame).toContain('Node:');
    expect(frame).toContain('general');
    expect(frame).toContain('V43-Repeater');
  });

  test('enter opens a board and escape goes back', async () => {
    const t = await boots();
    await t.frame();
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('Welcome to ZephCore Repeater BBS!');
    t.mockInput.pressEscape();
    expect(await t.frame()).not.toContain('Welcome to ZephCore Repeater BBS!');
  });

  test(':mail switches view and :q quits', async () => {
    const t = await boots();
    await t.frame();
    await t.type(':mail');
    t.mockInput.pressEnter();
    const frame = await t.frame();
    expect(frame).toContain('mail(all)');
    expect(frame).toContain('SysOp');
    await t.type(':q');
    t.mockInput.pressEnter();
    await t.frame();
    expect(t.wasQuit()).toBe(true);
  });

  test('unknown view reports an error', async () => {
    const t = await boots();
    await t.frame();
    await t.type(':nope');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('unknown view: nope');
  });

  test('? shows help', async () => {
    const t = await boots();
    await t.frame();
    await t.type('?');
    expect(await t.frame()).toContain('NAVIGATION');
  });
});

test('SysOp can confirm deletion from board detail, with an explicit post number', async () => {
  const commands: string[] = [];
  class AdminTransport extends MockTransport {
    override async sendLine(line: string): Promise<void> {
      if (line === '/sys poll') {
        this.emitLine('Invalid poll or option.');
      } else if (line.startsWith('/sys del ')) {
        commands.push(line);
        this.emitLine('SysOp OK.');
      } else {
        await super.sendLine(line);
      }
    }
  }

  const ui = await boots({ transport: new AdminTransport() });
  ui.mockInput.pressEnter();
  expect(await ui.frame()).toContain('delete post');
  await ui.type('d');
  await ui.type('2');
  ui.mockInput.pressEnter();
  expect(await ui.frame()).toContain('Delete post #2 from general? (y/N)');
  ui.mockInput.pressEnter();
  expect(await ui.frame()).toContain('cancelled');
  expect(commands).toEqual([]);

  await ui.type('d');
  await ui.type('2');
  ui.mockInput.pressEnter();
  await ui.type('y');
  ui.mockInput.pressEnter();
  expect(await ui.frame()).toContain('post #2 deleted');
  expect(commands).toEqual(['/sys del 1 2']);
});

describe('home menu', () => {
  test('lists every destination with its description', async () => {
    const t = await boots({ startView: 'menu' });
    const frame = await t.frame();
    expect(frame).toContain('menu(all)[8]');
    for (const name of ['boards', 'bulletins', 'mail', 'media', 'feeds', 'hof', 'users', 'settings']) {
      expect(frame).toContain(name);
    }
    expect(frame).toContain('Message boards: read and post');
  });

  test('arrows + enter open a destination and esc returns to the menu', async () => {
    const t = await boots({ startView: 'menu' });
    await t.frame();
    t.mockInput.pressArrow('down');
    t.mockInput.pressArrow('down');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('mail(all)');
    t.mockInput.pressEscape();
    expect(await t.frame()).toContain('menu(all)');
  });

  test('number keys jump straight to a destination', async () => {
    const t = await boots({ startView: 'menu' });
    await t.frame();
    await t.type('6');
    const frame = await t.frame();
    expect(frame).toContain('hof(all)');
    expect(frame).toContain('EA3ZEP');
  });

  test(':menu returns home from anywhere and starts there by default', async () => {
    const t = await boots();
    await t.frame();
    await t.type(':menu');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('menu(all)');
  });
});

describe('cursor keys', () => {
  test('down/up move the selection and right/left open and close', async () => {
    const t = await boots();
    await t.frame();
    t.mockInput.pressArrow('down');
    t.mockInput.pressArrow('right');
    const opened = await t.frame();
    expect(opened).toContain('868 MHz hilltop test');
    t.mockInput.pressArrow('left');
    expect(await t.frame()).not.toContain('868 MHz hilltop test');
    t.mockInput.pressArrow('up');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('Welcome to ZephCore Repeater BBS!');
  });

  test('arrows scroll a long text and end/home jump', async () => {
    const t = await boots();
    await t.frame();
    t.mockInput.pressKey('END');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('868 MHz hilltop test');
  });
});

describe('header', () => {
  test('shows node info, key hints and the logo', async () => {
    const t = await boots();
    const frame = await t.frame();
    expect(frame).toContain('Node:');
    expect(frame).toContain('V43-Repeater [open]');
    expect(frame).toContain('Battery:');
    expect(frame).toContain('<enter>');
    expect(frame).toContain('<p>');
    expect(frame).toContain('███████╗');
    expect(frame).toContain('<boards>');
  });
});

describe('filtering', () => {
  test('/ filters rows and escape clears', async () => {
    const t = await boots();
    await t.frame();
    await t.type('/rad');
    const filtered = await t.frame();
    expect(filtered).toContain('radio');
    expect(filtered).not.toContain('general');
    t.mockInput.pressEscape();
    expect(await t.frame()).toContain('general');
  });
});

describe('actions', () => {
  test('p posts to the selected board', async () => {
    const t = await boots();
    await t.frame();
    await t.type('p');
    await t.type('hello from the tui');
    t.mockInput.pressEnter();
    await t.frame();
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('hello from the tui');
  });

  test('n sends mail and d deletes after confirmation', async () => {
    const t = await boots();
    await t.frame();
    await t.type(':mail');
    t.mockInput.pressEnter();
    await t.frame();

    await t.type('n');
    await t.type('EA3ZEP');
    t.mockInput.pressEnter();
    await t.type('73 from terminal');
    t.mockInput.pressEnter();
    const sent = await t.frame();
    expect(sent).toContain('73 from terminal');

    await t.type('d');
    await t.type('y');
    t.mockInput.pressEnter();
    expect(await t.frame()).not.toContain('73 from terminal');
  });

  test('delete is cancelled unless confirmed', async () => {
    const t = await boots();
    await t.frame();
    await t.type(':mail');
    t.mockInput.pressEnter();
    await t.frame();
    await t.type('d');
    t.mockInput.pressEnter();
    const frame = await t.frame();
    expect(frame).toContain('cancelled');
    expect(frame).toContain('73! Companion');
  });
});

describe('other views', () => {
  test('media opens ANSI art', async () => {
    const t = await boots();
    await t.frame();
    await t.type(':media');
    t.mockInput.pressEnter();
    await t.frame();
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('ZEPHCORE BBS');
  });

  test('feeds shows weather', async () => {
    const t = await boots();
    await t.frame();
    await t.type(':feeds');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('V43-Hill');
  });

  test('hof lists scores', async () => {
    const t = await boots();
    await t.frame();
    await t.type(':hof');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('EA3ZEP');
  });
});

describe('splash', () => {
  test('shows the boot screen first', async () => {
    const t = await boots({ splash: true });
    expect(await t.frame()).toContain('HANDSHAKING');
    await t.started;
    expect(await t.frame()).not.toContain('HANDSHAKING');
  });
});

describe('spanish interface', () => {
  test('translates the header, menu and hints', async () => {
    const t = await boots({ startView: 'menu', locale: 'es' });
    const frame = await t.frame();
    for (const text of ['Nodo:', 'Enlace:', 'Correo:', 'Batería:', 'inicio(todos)[8]', 'ajustes', 'tablones', 'Tablones de mensajes: leer y publicar', '<enter>  Abrir', 'IR A', 'DESCRIPCIÓN']) {
      expect(frame).toContain(text);
    }
    expect(frame).toContain('1 sin leer');
  });

  test('accepts Spanish view names and shows translated titles', async () => {
    const t = await boots({ locale: 'es' });
    await t.frame();
    await t.type(':correo');
    t.mockInput.pressEnter();
    const frame = await t.frame();
    expect(frame).toContain('correo(todos)[2]');
    expect(frame).toContain('<n>      nuevo');
    expect(frame).toContain('<correo>');
  });

  test('English names keep working in Spanish', async () => {
    const t = await boots({ locale: 'es' });
    await t.frame();
    await t.type(':mail');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('correo(todos)');
  });

  test('prompts, confirmations and statuses are translated', async () => {
    const t = await boots({ locale: 'es' });
    await t.frame();
    await t.type('p');
    expect(await t.frame()).toContain('publicar> ');
    await t.type('hola');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('publicado #3 en general');

    await t.type(':correo');
    t.mockInput.pressEnter();
    await t.frame();
    await t.type('d');
    expect(await t.frame()).toContain('¿borrar este correo? (s/N)');
    await t.type('s');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('borrado');
  });

  test('declining deletion reports cancelado', async () => {
    const t = await boots({ locale: 'es' });
    await t.frame();
    await t.type(':correo');
    t.mockInput.pressEnter();
    await t.frame();
    await t.type('d');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('cancelado');
  });

  test('help and unknown view are translated', async () => {
    const t = await boots({ locale: 'es' });
    await t.frame();
    await t.type('?');
    expect(await t.frame()).toContain('NAVEGACIÓN');
    t.mockInput.pressEscape();
    await t.frame();
    await t.type(':nada');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('vista desconocida: nada');
  });

  test('splash is translated', async () => {
    const t = await boots({ splash: true, locale: 'es' });
    expect(await t.frame()).toContain('NEGOCIANDO');
    await t.started;
  });
});

describe('text layout', () => {
  test('help keeps its aligned columns', async () => {
    const t = await boots();
    await t.frame();
    await t.type('?');
    expect(await t.frame()).toContain('  Esc, left       go back');
  });

  test('ANSI art keeps its spacing', async () => {
    const t = await boots();
    await t.frame();
    await t.type(':media');
    t.mockInput.pressEnter();
    await t.frame();
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('|   ZEPHCORE BBS   |');
  });
});

describe('message headers', () => {
  const lineWith = (frame: string, needle: string) => frame.split('\n').findIndex((l) => l.includes(needle));

  test('board posts get a header (badge, author, pinned mark) above an indented body', async () => {
    const t = await boots();
    await t.frame();
    t.mockInput.pressEnter();
    const lines = (await t.frame()).split('\n');
    const header = lines.findIndex((l) => l.includes('#1') && l.includes('@SysOp'));
    expect(header).toBeGreaterThan(-1);
    expect(lines[header]).toContain('★ pinned');
    expect(lines[header]).toContain('─────');
    expect(lines[header]).not.toContain('Welcome');
    expect(lines[header + 1]).toContain('│ Welcome to ZephCore Repeater BBS!');
    const second = lines.findIndex((l) => l.includes('#2') && l.includes('@EA3ZEP'));
    expect(second).toBeGreaterThan(header + 1);
    expect(lines[second]).not.toContain('pinned');
  });

  test('mail shows who it is from in the header, apart from the text', async () => {
    const t = await boots({ startView: 'mail' });
    await t.frame();
    t.mockInput.pressEnter();
    const frame = await t.frame();
    const header = lineWith(frame, 'from SysOp');
    expect(header).toBeGreaterThan(-1);
    const lines = frame.split('\n');
    expect(lines[header]).toContain('#1');
    expect(lines[header]).not.toContain('Companion');
    expect(lines[header + 1]).toContain('│ 73! Companion dual-BLE BBS channel active.');
  });

  test('labels are translated in Spanish', async () => {
    const t = await boots({ startView: 'mail', locale: 'es' });
    await t.frame();
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('de SysOp');
    t.mockInput.pressEscape();
    await t.frame();
    await t.type(':tablones');
    t.mockInput.pressEnter();
    await t.frame();
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('★ fijado');
  });

  test('long message text wraps under the bar and keeps scrolling working', async () => {
    const t = await boots();
    await t.frame();
    await t.type('p');
    await t.type(Array.from({ length: 40 }, (_, i) => `palabra${i}`).join(' '));
    t.mockInput.pressEnter();
    await t.frame();
    t.mockInput.pressEnter();
    const lines = (await t.frame()).split('\n');
    const wrapped = lines.filter((l) => l.includes('│ palabra') || l.includes('│ ') && /palabra\d+/.test(l));
    expect(wrapped.length).toBeGreaterThan(1);
  });
});

describe('settings', () => {
  test('is reachable from the menu with key 8 and lists the language choices', async () => {
    const t = await boots({ startView: 'menu' });
    await t.frame();
    await t.type('8');
    const frame = await t.frame();
    expect(frame).toContain('settings(all)[3]');
    expect(frame).toContain('Language');
    expect(frame).toContain('Auto (system: English)');
    expect(frame).toContain('Español');
    expect(frame).toContain('English');
  });

  test('choosing a language switches the whole UI immediately and saves it', async () => {
    const t = await boots({ startView: 'settings' });
    await t.frame();
    t.mockInput.pressArrow('down');
    t.mockInput.pressEnter();
    const frame = await t.frame();
    expect(frame).toContain('ajustes(todos)[3]');
    expect(frame).toContain('Idioma');
    expect(frame).toContain('Nodo:');
    expect(frame).toContain('idioma cambiado a Español');
    expect(JSON.parse(readFileSync(t.configPath, 'utf8'))).toEqual({ language: 'es' });
  });

  test('the active choice is marked and Automatico goes back to the system language', async () => {
    const t = await boots({ startView: 'settings', locale: 'en' });
    await t.frame();
    t.mockInput.pressArrow('down');
    t.mockInput.pressEnter();
    await t.frame();
    t.mockInput.pressArrow('up');
    t.mockInput.pressEnter();
    const frame = await t.frame();
    expect(frame).toContain('settings(all)');
    expect(frame).toContain('language set to English');
    expect(frame.split('\n').find((l) => l.includes('●'))).toContain('Auto (system: English)');
    expect(JSON.parse(readFileSync(t.configPath, 'utf8'))).toEqual({ language: 'auto' });
  });

  test('menu entries are retranslated after changing the language', async () => {
    const t = await boots({ startView: 'menu' });
    await t.frame();
    await t.type('8');
    await t.frame();
    t.mockInput.pressArrow('down');
    t.mockInput.pressEnter();
    await t.frame();
    t.mockInput.pressEscape();
    const menu = await t.frame();
    expect(menu).toContain('inicio(todos)[8]');
    expect(menu).toContain('Tablones de mensajes: leer y publicar');
    expect(menu).toContain('Ajustes: idioma y preferencias');
  });

  test('does not write any file until a choice is made', async () => {
    const t = await boots({ startView: 'settings' });
    await t.frame();
    expect(existsSync(t.configPath)).toBe(false);
  });
});
