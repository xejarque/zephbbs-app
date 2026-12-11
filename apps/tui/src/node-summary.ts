/** The panels beside the home menu: what we already know about the repeater, without using the radio. */
import type { Line } from './full-screen.ts';
import { ago, bar, duration, snrBar, volts } from './gauges.ts';
import { t } from './i18n.ts';
import type { NodeService } from './node-service.ts';
import { panel } from './panel.ts';
import { fit, wrap } from './text.ts';
import { theme } from './theme.ts';

const LABEL_WIDTH = 12;
const MAX_NEIGHBOURS = 5;

const field = (label: string, value: string): Line => [[label.padEnd(LABEL_WIDTH), theme.amber], [value, theme.value]];

export function nodeSummary(service: NodeService, width: number): Line[] {
  const { repeater, data } = service;
  if (!repeater || !data.stats) {
    const hint = t('Open "node" (key 9) and choose your repeater to see its battery, radio and neighbours here.');
    return panel(t('node'), wrap(hint, width - 4).map((text): Line => [[text, theme.dim]]), width);
  }
  const { stats, owner, sensors, neighbours = [] } = data;
  const temperature = sensors?.temperatureC === undefined ? '' : `  ${sensors.temperatureC} °C`;
  const lines = [
    ...panel(t('node'), [
      [[fit([owner?.name || repeater.name, owner?.firmware].filter(Boolean).join(' · '), width - 4).trimEnd(), theme.fg]],
      field(t('Battery'), `${bar(stats.batteryMv, 3300, 4200, 10)} ${volts(stats.batteryMv)}${temperature}`),
      field(t('Uptime'), duration(stats.uptimeSecs)),
    ], width),
    ...panel(t('radio'), [
      field('SNR', `${snrBar(stats.lastSnrDb, 10)} ${stats.lastSnrDb} dB`),
      field('RSSI', `${stats.lastRssiDbm} dBm`),
      field(t('Noise'), `${stats.noiseFloorDbm} dBm`),
      field(t('Traffic'), `↓ ${stats.packetsReceived}  ↑ ${stats.packetsSent}`),
    ], width),
  ];
  if (neighbours.length === 0) return lines;
  const rows = neighbours.slice(0, MAX_NEIGHBOURS).map((n): Line => [
    [fit(service.contactByPrefix(n.keyPrefix)?.name ?? n.keyPrefix, width - 28), theme.fg],
    [` ${snrBar(n.snrDb, 6)} `, theme.amber],
    [fit(ago(n.heardSecsAgo), 16).trimEnd(), theme.dim],
  ]);
  return [...lines, ...panel(`${t('neighbours')} · ${neighbours.length}`, rows, width)];
}

/** Places two blocks next to each other; `leftWidth` is where the right one starts. */
export function sideBySide(left: Line[], right: Line[], leftWidth: number): Line[] {
  return Array.from({ length: Math.max(left.length, right.length) }, (_, i): Line => {
    const row = left[i] ?? [];
    const used = row.reduce((sum, [text]) => sum + Bun.stringWidth(text), 0);
    return [...row, [' '.repeat(Math.max(0, leftWidth - used)), theme.bg], ...(right[i] ?? [])];
  });
}
