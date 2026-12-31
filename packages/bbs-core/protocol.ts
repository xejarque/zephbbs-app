// ZephBBS @B1: protocol codec, Base64, UTF-8, CRC-16/CCITT, BLE modem framing, and board helpers.

export const BBS_SVC_UUID = '7a657068-6262-5300-8000-00805f9b34fb';
export const BBS_RX_UUID = '7a657068-6262-5301-8000-00805f9b34fb';
export const BBS_TX_UUID = '7a657068-6262-5302-8000-00805f9b34fb';

export const NUS_SVC_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_RX_UUID = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_TX_UUID = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

// BbsModemFraming.h binary opcodes
export const MODEM_CMD_LIST_CONTACTS = 0x01;
export const MODEM_CMD_SEND_DM = 0x02;
export const MODEM_CMD_SELF_INFO = 0x03;
/** Carries a Companion frame to the node, and its replies back in MODEM_EVT_COMPANION. */
export const MODEM_CMD_COMPANION = 0x04;
export const MODEM_EVT_CONTACTS = 0x81;
export const MODEM_EVT_SEND_ACK = 0x82;
export const MODEM_EVT_RX_DM = 0x83;
export const MODEM_EVT_SELF_INFO = 0x84;
export const MODEM_EVT_COMPANION = 0x85;
/** Bit of the last SELF_INFO byte: the modem takes MODEM_CMD_COMPANION. */
export const MODEM_CAP_COMPANION = 0x01;
/** Second byte of LIST_CONTACTS: send whole contact records. Older firmware ignores it. */
export const MODEM_CONTACTS_FULL = 0x01;

// MeshCore Companion NUS fallback opcodes
export const CMD_APP_START = 0x01;
export const CMD_SEND_TXT_MSG = 0x02;
export const CMD_SEND_SELF_ADVERT = 0x07;
export const CMD_GET_CONTACTS = 0x04;
export const CMD_SYNC_NEXT_MSG = 0x0a;
export const CMD_GET_CONTACT_BY_KEY = 0x1e;
export const PUSH_NEW_ADVERT = 0x8a;
export const PACKET_CONTACT = 0x03;
export const PACKET_CONTACT_END = 0x04;
export const PACKET_SELF_INFO = 0x05;
export const PACKET_CONTACT_MSG_V2 = 0x07;
export const PACKET_CHANNEL_MSG_V2 = 0x08;
export const PACKET_CONTACT_MSG_V3 = 0x10;
export const PACKET_CHANNEL_MSG_V3 = 0x11;
export const PUSH_MSG_WAITING = 0x83;

export const MAX_MEDIA_ITEMS = 16;
export const MEDIA_MAX_BYTES = 4096;
/** Fixed by the firmware (`MEDIA_CHUNK_BYTES` in BbsMedia.h): 64 raw bytes per MEDIA_PUT_CHUNK. */
export const MEDIA_CHUNK_BYTES = 64;
export const MEDIA_MAX_CHUNKS = 64;
/** A 64 B chunk is 88 Base64 characters (`ceil(64 / 3) * 4`); it is not a 76-byte limit. */
export const MEDIA_CHUNK_B64_BYTES = Math.ceil(MEDIA_CHUNK_BYTES / 3) * 4;
/** `title_tok[32]` in BbsEngine.cpp, `MEDIA_TITLE_MAX` bytes in the stored record. */
export const MEDIA_TITLE_MAX = 23;
/** The firmware parses the Base64 field with `char b64_tok[104]`, so 103 characters reach it whole. */
export const MEDIA_CHUNK_FIELD_MAX_CHARS = 103;

/** Companion BLE modem frame (`MAX_FRAME_SIZE`) and its binary header, as the app already uses them. */
export const MODEM_FRAME_MAX_BYTES = 176;
export const MODEM_FRAME_HEADER_BYTES = 8;
/** Longest `@B1:` line one modem frame carries whole. */
export const MODEM_LINE_MAX_BYTES = MODEM_FRAME_MAX_BYTES - MODEM_FRAME_HEADER_BYTES;

export const MEDIA_ANSI = 1;
export const MEDIA_IMAGE = 2;
export const MEDIA_AUDIO = 3;

export type MediaKindName = 'ansi' | 'img' | 'aud';

/** Mirrors the firmware `parseMediaKind`, so both sides accept the same aliases. */
export function mediaKindFromName(name: string): MediaKindName | null {
  const n = name.trim().toLowerCase();
  if (n === 'ansi' || n === 'art' || n === 'txt') return 'ansi';
  if (n === 'img' || n === 'image') return 'img';
  if (n === 'aud' || n === 'audio' || n === 'c2') return 'aud';
  return null;
}

/**
 * Title as the BBS stores it: B1 and `k=v` separators plus control characters become
 * spaces (firmware `copyField`), then the field is clipped to `MEDIA_TITLE_MAX`.
 */
export function sanitizeMediaTitle(title: string, fallback = 'archivo'): string {
  const flat = title
    .replace(/[|:;=\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const clipped = Array.from(flat).slice(0, MEDIA_TITLE_MAX).join('').trim();
  return clipped || fallback;
}

/** The 64 B slices an upload sends, last one short: 4096 B is exactly 64 chunks. */
export function splitMediaChunks(bytes: Uint8Array): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += MEDIA_CHUNK_BYTES) {
    chunks.push(bytes.subarray(offset, Math.min(offset + MEDIA_CHUNK_BYTES, bytes.length)));
  }
  return chunks;
}

/** Arguments of `@B1:MEDIA_PUT_CHUNK:<seq>:<slot>:<chunk>:<base64>`. */
export function formatMediaChunkArgs(slot: number, chunk: number, data: Uint8Array): string {
  return `${slot}:${chunk}:${base64Encode(data)}`;
}

/** Longest direct message MeshCore carries (`MAX_TEXT_LEN`), `@B1:` header included. */
export const WIRE_LINE_MAX_BYTES = 160;
/** The Companion's BBS modem rewrites every sequence as "M" and eight hex digits before sending. */
const WIRE_SEQUENCE_BYTES = 9;
/** `POST_TEXT_MAX` in the firmware: a longer post, mail or wall message would be stored cut. */
const STORED_TEXT_MAX = 154;

const utf8Length = (text: string): number => utf8Encode(text).length;

/** Bytes a line takes on air, counting the sequence at its widest. */
export function wireLineBytes(line: string): number {
  const seq = /^@B1:[^:]*:([^:]*)/.exec(line)?.[1];
  return utf8Length(line) + (seq === undefined ? 0 : Math.max(0, WIRE_SEQUENCE_BYTES - utf8Length(seq)));
}

/** Bytes left for the text that follows `args` in a command. */
const wireTextMax = (cmd: string, args = ''): number =>
  Math.max(0, WIRE_LINE_MAX_BYTES - wireLineBytes(`@B1:${cmd}:0:${args}`));

/** `BIO_MAX` in the firmware, in UTF-8 bytes. */
export const BIO_MAX = 64;

/** Longest board post, in UTF-8 bytes. */
export const postTextMax = (boardId: number): number => Math.min(STORED_TEXT_MAX, wireTextMax('POST', `${boardId}:`));

/** Longest mail body, in UTF-8 bytes: the recipient's name shares the message with it. */
export const mailTextMax = (recipient: string): number =>
  Math.min(STORED_TEXT_MAX, wireTextMax('MAIL_SEND', `${recipient}:`));

/** Longest message for the wall, in UTF-8 bytes. */
export const WALL_TEXT_MAX = Math.min(STORED_TEXT_MAX, wireTextMax('WALL_POST'));

/** Longest message for the node's room, in UTF-8 bytes. */
export const ROOM_TEXT_MAX = wireTextMax('ROOM_POST');

export class BbsTextTooLongError extends RangeError {
  constructor(readonly bytes: number, readonly max: number) {
    super(`El mensaje ocupa ${bytes} bytes y el máximo es ${max}. Las tildes y la ñ ocupan dos.`);
    this.name = 'BbsTextTooLongError';
  }
}

export function assertTextFits(text: string, max: number): void {
  const bytes = utf8Length(text);
  if (bytes > max) throw new BbsTextTooLongError(bytes, max);
}

/** Refuses a line the radio would cut or drop. */
export function assertLineFits(line: string): void {
  const bytes = wireLineBytes(line);
  if (bytes > WIRE_LINE_MAX_BYTES) throw new BbsTextTooLongError(bytes, WIRE_LINE_MAX_BYTES);
}

export interface B1Response {
  ok: boolean;
  status: 'OK' | 'ERR';
  seq: number;
  page: number;
  totalPages: number;
  payload: string;
  raw: string;
}

export interface ModemContact {
  pkHex: string;
  type: number;
  name: string;
  /** Hops on the stored route: 0 is a direct link. Undefined when the route is unknown (flood). */
  pathLen?: number;
  /** Whole 32-byte key in hex: the Companion needs it to log in or send requests. */
  publicKey?: string;
  /** First key byte of each repeater on the stored route, nearest first. */
  path?: string[];
  /** Unix seconds of the last advert heard from this contact, when the Companion reports it. */
  lastAdvert?: number;
}

export type ModemEvent =
  | { type: 'self'; pkHex: string; name: string; carriesCompanionFrames: boolean }
  | { type: 'companion'; frame: Uint8Array }
  | { type: 'contacts'; done: boolean; contacts: ModemContact[] }
  | { type: 'sendAck'; status: number }
  | { type: 'rxDm'; fromPkHex: string; snrDb: number; text: string }
  | { type: 'unknown'; opcode: number };

export interface BoardCell {
  coord: string;
  rank: number; // 0 (bottom rank 1) .. 7 (top rank 8)
  file: number; // 0 (file a) .. 7 (file h)
  dark: boolean;
  piece: string; // FEN char ('K','p',...) or checkers ('w','W','b','B') or ''
}

export const CHESS_GLYPHS: Record<string, string> = {
  K: '♔',
  Q: '♕',
  R: '♖',
  B: '♗',
  N: '♘',
  P: '♙',
  k: '♚',
  q: '♛',
  r: '♜',
  b: '♝',
  n: '♞',
  p: '♟',
};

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

/**
 * Reads `k=v;` pairs; the first of a repeated key wins. `freeText` names a last field the
 * firmware doesn't escape (the MOTD): it takes the rest of the payload, separators included.
 */
export function parseKv(payload: string, freeText?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!payload) return out;
  const parts = payload.split(';');
  for (const [i, part] of parts.entries()) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    if (key === freeText) {
      out[key] = parts.slice(i).join(';').slice(eq + 1);
      break;
    }
    if (!Object.hasOwn(out, key)) out[key] = part.slice(eq + 1);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += (bytes[i]! & 0xff).toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '');
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

export function encodeModemSendDm(pkHex: string, text: string): Uint8Array {
  const pk = hexToBytes(pkHex);
  const txtBytes = utf8Encode(text);
  const tlen = txtBytes.length;
  if (tlen > MODEM_LINE_MAX_BYTES) throw new BbsTextTooLongError(tlen, MODEM_LINE_MAX_BYTES);
  const frame = new Uint8Array(8 + tlen);
  frame[0] = MODEM_CMD_SEND_DM;
  frame.set(pk.subarray(0, 6), 1);
  frame[7] = tlen;
  frame.set(txtBytes, 8);
  return frame;
}

// With zero arguments, /sys poll reaches the SysOp gate but cannot create a poll.
export const SYSOP_ROLE_PROBE = '/sys poll';
export const SYSOP_DELETE_COMMAND = /^\/sys del [1-9]\d{0,2} [1-9]\d{0,9}$/;
export function isSysOpProbeSuccess(line: string): boolean {
  return line === 'Encuesta u opcion invalida.' || line === 'Invalid poll or option.';
}

// Plain firmware replies have no request ID. Keep the two success replies distinct.
export function isSysOpReply(line: string, probe: boolean): boolean {
  const clean = line.trim();
  if (probe ? isSysOpProbeSuccess(clean) : clean === 'SysOp OK.') return true;
  return [
    'Solo SysOp.', 'SysOp only.',
    'Acceso denegado: usuario baneado.', 'Access denied: banned user.',
    'Espera un poco (limite de envio).', 'Slow down (rate limit).',
    'BBS privada. Envia: /pass <clave>', 'Private BBS. Send: /pass <key>',
    'Comando invalido. Envia ? o /menu.', 'Invalid command. Send ? or /menu.',
  ].includes(clean) || (!probe && (
    clean === 'Error al publicar (tablero lleno o invalido).' || clean === 'Post failed (invalid board or full).'
  ));
}

export function decodeModemEvent(u8: Uint8Array): ModemEvent {
  if (!u8 || u8.length === 0) return { type: 'unknown', opcode: 0 };
  const op = u8[0]!;
  if (op === MODEM_EVT_SELF_INFO && u8.length >= 8) {
    const nlen = u8[7]!;
    return {
      type: 'self',
      pkHex: bytesToHex(u8.subarray(1, 7)),
      name: utf8Decode(u8.subarray(8, Math.min(u8.length, 8 + nlen))),
      carriesCompanionFrames: ((u8[8 + nlen] ?? 0) & MODEM_CAP_COMPANION) !== 0,
    };
  }
  if (op === MODEM_EVT_COMPANION && u8.length >= 2) {
    return { type: 'companion', frame: u8.slice(1) };
  }
  if (op === MODEM_EVT_CONTACTS && u8.length >= 3) {
    const done = u8[1] !== 0;
    const cnt = u8[2]!;
    const contacts: ModemContact[] = [];
    let off = 3;
    for (let i = 0; i < cnt && off + 8 <= u8.length; i++) {
      const pkHex = bytesToHex(u8.subarray(off, off + 6));
      const type = u8[off + 6]!;
      const nlen = u8[off + 7]!;
      const end = Math.min(u8.length, off + 8 + nlen);
      const name = utf8Decode(u8.subarray(off + 8, end)) || pkHex;
      off += 8 + nlen;
      contacts.push({ pkHex, type, name });
    }
    return { type: 'contacts', done, contacts };
  }
  if (op === MODEM_EVT_SEND_ACK && u8.length >= 2) {
    return { type: 'sendAck', status: u8[1]! };
  }
  if (op === MODEM_EVT_RX_DM && u8.length >= 13) {
    const fromPkHex = bytesToHex(u8.subarray(1, 7));
    const snrRaw = (u8[11]! << 24) >> 24;
    const tlen = u8[12]!;
    const text = utf8Decode(u8.subarray(13, Math.min(u8.length, 13 + tlen)));
    return { type: 'rxDm', fromPkHex, snrDb: snrRaw / 4, text };
  }
  return { type: 'unknown', opcode: op };
}

/** Expand a FEN string (or piece-placement field) into 64 cells in display order (rank 8->1, file a->h). */
export function expandChessFen(fen: string): BoardCell[] {
  const boardPart = (fen.split(' ')[0] ?? '').split('/');
  const cells: BoardCell[] = [];
  for (let vr = 0; vr < 8; vr++) {
    const rank = 7 - vr;
    const rowStr = boardPart[vr] ?? '';
    const pieces: string[] = [];
    for (let i = 0; i < rowStr.length; i++) {
      const ch = rowStr[i]!;
      if (ch >= '1' && ch <= '8') {
        const count = Number(ch);
        for (let k = 0; k < count; k++) pieces.push('');
      } else {
        pieces.push(ch);
      }
    }
    while (pieces.length < 8) pieces.push('');
    for (let file = 0; file < 8; file++) {
      const coord = `${String.fromCharCode(97 + file)}${rank + 1}`;
      const dark = ((rank + file) & 1) === 0;
      cells.push({ coord, rank, file, dark, piece: pieces[file] ?? '' });
    }
  }
  return cells;
}

/** Expand ZephCore's 32-char compact checkers string into 64 cells (display order rank 8->1, file a->h). */
export function expandCheckersBoard(board32: string): BoardCell[] {
  const grid: string[][] = Array.from({ length: 8 }, () => Array(8).fill(''));
  for (let i = 0; i < 32 && i < board32.length; i++) {
    const ch = board32[i]!;
    const rank = i >> 2;
    const file = (i & 3) * 2 + (rank & 1);
    grid[7 - rank]![file] = ch === '.' ? '' : ch;
  }
  const cells: BoardCell[] = [];
  for (let vr = 0; vr < 8; vr++) {
    const rank = 7 - vr;
    for (let file = 0; file < 8; file++) {
      const coord = `${String.fromCharCode(97 + file)}${rank + 1}`;
      const dark = ((rank + file) & 1) === 0;
      cells.push({ coord, rank, file, dark, piece: grid[vr]![file] ?? '' });
    }
  }
  return cells;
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
  if (code >= 65 && code <= 90) return code - 65;
  if (code >= 97 && code <= 122) return 26 + (code - 97);
  if (code >= 48 && code <= 57) return 52 + (code - 48);
  if (code === 43) return 62;
  if (code === 47) return 63;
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

    const pad2 = c2 === 61;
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

/**
 * A repeater BBS shortens these answers to one reply unless asked for "full", and then sends long ones in
 * PART messages. An older firmware ignores it. READ asks by itself, as it also has a preview form.
 */
export function wholeArgs(cmd: string, args?: string): string | undefined {
  if (cmd === 'HELLO') return args ?? 'full';
  if (cmd === 'LIST' && /^(wall|polls|bulletins|games|mail|boards|users|rooms):\d+$/.test(args ?? '')) return `${args}:full`;
  if (cmd === 'ROOM_READ' && /^(s=)?\d+$/.test(args ?? '')) return `${args}:full`;
  if (cmd === 'FEEDS' && /^news(:\d+)?$/.test(args ?? '')) return `${args === 'news' ? 'news:1' : args}:full`;
  return args;
}
