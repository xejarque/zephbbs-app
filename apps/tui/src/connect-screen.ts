import type { KeyEvent } from '@opentui/core';
import type { GattBleMode } from 'bbs-core';
import { type FullScreen, type Line, type ScreenView, center, centerBlock, focusLine, logoLines, spinner } from './full-screen.ts';
import { t } from './i18n.ts';
import { theme } from './theme.ts';
import { wrap } from './text.ts';

export type ConnectStage = 'scan' | 'connect';
const CONNECT_STAGES: readonly ConnectStage[] = ['scan', 'connect'];

export interface ConnectDevice {
  id: string;
  name: string;
  rssi: number;
}

/** What the BLE session reports while it links the Companion. */
export interface ConnectUi {
  stage(stage: ConnectStage, detail?: string): void;
  chooseDevice(devices: ConnectDevice[]): Promise<ConnectDevice>;
  chooseLink(): Promise<GattBleMode>;
}

type StepState = 'pending' | 'active' | 'done' | 'failed';

export interface Menu {
  title: string;
  options: string[];
}

export interface ConnectModel {
  steps: { label: string; detail: string; state: StepState }[];
  menu: Menu | null;
  choice: number;
  error: string | null;
}

const BAR_WIDTH = 32;

/** The first one is preselected: it leaves the main connection to the phone. */
const LINKS: readonly { mode: GattBleMode; label: () => string }[] = [
  { mode: 'ble-modem', label: () => t('Second connection · leaves the main one for your phone') },
  { mode: 'ble-nus', label: () => t('Main connection · the one your phone uses') },
];

const STEP_LABELS: Record<ConnectStage, () => string> = {
  scan: () => t('Scanning for BLE Companions'),
  connect: () => t('Connecting to the Companion'),
};

function glyph(state: StepState, frame: number): Line[number] {
  if (state === 'done') return ['✓', theme.fg];
  if (state === 'failed') return ['✗', theme.red];
  if (state === 'active') return [spinner(frame), theme.amber];
  return ['·', theme.faint];
}

/** Progress bar: finished steps fill it, and the active step sweeps a bright block along the rest. */
export function progressBar(model: ConnectModel, frame: number): Line {
  const done = model.steps.filter((s) => s.state === 'done').length;
  const filled = Math.round((done / model.steps.length) * BAR_WIDTH);
  const sweeping = model.steps.some((s) => s.state === 'active') && filled < BAR_WIDTH;
  const head = sweeping ? filled + (frame % (BAR_WIDTH - filled)) : -1;
  const cells: Line = [];
  for (let i = 0; i < BAR_WIDTH; i++) {
    if (i < filled) cells.push(['█', theme.fg]);
    else if (i === head) cells.push(['█', theme.amber]);
    else cells.push(['░', theme.faint]);
  }
  return [['[', theme.dim], ...cells, [']', theme.dim]];
}

function checklist(model: ConnectModel, frame: number): Line[] {
  const labelWidth = Math.max(...model.steps.map((s) => s.label.length));
  return model.steps.map((step): Line => {
    const color = step.state === 'pending' ? theme.dim : step.state === 'failed' ? theme.red : theme.fg;
    return [glyph(step.state, frame), ['  ', theme.bg], [step.label.padEnd(labelWidth), color], ['  ', theme.bg], [step.detail, theme.dim]];
  });
}

function optionList(options: string[], choice: number, width: number, room: number): Line[] {
  const first = Math.max(0, choice - room + 1);
  return options.slice(first, first + room)
    .map((option, i) => focusLine([[option, theme.value]], first + i === choice, width));
}

/** Logo, step checklist and progress bar, followed by the error or a menu. */
export function connectLines(model: ConnectModel, frame: number, width: number, height = 28): Line[] {
  const compact = height < 24;
  const lines: Line[] = [
    ...(compact ? [center([['ZBBS', theme.amber]], width)] : logoLines(width)),
    [],
    ...(compact ? [] : [center([[t('Z E P H C O R E   B B S   T E R M I N A L'), theme.value]], width), []]),
    ...centerBlock(checklist(model, frame), width),
    [],
    center(progressBar(model, frame), width),
    [],
  ];
  if (model.error) {
    const error = wrap(model.error, width).slice(0, Math.max(1, height - lines.length - 1));
    lines.push(...error.map((text) => center([[text, theme.red]], width)), center([[t('Press any key to exit'), theme.value]], width));
  } else if (model.menu) {
    lines.push(center([[model.menu.title, theme.amber]], width));
    lines.push(...centerBlock(optionList(model.menu.options, model.choice, Math.min(68, width), Math.max(1, height - lines.length)), width));
  }
  return lines;
}

/** Banner shown while the BLE link to the Companion comes up. */
export class ConnectView implements ConnectUi, ScreenView {
  private keyHandler: ((key: KeyEvent) => void) | null = null;
  private readonly model: ConnectModel = {
    steps: CONNECT_STAGES.map((s) => ({ label: STEP_LABELS[s](), detail: '', state: 'pending' })),
    menu: null,
    choice: 0,
    error: null,
  };

  constructor(private readonly screen: FullScreen) {
    screen.show(this);
  }

  lines(frame: number, width: number, height: number): Line[] {
    return connectLines(this.model, frame, width, height);
  }

  onKey(key: KeyEvent): void {
    this.keyHandler?.(key);
  }

  stage(stage: ConnectStage, detail = ''): void {
    const index = CONNECT_STAGES.indexOf(stage);
    this.model.steps.forEach((step, i) => {
      if (i < index) step.state = 'done';
      else if (i === index) Object.assign(step, { state: 'active', detail });
    });
  }

  async chooseDevice(devices: ConnectDevice[]): Promise<ConnectDevice> {
    const options = devices.map((d) => `${d.name}  (${d.rssi} dBm)`);
    return devices[await this.choose({ title: t('Select a Companion (↑/↓, enter)'), options })]!;
  }

  async chooseLink(): Promise<GattBleMode> {
    const options = LINKS.map((link) => link.label());
    return LINKS[await this.choose({ title: t('Which connection? (↑/↓, enter)'), options })]!.mode;
  }

  /** Shows the menu and resolves with the index of the chosen option. */
  private choose(menu: Menu): Promise<number> {
    this.model.menu = menu;
    this.model.choice = 0;
    return new Promise((resolve) => {
      this.keyHandler = (key) => {
        if (key.name === 'up' || key.name === 'k') this.model.choice = Math.max(0, this.model.choice - 1);
        else if (key.name === 'down' || key.name === 'j') this.model.choice = Math.min(menu.options.length - 1, this.model.choice + 1);
        else if (key.name === 'return') {
          this.model.menu = null;
          this.keyHandler = null;
          resolve(this.model.choice);
        }
      };
    });
  }

  /** Marks the running step as failed, shows the error and waits for a key. */
  fail(message: string): Promise<void> {
    const active = this.model.steps.find((s) => s.state === 'active');
    if (active) active.state = 'failed';
    this.model.error = message;
    this.model.menu = null;
    this.screen.show(this);
    return new Promise((resolve) => {
      this.keyHandler = () => resolve();
    });
  }
}
