/** Small text gauges for radio numbers. */
import { t } from './i18n.ts';

const SPARKS = '▁▂▃▄▅▆▇█';
/** LoRa decodes down to about -12 dB; above +12 dB it doesn't get any better. */
const SNR_RANGE = { min: -12, max: 12 };

export function bar(value: number, min: number, max: number, width: number): string {
  const share = Math.min(1, Math.max(0, (value - min) / (max - min)));
  const full = Math.round(share * width);
  return '█'.repeat(full) + '░'.repeat(width - full);
}

export const snrBar = (snrDb: number, width = 8): string => bar(snrDb, SNR_RANGE.min, SNR_RANGE.max, width);

/** One character per value, scaled between the lowest and highest of them. */
export function sparkline(values: number[]): string {
  const low = Math.min(...values);
  const span = Math.max(...values) - low;
  return values.map((v) => SPARKS[span ? Math.round(((v - low) / span) * (SPARKS.length - 1)) : 0]).join('');
}

export function duration(secs: number): string {
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  const minutes = Math.floor((secs % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

export function ago(secs: number): string {
  if (secs < 60) return t('just now');
  if (secs < 3600) return t('{n} min ago', { n: Math.floor(secs / 60) });
  if (secs < 86400) return t('{n} h ago', { n: Math.floor(secs / 3600) });
  return t('{n} d ago', { n: Math.floor(secs / 86400) });
}

export const volts = (millivolts: number): string => `${(millivolts / 1000).toFixed(2)} V`;
