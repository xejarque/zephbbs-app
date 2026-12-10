import type { KeyEvent } from '@opentui/core';
import { type FullScreen, type Line, type ScreenView, center, centerBlock, logoLines, spinner } from './full-screen.ts';
import { t } from './i18n.ts';
import { theme } from './theme.ts';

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
}

type StepState = 'pending' | 'active' | 'done' | 'failed';

export interface ConnectModel {
  steps: { label: string; detail: string; state: StepState }[];
  choices: ConnectDevice[] | null;
  choice: number;
  error: string | null;
}

const BAR_WIDTH = 32;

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
    const color = step.state === 'pending' ? theme.faint : step.state === 'failed' ? theme.red : theme.fg;
    return [glyph(step.state, frame), ['  ', theme.bg], [step.label.padEnd(labelWidth), color], ['  ', theme.bg], [step.detail, theme.dim]];
  });
}

function deviceList(devices: ConnectDevice[], choice: number): Line[] {
  return devices.map((d, i): Line => {
    const on = i === choice;
    return [[`${on ? '▶' : ' '} ${d.name}  (${d.rssi} dBm)`, on ? theme.value : theme.dim]];
  });
}

/** Logo, step checklist and progress bar, followed by the error or the Companions to choose from. */
export function connectLines(model: ConnectModel, frame: number, width: number): Line[] {
  const lines: Line[] = [
    ...logoLines(width),
    [],
    center([[t('Z E P H C O R E   B B S   T E R M I N A L'), theme.value]], width),
    [],
    ...centerBlock(checklist(model, frame), width),
    [],
    center(progressBar(model, frame), width),
    [],
  ];
  if (model.error) {
    lines.push(center([[model.error, theme.red]], width), center([[t('Press any key to exit'), theme.dim]], width));
  } else if (model.choices) {
    lines.push(center([[t('Select a Companion (↑/↓, enter)'), theme.amber]], width));
    lines.push(...centerBlock(deviceList(model.choices, model.choice), width));
  }
  return lines;
}

/** Banner shown while the BLE link to the Companion comes up. */
export class ConnectView implements ConnectUi, ScreenView {
  private keyHandler: ((key: KeyEvent) => void) | null = null;
  private readonly model: ConnectModel = {
    steps: CONNECT_STAGES.map((s) => ({ label: STEP_LABELS[s](), detail: '', state: 'pending' })),
    choices: null,
    choice: 0,
    error: null,
  };

  constructor(private readonly screen: FullScreen) {
    screen.show(this);
  }

  lines(frame: number, width: number): Line[] {
    return connectLines(this.model, frame, width);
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

  chooseDevice(devices: ConnectDevice[]): Promise<ConnectDevice> {
    this.model.choices = devices;
    this.model.choice = 0;
    return new Promise((resolve) => {
      this.keyHandler = (key) => {
        if (key.name === 'up' || key.name === 'k') this.model.choice = Math.max(0, this.model.choice - 1);
        else if (key.name === 'down' || key.name === 'j') this.model.choice = Math.min(devices.length - 1, this.model.choice + 1);
        else if (key.name === 'return') {
          this.model.choices = null;
          this.keyHandler = null;
          resolve(devices[this.model.choice]!);
        }
      };
    });
  }

  /** Marks the running step as failed, shows the error and waits for a key. */
  fail(message: string): Promise<void> {
    const active = this.model.steps.find((s) => s.state === 'active');
    if (active) active.state = 'failed';
    this.model.error = message;
    this.model.choices = null;
    this.screen.show(this);
    return new Promise((resolve) => {
      this.keyHandler = () => resolve();
    });
  }
}
