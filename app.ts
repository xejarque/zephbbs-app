import type { Answer, Result, Sources } from './app.contract.d.ts';
import {
  BbsClient,
  type BbsGameState,
  CHESS_GLYPHS,
  MockTransport,
  NativeBleTransport,
  expandCheckersBoard,
  expandChessFen,
  utf8Decode,
  utf8Encode,
} from './bbs-core/index.ts';

export const grants = 'device.bluetooth purpose.bluetooth';

const mockTransport = new MockTransport({ latencyMs: 0 });
const nativeBleTransport = new NativeBleTransport({ timeoutMs: 15000 });
const client = new BbsClient(mockTransport, { timeoutMs: 45000 });

let lastDoorReply = 'Pick Wordle, Hangman, or Blackjack below.';
let lastLinkError = '';
let lastLinkInfo = '';
let bleReadyForB1 = false;
const liveLinkError = 'Live BBS is unavailable. Reconnect and select a BBS contact before retrying.';

type NativeBridgeArg = Parameters<Sources['bbsStatus']>[3];

async function ensureBleReady(native: NativeBridgeArg): Promise<boolean> {
  if (native?.available) {
    native.watch('ble-ready');
  }
  if (client.transport !== nativeBleTransport) {
    return true;
  }
  if (native?.available) {
    try {
      const snap = (await native.later({ op: 'ble_status' })) as NativeBleSnapshot;
      const connected = Boolean(snap?.connected);
      nativeBleTransport.setConnected(connected);
      bleReadyForB1 = Boolean(
        connected && !snap?.syncingContacts && snap?.selectedContactPk,
      );
    } catch {
      nativeBleTransport.setConnected(false);
      bleReadyForB1 = false;
    }
  } else {
    nativeBleTransport.setConnected(false);
    bleReadyForB1 = false;
  }
  return bleReadyForB1;
}

interface NativeBleSnapshot {
  supported?: boolean;
  connected?: boolean;
  mode?: string;
  deviceName?: string;
  selectedContactPk?: string;
  selectedContactName?: string;
  syncingContacts?: boolean;
  syncProgressText?: string;
  bleTrace?: string;
  contacts?: { pkHex: string; name: string }[];
}

function buildBoardRows(game: BbsGameState) {
  const cells =
    game.kind === 'c'
      ? expandChessFen(game.fenOrBoard)
      : expandCheckersBoard(game.fenOrBoard);

  const rows: {
    rankLabel: string;
    cells: {
      coord: string;
      dark: boolean;
      glyph: string;
      isWhitePiece: boolean;
      ariaLabel: string;
    }[];
  }[] = [];

  for (let r = 0; r < 8; r++) {
    const rowCells = cells.slice(r * 8, (r + 1) * 8).map((c) => {
      let glyph = '';
      if (c.piece) {
        if (game.kind === 'c') {
          glyph = CHESS_GLYPHS[c.piece] ?? c.piece;
        } else {
          glyph = c.piece === 'W' || c.piece === 'B' ? '♛' : '●';
        }
      }
      const isWhitePiece = c.piece ? c.piece === c.piece.toUpperCase() : true;
      const ariaLabel = c.piece ? `${c.coord} ${c.piece}` : `${c.coord} empty`;
      return {
        coord: c.coord,
        dark: c.dark,
        glyph,
        isWhitePiece,
        ariaLabel,
      };
    });
    rows.push({ rankLabel: String(8 - r), cells: rowCells });
  }
  return rows;
}

function gameStatusLabel(status: number): string {
  if (status === 1) return 'White Won';
  if (status === 2) return 'Black Won';
  if (status === 3) return 'Draw';
  return 'Active';
}

const sources: Sources = {
  bbsStatus: async (_args, _store, _storage, native): Promise<Result<'bbsStatus'>> => {
    let bleSnap: NativeBleSnapshot = { supported: false, connected: false };
    if (native?.available) {
      native.watch('ble');
      try {
        bleSnap = (await native.later({ op: 'ble_status' })) as NativeBleSnapshot;
      } catch {
        // Keep defaults if page module is temporarily unavailable
      }
    }

    const bleSupported = Boolean(bleSnap.supported);
    const bleConnected = Boolean(bleSnap.connected);
    const syncingContacts = Boolean(bleSnap.syncingContacts);
    nativeBleTransport.setConnected(bleConnected);
    const liveSelected = client.transport === nativeBleTransport;
    const isBle = liveSelected && bleConnected;
    const liveDisconnected = liveSelected && !isBle;
    const selectedContactPk = liveSelected ? String(isBle ? bleSnap.selectedContactPk ?? '' : '') : 'b0b0b0b0b001';
    const selectedContactName = liveSelected
      ? String(isBle ? bleSnap.selectedContactName ?? '' : '')
      : 'V43-Repeater-BBS (Demo)';
    const hasBleTarget = isBle && selectedContactPk.length > 0;
    bleReadyForB1 = isBle && !syncingContacts && hasBleTarget;
    const syncProgressText = String(bleSnap.syncProgressText ?? '');
    const contacts = isBle
      ? (bleSnap.contacts ?? []).map((c) => ({ pkHex: String(c.pkHex), name: String(c.name) }))
      : liveDisconnected ? [] : [{ pkHex: 'b0b0b0b0b001', name: 'V43-Repeater-BBS (Demo)' }];
    const bleLabel = `BLE (${bleSnap.mode || 'modem'})`;

    if (liveDisconnected) {
      return {
        nodeName: 'BLE Companion',
        motd: liveLinkError,
        unreadMail: 0,
        pendingTurns: 0,
        boardsCount: 0,
        transportLabel: 'BLE Disconnected',
        isBle: false,
        bleSupported,
        syncingContacts: false,
        syncProgressText: '',
        totalContactsCount: 0,
        selectedContactPk,
        selectedContactName,
        contacts,
        telemetryLine: 'No live radio link',
        linkError: lastLinkError || liveLinkError,
        linkInfo: '',
        bleTrace: String(bleSnap.bleTrace ?? ''),
      };
    }

    if (isBle && (syncingContacts || !hasBleTarget)) {
      return {
        nodeName: bleSnap.deviceName || 'BLE Companion',
        motd: syncingContacts
          ? syncProgressText || 'Syncing contact table from Companion...'
          : 'Connected via BLE. Select a BBS contact to sync.',
        unreadMail: 0,
        pendingTurns: 0,
        boardsCount: 0,
        transportLabel: bleLabel,
        isBle: true,
        bleSupported,
        syncingContacts,
        syncProgressText,
        totalContactsCount: contacts.length,
        selectedContactPk,
        selectedContactName,
        contacts,
        telemetryLine: syncingContacts
          ? syncProgressText || `Received ${contacts.length} contacts so far...`
          : 'Waiting for Repeater BBS contact selection',
        linkError: lastLinkError,
        linkInfo: lastLinkInfo,
        bleTrace: String(bleSnap.bleTrace ?? ''),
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
      let telemetryLine = 'Offline demo simulator';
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
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'HELLO failed';
      const bleTrace = await refreshBleTrace();
      return {
        nodeName: bleSnap.deviceName || 'BLE Companion',
        motd: 'Target contact did not answer @B1:HELLO.',
        unreadMail: 0,
        pendingTurns: 0,
        boardsCount: 0,
        transportLabel: isBle ? bleLabel : 'Demo Offline',
        isBle,
        bleSupported,
        syncingContacts: false,
        syncProgressText: '',
        totalContactsCount: contacts.length,
        selectedContactPk,
        selectedContactName,
        contacts,
        telemetryLine: 'No @B1: reply from selected contact',
        linkError: lastLinkError || errMsg,
        linkInfo: lastLinkInfo,
        bleTrace,
      };
    }
  },

  connectBleLink: async (_args, _store, _storage, native): Promise<Result<'connectBleLink'>> => {
    lastLinkError = '';
    lastLinkInfo = '';
    if (!native?.available) {
      lastLinkError = 'Native BLE bridge is unavailable.';
      return { ok: false, error: lastLinkError };
    }
    try {
      const res = (await native.later({ op: 'ble_connect' })) as NativeBleSnapshot;
      const connected = Boolean(res?.connected);
      nativeBleTransport.setConnected(connected);
      bleReadyForB1 = Boolean(connected && !res?.syncingContacts && res?.selectedContactPk);
      if (connected) {
        client.setTransport(nativeBleTransport);
      }
      return { ok: connected, error: '' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'BLE connection cancelled or failed.';
      lastLinkError = msg;
      return { ok: false, error: msg };
    }
  },

  useDemoLink: async (_args, _store, _storage, native): Promise<Result<'useDemoLink'>> => {
    lastLinkError = '';
    lastLinkInfo = '';
    bleReadyForB1 = false;
    if (native?.available) {
      try {
        await native.later({ op: 'ble_disconnect' });
      } catch {
        // Ignore disconnect errors when switching back to demo
      }
    }
    nativeBleTransport.setConnected(false);
    client.setTransport(mockTransport);
    await client.connect();
    return { ok: true, error: '' };
  },

  selectBleContact: async ([pkHex], _store, _storage, native): Promise<Result<'selectBleContact'>> => {
    lastLinkError = '';
    lastLinkInfo = '';
    if (native?.available) {
      const res = (await native.later({ op: 'ble_select_contact', pkHex })) as NativeBleSnapshot;
      bleReadyForB1 = Boolean(res?.connected && !res?.syncingContacts && res?.selectedContactPk);
    }
    return { ok: true, error: '' };
  },

  refreshBleContacts: async (_args, _store, _storage, native): Promise<Result<'refreshBleContacts'>> => {
    lastLinkError = '';
    lastLinkInfo = '';
    bleReadyForB1 = false;
    if (native?.available) {
      await native.later({ op: 'ble_refresh_contacts' });
    }
    return { ok: true, error: '' };
  },

  sendCompanionAdvert: async (_args, _store, _storage, native): Promise<Result<'sendCompanionAdvert'>> => {
    lastLinkError = '';
    lastLinkInfo = '';
    if (!native?.available) {
      lastLinkError = 'Native BLE bridge is unavailable.';
      return { ok: false, error: lastLinkError };
    }
    try {
      await native.later({ op: 'ble_send_advert', flood: false });
      lastLinkInfo = 'Zero-hop advert sent! Wait 2s then tap Refresh or re-select BBS.';
      return { ok: true, error: '' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to send Companion advert.';
      lastLinkError = msg;
      return { ok: false, error: msg };
    }
  },

  loadBoards: async (_args, _store, _storage, native): Promise<Result<'loadBoards'>> => {
    if (!(await ensureBleReady(native))) return [];
    const boards = await client.listBoards();
    return boards.map((b) => ({
      id: String(b.id),
      name: b.name,
      postCount: b.postCount,
    }));
  },

  loadBulletins: async (_args, _store, _storage, native): Promise<Result<'loadBulletins'>> => {
    if (!(await ensureBleReady(native))) return [];
    const items = await client.listBulletins();
    return items.map((b) => ({
      id: String(b.id),
      key: b.key,
      title: b.title,
    }));
  },

  loadBulletinDetail: async ([bulletinId], _store, _storage, native): Promise<Result<'loadBulletinDetail'>> => {
    if (!bulletinId || !(await ensureBleReady(native))) return { id: '', title: '', body: '' };
    const detail = await client.readBulletin(Number(bulletinId));
    return {
      id: String(detail.id),
      title: detail.title,
      body: detail.body,
    };
  },

  loadBoardPosts: async ([boardId], _store, _storage, native): Promise<Result<'loadBoardPosts'>> => {
    if (!boardId || !(await ensureBleReady(native))) return [];
    const id = Number(boardId);
    const posts = await client.readBoard(id);
    return posts.map((p) => ({
      id: String(p.seq),
      author: p.author,
      text: p.text,
      pinned: p.pinned,
    }));
  },

  postToBoard: async ([boardId, message], _store, _storage, native): Promise<Result<'postToBoard'>> => {
    const text = message.trim();
    if (!text) return { ok: false, error: 'Write a message before sending.' };
    if (!(await ensureBleReady(native))) return { ok: false, error: liveLinkError };
    try {
      await client.postBoard(Number(boardId || 1), text);
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Failed to post message.' };
    }
  },

  loadMail: async (_args, _store, _storage, native): Promise<Result<'loadMail'>> => {
    if (!(await ensureBleReady(native))) return [];
    const list = await client.listMail();
    return list.map((m) => ({
      id: String(m.id),
      unread: m.unread,
      from: m.from,
      preview: m.preview,
    }));
  },

  loadMailDetail: async ([mailId], _store, _storage, native): Promise<Result<'loadMailDetail'>> => {
    if (!mailId || !(await ensureBleReady(native))) return { id: '', from: '', body: '' };
    const detail = await client.readMail(Number(mailId));
    return {
      id: String(detail.id),
      from: detail.from,
      body: detail.body,
    };
  },

  loadBbsUsers: async (_args, _store, _storage, native): Promise<Result<'loadBbsUsers'>> => {
    if (!(await ensureBleReady(native))) return [];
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
    if (!(await ensureBleReady(native))) return { ok: false, error: liveLinkError };
    try {
      await client.sendMail(recipient, text);
      return { ok: true, error: '' };
    } catch (err) {
      const raw = err instanceof Error ? err.message : 'Failed to send mail.';
      const error = raw.includes('NOT_FOUND')
        ? 'Recipient is not registered on this BBS yet. Pick a registered user below (users register automatically after their first message to the BBS).'
        : raw;
      return { ok: false, error };
    }
  },

  deleteMailMsg: async ([mailId], _store, _storage, native): Promise<Result<'deleteMailMsg'>> => {
    if (!(await ensureBleReady(native))) return { ok: false, error: liveLinkError };
    try {
      await client.deleteMail(Number(mailId || 0));
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Failed to delete mail.' };
    }
  },

  loadGames: async (_args, _store, _storage, native): Promise<Result<'loadGames'>> => {
    if (!(await ensureBleReady(native))) return [];
    const list = await client.listGames();
    return list.map((g) => ({
      id: String(g.id),
      kind: g.kind,
      kindLabel: g.kind === 'c' ? 'Chess' : 'Checkers',
      opponent: g.opponent,
      myTurn: g.myTurn,
      statusLabel: gameStatusLabel(g.status),
    }));
  },

  createGame: async ([kind], _store, _storage, native): Promise<Result<'createGame'>> => {
    if (!(await ensureBleReady(native))) return { ok: false, error: liveLinkError };
    try {
      const k = kind === 'k' ? 'k' : 'c';
      const created = await client.newGame(k, 'bot', 'w');
      return { ok: true, error: `${created.kind}:${created.id}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Failed to create match.' };
    }
  },

  loadGameDetail: async ([kind, idStr], _store, _storage, native): Promise<Result<'loadGameDetail'>> => {
    if (!idStr || !(await ensureBleReady(native))) {
      return {
        id: '',
        kind: 'c',
        title: 'Select Match',
        statusLabel: 'Idle',
        turnLabel: '-',
        sideLabel: '-',
        lastMove: '-',
        active: false,
        rows: [],
      };
    }
    const k = kind === 'k' ? 'k' : 'c';
    const id = Number(idStr);
    const g = await client.gameState(k, id);
    return {
      id: String(g.id),
      kind: g.kind,
      title: `${g.kind === 'c' ? 'Chess' : 'Checkers'} #${g.id}`,
      statusLabel: gameStatusLabel(g.status),
      turnLabel: g.turn === 'w' ? 'White' : 'Black',
      sideLabel: g.mySide === 'w' ? 'White' : 'Black',
      lastMove: g.lastMove,
      active: g.status === 0,
      rows: buildBoardRows(g),
    };
  },

  submitGameMove: async ([kind, idStr, moveStr], _store, _storage, native): Promise<Result<'submitGameMove'>> => {
    const k = kind === 'k' ? 'k' : 'c';
    const mv = moveStr.trim();
    if (!mv) return { ok: false, error: 'Select squares or enter a move.' };
    if (!(await ensureBleReady(native))) return { ok: false, error: liveLinkError };
    try {
      await client.gameMove(k, Number(idStr || 1), mv);
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Move failed.' };
    }
  },

  resignGame: async ([kind, idStr], _store, _storage, native): Promise<Result<'resignGame'>> => {
    const k = kind === 'k' ? 'k' : 'c';
    if (!(await ensureBleReady(native))) return { ok: false, error: liveLinkError };
    try {
      await client.gameResign(k, Number(idStr || 1));
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Resign failed.' };
    }
  },

  loadDoorsPanel: async (_args, _store, _storage, native): Promise<Result<'loadDoorsPanel'>> => {
    if (!(await ensureBleReady(native))) return { lastReply: lastDoorReply, hof: [] };
    const hof = await client.listHof();
    return {
      lastReply: lastDoorReply,
      hof: hof.map((h) => ({ handle: h.handle, score: h.score })),
    };
  },

  playDoor: async ([game, arg], _store, _storage, native): Promise<Result<'playDoor'>> => {
    const g = game === 'hangman' ? 'hangman' : game === 'bj' ? 'bj' : 'wordle';
    if (!(await ensureBleReady(native))) return { ok: false, error: liveLinkError };
    try {
      lastDoorReply = await client.doorAction(g, arg.trim());
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Door command failed.' };
    }
  },

  loadFeeds: async (_args, _store, _storage, native): Promise<Result<'loadFeeds'>> => {
    if (!(await ensureBleReady(native))) {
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
    const snap = await client.feeds();
    const tempC = (snap.weather.tempTenthsC / 10).toFixed(1);
    const windKmh = (snap.weather.windTenthsKmh / 10).toFixed(1);
    return {
      weatherLoc: snap.weather.location,
      tempText: `${tempC} °C · ${snap.weather.humidity}% RH`,
      windText: `Wind ${windKmh} km/h · Precip ${snap.weather.precipPct}%`,
      solarSummary: `SFI ${snap.solar.sfi} · SN ${snap.solar.sunspots} · A=${snap.solar.aIndex} K=${snap.solar.kIndex} · ${snap.solar.xray}`,
      bandsSummary: `80m ${snap.solar.band80m} · 20m ${snap.solar.band20m} · 15m ${snap.solar.band15m}`,
      newsSource: snap.news.source,
      headlines: snap.news.headlines.map((h) => `#${h.id} ${h.title}`),
    };
  },

  loadMediaList: async (_args, _store, _storage, native): Promise<Result<'loadMediaList'>> => {
    if (!(await ensureBleReady(native))) return [];
    const items = await client.mediaList();
    return items.map((m) => ({
      id: String(m.id),
      kind: m.kind,
      sizeBytes: m.sizeBytes,
      chunks: m.chunks,
      title: m.title,
    }));
  },

  downloadMedia: async ([mediaId], _store, _storage, native): Promise<Result<'downloadMedia'>> => {
    if (!mediaId || !(await ensureBleReady(native))) {
      return {
        id: '',
        title: '',
        author: '',
        kind: 'ansi',
        sizeBytes: 0,
        crcHex: '0000',
        crcOk: false,
        preview: '',
        previewLines: [],
      };
    }
    const dl = await client.mediaDownload(Number(mediaId));
    const preview =
      dl.info.kind === 'ansi'
        ? utf8Decode(dl.bytes)
        : `[${dl.info.kind.toUpperCase()} binary ${dl.info.sizeBytes} B]`;
    return {
      id: String(dl.info.id),
      title: dl.info.title,
      author: dl.info.author,
      kind: dl.info.kind,
      sizeBytes: dl.info.sizeBytes,
      crcHex: dl.actualCrcHex,
      crcOk: dl.crcOk,
      preview,
      previewLines: preview.split('\n').map((text, idx) => ({
        id: String(idx),
        text: (text || ' ').replace(/ /g, '\u00a0'),
      })),
    };
  },

  uploadMediaAnsi: async ([title, content], _store, _storage, native): Promise<Result<'uploadMediaAnsi'>> => {
    const cleanTitle = title.trim();
    if (!cleanTitle || !content.trim()) {
      return { ok: false, error: 'Title and ANSI text are required.' };
    }
    if (!(await ensureBleReady(native))) return { ok: false, error: liveLinkError };
    try {
      const bytes = utf8Encode(content);
      const id = await client.mediaUpload('ansi', cleanTitle, bytes);
      return { ok: true, error: String(id) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Media upload failed.' };
    }
  },

  deleteMediaItem: async ([mediaId], _store, _storage, native): Promise<Result<'deleteMediaItem'>> => {
    if (!(await ensureBleReady(native))) return { ok: false, error: liveLinkError };
    try {
      await client.mediaDelete(Number(mediaId || 0));
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Media delete failed.' };
    }
  },
};

export const answer: Answer = (source, args, store, storage, native) => {
  nativeBleTransport.setInvoker(native?.available ? (req) => native.later(req) : null);
  return sources[source](args, store, storage, native);
};
