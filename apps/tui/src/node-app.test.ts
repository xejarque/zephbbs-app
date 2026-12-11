import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestRenderer } from '@opentui/core/testing';
import { BbsClient, MockRepeaterLink, MockTransport, mockContacts } from 'bbs-core';
import { App } from './app.ts';
import { type NodeOptions, NodeService, useMesh } from './node-service.ts';
import { meshTree } from './node-views.ts';
import { initSettings } from './settings.ts';

const mesh = () => ({ link: new MockRepeaterLink(), contacts: mockContacts, bbsName: () => 'V43-Repeater BBS' });

async function boot({ width = 100, height = 32 } = {}, options: NodeOptions = {}) {
  initSettings({ path: join(mkdtempSync(join(tmpdir(), 'zephbbs-node-test-')), 'config.json'), env: {}, system: () => 'en' });
  const service = useMesh(mesh(), options)!;
  const { renderer, mockInput, renderOnce, captureCharFrame } = await createTestRenderer({ width, height });
  const client = new BbsClient(new MockTransport());
  await client.connect();
  const app = new App(renderer, client, () => {}, { startView: 'menu' });
  await app.start();
  const frame = async () => {
    await new Promise((r) => setTimeout(r, 60));
    await renderOnce();
    return captureCharFrame();
  };
  /** Presses each key in turn, letting the screen settle in between. */
  const press = async (...keys: ('enter' | 'escape' | 'down' | (string & {}))[]) => {
    for (const key of keys) {
      if (key === 'enter') mockInput.pressEnter();
      else if (key === 'escape') mockInput.pressEscape();
      else if (key === 'down') mockInput.pressArrow('down');
      else await mockInput.typeText(key);
      await frame();
    }
    return frame();
  };
  return { app, renderer, service, press, frame };
}

let current: Awaited<ReturnType<typeof boot>> | null = null;
afterEach(() => {
  current?.app.stop();
  current?.renderer.destroy();
  current = null;
  useMesh(null);
});

async function boots(...args: Parameters<typeof boot>) {
  current = await boot(...args);
  return current;
}

/** Opens "node" and picks the first repeater of the list. */
const chooseRepeater = (ui: Awaited<ReturnType<typeof boot>>) => ui.press('9', 'enter');

describe('choosing a repeater', () => {
  test('lists repeaters, the likely one first, and picks none by itself', async () => {
    const ui = await boots();
    const frame = await ui.press('9');
    expect(frame).toContain('looks like the one of this BBS');
    expect(frame).toContain('Collserola-RPT');
    expect(ui.service.repeater).toBeNull();
    expect(frame.indexOf('V43-Repeater  ')).toBeLessThan(frame.indexOf('Collserola-RPT'));
  });

  test('enter chooses it and shows its numbers', async () => {
    const ui = await boots();
    const frame = await chooseRepeater(ui);
    expect(ui.service.repeater?.name).toBe('V43-Repeater');
    for (const label of ['Firmware', 'Battery', 'Noise floor', 'Packets received', 'Neighbours']) expect(frame).toContain(label);
  });

  test('c goes back to the list', async () => {
    const ui = await boots();
    await chooseRepeater(ui);
    expect(await ui.press('c')).toContain('looks like the one of this BBS');
    expect(ui.service.repeater).toBeNull();
  });
});

describe('home panels', () => {
  test('a wide terminal shows the menu and, beside it, how to get the node data', async () => {
    const ui = await boots({ width: 150, height: 45 });
    const frame = await ui.frame();
    expect(frame).toContain('Message boards: read and post');
    expect(frame).toContain('choose your repeater');
  });

  test('once a repeater is chosen the panels show its battery and neighbours', async () => {
    const ui = await boots({ width: 150, height: 45 });
    await chooseRepeater(ui);
    const frame = await ui.press('escape');
    for (const text of ['╭─ node', '╭─ radio', 'neighbours · 5', 'Collserola-RPT', 'Message boards: read and post']) {
      expect(frame).toContain(text);
    }
  });

  test('a narrow terminal keeps the menu alone', async () => {
    const ui = await boots();
    const frame = await ui.frame();
    expect(frame).toContain('Message boards: read and post');
    expect(frame).not.toContain('╭─ node');
  });
});

describe('mesh sections', () => {
  test('neighbours are listed and enter traces one', async () => {
    const ui = await boots();
    await chooseRepeater(ui);
    expect(await ui.press('escape', 'v')).toContain('EA3ZEP-movil');
    const trace = await ui.press('enter');
    expect(trace).toContain('trace / Collserola-RPT');
    expect(trace).toContain('Round trip');
  });

  test('trace works without choosing a repeater', async () => {
    const ui = await boots();
    expect(await ui.press('t', 'enter')).toContain('Round trip');
  });

  test('neighbours without a repeater says what to do', async () => {
    const ui = await boots();
    expect(await ui.press('v')).toContain('Choose your repeater first');
  });

  test('the map hangs each node from the repeater that leads to it', () => {
    const lines = meshTree(mockContacts());
    const parent = lines.findIndex((l) => l.includes('Collserola-RPT'));
    expect(lines[parent]).toContain('◆');
    expect(lines[parent + 1]).toContain('EA3ZEP-movil');
    expect(lines.filter((l) => l.includes('Collserola-RPT'))).toHaveLength(1);
  });

  test('graphs draw the readings taken', async () => {
    const ui = await boots();
    await chooseRepeater(ui);
    const frame = await ui.press('escape', 'h', 'r', 'r');
    expect(frame).toContain('Battery');
    expect(frame).toMatch(/[▁▂▃▄▅▆▇█]{3}/);
  });

  test('readings are kept between runs', async () => {
    const historyPath = join(mkdtempSync(join(tmpdir(), 'zephbbs-history-')), 'history.json');
    const first = new NodeService(mesh(), { historyPath });
    first.choose(first.repeaters()[0]!);
    await first.readStats();
    const second = new NodeService(mesh(), { historyPath });
    second.choose(second.repeaters()[0]!);
    expect(second.history()).toHaveLength(1);
  });
});

describe('administration', () => {
  test('asks for the password without showing it, then lets you edit a setting', async () => {
    const ui = await boots();
    await chooseRepeater(ui);
    expect(await ui.press('escape', 'a')).toContain('Log in as admin');
    const typing = await ui.press('enter', 'admin');
    expect(typing).toContain('•••••');
    expect(await ui.press('enter')).toContain('logged in as admin');
    expect(await ui.press('escape')).toContain('Transmit power');
    expect(await ui.press('v', 'escape')).toContain('869.618,62.5,8,8');
    await ui.press('down', 'down', 'enter');
    // The prompt starts with the current value (22).
    await ui.press('\b', '\b', '17', 'enter');
    expect(ui.service.settings.get('tx')).toBe('17');
  });

  test('a wrong password is reported', async () => {
    const ui = await boots();
    await chooseRepeater(ui);
    const frame = await ui.press('escape', 'a', 'enter', 'nope', 'enter');
    expect(frame).toContain('wrong password');
    expect(ui.service.isAdmin).toBe(false);
  });

  test('the terminal explains each command and runs it', async () => {
    const ui = await boots();
    await chooseRepeater(ui);
    // The first escape after logging in closes the confirmation, the second goes home.
    await ui.press('escape', 'a', 'enter', 'admin', 'enter', 'escape', 'escape');
    expect(await ui.press('x')).toContain('Firmware version and build date');
    await ui.press('enter', 'enter');
    expect(ui.service.console).toEqual([{ command: 'ver', reply: 'v1.19.0-ztc (mock)' }]);
  });
});
