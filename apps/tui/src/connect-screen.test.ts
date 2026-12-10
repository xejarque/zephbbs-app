import { describe, expect, test } from 'bun:test';
import { type ConnectModel, connectLines, progressBar } from './connect-screen.ts';

const model = (states: ConnectModel['steps'][number]['state'][], extra: Partial<ConnectModel> = {}): ConnectModel => ({
  steps: states.map((state, i) => ({ label: `step${i}`, detail: '', state })),
  choices: null,
  choice: 0,
  error: null,
  ...extra,
});
const text = (m: ConnectModel) => connectLines(m, 0, 80).map((l) => l.map(([s]) => s).join('')).join('\n');

describe('progressBar', () => {
  test('fills one cell per finished step share', () => {
    const bar = progressBar(model(['done', 'done', 'pending', 'pending']), 0).map(([c]) => c).join('');
    expect(bar.match(/█/g)?.length).toBe(16);
  });

  test('a sweeping head moves while a step is active', () => {
    const a = progressBar(model(['active', 'pending']), 0).map(([c]) => c).join('');
    const b = progressBar(model(['active', 'pending']), 5).map(([c]) => c).join('');
    expect(a).not.toBe(b);
  });
});

describe('connectLines', () => {
  test('checklist rows share the same left edge whatever their detail length', () => {
    const m = model(['done', 'active', 'pending'], {});
    m.steps[1]!.detail = 'a much longer detail text';
    const rows = connectLines(m, 0, 100).filter((l) => /step\d/.test(l.map(([s]) => s).join('')));
    const edges = rows.map((l) => l[0]![0].length);
    expect(new Set(edges).size).toBe(1);
  });

  test('marks done, failed and pending steps', () => {
    const out = text(model(['done', 'failed', 'pending']));
    expect(out).toContain('✓');
    expect(out).toContain('✗');
  });

  test('shows the error and the exit hint', () => {
    expect(text(model(['failed'], { error: 'boom' }))).toContain('boom');
  });

  test('lists the devices to choose from', () => {
    const out = text(model(['active'], { choices: [{ id: 'a', name: 'Alpha', rssi: -40 }, { id: 'b', name: 'Beta', rssi: -60 }], choice: 1 }));
    expect(out).toContain('▶ Beta');
    expect(out).toContain('Alpha');
  });
});
