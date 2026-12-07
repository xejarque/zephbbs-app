// ZephBBS @B1: protocol codec, Base64, UTF-8, and CRC-16/CCITT (Hermes + Web + Bun safe).

export const BBS_SVC_UUID = '7a657068-6262-5300-8000-00805f9b34fb';
export const BBS_RX_UUID = '7a657068-6262-5301-8000-00805f9b34fb';
export const BBS_TX_UUID = '7a657068-6262-5302-8000-00805f9b34fb';

export const NUS_SVC_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_RX_UUID = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_TX_UUID = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

export const MAX_MEDIA_ITEMS = 16;
export const MEDIA_MAX_BYTES = 4096;
export const MEDIA_CHUNK_BYTES = 64;
export const MEDIA_MAX_CHUNKS = 64;

export const MEDIA_ANSI = 1;
export const MEDIA_IMAGE = 2;
export const MEDIA_AUDIO = 3;

export type MediaKindName = 'ansi' | 'img' | 'aud';

export interface B1Response {
  ok: boolean;
  status: 'OK' | 'ERR';
  seq: number;
  page: number;
  totalPages: number;
  payload: string;
  raw: string;
}

export function formatB1Command(cmd: string, seq: number, args?: string): string {
  const cleanCmd = cmd.trim().toUpperCase();
  if (args !== undefined && args.length > 0) {
    return `@B1:${cleanCmd}:${seq}:${args}`;
  }
  return `@B1:${cleanCmd}:${seq}`;
}

export function parseB1Response(line: string): B1Response | null {
  if (!line.startsWith('@B1:')) return null;
  const parts = line.split(':');
  if (parts.length < 4) return null;

  const statusRaw = parts[1];
  if (statusRaw !== 'OK' && statusRaw !== 'ERR') return null;

  const seq = Number.parseInt(parts[2] ?? '', 10);
  if (!Number.isFinite(seq)) return null;

  const pgParts = (parts[3] ?? '1/1').split('/');
  const page = Number.parseInt(pgParts[0] ?? '1', 10) || 0;
  const totalPages = Number.parseInt(pgParts[1] ?? '1', 10) || 0;
  const payload = parts.slice(4).join(':');

  return {
    ok: statusRaw === 'OK',
    status: statusRaw,
    seq,
    page,
    totalPages,
    payload,
    raw: line,
  };
}

export function parseKv(payload: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!payload) return out;
  for (const part of payload.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      out[part.slice(0, eq)] = part.slice(eq + 1);
    }
  }
  return out;
}

/** CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF), matching BbsMedia.cpp. */
export function crc16Ccitt(bytes: Uint8Array, init = 0xffff): number {
  let crc = init & 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= (bytes[i]! & 0xff) << 8;
    for (let b = 0; b < 8; b++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

export function crc16Hex(bytes: Uint8Array): string {
  return crc16Ccitt(bytes).toString(16).padStart(4, '0');
}

const B64_TAB = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function b64Val(code: number): number {
  if (code >= 65 && code <= 90) return code - 65; // A-Z
  if (code >= 97 && code <= 122) return 26 + (code - 97); // a-z
  if (code >= 48 && code <= 57) return 52 + (code - 48); // 0-9
  if (code === 43) return 62; // +
  if (code === 47) return 63; // /
  return -1;
}

export function base64Encode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const hasB = i + 1 < bytes.length;
    const hasC = i + 2 < bytes.length;
    const b = hasB ? bytes[i + 1]! : 0;
    const c = hasC ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;

    out += B64_TAB[(triple >> 18) & 0x3f];
    out += B64_TAB[(triple >> 12) & 0x3f];
    out += hasB ? B64_TAB[(triple >> 6) & 0x3f] : '=';
    out += hasC ? B64_TAB[triple & 0x3f] : '=';
  }
  return out;
}

export function base64Decode(input: string): Uint8Array {
  if (input.length === 0) return new Uint8Array(0);
  if (input.length % 4 !== 0) {
    throw new Error('Invalid base64 length');
  }

  const pad = input.endsWith('==') ? 2 : input.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((input.length / 4) * 3 - pad);
  let w = 0;

  for (let i = 0; i < input.length; i += 4) {
    const c0 = input.charCodeAt(i);
    const c1 = input.charCodeAt(i + 1);
    const c2 = input.charCodeAt(i + 2);
    const c3 = input.charCodeAt(i + 3);

    const v0 = b64Val(c0);
    const v1 = b64Val(c1);
    if (v0 < 0 || v1 < 0) throw new Error('Invalid base64 character');

    const pad2 = c2 === 61; // '='
    const pad3 = c3 === 61;
    if (pad2 && !pad3) throw new Error('Malformed base64 padding');
    if ((pad2 || pad3) && i + 4 < input.length) {
      throw new Error('Unexpected base64 padding before end');
    }

    const v2 = pad2 ? 0 : b64Val(c2);
    const v3 = pad3 ? 0 : b64Val(c3);
    if (v2 < 0 || v3 < 0) throw new Error('Invalid base64 character');

    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[w++] = (triple >> 16) & 0xff;
    if (!pad2) out[w++] = (triple >> 8) & 0xff;
    if (!pad3) out[w++] = triple & 0xff;
  }
  return out;
}

export function utf8Encode(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const lo = str.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

export function utf8Decode(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++]! & 0x3f;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | b1);
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++]! & 0x3f;
      const b2 = bytes[i++]! & 0x3f;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | (b1 << 6) | b2);
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++]! & 0x3f;
      const b2 = bytes[i++]! & 0x3f;
      const b3 = bytes[i++]! & 0x3f;
      const cp = (((b0 & 0x07) << 18) | (b1 << 12) | (b2 << 6) | b3) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      out += '\ufffd';
    }
  }
  return out;
}
