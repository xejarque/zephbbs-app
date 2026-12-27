// Main-page Web Bluetooth bridge for ZephBBS (runs on browser Window thread).
// Answers `native.later(request)` from app.ts (which runs in Exact's Web Worker).

const BBS_SVC_UUID = '7a657068-6262-5300-8000-00805f9b34fb';
const BBS_RX_UUID = '7a657068-6262-5301-8000-00805f9b34fb';
const BBS_TX_UUID = '7a657068-6262-5302-8000-00805f9b34fb';

const NUS_SVC_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_RX_UUID = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_TX_UUID = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

// BbsModemFraming.h opcodes
const MODEM_CMD_LIST_CONTACTS = 0x01;
const MODEM_CMD_SEND_DM = 0x02;
const MODEM_CMD_SELF_INFO = 0x03;
const MODEM_EVT_CONTACTS = 0x81;
const MODEM_EVT_SEND_ACK = 0x82;
const MODEM_EVT_RX_DM = 0x83;
const MODEM_EVT_SELF_INFO = 0x84;

// Companion NUS opcodes
const CMD_APP_START = 0x01;
const CMD_SEND_TXT_MSG = 0x02;
const CMD_GET_CONTACTS = 0x04;
const CMD_GET_DEVICE_TIME = 0x05;
const CMD_SEND_SELF_ADVERT = 0x07;
const CMD_SYNC_NEXT_MSG = 0x0a;
const PACKET_CONTACT_START = 0x02;
const PACKET_CONTACT = 0x03;
const PACKET_CONTACT_END = 0x04;
const PACKET_SELF_INFO = 0x05;
const PACKET_ERROR = 0x01;
const PACKET_SENT = 0x06;
const PACKET_DEVICE_TIME = 0x09;
const PUSH_SEND_CONFIRMED = 0x82;
const PACKET_CONTACT_MSG_V2 = 0x07;
const PACKET_CHANNEL_MSG_V2 = 0x08;
const PACKET_NO_MORE_MSGS = 0x0a;
const PACKET_CONTACT_MSG_V3 = 0x10;
const PACKET_CHANNEL_MSG_V3 = 0x11;
const PUSH_MSG_WAITING = 0x83;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let notifyChanged = () => {};
let isAgent = false;
let gattWriteChain = Promise.resolve();
let b1Queue = Promise.resolve();
let connectionId = 0;
let lastNusTimestamp = 0;
let connectAttempt = 0;

// As on the native bridges. The first pairing happens inside the handshake and includes
// typing the PIN, so a write waits longer until it is over.
const WRITE_MS = 8000;
const PAIRING_MS = 60000;
const SYNC_MS = 40000;
// A BBS line over NUS goes on air three times at most, waiting what the Companion estimates.
const MAX_SENDS = 3;
const RETRY_MIN_MS = 4000;
const RETRY_MAX_MS = 20000;
const RETRY_MARGIN_MS = 5000;
// A delivered line: the BBS may still have to resend a lost reply.
const CONFIRMED_WAIT_MS = 30000;
let handshaking = false;
let syncTimer;

const linkLost = () => new Error('Se perdió la conexión Bluetooth con el Companion.');

const bleState = {
  connected: false,
  mode: 'ble-modem', // 'ble-modem' | 'ble-nus'
  device: null,
  deviceName: '',
  selfKeyHex: '',
  rxChar: null,
  contacts: [], // { pkHex, type, name }[]
  selectedContactPk: '',
  lastMod: 0,
  syncingContacts: false,
  syncExpected: 0,
  syncReceived: 0,
  incrementalSync: false,
  msgWaitingPending: false,
  trace: [], // last 6 non-contact TX/RX events
  pendingSeq: new Map(), // seqStr -> { resolve, reject, timer }
};

function readLe32(u8, off) {
  return (
    ((u8[off] | (u8[off + 1] << 8) | (u8[off + 2] << 16) | (u8[off + 3] << 24)) >>> 0)
  );
}

function isBbsContact(c) {
  return c?.type !== 2 && /zbbs/i.test(c?.name || '');
}

function cacheKey(keyHex) {
  return `zephbbs_ble_cache_${keyHex}`;
}

function loadCompanionCache(keyHex) {
  if (!keyHex || typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(cacheKey(keyHex));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.contacts)) return null;
    return {
      lastMod: typeof parsed.lastMod === 'number' ? parsed.lastMod : 0,
      contacts: parsed.contacts.filter((c) => c && typeof c.pkHex === 'string' && typeof c.name === 'string'),
    };
  } catch {
    return null;
  }
}

function saveCompanionCache() {
  if (!bleState.selfKeyHex || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(
      cacheKey(bleState.selfKeyHex),
      JSON.stringify({
        lastMod: bleState.lastMod,
        contacts: bleState.contacts,
      }),
    );
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function formatSyncProgress() {
  if (!bleState.syncingContacts) return '';
  const bbsFound = bleState.contacts.filter(isBbsContact).length;
  if (bleState.incrementalSync) {
    return `Buscando contactos nuevos (${bleState.contacts.length} guardados · ${bbsFound} BBS)…`;
  }
  if (bleState.syncExpected > 0) {
    return `Sincronizando contactos: ${bleState.syncReceived} / ${bleState.syncExpected} (${bbsFound} BBS)…`;
  }
  return `Sincronizando contactos (${bleState.syncReceived} recibidos · ${bbsFound} BBS)…`;
}

function pushTrace(entry) {
  bleState.trace.push(entry);
  if (bleState.trace.length > 6) {
    bleState.trace.shift();
  }
}

function writeGatt(bytes, checkLink) {
  const connection = connectionId;
  const char = bleState.rxChar;
  if (!char) return Promise.reject(new Error('La característica Bluetooth requerida no está disponible.'));
  const next = gattWriteChain.then(() => {
    checkLink?.();
    if (connection === connectionId) return settleWrite(char.writeValue(bytes), connection);
  });
  gattWriteChain = next.catch(() => {});
  return next;
}

// A write that never settles would hold every later one, so the link ends instead.
function settleWrite(write, connection) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('La escritura Bluetooth no terminó a tiempo.'));
      closeLink(connection);
    }, handshaking ? PAIRING_MS : WRITE_MS);
    write.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

// Asks for the next queued message; if it fails, the Companion's next notice asks again.
function syncNext() {
  void writeGatt(new Uint8Array([CMD_SYNC_NEXT_MSG])).catch(() => {});
}

// Ends the given link, unless another one has already taken its place.
function closeLink(connection) {
  if (connection !== connectionId) return;
  const gatt = bleState.device?.gatt;
  if (gatt?.connected) gatt.disconnect();
  // The disconnection event may have cleaned up already.
  if (connection === connectionId) cleanupDisconnect();
}

// The limit is on silence, not on the whole list: each contact that arrives starts it
// again, so a long list on a slow link still finishes.
function awaitContacts() {
  clearTimeout(syncTimer);
  const connection = connectionId;
  syncTimer = setTimeout(() => closeLink(connection), handshaking ? PAIRING_MS : SYNC_MS);
}

function requestContacts(frame) {
  const connection = connectionId;
  awaitContacts();
  return writeGatt(frame).catch((err) => {
    closeLink(connection);
    throw err;
  });
}

function bytesToHex(u8) {
  let out = '';
  for (let i = 0; i < u8.length; i++) {
    out += (u8[i] & 0xff).toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex) {
  const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

function upsertContact(contact) {
  const idx = bleState.contacts.findIndex((c) => c.pkHex === contact.pkHex);
  if (idx >= 0) bleState.contacts[idx] = contact;
  else bleState.contacts.push(contact);
}

function finishContactSync() {
  clearTimeout(syncTimer);
  bleState.syncingContacts = false;
  bleState.incrementalSync = false;
  notifyChanged('ble');
  notifyChanged('ble-ready');
  bleState.msgWaitingPending = false;
  if (bleState.mode === 'ble-nus' && bleState.connected && bleState.rxChar) {
    syncNext();
  }
}

// Text replies from the firmware carry no B1 sequence.
const sysOpDeleteReplies = new Set([
    "SysOp OK.", "Solo SysOp.",
    "SysOp only.", "Error al publicar (tablero lleno o invalido).",
    "Post failed (invalid board or full).", "Acceso denegado: usuario baneado.",
    "Access denied: banned user.", "Espera un poco (limite de envio).",
    "Slow down (rate limit).", "BBS privada. Envia: /pass <clave>",
    "Private BBS. Send: /pass <key>", "Comando invalido. Envia ? o /menu.",
    "Invalid command. Send ? or /menu.",
]);

// A long reply comes as "@B1:PART:<seq>:<i>/<n>:<chunk>" frames, in any order. Returns them all
// once the last one is here; each one that arrives gives the rest the whole time again.
function collectPart(waiter, position, text) {
  const match = /^([1-6])\/([1-6])$/.exec(position ?? '');
  const [index, count] = match ? [Number(match[1]), Number(match[2])] : [0, 0];
  if (!match || index > count || (waiter.parts && waiter.partCount !== count)) return null;
  waiter.parts ??= new Map();
  waiter.partCount = count;
  if (!waiter.parts.has(index)) {
    waiter.parts.set(index, text);
    waiter.restart();
  }
  if (waiter.parts.size < count) return null;
  return Array.from({ length: count }, (_, i) => waiter.parts.get(i + 1));
}

// No more retransmissions of this line.
function stopResending(waiter) {
  waiter.done = true;
  clearTimeout(waiter.retryTimer);
}

function forgetWaiter(seqKey, waiter) {
  bleState.pendingSeq.delete(seqKey);
  clearTimeout(waiter.timer);
  stopResending(waiter);
}

// The Companion's answer to the line in flight: what to expect as acknowledgement, and for how long.
function lineSent(waiter, u8) {
  waiter.awaitingSent = false;
  pushTrace(`RX 0x${u8[0].toString(16).padStart(2, '0')} (${u8.length}B)`);
  if (u8[0] !== PACKET_SENT || u8.length < 10) return;
  waiter.acks.add(readLe32(u8, 2));
  if (waiter.done) return;
  const wait = Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, readLe32(u8, 6)));
  // The last send also gets the whole estimate before anyone gives up.
  waiter.restart(wait + RETRY_MARGIN_MS);
  if (waiter.sends >= MAX_SENDS) return;
  clearTimeout(waiter.retryTimer);
  waiter.retryTimer = setTimeout(waiter.resend, wait);
}

function confirmDelivery(ack) {
  for (const waiter of bleState.pendingSeq.values()) {
    if (waiter.confirmed || !waiter.acks.has(ack)) continue;
    waiter.confirmed = true;
    stopResending(waiter);
    waiter.timeoutMs = Math.max(waiter.timeoutMs, CONFIRMED_WAIT_MS);
    waiter.restart();
  }
}

function deliverLine(rawText, sender) {
  if (!rawText) return;
  const idx = rawText.indexOf('@B1:');
  const probe = bleState.pendingSeq.has('-1');
  const textKey = probe ? '-1' : '0';
  const waiterText = bleState.pendingSeq.get(textKey);
  const reply = rawText.trim();
  const matches = probe && ['Encuesta u opcion invalida.', 'Invalid poll or option.'].includes(reply)
    || sysOpDeleteReplies.has(reply) && (!probe || !['SysOp OK.',
      'Post failed (invalid board or full).', 'Error al publicar (tablero lleno o invalido).'].includes(reply));
  if (waiterText?.replyFrom === sender && waiterText?.armed && matches &&
      bleState.selectedContactPk === sender) {
    forgetWaiter(textKey, waiterText);
    waiterText.resolve([reply]);
    return;
  }
  if (idx < 0) return;
  const text = idx === 0 ? rawText : rawText.slice(idx);
  const parts = text.split(':');
  if (parts.length < 4 || !['OK', 'ERR', 'PART'].includes(parts[1])) return;
  const seqKey = String(parts[2] ?? '');
  const waiter = bleState.pendingSeq.get(seqKey);
  if (waiter?.armed && waiter.contactPk === sender && !waiter.replyFrom) {
    stopResending(waiter);
    const lines = parts[1] === 'PART' ? collectPart(waiter, parts[3], text) : [text];
    if (!lines) return;
    forgetWaiter(seqKey, waiter);
    waiter.resolve(lines);
  }
}

// The modem said it will not send the request in flight, so no reply is coming.
function refuseLine(status) {
  for (const [seqKey, waiter] of bleState.pendingSeq) {
    if (!waiter.armed) continue;
    forgetWaiter(seqKey, waiter);
    waiter.reject(new Error(
      status === 1 ? 'El Companion no tiene ese contacto BBS. Actualiza los contactos y vuelve a elegirlo.'
        : status === 2 ? 'El Companion no pudo enviar el mensaje por LoRa.'
          : 'El Companion no aceptó el mensaje BBS.',
    ));
  }
}

// Trace only recognized reply metadata for an outstanding request.
function traceReceived(event, byteLength, text) {
  const idx = text.indexOf('@B1:');
  const reply = idx < 0 ? null : /^@B1:(OK|ERR|PART):(0|[1-9][0-9]{0,15}):/.exec(text.slice(idx));
  const metadata = reply && Number.isSafeInteger(Number(reply[2])) && bleState.pendingSeq.has(reply[2])
    ? ` B1 ${reply[1]} seq=${reply[2]}`
    : '';
  pushTrace(`RX ${event}${metadata} (${byteLength}B)`);
}

function handleModemPacket(u8) {
  if (!u8 || u8.length === 0) return;
  const op = u8[0];
  if (op === MODEM_EVT_SELF_INFO && u8.length >= 8) {
    const nlen = u8[7];
    const name = decoder.decode(u8.subarray(8, Math.min(u8.length, 8 + nlen)));
    if (name) bleState.deviceName = name;
    notifyChanged('ble');
  } else if (op === MODEM_EVT_CONTACTS && u8.length >= 3) {
    const done = u8[1] !== 0;
    const cnt = u8[2];
    let off = 3;
    for (let i = 0; i < cnt && off + 8 <= u8.length; i++) {
      const pkHex = bytesToHex(u8.subarray(off, off + 6));
      const type = u8[off + 6];
      const nlen = u8[off + 7];
      const end = Math.min(u8.length, off + 8 + nlen);
      const name = decoder.decode(u8.subarray(off + 8, end)) || pkHex;
      off += 8 + nlen;
      upsertContact({ pkHex, type, name, publicKey: bytesToHex(u8.subarray(1, 33)) });
    }
    if (done) finishContactSync();
    else if (bleState.syncingContacts) awaitContacts();
  } else if (op === MODEM_EVT_RX_DM && u8.length >= 13) {
    const tlen = u8[12];
    const bytes = u8.subarray(13, Math.min(u8.length, 13 + tlen));
    const text = decoder.decode(bytes);
    traceReceived('DM', bytes.length, text);
    deliverLine(text, bytesToHex(u8.subarray(1, 7)));
  } else if (op === MODEM_EVT_SEND_ACK && u8.length >= 2) {
    pushTrace(`RX ACK st=${u8[1]}`);
    if (u8[1] !== 0) refuseLine(u8[1]);
  }
}

const radioFrames = [];
let radioActive = false;
function handleNusPacket(u8) {
  if (!u8 || u8.length === 0) return;
  const code = u8[0];
  const kind = code === 7 ? u8[8] : code === 16 ? u8[11] : 0;
  // The time fences each line: what answers an earlier write comes before it, the line's answer after.
  if (code === PACKET_DEVICE_TIME) {
    for (const waiter of bleState.pendingSeq.values()) waiter.fenced = true;
    return;
  }
  if (code === PACKET_SENT || code === PACKET_ERROR) {
    const waiter = [...bleState.pendingSeq.values()].find((w) => w.awaitingSent && w.fenced);
    if (waiter) {
      lineSent(waiter, u8);
      return;
    }
  }
  if (code === PUSH_SEND_CONFIRMED && u8.length >= 5) confirmDelivery(readLe32(u8, 1));
  if (radioActive && ([1, 6, 0x85, 0x86, 0x8c].includes(code) || kind === 1 || kind === 2)) {
    if (radioFrames.length >= 100) radioFrames.shift();
    radioFrames.push(bytesToHex(u8));
  }
  if (code === PACKET_SELF_INFO) {
    pushTrace(`RX SELF (${u8.length}B)`);
    bleState.selfKeyHex = u8.length >= 12 ? bytesToHex(u8.subarray(4, 12)) : bleState.deviceName;
    const cached = loadCompanionCache(bleState.selfKeyHex);
    if (cached && cached.contacts.length > 0) {
      bleState.contacts = cached.contacts.map((c) => ({ ...c }));
      bleState.lastMod = cached.lastMod;
    }
    bleState.syncingContacts = true;
    bleState.syncReceived = 0;
    bleState.syncExpected = 0;
    bleState.msgWaitingPending = false;
    if (bleState.lastMod > 0 && bleState.contacts.length > 0) {
      bleState.incrementalSync = true;
      const lm = bleState.lastMod >>> 0;
      void requestContacts(
        new Uint8Array([
          CMD_GET_CONTACTS,
          lm & 0xff,
          (lm >> 8) & 0xff,
          (lm >> 16) & 0xff,
          (lm >> 24) & 0xff,
        ]),
      ).catch(() => {});
      pushTrace(`TX GET_CONTACTS since=${lm}`);
    } else {
      bleState.incrementalSync = false;
      void requestContacts(new Uint8Array([CMD_GET_CONTACTS])).catch(() => {});
    }
    notifyChanged('ble');
  } else if (code === PACKET_CONTACT_START && u8.length >= 5) {
    bleState.syncExpected = readLe32(u8, 1);
    bleState.syncReceived = 0;
    notifyChanged('ble');
  } else if (code === 0x8a && !bleState.syncingContacts && u8.length >= 132 && [1, 2, 3].includes(u8[33])) {
    const name = decoder.decode(u8.subarray(100, 132)).split('\0')[0];
    if (u8[33] !== 1 || isBbsContact({ type: 1, name })) {
      void writeGatt(Uint8Array.of(0x1e, ...u8.subarray(1, 33))).catch(() => {});
    }
  } else if (code === PACKET_CONTACT && u8.length >= 132) {
    const pkHex = bytesToHex(u8.subarray(1, 7));
    const type = u8[33];
    let end = 100;
    while (end < 132 && u8[end] !== 0) end++;
    const name = decoder.decode(u8.subarray(100, end)) || pkHex;
    upsertContact({ pkHex, type, name, publicKey: bytesToHex(u8.subarray(1, 33)) });
    bleState.syncReceived++;
    if (bleState.syncingContacts) awaitContacts();
    if (type === 2 || type === 3 || isBbsContact({ type, name }) || bleState.syncReceived % 40 === 0) {
      notifyChanged('ble');
    }
  } else if (code === PACKET_CONTACT_END) {
    if (u8.length >= 5) {
      const endLm = readLe32(u8, 1);
      if (endLm > bleState.lastMod) {
        bleState.lastMod = endLm;
      }
    }
    bleState.incrementalSync = false;
    saveCompanionCache();
    pushTrace(`RX CONTACTS_END (${bleState.contacts.length})`);
    finishContactSync();
  } else if (code === PUSH_MSG_WAITING) {
    pushTrace('RX 0x83 MSG_WAIT');
    if (bleState.syncingContacts) {
      bleState.msgWaitingPending = true;
    } else {
      pushTrace('TX SYNC_NEXT');
      syncNext();
    }
  } else if (code === PACKET_CONTACT_MSG_V3) {
    // An empty message still leaves others waiting behind it.
    const bytes = u8.subarray(16);
    const text = decoder.decode(bytes);
    traceReceived('V3', bytes.length, text);
    if (!kind) deliverLine(text, bytesToHex(u8.subarray(4, 10)));
    if (bleState.syncingContacts) bleState.msgWaitingPending = true;
    else syncNext();
  } else if (code === PACKET_CONTACT_MSG_V2) {
    const bytes = u8.subarray(13);
    const text = decoder.decode(bytes);
    traceReceived('V2', bytes.length, text);
    if (!kind) deliverLine(text, bytesToHex(u8.subarray(1, 7)));
    if (bleState.syncingContacts) bleState.msgWaitingPending = true;
    else syncNext();
  } else if (code === PACKET_CHANNEL_MSG_V3 || code === PACKET_CHANNEL_MSG_V2) {
    pushTrace(`RX CH 0x${code.toString(16)}`);
    if (bleState.syncingContacts) bleState.msgWaitingPending = true;
    else syncNext();
  } else if (code === PACKET_NO_MORE_MSGS) {
    pushTrace('RX NO_MORE');
  } else {
    pushTrace(`RX 0x${code.toString(16).padStart(2, '0')} (${u8.length}B)`);
  }
}

function snapshotStatus() {
  const supported =
    !isAgent && typeof navigator !== 'undefined' && Boolean(navigator.bluetooth);
  const sorted = [...bleState.contacts].sort((a, b) => {
    const aBbs = isBbsContact(a) ? 0 : 1;
    const bBbs = isBbsContact(b) ? 0 : 1;
    if (aBbs !== bBbs) return aBbs - bBbs;
    return (a.name || '').localeCompare(b.name || '');
  });
  const selectedContactName =
    bleState.contacts.find((c) => c.pkHex === bleState.selectedContactPk)?.name ?? '';
  return {
    supported,
    multipart: true, // ble_send_and_wait returns every frame of a long reply
    connected: bleState.connected,
    connectionId,
    mode: bleState.mode,
    deviceName: bleState.deviceName,
    selectedContactPk: bleState.selectedContactPk,
    selectedContactName,
    syncingContacts: bleState.syncingContacts,
    syncProgressText: formatSyncProgress(),
    bleTrace: bleState.trace.join(' | '),
    contacts: sorted.map((c) => ({ pkHex: c.pkHex, name: c.name })),
  };
}

function cleanupDisconnect() {
  clearTimeout(syncTimer);
  handshaking = false;
  radioActive = false;
  radioFrames.length = 0;
  connectionId++;
  b1Queue = Promise.resolve();
  gattWriteChain = Promise.resolve();
  for (const [, waiter] of bleState.pendingSeq) {
    clearTimeout(waiter.timer);
    stopResending(waiter);
    waiter.reject(linkLost());
  }
  bleState.pendingSeq.clear();
  bleState.connected = false;
  bleState.rxChar = null;
  bleState.device = null;
  bleState.deviceName = '';
  bleState.selfKeyHex = '';
  bleState.contacts = [];
  bleState.selectedContactPk = '';
  bleState.lastMod = 0;
  bleState.syncingContacts = false;
  bleState.syncExpected = 0;
  bleState.syncReceived = 0;
  bleState.incrementalSync = false;
  bleState.msgWaitingPending = false;
  bleState.trace = [];
  notifyChanged('ble');
  notifyChanged('ble-ready');
}

// A failed connection may recover on one retry, but only the selected
// peripheral and the active attempt belong to this operation.
async function connectGatt(dev, checkLink) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    checkLink();
    try {
      return await dev.gatt.connect();
    } catch (err) {
      lastError = err;
      checkLink();
      if (attempt === 1) await new Promise((resolve) => setTimeout(resolve, 1200));
    }
  }
  throw new Error(
    'No se pudo abrir la conexión Bluetooth con el Companion. Acércate al equipo, comprueba que no esté conectado en otra pestaña del navegador y vuelve a intentarlo.',
    { cause: lastError },
  );
}

async function connectBle() {
  const attempt = ++connectAttempt;
  if (typeof navigator === 'undefined' || !navigator.bluetooth) {
    throw new Error('Este navegador no admite Bluetooth web. Usa Chrome o Edge.');
  }

  const dev = await navigator.bluetooth.requestDevice({
    filters: [
      { services: [BBS_SVC_UUID] },
      { services: [NUS_SVC_UUID] },
      { namePrefix: 'MeshCore' },
      { namePrefix: 'ZephCore' },
      { namePrefix: 'Zephta' },
    ],
    optionalServices: [BBS_SVC_UUID, NUS_SVC_UUID],
  });

  if (attempt !== connectAttempt) throw linkLost();
  if (bleState.device?.gatt?.connected && bleState.device !== dev) {
    bleState.device.gatt.disconnect();
  }

  cleanupDisconnect();
  const connection = connectionId;
  const checkLink = () => {
    if (connection !== connectionId) throw linkLost();
  };
  bleState.device = dev;
  const server = await connectGatt(dev, checkLink);
  if (connection !== connectionId && bleState.device !== dev && dev.gatt.connected) {
    dev.gatt.disconnect();
  }
  checkLink();
  bleState.deviceName = dev.name || 'Companion';
  bleState.selfKeyHex = '';
  bleState.contacts = [];
  bleState.selectedContactPk = '';
  bleState.lastMod = 0;
  bleState.syncingContacts = true;
  bleState.syncExpected = 0;
  bleState.syncReceived = 0;
  bleState.incrementalSync = false;
  bleState.msgWaitingPending = false;
  bleState.trace = ['CONNECT'];

  dev.addEventListener?.('gattserverdisconnected', () => {
    if (connection === connectionId && !dev.gatt.connected) cleanupDisconnect();
  });

  try {
    handshaking = true;
    await openProfile(server, connection, checkLink);
    checkLink();
  } catch (err) {
    // A link left open would keep the Companion busy for everyone else.
    closeLink(connection);
    throw err;
  }
  handshaking = false;
  if (bleState.syncingContacts) awaitContacts();
  notifyChanged('ble');
  return snapshotStatus();
}

async function openProfile(server, connection, checkLink) {
  try {
    const svc = await server.getPrimaryService(BBS_SVC_UUID);
    const rx = await svc.getCharacteristic(BBS_RX_UUID);
    const tx = await svc.getCharacteristic(BBS_TX_UUID);
    await tx.startNotifications();
    checkLink();
    tx.addEventListener('characteristicvaluechanged', (ev) => {
      if (connection !== connectionId || bleState.mode !== 'ble-modem') return;
      const dv = ev.target?.value;
      if (!dv) return;
      handleModemPacket(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
    });
    bleState.rxChar = rx;
    bleState.mode = 'ble-modem';
    bleState.connected = true;
    await writeGatt(new Uint8Array([MODEM_CMD_SELF_INFO]), checkLink);
    await writeGatt(new Uint8Array([MODEM_CMD_LIST_CONTACTS]), checkLink);
  } catch {
    checkLink();
    const svc = await server.getPrimaryService(NUS_SVC_UUID);
    const rx = await svc.getCharacteristic(NUS_RX_UUID);
    const tx = await svc.getCharacteristic(NUS_TX_UUID);
    await tx.startNotifications();
    checkLink();
    tx.addEventListener('characteristicvaluechanged', (ev) => {
      if (connection !== connectionId || bleState.mode !== 'ble-nus') return;
      const dv = ev.target?.value;
      if (!dv) return;
      handleNusPacket(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
    });
    bleState.rxChar = rx;
    bleState.mode = 'ble-nus';
    bleState.connected = true;
    await writeGatt(new Uint8Array([CMD_APP_START, 3, 0, 0, 0, 0, 0, 0x5a]), checkLink);
  }
}

function checkContact(contactPk) {
  if (contactPk !== bleState.selectedContactPk) {
    throw new Error('El contacto del repetidor BBS cambió antes del envío.');
  }
}

async function sendAndWaitOnce(line, seq, timeoutMs, connection, contactPk) {
  const checkLink = () => {
    if (connection !== connectionId) throw linkLost();
  };
  checkLink();
  checkContact(contactPk);
  if (!bleState.connected || !bleState.rxChar) {
    throw new Error('El Companion no está conectado por Bluetooth.');
  }
  if (bleState.syncingContacts) {
    throw new Error('Espera a que termine la sincronización de contactos y vuelve a intentar.');
  }
  if (!contactPk) {
    throw new Error('Elige primero el contacto del repetidor BBS.');
  }

  const isDeletion = seq === 0;
  if (seq === -1 && line !== '/sys poll') throw new Error('Consulta SysOp inválida.');
  if (isDeletion && !/^\/sys del [1-9]\d{0,2} [1-9]\d{0,9}$/.test(line)) {
    throw new Error('Comando de borrado inválido.');
  }
  const seqKey = String(seq);
  let current;
  const replyPromise = new Promise((resolve, reject) => {
    const waiter = {
      resolve, reject, contactPk, replyFrom: seq <= 0 ? contactPk : null, armed: false,
      timeoutMs,
      // Only NUS uses these: the line's attempts and their acknowledgements.
      sends: 1, acks: new Set(), confirmed: false, done: false, fenced: false, awaitingSent: false,
      restart(atLeastMs = 0) {
        clearTimeout(waiter.timer);
        waiter.timer = setTimeout(() => {
          forgetWaiter(seqKey, waiter);
          reject(new Error(`El Companion no respondió a tiempo (secuencia ${seqKey}).`));
        }, Math.max(waiter.timeoutMs, atLeastMs));
      },
    };
    current = waiter;
    waiter.restart();
    bleState.pendingSeq.set(seqKey, waiter);
  });
  // Disconnect can reject this while the GATT write is still pending.
  void replyPromise.catch(() => {});

  try {
    const pk = hexToBytes(contactPk);
    const txtBytes = encoder.encode(line);
    const tlen = txtBytes.length;
    if (bleState.mode === 'ble-modem' && tlen > 255) throw new Error('La trama BBS es demasiado larga.');
    // The reply's limit also holds while its write is still pending.
    const send = (frame) => Promise.race([writeGatt(frame, beforeWrite), replyPromise]);
    const beforeWrite = () => {
      checkLink();
      checkContact(contactPk);
      if (bleState.pendingSeq.get(seqKey) !== current || (current.sends > 1 && current.done)) {
        throw new Error('La solicitud BBS venció antes del envío.');
      }
      current.armed = true;
      pushTrace(`TX ${seq <= 0 ? "SysOp" : "B1"} (${tlen}B)`);
    };

    if (bleState.mode === 'ble-modem') {
      const frame = new Uint8Array(8 + tlen);
      frame[0] = MODEM_CMD_SEND_DM;
      frame.set(pk.subarray(0, 6), 1);
      frame[7] = tlen;
      frame.set(txtBytes, 8);
      await send(frame);
    } else {
      const frame = new Uint8Array(13 + txtBytes.length);
      const ts = Math.max(lastNusTimestamp + 1, Math.floor(Date.now() / 1000));
      lastNusTimestamp = ts;
      frame[0] = CMD_SEND_TXT_MSG;
      frame[1] = 0x00;
      frame[2] = 0x00;
      frame[3] = ts & 0xff;
      frame[4] = (ts >> 8) & 0xff;
      frame[5] = (ts >> 16) & 0xff;
      frame[6] = (ts >> 24) & 0xff;
      frame.set(pk.subarray(0, 6), 7);
      frame.set(txtBytes, 13);
      // Every attempt keeps the timestamp: the BBS acknowledges a retry without running it again.
      const transmit = (write) => {
        frame[2] = current.sends - 1;
        current.fenced = false;
        current.awaitingSent = true;
        void writeGatt(Uint8Array.of(CMD_GET_DEVICE_TIME), checkLink).catch(() => {});
        return write(frame.slice());
      };
      current.resend = () => {
        if (current.done || connection !== connectionId || bleState.pendingSeq.get(seqKey) !== current) return;
        current.sends++;
        current.restart();
        // Dropped before it was written: the next SENT or ERR is not this line's.
        void transmit((bytes) => writeGatt(bytes, beforeWrite)).catch(() => { current.awaitingSent = false; });
      };
      await transmit(send);
    }
  } catch (err) {
    const pending = connection === connectionId && bleState.pendingSeq.get(seqKey);
    if (pending) forgetWaiter(seqKey, pending);
    throw err;
  }

  const lines = await replyPromise;
  checkLink();
  return lines.length > 1 ? { ok: true, line: lines[0], lines } : { ok: true, line: lines[0] };
}

function sendAndWait(line, seq, timeoutMs = 15000, connection = connectionId, expectedContactPk = bleState.selectedContactPk) {
  checkContact(expectedContactPk);
  const run = b1Queue.then(() => sendAndWaitOnce(line, seq, timeoutMs, connection, expectedContactPk));
  b1Queue = run.catch(() => {});
  return run;
}

// Desktop keyboard: the arrows move the focus to the nearest control on that
// side, and scroll when there is none. Tab, Enter and Space stay the browser's.
const FOCUSABLE = 'a[href],button,input,textarea,select,[tabindex]:not([tabindex="-1"])';
const ARROWS = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };

function reachable(el) {
  if (el.disabled || el.closest('[inert],[hidden],[aria-hidden="true"]')) return false;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height || getComputedStyle(el).visibility !== 'visible') return false;
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return true;
  const hit = document.elementFromPoint(x, y);
  // Under another screen or a sheet; a control scrolled below a bar still counts.
  return !hit || el.contains(hit) || hit.contains(el) || scroller(el)?.contains(hit) || isBar(hit);
}

const isBar = (el) => Boolean(el.closest('[role="tablist"],header'));

function scroller(el) {
  for (let node = el?.parentElement; node; node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
  }
  return null;
}

function nearest(from, [dx, dy], all) {
  const a = from.getBoundingClientRect();
  let best = null;
  let bestScore = Infinity;
  for (const el of all) {
    if (el === from) continue;
    const b = el.getBoundingClientRect();
    const ahead = dx > 0 ? b.left - a.right : dx < 0 ? a.left - b.right : dy > 0 ? b.top - a.bottom : a.top - b.bottom;
    if (ahead < -4) continue;
    const gap = dx ? Math.max(0, b.top - a.bottom, a.top - b.bottom) : Math.max(0, b.left - a.right, a.left - b.right);
    const drift = dx ? Math.abs(b.top + b.height / 2 - a.top - a.height / 2) : Math.abs(b.left - a.left);
    const score = Math.max(0, ahead) + gap * 4 + drift * 0.3;
    if (score < bestScore) [best, bestScore] = [el, score];
  }
  return best;
}

function onArrow(event) {
  const dir = ARROWS[event.key];
  if (!dir || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  const active = document.activeElement;
  if (active?.matches('textarea,select,[contenteditable="true"],input:not([type="checkbox"],[type="radio"])')) {
    // A one-line field keeps left and right for the caret; up and down leave it.
    if (!active.matches('input') || dir[0]) return;
  }
  // Tabs and radio groups already walk their own axis.
  const group = active?.closest('[role="tablist"],[role="radiogroup"]');
  if (group) {
    const column = getComputedStyle(group).flexDirection.startsWith('column');
    // The tablist walks only left and right, so the side menu's up and down are ours.
    if (column && dir[1] && group.matches('[role="tablist"]')) {
      const tabs = [...group.querySelectorAll('[role="tab"]')].filter(reachable);
      const tab = tabs[(tabs.indexOf(active) + dir[1] + tabs.length) % tabs.length];
      event.preventDefault();
      event.stopPropagation();
      tab?.focus({ focusVisible: true });
      tab?.click();
      return;
    }
    if (column ? dir[1] : dir[0]) return;
  }
  const all = [...document.querySelectorAll(FOCUSABLE)].filter(reachable);
  const from = active && active !== document.body && all.includes(active) ? active : null;
  let next = from ? nearest(from, dir, group ? all.filter((el) => !group.contains(el)) : all)
    : all.find((el) => !isBar(el)) ?? all[0];
  // Coming back into the tabs lands on the current one.
  const tabs = next?.closest('[role="tablist"]');
  if (tabs && tabs !== group) next = tabs.querySelector('[aria-selected="true"]') ?? next;
  event.preventDefault();
  event.stopPropagation();
  if (next) {
    next.focus({ focusVisible: true });
    next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  } else {
    (scroller(active) ?? [...document.querySelectorAll('*')].find((el) => el.firstElementChild && scroller(el.firstElementChild) === el))
      ?.scrollBy({ top: dir[1] * 120 });
  }
}

let keyboardReady = false;
function setupKeyboard() {
  if (keyboardReady || typeof document === 'undefined') return;
  keyboardReady = true;
  document.addEventListener('keydown', onArrow, true);
  const style = document.createElement('style');
  style.textContent = '#exact-root :focus-visible { outline: 2px solid currentColor !important; outline-offset: -2px; }';
  document.head.append(style);
}

export function connect({ changed, agent }) {
  setupKeyboard();
  if (typeof changed === 'function') notifyChanged = changed;
  isAgent = Boolean(agent);
}

export async function later(request) {
  const op = request?.op ?? '';
  switch (op) {
    case 'ble_radio': {
      if (!bleState.connected || bleState.mode !== 'ble-nus' || request.connectionId !== connectionId || bleState.syncingContacts)
        throw new Error('Enlace NUS no disponible.');
      if (request.list) return { nodes: bleState.contacts.filter(c => c.publicKey && [2, 3].includes(c.type))
        .map(c => String(c.type) + c.publicKey) };
      if (!request.frame) return { frames: radioFrames.splice(0) };
      const frame = Uint8Array.from(request.frame);
      if (frame.length > 153 || ![2, 26, 50].includes(frame[0])) throw new Error('Trama no válida.');
      if (frame[0] === 26) { radioActive = true; radioFrames.length = 0; }
      await writeGatt(frame);
      return {};
    }
    case 'ble_status':
      return snapshotStatus();

    case 'ble_connect':
      return await connectBle();

    case 'ble_disconnect':
      connectAttempt++;
      if (bleState.device?.gatt?.connected) {
        bleState.device.gatt.disconnect();
      }
      cleanupDisconnect();
      return snapshotStatus();

    case 'ble_select_contact':
      bleState.selectedContactPk = String(request?.pkHex ?? '');
      for (const waiter of bleState.pendingSeq.values()) {
        if (waiter.contactPk !== bleState.selectedContactPk) stopResending(waiter);
      }
      notifyChanged('ble');
      notifyChanged('ble-ready');
      return snapshotStatus();

    case 'ble_refresh_contacts':
      if (bleState.connected && bleState.rxChar) {
        bleState.contacts = [];
        bleState.lastMod = 0;
        bleState.syncingContacts = true;
        bleState.syncReceived = 0;
        bleState.syncExpected = 0;
        bleState.incrementalSync = false;
        bleState.msgWaitingPending = false;
        saveCompanionCache();
        notifyChanged('ble');
        if (bleState.mode === 'ble-modem') {
          await requestContacts(new Uint8Array([MODEM_CMD_LIST_CONTACTS]));
        } else {
          await requestContacts(new Uint8Array([CMD_GET_CONTACTS]));
        }
      }
      return snapshotStatus();

    case 'ble_send_advert':
      if (!bleState.connected || !bleState.rxChar) {
        throw new Error('El Companion no está conectado por Bluetooth.');
      }
      if (bleState.mode !== 'ble-nus') {
        return { ok: true, message: 'Dual-BLE modem mode does not need NUS advert.' };
      }
      await writeGatt(new Uint8Array([CMD_SEND_SELF_ADVERT, request?.flood ? 1 : 0]));
      return { ok: true, message: 'Zero-hop advert sent from Companion.' };

    case 'ble_send_and_wait':
      return await sendAndWait(
        String(request?.line ?? ''),
        request?.seq ?? 1,
        typeof request?.timeoutMs === 'number' ? request.timeoutMs : 12000,
        request?.connectionId,
        request?.expectedContactPk,
      );

    default:
      throw new Error(`Unsupported BLE bridge op: ${op}`);
  }
}
