import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestRenderer } from '@opentui/core/testing';
import { BbsClient, GattBbsTransport, CompanionChannelError, type CompanionChannelMessage, MockTransport, mailTextMax, postTextMax } from 'bbs-core';
import { App } from './app.ts';
import { RadioSession } from './radio.ts';
import { initSettings } from './settings.ts';

interface BootOptions { changeBbs?: () => void; startView?: string; locale?: 'en' | 'es'; transport?: MockTransport | GattBbsTransport; width?: number; height?: number; radio?: RadioSession }

async function boot(options: BootOptions = {}) {
  const configPath = join(mkdtempSync(join(tmpdir(), 'zephbbs-tui-test-')), 'config.json');
  const locale = options.locale ?? 'en';
  initSettings({ path: configPath, env: {}, system: () => locale });
  const { renderer, mockInput, renderOnce, captureCharFrame, resize } = await createTestRenderer({
    width: options.width ?? 100,
    height: options.height ?? 28,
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
    { changeBbs: options.changeBbs, startView: options.startView ?? 'boards', radio: options.radio },
  );
  await app.start();
  const frame = async () => {
    await new Promise((r) => setTimeout(r, 30));
    await renderOnce();
    return captureCharFrame();
  };
  const type = async (text: string) => {
    await mockInput.typeText(text);
  };
  return { app, renderer, mockInput, frame, resize, type, configPath, wasQuit: () => quit };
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
    expect(frame).toContain('╭─ BBS');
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
    expect(frame).toContain('mail ·');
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
  test('shows BBS activity and groups the secondary destinations', async () => {
    const t = await boots({ startView: 'menu' });
    const frame = await t.frame();
    for (const name of ['boards', 'bulletins', 'mail', 'radio', 'explore', 'mesh', 'settings']) {
      expect(frame.toLowerCase()).toContain(name);
    }
    expect(frame).toContain('1 unread');
    expect(frame).toContain('Bienvenidos a ZephCore BBS!');
  });

  test('arrows + enter open a destination and esc returns to the menu', async () => {
    const t = await boots({ startView: 'menu' });
    await t.frame();
    t.mockInput.pressArrow('down');
    t.mockInput.pressArrow('down');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('mail ·');
    t.mockInput.pressEscape();
    expect(await t.frame()).toContain('▸ 3 Mail');
  });

  test('number keys jump straight to a destination', async () => {
    const t = await boots({ startView: 'menu' });
    await t.frame();
    await t.type('6');
    expect(await t.frame()).toContain('explore · 4');
    await t.type('6');
    const frame = await t.frame();
    expect(frame).toContain('hof ·');
    expect(frame).toContain('EA3ZEP');
  });

  test(':menu returns home from anywhere and starts there by default', async () => {
    const t = await boots();
    await t.frame();
    await t.type(':menu');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('1 Boards');
  });

  test('left climbs from a directly addressed tool to its section and then to the sidebar', async () => {
    const ui = await boots({ startView: 'users', width: 80, height: 24 });
    expect(await ui.frame()).toContain('│ 6 Explore');
    ui.mockInput.pressArrow('left');
    const parent = await ui.frame();
    expect(parent).toContain('explore · 4');
    expect(parent).toContain('Users');
    ui.mockInput.pressArrow('left');
    expect(await ui.frame()).toContain('▸ 6 Explore');
  });

  test('restores a filtered list and its focus without re-reading it', async () => {
    let lists = 0;
    class CountingTransport extends MockTransport {
      override async sendLine(line: string): Promise<void> {
        if (line.startsWith('@B1:LIST:')) lists++;
        await super.sendLine(line);
      }
    }
    const ui = await boots({ transport: new CountingTransport() });
    await ui.frame();
    await ui.type('/radio');
    ui.mockInput.pressEnter();
    await ui.type(':explore');
    ui.mockInput.pressEnter();
    expect(await ui.frame()).toContain('explore · 4');
    ui.mockInput.pressEscape();
    const frame = await ui.frame();
    expect(frame).toContain('/radio');
    expect(frame.split('\n').find((line) => line.includes('▸'))).toContain('radio');
    expect(lists).toBe(1);
  });

  test('resizing preserves monitoring and keeps the selected section reachable', async () => {
    const ui = await boots({ startView: 'menu', width: 132, height: 32 });
    const wide = (await ui.frame()).split('\n');
    expect(wide[1]).toContain('███████╗');
    const menuNumbers = wide.flatMap((line) => Array.from(line.slice(0, 34).matchAll(/\b[1-8](?= [A-Z])/g), (match) => match[0]));
    expect(menuNumbers).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    ui.resize(44, 18);
    const frame = await ui.frame();
    expect(frame).toContain('Companion  ');
    expect(frame).toContain('BBS  V43-Repeater');
    expect(frame).toContain('<enter> Open');
    for (let i = 0; i < 7; i++) ui.mockInput.pressArrow('down');
    expect(await ui.frame()).toContain('▸ 8 Settings');
    ui.mockInput.pressArrow('right');
    expect(await ui.frame()).toContain('settings · 9');
    ui.mockInput.pressArrow('left');
    expect(await ui.frame()).toContain('▸ 8 Settings');
  });
});

function radioFixture(mode = 'ble-nus') {
  let onMessage: (message: CompanionChannelMessage) => void = () => undefined;
  const sent: { channel: number; text: string }[] = [];
  let refuse = false;
  const radio = new RadioSession({
    mode,
    status: 'connected',
    listChannels: async () => [{ id: 0, name: 'Public' }, { id: 3, name: '#sierra' }],
    onChannelMessage: (listener) => {
      onMessage = listener;
      return () => { onMessage = () => undefined; };
    },
    onDisconnect: () => () => undefined,
    async sendChannelText(channel, text) {
      if (refuse) throw new CompanionChannelError('unconfirmed');
      sent.push({ channel, text });
      return 1_800_000_000;
    },
  });
  return {
    radio, sent, refuse: () => { refuse = true; },
    receive: (channel: number, text: string, timestamp = 1_800_000_001) => onMessage({ channel, text, timestamp }),
  };
}

describe('Radio workspace', () => {
  test('shows new counts outside Radio, opens a single channel, and updates it live', async () => {
    const fixture = radioFixture();
    fixture.receive(0, 'EA3A: tráfico público');
    fixture.receive(3, 'EA3B: vista desde la cima');
    fixture.receive(3, 'EA3B: vista desde la cima');
    const ui = await boots({ startView: 'menu', width: 44, height: 18, locale: 'es', radio: fixture.radio });
    expect(await ui.frame()).toContain('F4 Radio · 2 nuevos');
    ui.mockInput.pressKey('F4');
    let frame = await ui.frame();
    expect(frame.split('\n').some((line) => line.includes('▸') && line.includes('Public'))).toBe(true);
    expect(frame).toContain('#sierra');
    ui.mockInput.pressArrow('down');
    ui.mockInput.pressEnter();
    frame = await ui.frame();
    expect(frame).toContain('vista desde la cima');
    expect(frame).not.toContain('tráfico público');
    expect(frame).toContain('F4 Radio · 1 nuevo');
    fixture.receive(3, 'EA3C: respuesta en directo', 1_800_000_002);
    expect(await ui.frame()).toContain('respuesta en directo');
    expect(fixture.radio.unread).toBe(1);
    ui.mockInput.pressEscape();
    expect((await ui.frame()).split('\n').some((line) => line.includes('▸') && line.includes('#sierra'))).toBe(true);
    ui.mockInput.pressEscape();
    expect(await ui.frame()).toContain('Actividad de tablones');
  });

  test('sends to the selected channel and labels what the Companion confirmed', async () => {
    const fixture = radioFixture();
    const ui = await boots({ startView: 'radio', radio: fixture.radio });
    ui.mockInput.pressArrow('down');
    ui.mockInput.pressEnter();
    await ui.type('n');
    expect(await ui.frame()).toContain('Message to #sierra');
    ui.renderer.keyInput.processPaste(new TextEncoder().encode('73 📡'));
    expect(await ui.frame()).toContain('7/127 bytes');
    ui.mockInput.pressEnter();
    const frame = await ui.frame();
    expect(fixture.sent).toEqual([{ channel: 3, text: '73 📡' }]);
    expect(frame).toContain('73 📡');
    expect(frame).toContain('accepted by Companion');
  });

  test('keeps an unconfirmed draft and prevents sending beyond the byte limit', async () => {
    const fixture = radioFixture();
    fixture.refuse();
    const ui = await boots({ startView: 'radio', radio: fixture.radio });
    ui.mockInput.pressEnter();
    await ui.type('n');
    ui.renderer.keyInput.processPaste(new TextEncoder().encode('a'.repeat(128)));
    ui.mockInput.pressEnter();
    expect(await ui.frame()).toContain('128/127 bytes');
    expect(fixture.radio.channel(0)?.draft).toBeUndefined();
    ui.mockInput.pressEscape();
    expect(await ui.frame()).not.toContain('128/127 bytes');
    await ui.type('n73 desde casa');
    ui.mockInput.pressEnter();
    expect(await ui.frame()).toContain('did not confirm the send');
    ui.mockInput.pressEscape();
    await ui.frame();
    await ui.type('n');
    expect(await ui.frame()).toContain('73 desde casa');
    expect(fixture.radio.channel(0)?.messages).toEqual([]);
  });

  test('explains why channels are unavailable on the secondary BLE connection', async () => {
    const fixture = radioFixture('ble-modem');
    const ui = await boots({ startView: 'radio', radio: fixture.radio });
    expect(await ui.frame()).toContain('Channel chat needs the main BLE connection');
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

describe('console shell', () => {
  test('shows both sources, workspace key hints and a compact wordmark', async () => {
    const t = await boots();
    const frame = await t.frame();
    expect(frame).toContain('╭─ BBS');
    expect(frame).toContain('╭─ Companion');
    expect(frame).toContain('V43-Repeater');
    expect(frame).toContain('<enter>');
    expect(frame).toContain('<p>');
    expect(frame).toContain('ZBBS');
    expect(frame).toContain('boards  ·');
  });

  test('both monitors stay mounted when navigating from a board to mail', async () => {
    const fixture = radioFixture();
    fixture.receive(3, 'EA3B: ridge beacon');
    const ui = await boots({ width: 132, height: 32, radio: fixture.radio });
    const check = (frame: string) => {
      const lines = frame.split('\n');
      const companion = lines.findIndex((line) => line.includes('╭─ Companion'));
      const bbs = lines.findIndex((line) => line.includes('╭─ BBS'));
      expect(companion).toBeGreaterThanOrEqual(0);
      expect(bbs).toBeGreaterThan(companion);
      expect(lines.slice(companion, bbs).join('\n')).toContain('ridge beacon');
      expect(lines.slice(bbs).join('\n')).not.toContain('ridge beacon');
      return [companion, bbs];
    };
    const positions = check(await ui.frame());
    ui.mockInput.pressEnter();
    expect(await ui.frame()).toContain('Welcome to ZephCore Repeater BBS!');
    expect(check(await ui.frame())).toEqual(positions);
    ui.mockInput.pressKey('TAB');
    await ui.type('3');
    expect(await ui.frame()).toContain('mail ·');
    expect(check(await ui.frame())).toEqual(positions);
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
    expect(await t.frame()).toContain('posted #3 to general');
    t.mockInput.pressEnter(); // closes the notice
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
    await t.frame();
    t.mockInput.pressEscape(); // closes the notice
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

describe('popups', () => {
  const rowOf = (frame: string, needle: string) => frame.split('\n').findIndex((l) => l.includes(needle));
  /** The terminal in these tests is 28 rows tall. */
  const expectCentred = (frame: string, needle: string) => {
    const row = rowOf(frame, needle);
    expect(row).toBeGreaterThan(8);
    expect(row).toBeLessThan(20);
    expect(frame.split('\n')[row]).toContain('║');
  };

  test('typing happens in a box in the middle of the screen', async () => {
    const t = await boots();
    await t.frame();
    await t.type('p');
    await t.type('hola mundo');
    const frame = await t.frame();
    expectCentred(frame, 'hola mundo');
    expect(frame).toContain('Your message');
    expect(frame).toContain('enter accept · esc cancel');
    t.mockInput.pressEscape();
    expect(await t.frame()).not.toContain('Your message');
  });

  test('a long message wraps inside the box', async () => {
    const t = await boots();
    await t.frame();
    await t.type('p');
    await t.type(`${'a'.repeat(60)}THE-END`);
    const frame = await t.frame();
    expectCentred(frame, 'THE-END');
  });

  test('a short window preserves the input and both footer actions', async () => {
    const ui = await boots({ width: 44, height: 12, startView: 'mail', locale: 'es' });
    await ui.type('n');
    const frame = await ui.frame();
    expect(frame).toContain('Para (usuario)');
    expect(frame).toContain('intro aceptar · esc cancelar');
  });

  test('the result is shown in the middle and enter only closes it', async () => {
    const t = await boots();
    await t.frame();
    await t.type('p');
    await t.type('hello');
    t.mockInput.pressEnter();
    const done = await t.frame();
    expectCentred(done, 'posted #3 to general');
    expect(done).toContain('✓');
    t.mockInput.pressEnter();
    const closed = await t.frame();
    expect(closed).not.toContain('press a key to close');
    expect(closed).toContain('general');
  });

  test('errors are shown in the middle until a key is pressed', async () => {
    const t = await boots();
    await t.frame();
    await t.type(':nope');
    t.mockInput.pressEnter();
    expectCentred(await t.frame(), 'unknown view: nope');
    t.mockInput.pressEscape();
    expect(await t.frame()).not.toContain('press a key to close');
  });
});

describe('loading over a slow radio', () => {
  const slow = () => new MockTransport({ latencyMs: 250 });
  const answer = () => Bun.sleep(900);

  test('switching view shows a spinner instead of the previous rows', async () => {
    const t = await boots({ transport: slow() });
    await t.type(':mail');
    t.mockInput.pressEnter();
    const waiting = await t.frame();
    expect(waiting).toContain('Waiting for radio · mail…');
    expect(waiting).not.toContain('general');
    await answer();
    expect(await t.frame()).toContain('73! Companion');
  });

  test('opening a board shows a spinner until the posts arrive', async () => {
    const t = await boots({ transport: slow() });
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('reading…');
    await answer();
    expect(await t.frame()).toContain('Welcome to ZephCore Repeater BBS!');
  });

  test('esc stops waiting and the late answer is ignored', async () => {
    const t = await boots({ transport: slow() });
    t.mockInput.pressEnter();
    await t.frame();
    t.mockInput.pressEscape();
    await answer();
    const frame = await t.frame();
    expect(frame).toContain('general');
    expect(frame).not.toContain('Welcome to ZephCore');
  });

  test('going back to a view left while loading reads it again', async () => {
    const t = await boots({ transport: slow(), startView: 'menu' });
    await t.type('1');
    await t.frame();
    await t.type(':mail');
    t.mockInput.pressEnter();
    await answer();
    await answer();
    t.mockInput.pressEscape();
    await t.frame();
    await answer();
    const frame = await t.frame();
    expect(frame).toContain('general');
    expect(frame).not.toContain('Waiting for radio');
  });

  test('a filter without matches says so', async () => {
    const t = await boots();
    await t.type('/zzzz');
    expect(await t.frame()).toContain('Nothing matches the filter.');
  });
});

describe('boards that span several pages', () => {
  /** A BBS that sends one post per reply, with `extra` posts on top of the two it starts with. */
  async function openLongBoard(extra: number) {
    const transport = new MockTransport({ postsPerPage: 1 });
    const writer = new BbsClient(transport);
    await writer.connect();
    for (let i = 1; i <= extra; i++) await writer.postBoard(1, `extra post ${i}`);
    await writer.disconnect();
    const t = await boots({ transport });
    t.mockInput.pressEnter();
    await t.frame();
    return t;
  }

  const bottom = async (t: Awaited<ReturnType<typeof boots>>) => {
    t.mockInput.pressKey('END');
    return t.frame();
  };

  test('shows the posts from every page', async () => {
    const t = await openLongBoard(2);
    const frame = await bottom(t);
    expect(frame).toContain('extra post 1');
    expect(frame).toContain('extra post 2');
  });

  test('a long board offers the rest with m', async () => {
    const t = await openLongBoard(5);
    const first = await bottom(t);
    expect(first).toContain('extra post 3');
    expect(first).not.toContain('extra post 4');
    expect(first).toContain('load more');
    await t.type('m');
    await t.frame();
    const all = await bottom(t);
    expect(all).toContain('extra post 5');
    expect(all).not.toContain('load more');
  });
});

describe('writing mail', () => {
  test('suggests users and enter takes the one chosen with the arrows', async () => {
    const t = await boots({ startView: 'mail' });
    await t.frame();
    await t.type('n');
    const open = await t.frame();
    expect(open).toContain('SysOp');
    expect(open).toContain('tab complete');
    await t.type('ea3');
    expect(await t.frame()).toContain('EA3ZEP');
    t.mockInput.pressArrow('down');
    expect(await t.frame()).toContain('▸ EA3ZEP');
    t.mockInput.pressEnter();
    await t.frame();
    await t.type('hi');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('sent to EA3ZEP');
  });
});

describe('what is typed is what is sent', () => {
  /** Refuses to send while `down`, and keeps every line. */
  class Recorder extends MockTransport {
    down = false;
    readonly lines: string[] = [];
    override async sendLine(line: string): Promise<void> {
      this.lines.push(line);
      if (this.down) throw new Error('radio down');
      await super.sendLine(line);
    }
  }
  const sent = (transport: Recorder, command: string) => transport.lines.filter((line) => line.startsWith(`@B1:${command}:`));

  test('mail goes to the typed name, not to a longer one that matches', async () => {
    const transport = new Recorder();
    const t = await boots({ startView: 'mail', transport });
    await t.frame();
    await t.type('n');
    await t.frame();
    await t.type('EA3');
    t.mockInput.pressEnter();
    await t.type('private');
    t.mockInput.pressEnter();
    await t.frame();
    expect(sent(transport, 'MAIL_SEND')[0]).toEndWith(':EA3:private');
  });

  test('a post that could not be sent is offered again, until it goes out', async () => {
    const transport = new Recorder();
    const t = await boots({ transport });
    await t.frame();
    transport.down = true;
    await t.type('plong text');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('radio down');
    t.mockInput.pressEscape();
    await t.frame();
    transport.down = false;
    await t.type('p');
    expect(await t.frame()).toContain('long text');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('posted #3');
    t.mockInput.pressEscape();
    await t.frame();
    await t.type('p');
    expect(await t.frame()).not.toContain('long text');
  });

  test('posts and mail count bytes and refuse to go over the limit', async () => {
    const transport = new Recorder();
    const t = await boots({ transport });
    await t.frame();
    await t.type('p');
    const max = postTextMax(1);
    t.renderer.keyInput.processPaste(new TextEncoder().encode('ñ'.repeat(max)));
    expect(await t.frame()).toContain(`${2 * max}/${max} bytes`);
    t.mockInput.pressEnter();
    await t.frame();
    expect(sent(transport, 'POST')).toEqual([]);
    t.mockInput.pressEscape();
    await t.frame();
    await t.type(':mail');
    t.mockInput.pressEnter();
    await t.frame();
    await t.type('n');
    expect(await t.frame()).not.toContain(' bytes');
    await t.type('SysOp');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain(`0/${mailTextMax('SysOp')} bytes`);
  });

  test('every prompt takes pasted text, without its final line break', async () => {
    const t = await boots();
    await t.frame();
    await t.type(':');
    t.renderer.keyInput.processPaste(new TextEncoder().encode('mail\r\n'));
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('mail · 2');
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

describe('spanish interface', () => {
  test('translates the header, menu and hints', async () => {
    const t = await boots({ startView: 'menu', locale: 'es' });
    const frame = await t.frame();
    for (const text of ['╭─ BBS', 'conectado', 'Correo', '8 Ajustes', '1 Tablones', '2 tablones', '<enter> Abrir']) {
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
    expect(frame).toContain('correo · 2');
    expect(frame).toContain('<n> nuevo');
    expect(frame).toContain('correo  ·');
  });

  test('English names keep working in Spanish', async () => {
    const t = await boots({ locale: 'es' });
    await t.frame();
    await t.type(':mail');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('correo ·');
  });

  test('prompts, confirmations and statuses are translated', async () => {
    const t = await boots({ locale: 'es' });
    await t.frame();
    await t.type('p');
    expect(await t.frame()).toContain('Tu mensaje');
    await t.type('hola');
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('publicado #3 en general');

    await t.type(':correo');
    t.mockInput.pressEnter();
    await t.frame();
    await t.type('d');
    expect(await t.frame()).toContain('¿Borrar este correo? (s/N)');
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
    // As long as a post can be.
    await t.type(Array.from({ length: 13 }, (_, i) => `palabra${i}`).join(' '));
    t.mockInput.pressEnter();
    expect(await t.frame()).toContain('posted #3');
    t.mockInput.pressEnter(); // closes the notice
    t.mockInput.pressEnter();
    const frame = await t.frame();
    expect(frame).not.toContain('Your message');
    const lines = frame.split('\n');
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
    expect(frame).toContain('settings · 9');
    expect(frame).toContain('Language');
    expect(frame).toContain('Automatic (English)');
    expect(frame).toContain('Español');
    expect(frame).toContain('English');
  });

  test('choosing a language switches the whole UI immediately and saves it', async () => {
    const t = await boots({ startView: 'settings' });
    await t.frame();
    t.mockInput.pressArrow('down');
    t.mockInput.pressEnter();
    const frame = await t.frame();
    expect(frame).toContain('ajustes · 9');
    expect(frame).toContain('Idioma');
    expect(frame).toContain('╭─ BBS');
    expect(frame).toContain('idioma cambiado a Español');
    expect(JSON.parse(readFileSync(t.configPath, 'utf8'))).toEqual({ language: 'es' });
  });

  test('keeps the active setting readable in a narrow terminal and scrolls to the CRT control', async () => {
    const ui = await boots({ startView: 'settings', locale: 'es', width: 44, height: 18 });
    let frame = await ui.frame();
    expect(frame).toContain('Idioma');
    expect(frame).toContain('Tema');
    expect(frame.split('\n').find((line) => line.includes('▸ ●'))).toContain('En uso');
    expect(frame).toContain('<enter> Cambiar');
    ui.mockInput.pressKey('END');
    frame = await ui.frame();
    expect(frame).toContain('Pantalla');
    expect(frame.split('\n').find((line) => line.includes('▸'))).toContain('Efecto CRT');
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
    expect(frame).toContain('settings ·');
    expect(frame).toContain('language set to English');
    expect(frame.split('\n').find((l) => l.includes('●'))).toContain('Automatic (English)');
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
    expect(menu).toContain('8 Ajustes');
    expect(menu).toContain('Tablones');
    expect(menu).toContain('Ajustes');
  });

  test('does not write any file until a choice is made', async () => {
    const t = await boots({ startView: 'settings' });
    await t.frame();
    expect(existsSync(t.configPath)).toBe(false);
  });
});

test('the BBS picker is visible and reachable from the workspace', async () => {
  let changes = 0;
  const ui = await boots({ changeBbs: () => changes++, locale: 'es' });
  expect(await ui.frame()).toContain('Cambiar BBS');
  await ui.type(':bbs');
  ui.mockInput.pressEnter();
  await ui.frame();
  expect(changes).toBe(1);
});


test('rooms start without a BBS or a greeting and appear as the NUS list arrives', async () => {
  class RoomsLink extends GattBbsTransport {
    lines: string[] = [];
    async connect() { await this.startNusSession(async () => {}); }
    async disconnect() { this.clearLink(); }
    async sendLine(line: string) { this.lines.push(line); }
    hearRoom() {
      const frame = new Uint8Array(148);
      frame[0] = 3;
      frame.fill(7, 1, 33);
      frame[33] = 3;
      frame.set(new TextEncoder().encode('Club Test'), 100);
      this.handleNusPacket(frame);
    }
  }
  const link = new RoomsLink();
  link.setTargetContact('');
  const ui = await boots({ startView: 'rooms', transport: link });
  link.hearRoom();
  expect(await ui.frame()).toContain('Club Test');
  expect(link.getTargetContact()).toBe('');
  expect(link.lines).toEqual([]);
});
