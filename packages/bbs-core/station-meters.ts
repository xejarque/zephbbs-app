/** The station's telemetry as short labelled readings, with a text gauge where a range makes sense. */
import type { BbsNodeTelemetry } from './client.ts';

export interface StationMeter {
  id: string;
  label: string;
  value: string;
  /** Eight cells of █ and ░, or '' for a reading without a range. */
  bar: string;
  low: boolean;
}

const CELLS = 8;

function gauge(value: number, min: number, max: number): { bar: string; low: boolean } {
  const filled = Math.max(0, Math.min(CELLS, Math.round(((value - min) / (max - min)) * CELLS)));
  return { bar: '█'.repeat(filled) + '░'.repeat(CELLS - filled), low: filled <= 2 };
}

export function formatUptime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ${minutes % 60} min` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

export function stationMeters(node: BbsNodeTelemetry): StationMeter[] {
  const plain = { bar: '', low: false };
  const snr = Number(node.snrDb);
  const meters: StationMeter[] = [];
  // A node on mains power reports no battery.
  if (node.batteryMv > 0) {
    meters.push({ id: 'battery', label: 'Batería', value: `${(node.batteryMv / 1000).toFixed(2)} V`, ...gauge(node.batteryMv, 3300, 4150) });
  }
  meters.push(
    { id: 'snr', label: 'SNR', value: `${node.snrDb} dB`, ...(Number.isFinite(snr) ? gauge(snr, -20, 10) : plain) },
    { id: 'rssi', label: 'RSSI', value: `${node.rssiDbm} dBm`, ...gauge(node.rssiDbm, -130, -60) },
    { id: 'neighbours', label: 'Vecinos', value: String(node.neighbors), ...plain },
    { id: 'hops', label: 'Saltos', value: String(node.hops), ...plain },
    { id: 'uptime', label: 'Activa', value: formatUptime(node.uptimeSecs), ...plain },
  );
  return meters;
}
