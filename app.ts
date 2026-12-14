import { RadioPanel } from './packages/bbs-core/radio-panel.ts';
import type { Answer, Result, Sources } from './app.contract.d.ts';
import {
  BbsAuthError,
  BbsClient,
  type BbsGameState,
  MEDIA_MAX_BYTES,
  MockTransport,
  NativeBleTransport,
  utf8Decode,
  utf8Encode,
} from './packages/bbs-core/index.ts';
import { mediaPreviewSource } from './packages/bbs-core/media-preview.ts';
import { buildGameView } from './packages/bbs-core/game-view.ts';
import {
  applyBlackjackReply,
  applyHangmanReply,
  applyWordleReply,
  blackjackView,
  hangmanView,
  newBlackjackSession,
  newHangmanSession,
  newWordleSession,
  wordleView,
} from './packages/bbs-core/doors-view.ts';

import { BbsCommunity, BbsCommunityError, type ProfileField } from './packages/bbs-core/community.ts';

export const grants = 'device.bluetooth purpose.bluetooth\nfs.read app:/tmp/picked';

const mockTransport = new MockTransport({ latencyMs: 0 });
const demoClient = new BbsClient(mockTransport, { timeoutMs: 45000 });

// The private demo is a separate node: its own transport, its own PASS session,
// so turning the demo private never authenticates the open demo.
// The private demo answers with the delay of a LoRa round trip, so the pending
// state of PASS is a real state of the demo and not only of a radio.
const demoPrivateLatencyMs = 40;
let demoPrivateClient = new BbsClient(
  new MockTransport({ latencyMs: demoPrivateLatencyMs, access: 'private' }),
  { timeoutMs: 45000 },
);
let demoMode: 'open' | 'private' | 'mail' = 'open';
let demoMailClient: BbsClient;

function currentDemoClient(): BbsClient {
  return demoMode === 'private' ? demoPrivateClient : demoMode === 'mail' ? demoMailClient : demoClient;
}

const communityLinkError = 'El enlace con la BBS no está listo. Reconectá y seleccioná un contacto BBS.';

// Non-display link status keys. The display copy lives in the Contract, so a
// dropped live link stays distinguishable from the offline demo.
const LINK_DROPPED = 'bleDisconnected';
const LINK_DEMO = 'demoOffline';
const LINK_IDLE = 'idle';

async function onCommunityLink<T>(native: NativeBridgeArg, operation: (community: BbsCommunity) => Promise<T>): Promise<T> {
  const client = await readyClient(native);
  if (!client) throw new BbsCommunityError('LINK_NOT_READY', communityLinkError);
  return operation(new BbsCommunity(client));
}

function communityError(err: unknown, fallback: string): string {
  noteAuthRefusal(err);
  return err instanceof BbsCommunityError || err instanceof RangeError ? err.message : fallback;
}

// Private-BBS gate of the link in place: opened by HELLO's `acc=private` or by a
// refusal carrying AUTH_REQ, and cleared whenever the link changes. The password
// itself is never kept here.
let privateGate = false;
let privateAuthenticated = false;

const loginLinkError = 'El enlace con la BBS no está listo. Reconectá y seleccioná un contacto BBS.';

function resetLogin(): void {
  privateGate = false;
  privateAuthenticated = false;
}

/** A private node refuses every other command with AUTH_REQ until PASS succeeds. */
function noteAuthRefusal(err: unknown): void {
  const code = err instanceof BbsAuthError ? err.code : err instanceof Error ? err.message : '';
  if (code.includes('AUTH_REQ')) privateGate = true;
}

let lastDoorReply = 'Elegí un minijuego para empezar.';
// What the screens draw of a door game; the node only answers one line per move.
let doorSessions = {
  wordle: newWordleSession(),
  hangman: newHangmanSession(),
  blackjack: newBlackjackSession(),
};
function resetDoorSessions(): void {
  doorSessions = { wordle: newWordleSession(), hangman: newHangmanSession(), blackjack: newBlackjackSession() };
}
let lastLinkError = '';
let lastLinkInfo = '';
const liveLinkError = 'Live BBS is unavailable. Reconnect and select a BBS contact before retrying.';

type NativeBridgeArg = Parameters<Sources['bbsStatus']>[3];

interface LiveLink {
  radio?: RadioPanel;
  names?: Map<string, string>;
  client: BbsClient;
  transport: NativeBleTransport;
  connectionId: number | undefined;
  invalidate(): void;
}

let link: LiveLink | 'disconnected' | null = null;
let linkIntent = 0;
let nextLiveSequence = 1;
let mailSessionEpoch = 0;
let mailSessionTarget = '';
let contactSelection: object | undefined;
let inboxIntent: { session: string; revision: number; page: number } | undefined;

function mailSessionKey(contact: string): string {
  const target = link === null ? demoMode : link === 'disconnected' ? 'disconnected' : `ble:${contact}`;
  // Returning to a previously selected node is a fresh inbox visit, not a cached page.
  if (mailSessionTarget !== target) {
    mailSessionTarget = target;
    ++mailSessionEpoch;
  }
  return String(mailSessionEpoch);
}

function replaceLink(next: typeof link): void {
  resetDoorSessions();
  if (link && link !== 'disconnected') link.invalidate();
  link = next;
  ++mailSessionEpoch;
  contactSelection = undefined;
  // A private session belongs to one link: swapping or dropping it forgets the gate.
  resetLogin();
}

function createLiveLink(native: NonNullable<NativeBridgeArg>, connectionId: number | undefined): LiveLink {
  const transport = new NativeBleTransport({ timeoutMs: 15000 });
  const lifetime = new AbortController();
  const client = new BbsClient(transport, { timeoutMs: 45000, nextSequence: () => nextLiveSequence++ });
  transport.setConnected(true);
  transport.setInvoker(async (request) => {
    // Only connectBleLink may open the picker, even if BbsClient tries to reconnect.
    if (request.op !== 'ble_send_and_wait' || lifetime.signal.aborted) {
      throw new Error(liveLinkError);
    }
    const reply = native.later({ ...request, connectionId });
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error(liveLinkError));
      lifetime.signal.addEventListener('abort', onAbort, { once: true });
      void Promise.resolve(reply).then(
        (result) => {
          lifetime.signal.removeEventListener('abort', onAbort);
          if (lifetime.signal.aborted) onAbort();
          else resolve(result);
        },
        (error) => {
          lifetime.signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
      if (lifetime.signal.aborted) onAbort();
    });
  });
  return {
    client,
    transport,
    connectionId,
    invalidate() {
      transport.setConnected(false);
      lifetime.abort();
    },
  };
}

function isCurrentLiveLink(current: LiveLink, snap: NativeBleSnapshot): boolean {
  if (link !== current || typeof snap?.connected !== 'boolean') return false;
  if (snap.connected && snap.connectionId === current.connectionId) return true;
  replaceLink('disconnected');
  return false;
}

function isAuthReq(err: unknown): boolean {
  const code = err instanceof BbsAuthError ? err.code : err instanceof Error ? err.message : '';
  return code.includes('AUTH_REQ');
}

/**
 * Reads through the link in place. A private node answers AUTH_REQ until PASS
 * succeeds, so that refusal opens the gate and leaves the screen empty instead of
 * failing the read.
 */
function guarded<T>(client: BbsClient, operation: () => Promise<T>, fallback: T): Promise<T> {
  return operation().catch((err: unknown) => {
    if (!isAuthReq(err)) throw err;
    noteAuthRefusal(err);
    return fallback;
  });
}

async function readyLink(native: NativeBridgeArg, expectedMailSession = ''): Promise<{
  client: BbsClient;
  target?: { transport: NativeBleTransport; contactPk: string };
} | null> {
  const matches = (contact: string) => !expectedMailSession ||
    (!contactSelection && expectedMailSession === mailSessionKey(contact));
  const current = link;
  if (native?.available) native.watch('ble-ready');
  if (current === null) return matches('') ? { client: currentDemoClient() } : null;
  if (current === 'disconnected' || !native?.available) return null;
  try {
    const snap = (await native.later({ op: 'ble_status' })) as NativeBleSnapshot;
    if (isCurrentLiveLink(current, snap) && !snap.syncingContacts) {
      const contactPk = snap.selectedContactPk;
      if (contactPk && matches(contactPk)) {
        return { client: current.client, target: { transport: current.transport, contactPk } };
      }
    }
  } catch {
    // A missing status is not proof of readiness or of a new Bluetooth session.
  }
  return null;
}

async function readyClient(native: NativeBridgeArg): Promise<BbsClient | null> {
  return (await readyLink(native))?.client ?? null;
}

interface NativeBleSnapshot {
  supported?: boolean;
  connected?: boolean;
  connectionId?: number;
  mode?: string;
  deviceName?: string;
  selectedContactPk?: string;
  selectedContactName?: string;
  syncingContacts?: boolean;
  syncProgressText?: string;
  bleTrace?: string;
  contacts?: { pkHex: string; name: string }[];
}

// The board-game words are app-owned copy, except the ones a pinned assertion fixes: the
// match's own kind (protocol `c`/`k`) and the detail line's `statusLabel`/`turnLabel`, which
// mirror what the firmware reports. `statusText` is the Spanish label the match list shows.
function gameStatusLabel(status: number): string {
  if (status === 1) return 'White Won';
  if (status === 2) return 'Black Won';
  if (status === 3) return 'Draw';
  return 'Active';
}

function gameStatusText(status: number): string {
  if (status === 1) return 'Ganan las blancas';
  if (status === 2) return 'Ganan las negras';
  if (status === 3) return 'Tablas';
  return 'En curso';
}

const sources: Sources = {
  loadRadioTargets: async ([active, session], _store, _storage, native) => {
    const current = link;
    if (!active || !native?.available || !current || current === 'disconnected' || current.connectionId == null) return [];
    try {
      const snap = await native.later({ op: 'ble_status' }) as NativeBleSnapshot;
      if (!isCurrentLiveLink(current, snap) || snap.mode !== 'ble-nus' || session !== String(mailSessionEpoch)) return [];
      const names = new Map((snap.contacts ?? []).map(c => [c.pkHex, c.name]));
      current.names = names;
      current.radio ??= new RadioPanel(async request => {
        if (link !== current) throw new Error('Cambió el enlace.');
        const result = await native.later(request);
        if (link !== current) throw new Error('Cambió el enlace.');
        return result;
      }, current.connectionId);
      const nodes = await current.radio.list();
      return nodes.map(id => ({ id, name: names.get(id.slice(1, 13)) || id.slice(1, 13), room: id[0] === '3' }));
    } catch { return []; }
  },
  radioAction: async ([id, operation, draft, session]) => {
    const current = link;
    const result = { id, session, sent: false, text: 'Volvé a conectar el Companion por NUS.' };
    if (!current || current === 'disconnected' || !current.radio || session !== String(mailSessionEpoch)) return result;
    try {
      const text = await current.radio.run(id, operation, draft, current.names ?? new Map());
      return { id, session, text, sent: operation === 'send' };
    } catch (error) {
      return { ...result, text: error instanceof Error ? error.message : 'El nodo no respondió.' };
    }
  },
  bbsStatus: async (_args, _store, _storage, native): Promise<Result<'bbsStatus'>> => {
    const current = link;
    let bleSnap: NativeBleSnapshot = { supported: false };
    if (native?.available) {
      native.watch('ble');
      try {
        bleSnap = (await native.later({ op: 'ble_status' })) as NativeBleSnapshot;
      } catch {
        // Keep defaults if page module is temporarily unavailable
      }
    }

    const bleSupported = Boolean(bleSnap.supported);
    const syncingContacts = Boolean(bleSnap.syncingContacts);
    const isBle = current !== null && current !== 'disconnected' && isCurrentLiveLink(current, bleSnap);
    const liveSelected = current !== null;
    const client = isBle ? current.client : currentDemoClient();
    const liveDisconnected = liveSelected && !isBle;
    const selectedContactPk = liveSelected ? String(isBle ? bleSnap.selectedContactPk ?? '' : '') : 'b0b0b0b0b001';
    const selectedContactName = liveSelected
      ? String(isBle ? bleSnap.selectedContactName ?? '' : '')
      : 'V43-Repeater-BBS (Demo)';
    const inboxSession = mailSessionKey(selectedContactPk);
    const demoMail = !liveSelected && demoMode === 'mail';
    const hasBleTarget = isBle && selectedContactPk.length > 0;
    const syncProgressText = String(bleSnap.syncProgressText ?? '');
    const contacts = isBle
      ? (bleSnap.contacts ?? []).map((c) => ({ pkHex: String(c.pkHex), name: String(c.name) }))
      : liveDisconnected ? [] : [{ pkHex: 'b0b0b0b0b001', name: 'V43-Repeater-BBS (Demo)' }];
    const bleLabel = `BLE (${bleSnap.mode || 'modem'})`;

    if (liveDisconnected) {
      return {
        nodeName: 'Companion BLE',
        motd: liveLinkError,
        unreadMail: 0,
        pendingTurns: 0,
        boardsCount: 0,
        transportLabel: 'BLE Disconnected',
        transportKey: LINK_DROPPED,
        inboxSession,
        demoMail,
        isBle: false,
        bleSupported,
        syncingContacts: false,
        syncProgressText: '',
        totalContactsCount: 0,
        selectedContactPk,
        selectedContactName,
        contacts,
        telemetryLine: 'Sin enlace de radio activo',
        linkError: lastLinkError || liveLinkError,
        linkInfo: '',
        bleTrace: String(bleSnap.bleTrace ?? ''),
        helloFailed: false,
        loginGate: privateGate,
        loginAuthenticated: privateAuthenticated,
      };
    }

    if (isBle && (syncingContacts || !hasBleTarget)) {
      return {
        nodeName: bleSnap.deviceName || 'BLE Companion',
        motd: syncingContacts
          ? syncProgressText || 'Sincronizando la tabla de contactos del Companion…'
          : 'Conectado por BLE. Elegí un contacto BBS para sincronizar.',
        unreadMail: 0,
        pendingTurns: 0,
        boardsCount: 0,
        transportLabel: bleLabel,
        transportKey: 'ble',
        inboxSession,
        demoMail,
        isBle: true,
        bleSupported,
        syncingContacts,
        syncProgressText,
        totalContactsCount: contacts.length,
        selectedContactPk,
        selectedContactName,
        contacts,
        telemetryLine: syncingContacts
          ? syncProgressText || `Recibidos ${contacts.length} contactos hasta ahora…`
          : 'Esperando que elijas un contacto del repetidor BBS',
        linkError: lastLinkError,
        linkInfo: lastLinkInfo,
        bleTrace: String(bleSnap.bleTrace ?? ''),
        helloFailed: false,
        loginGate: privateGate,
        loginAuthenticated: privateAuthenticated,
      };
    }

    const refreshBleTrace = async (): Promise<string> => {
      if (native?.available && isBle) {
        try {
          bleSnap = (await native.later({ op: 'ble_status' })) as NativeBleSnapshot;
        } catch {
          // Keep previous snapshot if trace refresh fails
        }
      }
      return String(bleSnap.bleTrace ?? '');
    };

    try {
      const info = await client.hello();
      // HELLO is answered by a private node too; `acc=private` is the first gate signal.
      if (info.access === 'private') privateGate = true;
      privateAuthenticated = client.authenticated;
      let telemetryLine = 'Simulador de demostración sin conexión';
      try {
        const node = await client.nodeInfo();
        telemetryLine = `${node.batteryMv} mV · SNR ${node.snrDb} dB · RSSI ${node.rssiDbm} dBm · ${node.neighbors} nbrs`;
      } catch {
        // Keep default telemetry string if NODE isn't supported yet
      }

      const bleTrace = await refreshBleTrace();
      return {
        nodeName: info.nodeName,
        motd: info.motd,
        unreadMail: info.unreadMail,
        pendingTurns: info.pendingTurns,
        boardsCount: info.boardsCount,
        transportLabel: isBle ? bleLabel : 'Demo Offline',
        transportKey: isBle ? 'ble' : LINK_DEMO,
        inboxSession,
        demoMail,
        isBle,
        bleSupported,
        syncingContacts: false,
        syncProgressText: '',
        totalContactsCount: contacts.length,
        selectedContactPk,
        selectedContactName,
        contacts,
        telemetryLine,
        linkError: lastLinkError,
        linkInfo: lastLinkInfo,
        bleTrace,
        helloFailed: false,
        loginGate: privateGate,
        loginAuthenticated: privateAuthenticated,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'HELLO failed';
      const bleTrace = await refreshBleTrace();
      return {
        nodeName: bleSnap.deviceName || 'BLE Companion',
        motd: 'El contacto elegido no respondió al saludo @B1:HELLO.',
        unreadMail: 0,
        pendingTurns: 0,
        boardsCount: 0,
        transportLabel: isBle ? bleLabel : 'Demo Offline',
        transportKey: isBle ? 'ble' : LINK_DEMO,
        isBle,
        bleSupported,
        syncingContacts: false,
        syncProgressText: '',
        totalContactsCount: contacts.length,
        selectedContactPk,
        selectedContactName,
        contacts,
        inboxSession,
        demoMail,
        telemetryLine: 'Sin respuesta @B1: del contacto elegido',
        linkError: lastLinkError || errMsg,
        linkInfo: lastLinkInfo,
        bleTrace,
        helloFailed: isBle,
        loginGate: privateGate,
        loginAuthenticated: privateAuthenticated,
      };
    }
  },

  connectBleLink: async (_args, _store, _storage, native): Promise<Result<'connectBleLink'>> => {
    lastLinkError = '';
    lastLinkInfo = '';
    if (!native?.available) {
      lastLinkError = 'El puente BLE nativo no está disponible en este dispositivo.';
      return { ok: false, error: lastLinkError };
    }
    const intent = ++linkIntent;
    try {
      const res = (await native.later({ op: 'ble_connect' })) as NativeBleSnapshot;
      if (intent !== linkIntent) return { ok: false, error: liveLinkError };
      const connected = Boolean(res?.connected);
      if (connected) replaceLink(createLiveLink(native, res.connectionId));
      else if (link !== null) replaceLink('disconnected');
      return { ok: connected, error: '' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'La conexión Bluetooth se canceló o falló.';
      if (intent !== linkIntent) return { ok: false, error: liveLinkError };
      lastLinkError = msg;
      return { ok: false, error: msg };
    }
  },

  useDemoLink: async ([pagedMail], _store, _storage, native): Promise<Result<'useDemoLink'>> => {
    lastLinkError = '';
    lastLinkInfo = '';
    ++linkIntent;
    replaceLink(null);
    if (native?.available) {
      try {
        await native.later({ op: 'ble_disconnect' });
      } catch {
        // Ignore disconnect errors when switching back to demo
      }
    }
    resetLogin();
    if (pagedMail === true) {
      demoMailClient = new BbsClient(new MockTransport({ mailPaging: true }), { timeoutMs: 45000 });
      demoMode = 'mail';
    } else {
      demoMode = 'open';
    }
    await currentDemoClient().connect();
    return { ok: true, error: '' };
  },

  selectBleContact: async ([pkHex], _store, _storage, native): Promise<Result<'selectBleContact'>> => {
    lastLinkError = '';
    lastLinkInfo = '';
    if (native?.available) {
      // The native connection ID does not change when choosing another BBS.
      // Invalidate before the bridge can change its destination, not on acknowledgement.
      const selection = {};
      ++mailSessionEpoch;
      contactSelection = selection;
      const current = link;
      if (current && current !== 'disconnected') current.transport.requestSession = {};
      try {
        await native.later({ op: 'ble_select_contact', pkHex });
        if (current && current !== 'disconnected' && link === current && contactSelection === selection) {
          replaceLink(createLiveLink(native, current.connectionId));
        }
      } finally {
        if (contactSelection === selection) contactSelection = undefined;
      }
    }
    return { ok: true, error: '' };
  },

  refreshBleContacts: async (_args, _store, _storage, native): Promise<Result<'refreshBleContacts'>> => {
    lastLinkError = '';
    lastLinkInfo = '';
    if (native?.available) {
      await native.later({ op: 'ble_refresh_contacts' });
    }
    return { ok: true, error: '' };
  },

  sendCompanionAdvert: async (_args, _store, _storage, native): Promise<Result<'sendCompanionAdvert'>> => {
    lastLinkError = '';
    lastLinkInfo = '';
    if (!native?.available) {
      lastLinkError = 'El puente BLE nativo no está disponible en este dispositivo.';
      return { ok: false, error: lastLinkError };
    }
    try {
      await native.later({ op: 'ble_send_advert', flood: false });
      lastLinkInfo = 'Aviso de un salto enviado. Esperá 2 s y tocá Actualizar o volvé a elegir la BBS.';
      return { ok: true, error: '' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'No se pudo pedir el aviso al Companion.';
      lastLinkError = msg;
      return { ok: false, error: msg };
    }
  },

  loadCommunityWall: async ([active, requestedPage], _store, _storage, native): Promise<Result<'loadCommunityWall'>> => {
    const empty = { page: 1, totalPages: 1, entries: [] };
    if (!active) return { ...empty, error: '' };
    try {
      const wall = await onCommunityLink(native, (community) => community.listWall(requestedPage));
      const totalPages = Math.max(1, wall.totalPages);
      // Firmware may echo the requested page even when it clamps the slice.
      return { ...wall, page: Math.max(1, Math.min(wall.page, totalPages)), totalPages,
        entries: wall.entries.map((entry) => ({ ...entry, id: String(entry.id) })), error: '' };
    } catch (err) {
      return { ...empty, error: communityError(err, 'No se pudo cargar el muro.') };
    }
  },

  publishCommunityWall: async ([message], _store, _storage, native): Promise<Result<'publishCommunityWall'>> => {
    try {
      await onCommunityLink(native, (community) => community.postWall(message));
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: communityError(err, 'No se pudo confirmar la publicación.') };
    }
  },

  loadCommunityPoll: async ([active], _store, _storage, native): Promise<Result<'loadCommunityPoll'>> => {
    const empty = { id: '', question: '', options: [] };
    if (!active) return { ...empty, error: '' };
    try {
      const poll = await onCommunityLink(native, (community) => community.latestPoll());
      return poll ? {
        id: String(poll.id), question: poll.question,
        options: poll.options.map((option) => ({ ...option, id: String(option.id) })),
        error: '',
      } : { ...empty, error: '' };
    } catch (err) {
      return { ...empty, error: communityError(err, 'No se pudo cargar la encuesta.') };
    }
  },

  voteCommunityPoll: async ([pollId, optionId], _store, _storage, native): Promise<Result<'voteCommunityPoll'>> => {
    try {
      await onCommunityLink(native, (community) => community.vote(Number(pollId), Number(optionId)));
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: communityError(err, 'No se pudo confirmar el voto.') };
    }
  },

  saveCommunityProfile: async ([field, value], _store, _storage, native): Promise<Result<'saveCommunityProfile'>> => {
    try {
      if (field !== 'nick' && field !== 'bio' && field !== 'lang' && field !== 'notify') {
        return { message: 'El campo del perfil no es válido.', ok: false };
      }
      const key: ProfileField = field;
      const receipt = await onCommunityLink(native, (community) => community.updateProfile(key, value.trim()));
      const message = key === 'nick' ? `Alias guardado: ${receipt}`
        : key === 'bio' ? 'Biografía guardada. La BBS no devuelve el texto que guardó.'
        : key === 'lang' ? (receipt === 'es' ? 'Idioma del perfil guardado: español.'
          : receipt === 'en' ? 'Idioma del perfil guardado: inglés.' : 'Cambio de idioma confirmado.')
        : receipt === 'on' ? 'Notificaciones activadas.'
          : receipt === 'off' ? 'Notificaciones desactivadas.' : 'Cambio de notificaciones confirmado.';
      return { message, ok: true };
    } catch (err) {
      return { message: communityError(err, 'No se pudo confirmar el cambio del perfil.'), ok: false };
    }
  },

  signInPrivate: async ([password], _store, _storage, native): Promise<Result<'signInPrivate'>> => {
    const client = await readyClient(native);
    if (!client) return { gate: privateGate, authenticated: false, message: loginLinkError };
    try {
      // One PASS frame, once, on the session-safe client. Never retried here.
      await client.pass(password);
      privateAuthenticated = true;
      return { gate: privateGate, authenticated: true, message: '' };
    } catch (err) {
      privateAuthenticated = false;
      noteAuthRefusal(err);
      const message = err instanceof RangeError
        ? err.message
        : err instanceof BbsAuthError
          ? err.message
          : 'La BBS rechazó la contraseña.';
      return { gate: privateGate, authenticated: false, message };
    }
  },

  useDemoPrivateLink: async (_args, _store, _storage, native): Promise<Result<'useDemoPrivateLink'>> => {
    lastLinkError = '';
    lastLinkInfo = '';
    ++linkIntent;
    replaceLink(null);
    if (native?.available) {
      try {
        await native.later({ op: 'ble_disconnect' });
      } catch {
        // Ignore disconnect errors when switching back to the demo
      }
    }
    // A fresh private demo node, so a link switched back here never keeps a session.
    demoMode = 'private';
    demoPrivateClient = new BbsClient(
      new MockTransport({ latencyMs: demoPrivateLatencyMs, access: 'private' }),
      { timeoutMs: 45000 },
    );
    await demoPrivateClient.connect();
    return { ok: true, error: '' };
  },

  loadBoards: async (_args, _store, _storage, native): Promise<Result<'loadBoards'>> => {
    const client = await readyClient(native);
    if (!client) return [];
    const boards = await guarded(client, () => client.listBoards(), []);
    return boards.map((b) => ({
      id: String(b.id),
      name: b.name,
      postCount: b.postCount,
    }));
  },

  loadBulletins: async (_args, _store, _storage, native): Promise<Result<'loadBulletins'>> => {
    const client = await readyClient(native);
    if (!client) return [];
    const items = await guarded(client, () => client.listBulletins(), []);
    return items.map((b) => ({
      id: String(b.id),
      key: b.key,
      title: b.title,
    }));
  },

  loadBulletinDetail: async ([bulletinId], _store, _storage, native): Promise<Result<'loadBulletinDetail'>> => {
    const client = bulletinId ? await readyClient(native) : null;
    if (!client) return { id: '', title: '', body: '' };
    const detail = await client.readBulletin(Number(bulletinId));
    return {
      id: String(detail.id),
      title: detail.title,
      body: detail.body,
    };
  },

  loadBoardPosts: async ([boardId, requestedPage = 1, session, detailPage], _store, _storage, native): Promise<Result<'loadBoardPosts'>> => {
    const empty = { boardId, session: session ?? '', page: 0, totalPages: 0, entries: [] };
    const ready = boardId && session !== '' ? await readyLink(native, session) : null;
    if (!ready) return empty;
    const { client, target } = ready;
    const sendLine = target ? (line: string) => target.transport.sendLine(line, target.contactPk) : undefined;
    const id = Number(boardId);
    const requested = detailPage ? Number(detailPage) : Number(requestedPage);
    const result = await guarded(client, async () => {
      const first = await client.readBoardPage(id, requested, sendLine);
      return requested > first.totalPages && first.totalPages >= 1
        ? client.readBoardPage(id, first.totalPages, sendLine)
        : first;
    }, empty);
    return {
      boardId,
      session: session ?? '',
      page: result.page,
      totalPages: result.totalPages,
      entries: result.entries.map((p) => ({
        id: String(p.seq),
        author: p.author,
        text: p.text,
        pinned: p.pinned,
      })),
    };
  },

  loadPostDeletePermission: async ([active, session], _store, _storage, native): Promise<Result<'loadPostDeletePermission'>> => {
    const ready = active && session ? await readyLink(native, session) : null;
    if (!ready?.target) return { session, allowed: false };
    const { client, target } = ready;
    const sendLine = (line: string) => target.transport.sendLine(line, target.contactPk);
    const allowed = await client.isSysOp(sendLine).catch(() => false);
    return { session, allowed };
  },

  deleteBoardPost: async ([boardId, postId, session], _store, _storage, native): Promise<Result<'deleteBoardPost'>> => {
    const ready = session ? await readyLink(native, session) : null;
    if (!ready?.target) return { ok: false, error: 'Cambió la conexión con la BBS.' };
    const { client, target } = ready;
    const sendLine = async (line: string) => {
      if (contactSelection || session !== String(mailSessionEpoch)) {
        throw new Error('Cambió la conexión con la BBS.');
      }
      await target.transport.sendLine(line, target.contactPk);
    };
    try {
      await client.deleteBoardPost(Number(boardId), Number(postId), sendLine);
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'No se pudo borrar la publicación.' };
    }
  },

  postToBoard: async ([boardId, message], _store, _storage, native): Promise<Result<'postToBoard'>> => {
    const text = message.trim();
    if (!text) return { ok: false, error: 'Escribí un mensaje antes de enviarlo.' };
    const client = await readyClient(native);
    if (!client) return { ok: false, error: liveLinkError };
    try {
      await client.postBoard(Number(boardId || 1), text);
      return { ok: true, error: '' };
    } catch (err) {
      noteAuthRefusal(err);
      return { ok: false, error: err instanceof Error ? err.message : 'No se pudo publicar el mensaje.' };
    }
  },

  loadMail: async ([requestedPage = 1, inboxSession = '', revision], _store, _storage, native): Promise<Result<'loadMail'>> => {
    const empty = { page: 0, totalPages: 0, entries: [] };
    if (contactSelection) return empty;
    const ready = await readyLink(native, inboxSession);
    if (!ready || contactSelection || (inboxSession && inboxSession !== String(mailSessionEpoch))) return empty;
    const { client, target } = ready;
    // Pin both the requested page and any clamp to this operation's ready snapshot.
    const sendLine = target ? (line: string) => target.transport.sendLine(line, target.contactPk) : undefined;
    const epoch = mailSessionEpoch;
    // Refreshes reuse the resolved page. An explicit navigation action supplies a new revision.
    let intent: typeof inboxIntent;
    if (inboxSession && revision !== undefined) {
      if (inboxIntent?.session !== inboxSession || inboxIntent.revision !== revision) {
        inboxIntent = { session: inboxSession, revision, page: Number(requestedPage) };
      }
      intent = inboxIntent;
    }
    const requestPage = intent?.page ?? Number(requestedPage);
    const result = await guarded(client, async () => {
      try {
        const page = await client.listMailPage(requestPage, sendLine);
        if (epoch !== mailSessionEpoch) return empty;
        // A deletion can remove the last page while the requested number stays in the resource key.
        if (page.totalPages > 0 && page.page > page.totalPages) {
          return await client.listMailPage(page.totalPages, sendLine);
        }
        return page;
      } catch (error) {
        if (epoch !== mailSessionEpoch) return empty;
        throw error;
      }
    }, empty);
    if (epoch !== mailSessionEpoch) return empty;
    if (intent && inboxIntent === intent && intent.page === requestPage && result.page >= 1 && result.page <= result.totalPages) {
      intent.page = result.page;
    }
    return { ...result, entries: result.entries.map((entry) => ({ ...entry, id: String(entry.id) })) };
  },

  loadMailDetail: async ([mailId], _store, _storage, native): Promise<Result<'loadMailDetail'>> => {
    const client = mailId ? await readyClient(native) : null;
    if (!client) return { id: '', from: '', body: '' };
    const detail = await client.readMail(Number(mailId));
    return {
      id: String(detail.id),
      from: detail.from,
      body: detail.body,
    };
  },

  loadBbsUsers: async (_args, _store, _storage, native): Promise<Result<'loadBbsUsers'>> => {
    const client = await readyClient(native);
    if (!client) return [];
    try {
      const users = await client.listUsers(1);
      return users.map((u) => ({
        handle: u.handle,
        isSysOp: u.isSysOp,
      }));
    } catch {
      return [];
    }
  },

  sendMailMsg: async ([to, message], _store, _storage, native): Promise<Result<'sendMailMsg'>> => {
    const recipient = to.trim();
    const text = message.trim();
    if (!recipient || !text) {
      return { ok: false, error: 'Recipient and message are required.' };
    }
    const client = await readyClient(native);
    if (!client) return { ok: false, error: liveLinkError };
    try {
      await client.sendMail(recipient, text);
      return { ok: true, error: '' };
    } catch (err) {
      noteAuthRefusal(err);
      const raw = err instanceof Error ? err.message : 'Failed to send mail.';
      const error = raw.includes('NOT_FOUND')
        ? 'Recipient is not registered on this BBS yet. Pick a registered user below (users register automatically after their first message to the BBS).'
        : raw;
      return { ok: false, error };
    }
  },

  deleteMailMsg: async ([mailId], _store, _storage, native): Promise<Result<'deleteMailMsg'>> => {
    const client = await readyClient(native);
    if (!client) return { ok: false, error: liveLinkError };
    try {
      await client.deleteMail(Number(mailId || 0));
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Failed to delete mail.' };
    }
  },

  loadGames: async (_args, _store, _storage, native): Promise<Result<'loadGames'>> => {
    const client = await readyClient(native);
    if (!client) return [];
    const list = await guarded(client, () => client.listGames(), []);
    return list.map((g) => ({
      id: String(g.id),
      kind: g.kind,
      kindLabel: g.kind === 'c' ? 'Ajedrez' : 'Damas',
      opponent: g.opponent,
      myTurn: g.myTurn,
      statusLabel: gameStatusLabel(g.status),
      statusText: gameStatusText(g.status),
    }));
  },

  createGame: async ([kind, opponent = '', side = 'w'], _store, _storage, native): Promise<Result<'createGame'>> => {
    // The node resolves the handle or key prefix. Only reject unsafe wire input here.
    if (/[:\x00-\x1f\x7f]/.test(opponent)) {
      return { ok: false, error: 'Ingresá un indicativo o prefijo de clave pública válido.' };
    }
    if (side !== 'w' && side !== 'b') return { ok: false, error: 'Elegí blancas o negras.' };
    const opponentToken = opponent.trim() || 'bot';
    // Firmware's opp_tok[24] reserves one byte for the C-string terminator.
    let bytes = 0;
    for (const char of opponentToken) {
      const codePoint = char.codePointAt(0)!;
      bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
      if (bytes > 23) {
        return { ok: false, error: 'El rival no puede superar los 23 bytes en UTF-8. Acortá el indicativo o el prefijo.' };
      }
    }
    const client = await readyClient(native);
    if (!client) return { ok: false, error: liveLinkError };
    try {
      const k = kind === 'k' ? 'k' : 'c';
      const created = await client.newGame(k, opponentToken, side);
      return { ok: true, error: `${created.kind}:${created.id}` };
    } catch {
      return { ok: false, error: 'La BBS no pudo crear la partida. Revisá el rival y volvé a intentar.' };
    }
  },

  loadGameDetail: async ([kind, idStr], _store, _storage, native): Promise<Result<'loadGameDetail'>> => {
    const client = idStr ? await readyClient(native) : null;
    if (!client) {
      return {
        id: '',
        kind: 'c',
        title: 'Elegí una partida',
        statusLabel: 'Sin partida',
        turnLabel: '-',
        sideLabel: '-',
        lastMove: '-',
        active: false,
        rows: [],
        legalKnown: true,
        flipped: false,
        myTurn: false,
        inCheck: false,
        capturedByMe: [],
        capturedByThem: [],
        advantage: 0,
        banner: '',
        bannerTone: 'info',
        mySide: 'w',
      };
    }
    const k = kind === 'k' ? 'k' : 'c';
    const id = Number(idStr);
    const g = await client.gameState(k, id);
    const view = buildGameView(g);
    return {
      id: String(g.id),
      kind: g.kind,
      title: `${g.kind === 'c' ? 'Ajedrez' : 'Damas'} #${g.id}`,
      statusLabel: gameStatusLabel(g.status),
      turnLabel: g.turn === 'w' ? 'White' : 'Black',
      sideLabel: g.mySide === 'w' ? 'Blancas' : 'Negras',
      lastMove: g.lastMove,
      active: g.status === 0,
      rows: view.rows,
      legalKnown: view.legalKnown,
      flipped: view.flipped,
      myTurn: view.myTurn,
      inCheck: view.inCheck,
      capturedByMe: view.capturedByMe,
      capturedByThem: view.capturedByThem,
      advantage: view.advantage,
      banner: view.banner,
      bannerTone: view.bannerTone,
      mySide: g.mySide,
    };
  },

  submitGameMove: async ([kind, idStr, moveStr], _store, _storage, native): Promise<Result<'submitGameMove'>> => {
    const k = kind === 'k' ? 'k' : 'c';
    const mv = moveStr.trim();
    if (!mv) return { ok: false, error: 'Elegí las casillas o escribí un movimiento.' };
    const client = await readyClient(native);
    if (!client) return { ok: false, error: liveLinkError };
    try {
      await client.gameMove(k, Number(idStr || 1), mv);
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'No se pudo enviar el movimiento.' };
    }
  },

  resignGame: async ([kind, idStr], _store, _storage, native): Promise<Result<'resignGame'>> => {
    const k = kind === 'k' ? 'k' : 'c';
    const client = await readyClient(native);
    if (!client) return { ok: false, error: liveLinkError };
    try {
      await client.gameResign(k, Number(idStr || 1));
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'No se pudo abandonar la partida.' };
    }
  },

  loadDoorsPanel: async ([rankingKind], _store, _storage, native): Promise<Result<'loadDoorsPanel'>> => {
    const client = await readyClient(native);
    if (!client) return { lastReply: lastDoorReply, hof: [] };
    const kind = rankingKind === 'chess' || rankingKind === 'checkers' ? rankingKind : 'doors';
    const hof = await guarded(client, () => client.listHof(kind), []);
    return {
      lastReply: lastDoorReply,
      hof: hof.map((h) => ({ handle: h.handle, score: h.score })),
    };
  },

  loadWordle: async ([draft = '']): Promise<Result<'loadWordle'>> => wordleView(doorSessions.wordle, draft),

  loadHangman: async (): Promise<Result<'loadHangman'>> => hangmanView(doorSessions.hangman),

  loadBlackjack: async (): Promise<Result<'loadBlackjack'>> => blackjackView(doorSessions.blackjack),

  playDoor: async ([game, arg], _store, _storage, native): Promise<Result<'playDoor'>> => {
    const g = game === 'hangman' ? 'hangman' : game === 'bj' ? 'bj' : 'wordle';
    const client = await readyClient(native);
    if (!client) return { ok: false, error: liveLinkError };
    try {
      const sent = arg.trim();
      lastDoorReply = await client.doorAction(g, sent);
      if (g === 'wordle') applyWordleReply(doorSessions.wordle, sent, lastDoorReply);
      else if (g === 'hangman') applyHangmanReply(doorSessions.hangman, sent, lastDoorReply);
      else applyBlackjackReply(doorSessions.blackjack, lastDoorReply);
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'No se pudo enviar el comando del minijuego.' };
    }
  },

  loadFeeds: async (_args, _store, _storage, native): Promise<Result<'loadFeeds'>> => {
    const client = await readyClient(native);
    if (!client) {
      return {
        weatherLoc: '-',
        tempText: '-',
        windText: '-',
        solarSummary: '-',
        bandsSummary: '-',
        newsSource: '-',
        headlines: [],
      };
    }
    const snap = await guarded(client, () => client.feeds(), null);
    if (!snap) {
      return {
        weatherLoc: '-', tempText: '-', windText: '-', solarSummary: '-', bandsSummary: '-',
        newsSource: '-', headlines: [],
      };
    }
    const tempC = (snap.weather.tempTenthsC / 10).toFixed(1);
    const windKmh = (snap.weather.windTenthsKmh / 10).toFixed(1);
    return {
      weatherLoc: snap.weather.location,
      tempText: `${tempC} °C · ${snap.weather.humidity}% HR`,
      windText: `Viento ${windKmh} km/h · Precipitación ${snap.weather.precipPct}%`,
      solarSummary: `SFI ${snap.solar.sfi} · SN ${snap.solar.sunspots} · A=${snap.solar.aIndex} K=${snap.solar.kIndex} · ${snap.solar.xray}`,
      bandsSummary: `80m ${snap.solar.band80m} · 20m ${snap.solar.band20m} · 15m ${snap.solar.band15m}`,
      newsSource: snap.news.source,
      headlines: snap.news.headlines.map((h) => `#${h.id} ${h.title}`),
    };
  },

  loadMediaList: async ([page], _store, _storage, native): Promise<Result<'loadMediaList'>> => {
    const empty = { page: 1, totalPages: 1, items: [] };
    const client = await readyClient(native);
    if (!client) return empty;
    if (link !== null) return empty;
    const result = await guarded(client, () => client.mediaListPage(page), empty);
    return { ...result, items: result.items.map((m) => ({ ...m, id: String(m.id) })) };
  },

  downloadMedia: async ([mediaId, session], _store, _storage, native): Promise<Result<'downloadMedia'>> => {
    const empty = {
      id: '', title: '', author: '', kind: '', sizeBytes: 0, crcHex: '', crcOk: false,
      previewSrc: '', previewLines: [], error: '',
    };
    if (!mediaId || link !== null) return empty;
    const ready = await readyLink(native, session);
    if (!ready) return empty;
    const { client, target } = ready;
    const epoch = mailSessionEpoch;
    const sendLine = target ? (line: string) => target.transport.sendLine(line, target.contactPk) : undefined;
    try {
      const dl = await client.mediaDownload(Number(mediaId), sendLine);
      if (epoch !== mailSessionEpoch) return empty;
      return {
        id: String(dl.info.id),
        title: dl.info.title,
        author: dl.info.author,
        kind: dl.info.kind,
        sizeBytes: dl.info.sizeBytes,
        crcHex: dl.actualCrcHex,
        crcOk: dl.crcOk,
        previewSrc: dl.crcOk ? mediaPreviewSource(dl.info.kind, dl.bytes) : '',
        previewLines: dl.crcOk && dl.info.kind === 'ansi' ? utf8Decode(dl.bytes).split('\n').map((text, idx) => ({
          id: String(idx),
          text: (text || ' ').replace(/ /g, '\u00a0'),
        })) : [],
        error: '',
      };
    } catch (error) {
      if (epoch !== mailSessionEpoch) return empty;
      if (isAuthReq(error)) noteAuthRefusal(error);
      return { ...empty, error: error instanceof Error ? error.message : 'No se pudo descargar el archivo.' };
    }
  },

  uploadMedia: async ([kind, title, content, path, pickedSize, session], _store, storage, native): Promise<Result<'uploadMedia'>> => {
    const cleanTitle = title.trim();
    if (!cleanTitle) return { ok: false, error: 'Escribí un título.' };
    if (kind !== 'ansi' && kind !== 'img' && kind !== 'aud') {
      return { ok: false, error: 'Elegí texto ANSI, imagen BMP o audio WAV.' };
    }
    if (kind !== 'ansi' && link !== null) return { ok: false, error: 'La subida de BMP y WAV está disponible en la demostración.' };
    const sizeError = `El archivo debe tener entre 1 y ${MEDIA_MAX_BYTES} bytes.`;
    const intent = linkIntent;
    const ready = await readyLink(native, session);
    if (!ready || intent !== linkIntent) return { ok: false, error: liveLinkError };
    const { client, target } = ready;
    const epoch = mailSessionEpoch;
    const sendLine = target ? async (line: string) => {
      if (epoch !== mailSessionEpoch || intent !== linkIntent) throw new Error(liveLinkError);
      return target.transport.sendLine(line, target.contactPk);
    } : undefined;
    try {
      let bytes: Uint8Array;
      if (kind === 'ansi') {
        if (!content.trim()) return { ok: false, error: 'Escribí el contenido ANSI.' };
        bytes = utf8Encode(content);
      } else {
        const leaf = path.slice('app:/tmp/picked/'.length);
        if (!path.startsWith('app:/tmp/picked/') || !/^[A-Za-z0-9._-]+$/.test(leaf) || leaf === '.' || leaf === '..') {
          return { ok: false, error: 'Elegí el archivo con el selector.' };
        }
        if (!Number.isInteger(pickedSize) || pickedSize < 1 || pickedSize > MEDIA_MAX_BYTES) {
          return { ok: false, error: sizeError };
        }
        bytes = new Uint8Array(await storage.fs.readRange(path, 0, MEDIA_MAX_BYTES + 1));
        if (intent !== linkIntent || epoch !== mailSessionEpoch || contactSelection) {
          return { ok: false, error: liveLinkError };
        }
        if (bytes.length < 1 || bytes.length > MEDIA_MAX_BYTES) return { ok: false, error: sizeError };
        if (!mediaPreviewSource(kind, bytes)) {
          return { ok: false, error: kind === 'img' ? 'Elegí un BMP de 24 bits sin compresión.' : 'Elegí un WAV con audio PCM.' };
        }
      }
      const id = await client.mediaUpload(kind, cleanTitle, bytes, undefined, sendLine);
      return { ok: true, error: String(id) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'No se pudo subir el archivo.' };
    }
  },

  deleteMediaItem: async ([mediaId], _store, _storage, native): Promise<Result<'deleteMediaItem'>> => {
    const client = await readyClient(native);
    if (!client) return { ok: false, error: liveLinkError };
    try {
      await client.mediaDelete(Number(mediaId || 0));
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Media delete failed.' };
    }
  },
};

export const answer: Answer = (source, args, store, storage, native) => {
  return sources[source](args, store, storage, native);
};
