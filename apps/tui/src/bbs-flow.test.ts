import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createTestRenderer } from '@opentui/core/testing';
import { CMD_GET_DEVICE_TIME, CMD_SEND_SELF_ADVERT, CMD_SEND_TXT_MSG, PACKET_DEVICE_TIME, GattBbsTransport, MODEM_CMD_SEND_DM, MODEM_EVT_CONTACTS, PACKET_CONTACT, PACKET_CONTACT_END, PACKET_CONTACT_MSG_V2 } from 'bbs-core';
import { type SelectOptions, selectBbs } from './bbs-flow.ts';
import { FullScreen } from './full-screen.ts';
import { setLocale } from './i18n.ts';

/**
 * A Companion without radio: contacts are injected, and like the real firmware a BBS in
 * `answering` only replies once it has heard our advert.
 */
class FakeCompanion extends GattBbsTransport {
  deviceName = 'Fake Companion';
  readonly answering = new Set<number>();
  /** The flood flag of every advert sent. */
  readonly adverts: boolean[] = [];
  readonly timestamps: number[] = [];
  /** Set, the Companion says it sent each message and how long its delivery may take. */
  estimate?: number;

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {
    this.clearLink();
  }

  start(): Promise<void> {
    return this.startNusSession(async (bytes) => this.receiveCommand(bytes));
  }

  private acknowledge(command: number, estimate: number): void {
    if (command === CMD_GET_DEVICE_TIME) queueMicrotask(() => this.handleNusPacket(Uint8Array.of(PACKET_DEVICE_TIME, 0, 0, 0, 0)));
    if (command !== CMD_SEND_TXT_MSG) return;
    const sent = new Uint8Array(10);
    sent[0] = 0x06;
    new DataView(sent.buffer).setUint32(6, estimate, true);
    queueMicrotask(() => this.handleNusPacket(sent));
  }

  hear(key: number, name: string, hops = 0xff): void {
    const frame = new Uint8Array(148);
    frame[0] = PACKET_CONTACT;
    frame.fill(key, 1, 33);
    frame[33] = 1;
    frame[35] = hops;
    frame.set(new TextEncoder().encode(name), 100);
    this.handleNusPacket(frame);
  }

  finishSync(): void {
    this.handleNusPacket(new Uint8Array([PACKET_CONTACT_END]));
  }

  private receiveCommand(bytes: Uint8Array): void {
    if (bytes[0] === CMD_SEND_SELF_ADVERT) this.adverts.push(bytes[1] === 1);
    if (this.estimate !== undefined) this.acknowledge(bytes[0]!, this.estimate);
    if (bytes[0] !== CMD_SEND_TXT_MSG) return;
    this.timestamps.push(new DataView(bytes.buffer, bytes.byteOffset).getUint32(3, true));
    const key = bytes[7]!;
    if (this.adverts.length === 0 || !this.answering.has(key)) return;
    const seq = new TextDecoder().decode(bytes.subarray(13)).split(':')[2];
    const reply = new TextEncoder().encode(`@B1:OK:${seq}:1/1:v=1`);
    const frame = new Uint8Array(13 + reply.length);
    frame[0] = PACKET_CONTACT_MSG_V2;
    frame.fill(key, 1, 7);
    frame.set(reply, 13);
    setTimeout(() => this.handleNusPacket(frame), 10);
  }
}

/** A Companion reached through its BBS modem, still sending its contact list. */
class FakeModem extends GattBbsTransport {
  readonly commands: number[] = [];

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {
    this.clearLink();
  }

  start(): Promise<void> {
    return this.startModemSession(async (bytes) => void this.commands.push(bytes[0]!));
  }

  hear(name: string): void {
    const bytes = new TextEncoder().encode(name);
    this.handleModemPacket(Uint8Array.of(MODEM_EVT_CONTACTS, 0, 1, 1, 1, 1, 1, 1, 1, 1, bytes.length, ...bytes));
  }

  finishSync(): void {
    this.handleModemPacket(Uint8Array.of(MODEM_EVT_CONTACTS, 1, 0));
  }
}

let cleanup: () => void = () => undefined;
beforeEach(() => setLocale('en'));
afterEach(() => cleanup());

async function open(options: SelectOptions = {}) {
  const { renderer, mockInput, renderOnce, captureCharFrame } = await createTestRenderer({ width: 100, height: 30 });
  const screen = new FullScreen(renderer);
  cleanup = () => {
    screen.close();
    renderer.destroy();
  };
  const companion = new FakeCompanion();
  await companion.start();
  const chosen = selectBbs(screen, companion, { dialTimeoutMs: 80, advertSettleMs: 0, connectedPauseMs: 10, ...options });
  const frame = async (): Promise<string> => {
    await Bun.sleep(220); // longer than the dial timeout plus one animation frame
    await renderOnce();
    return captureCharFrame();
  };
  return { companion, chosen, frame, mockInput };
}

const highlighted = (frame: string): string => frame.split('\n').find((line) => line.includes('▸')) ?? '';

describe('choosing a BBS', () => {
  test('the list fills as contacts arrive and shows only those named zbbs', async () => {
    const ui = await open();
    expect(await ui.frame()).toContain('Looking for BBSes');

    ui.companion.hear(1, 'ZBBS Hill', 2);
    ui.companion.hear(2, 'ghost BBS (MT)', 0);
    ui.companion.hear(3, 'Someone else', 0);
    const loading = await ui.frame();
    expect(loading).toContain('ZBBS Hill');
    expect(loading).not.toContain('ghost');
    expect(loading).not.toContain('Someone else');

    ui.companion.finishSync();
    expect(await ui.frame()).toContain('BBS found: 1');
  });

  test('until the user moves, the highlight sits on the closest BBS', async () => {
    const ui = await open();
    ui.companion.hear(1, 'ZBBS Far', 3);
    expect(highlighted(await ui.frame())).toContain('ZBBS Far');

    ui.companion.hear(2, 'ZBBS Near', 0);
    expect(highlighted(await ui.frame())).toContain('ZBBS Near');
  });

  test('once moved, the highlight stays on its BBS when a closer one appears above it', async () => {
    const ui = await open();
    ui.companion.hear(1, 'ZBBS Mid', 1);
    ui.companion.hear(2, 'ZBBS Far', 3);
    await ui.frame();
    ui.mockInput.pressArrow('down');

    ui.companion.hear(3, 'ZBBS Near', 0);
    expect(highlighted(await ui.frame())).toContain('ZBBS Far');
  });

  test('enter dials the highlighted BBS and resolves once it answers', async () => {
    const ui = await open({ dialTimeoutMs: 2000, connectedPauseMs: 300 });
    ui.companion.hear(1, 'ZBBS Near', 0);
    ui.companion.hear(2, 'ZBBS Far', 3);
    ui.companion.finishSync();
    ui.companion.answering.add(2);
    await ui.frame();

    ui.mockInput.pressArrow('down');
    ui.mockInput.pressEnter();
    expect(await ui.frame()).toContain('CONNECT 9600/LORA');
    expect((await ui.chosen)?.name).toBe('ZBBS Far');
    expect(ui.companion.getTargetContact()).toBe('020202020202');
  });

  test.each([
    [0, false],
    [2, true],
  ])('announces itself before calling a BBS %p hops away (flood: %p)', async (hops, flood) => {
    const ui = await open({ wanted: 'hill', dialTimeoutMs: 2000 });
    ui.companion.answering.add(1);
    ui.companion.hear(1, 'ZBBS Hill', hops);
    await ui.chosen;
    expect(ui.companion.adverts).toEqual([flood]);
  });

  test('messages sent within the same second still carry increasing timestamps', async () => {
    const ui = await open({ wanted: 'hill', dialTimeoutMs: 2000 });
    ui.companion.answering.add(1);
    ui.companion.hear(1, 'ZBBS Hill', 0);
    await ui.chosen;
    await ui.companion.sendLine('@B1:NODE:2');
    await ui.companion.sendLine('@B1:NODE:3');
    const [hello, first, second] = ui.companion.timestamps;
    expect(first).toBeGreaterThan(hello!);
    expect(second).toBeGreaterThan(first!);
  });

  test('a silent BBS shows NO CARRIER and esc goes back to the list', async () => {
    const ui = await open();
    ui.companion.hear(1, 'ZBBS Mute', 0);
    await ui.frame();

    ui.mockInput.pressEnter();
    expect(await ui.frame()).toContain('NO CARRIER');
    ui.mockInput.pressKey('ESCAPE');
    expect(highlighted(await ui.frame())).toContain('ZBBS Mute');

    ui.mockInput.pressKey('q');
    expect(await ui.chosen).toBeNull();
  });

  test('a silent BBS is given up when the countdown ends, however long delivery is estimated to take', async () => {
    const ui = await open();
    ui.companion.estimate = 20000;
    ui.companion.hear(1, 'ZBBS Mute', 0);
    await ui.frame();

    ui.mockInput.pressEnter();
    expect(await ui.frame()).toContain('NO CARRIER');
    expect(ui.companion.timestamps).toHaveLength(1);
  });

  test('esc cancels a call in progress', async () => {
    const ui = await open({ dialTimeoutMs: 5000 });
    ui.companion.hear(1, 'ZBBS Slow', 0);
    await ui.frame();

    ui.mockInput.pressEnter();
    expect(await ui.frame()).toContain('CALLING');
    ui.mockInput.pressKey('ESCAPE');
    expect(await ui.frame()).toContain('enter connect');
  });

  test('over the BBS modem, the call waits for the whole contact list', async () => {
    const { renderer } = await createTestRenderer({ width: 100, height: 30 });
    const screen = new FullScreen(renderer);
    cleanup = () => {
      screen.close();
      renderer.destroy();
    };
    const modem = new FakeModem();
    await modem.start();
    modem.hear('ZBBS Hill');
    void selectBbs(screen, modem, { wanted: 'hill', advertSettleMs: 0, dialTimeoutMs: 5000 });
    await Bun.sleep(300);
    expect(modem.commands).not.toContain(MODEM_CMD_SEND_DM);

    modem.finishSync();
    await Bun.sleep(400);
    expect(modem.commands).toContain(MODEM_CMD_SEND_DM);
  });

  test('a BBS named on the command line is dialled without the list', async () => {
    const ui = await open({ wanted: 'hill', dialTimeoutMs: 2000 });
    ui.companion.answering.add(1);
    ui.companion.hear(1, 'ZBBS Hill', 1);
    expect((await ui.chosen)?.name).toBe('ZBBS Hill');
  });
});
