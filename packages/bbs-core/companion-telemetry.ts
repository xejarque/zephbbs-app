import { PACKET_SELF_INFO, utf8Decode } from './protocol.ts';

export const CMD_GET_COMPANION_STATS = 0x38;
export const PACKET_COMPANION_STATS = 0x18;
export const PUSH_RF_RX = 0x88;
export const COMPANION_STATS_SIZE = [11, 14, 30] as const;
export type CompanionStatsType = 0 | 1 | 2;

export interface CompanionIdentity {
  name?: string;
  frequencyMhz?: number;
  bandwidthKhz?: number;
  spreadingFactor?: number;
  codingRate?: number;
  txDbm?: number;
}

export interface CompanionTelemetry extends CompanionIdentity {
  batteryMv?: number;
  uptimeSecs?: number;
  pendingTx?: number;
  noiseDbm?: number;
  lastRssiDbm?: number;
  lastSnrDb?: number;
  rxAirSecs?: number;
  txAirSecs?: number;
  packetsReceived?: number;
  packetsSent?: number;
  receiveErrors?: number;
  observedRx: number;
  lastRxAt?: number;
}

const view = (frame: Uint8Array) => new DataView(frame.buffer, frame.byteOffset, frame.byteLength);

export function decodeCompanionIdentity(frame: Uint8Array): CompanionIdentity | undefined {
  if (frame[0] !== PACKET_SELF_INFO || frame.length < 58) return;
  const data = view(frame);
  return {
    name: utf8Decode(frame.subarray(58, 90)).split('\0', 1)[0]?.trim(),
    txDbm: data.getInt8(2),
    frequencyMhz: data.getUint32(48, true) / 1000,
    bandwidthKhz: data.getUint32(52, true) / 1000,
    spreadingFactor: frame[56],
    codingRate: frame[57],
  };
}

export function decodeCompanionStats(frame: Uint8Array): Partial<CompanionTelemetry> {
  if (frame[0] !== PACKET_COMPANION_STATS) return {};
  const data = view(frame);
  if (frame[1] === 0 && frame.length >= COMPANION_STATS_SIZE[0]) {
    return { batteryMv: data.getUint16(2, true), uptimeSecs: data.getUint32(4, true), pendingTx: frame[10] };
  }
  if (frame[1] === 1 && frame.length >= COMPANION_STATS_SIZE[1]) {
    return {
      noiseDbm: data.getInt16(2, true), lastRssiDbm: data.getInt8(4), lastSnrDb: data.getInt8(5) / 4,
      txAirSecs: data.getUint32(6, true), rxAirSecs: data.getUint32(10, true),
    };
  }
  if (frame[1] === 2 && frame.length >= COMPANION_STATS_SIZE[2]) {
    return { packetsReceived: data.getUint32(2, true), packetsSent: data.getUint32(6, true), receiveErrors: data.getUint32(26, true) };
  }
  return {};
}

export function decodeObservedRx(frame: Uint8Array): Partial<CompanionTelemetry> | undefined {
  if (frame[0] !== PUSH_RF_RX || frame.length < 4) return;
  const data = view(frame);
  return { lastSnrDb: data.getInt8(1) / 4, lastRssiDbm: data.getInt8(2), lastRxAt: Date.now() };
}
