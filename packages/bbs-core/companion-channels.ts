import { PACKET_CHANNEL_MSG_V2, PACKET_CHANNEL_MSG_V3, utf8Decode, utf8Encode } from './protocol.ts';

export const CMD_SEND_CHANNEL_TEXT = 0x03;
export const CMD_GET_DEVICE_TIME = 0x05;
export const CMD_DEVICE_QUERY = 0x16;
export const CMD_GET_CHANNEL = 0x1f;
export const PACKET_OK = 0x00;
export const PACKET_ERROR = 0x01;
export const PACKET_DEVICE_TIME = 0x09;
export const PACKET_DEVICE_INFO = 0x0d;
export const PACKET_CHANNEL_INFO = 0x12;
export const PACKET_CHANNEL_DATA = 0x1b;

/** MeshCore reserves 160 bytes for "sender: message"; sender names may take 31 bytes. */
export const CHANNEL_TEXT_MAX_BYTES = 160 - 31 - 2;
const TXT_TYPE_PLAIN = 0;
const CHANNEL_NAME_BYTES = 32;

export interface CompanionChannel {
  id: number;
  name: string;
}

export interface CompanionChannelMessage {
  channel: number;
  timestamp: number;
  text: string;
}

export class CompanionChannelError extends Error {
  constructor(readonly reason: 'main-link' | 'disconnected' | 'timeout' | 'refused' | 'unconfirmed') {
    super(`Companion channel request failed: ${reason}`);
    this.name = 'CompanionChannelError';
  }
}

/** The channel key follows the name. Keep only the slot and the public-facing name. */
export function decodeChannelInfo(frame: Uint8Array): CompanionChannel | undefined {
  if (frame[0] !== PACKET_CHANNEL_INFO || frame.length < 2 + CHANNEL_NAME_BYTES) return;
  const field = frame.subarray(2, 2 + CHANNEL_NAME_BYTES);
  const nul = field.indexOf(0);
  const name = utf8Decode(nul === -1 ? field : field.subarray(0, nul)).trim();
  return name ? { id: frame[1]!, name } : undefined;
}

export function decodeChannelMessage(frame: Uint8Array): CompanionChannelMessage | undefined {
  const version = frame[0];
  if (version !== PACKET_CHANNEL_MSG_V3 && version !== PACKET_CHANNEL_MSG_V2) return;
  const channelOffset = version === PACKET_CHANNEL_MSG_V3 ? 4 : 1;
  const timestampOffset = channelOffset + 3;
  const textOffset = timestampOffset + 4;
  if (frame.length <= textOffset || frame[channelOffset + 2] !== TXT_TYPE_PLAIN) return;
  const bytes = frame.subarray(textOffset);
  const nul = bytes.indexOf(0);
  const text = utf8Decode(nul === -1 ? bytes : bytes.subarray(0, nul));
  if (!text.trim()) return;
  const timestamp = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(timestampOffset, true);
  return { channel: frame[channelOffset]!, timestamp, text };
}

export function encodeChannelText(channel: number, timestamp: number, text: string): Uint8Array {
  if (!Number.isInteger(channel) || channel < 0 || channel > 255) throw new RangeError('Invalid channel slot.');
  const bytes = utf8Encode(text);
  if (!text.trim() || /[\u0000-\u001f\u007f]/u.test(text)) throw new RangeError('Enter a single line of text.');
  if (bytes.length > CHANNEL_TEXT_MAX_BYTES) {
    throw new RangeError(`Channel text is limited to ${CHANNEL_TEXT_MAX_BYTES} UTF-8 bytes.`);
  }
  const frame = new Uint8Array(7 + bytes.length);
  frame.set([CMD_SEND_CHANNEL_TEXT, TXT_TYPE_PLAIN, channel]);
  new DataView(frame.buffer).setUint32(3, timestamp, true);
  frame.set(bytes, 7);
  return frame;
}
