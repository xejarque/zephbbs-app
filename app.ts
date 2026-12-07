import type { Answer, Result, Sources } from './app.contract.d.ts';
import {
  BbsClient,
  type BbsGameState,
  CHESS_GLYPHS,
  MockTransport,
  WebBleTransport,
  expandCheckersBoard,
  expandChessFen,
  utf8Decode,
  utf8Encode,
} from './bbs-core/index.ts';

export const grants = 'device.bluetooth purpose.bluetooth';

const mockTransport = new MockTransport({ latencyMs: 0 });
const bleTransport = new WebBleTransport();
const client = new BbsClient(mockTransport);

let lastDoorReply = 'Pick Wordle, Hangman, or Blackjack below.';
let lastLinkError = '';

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
  bbsStatus: async (): Promise<Result<'bbsStatus'>> => {
    const isBle = client.transport === bleTransport && bleTransport.status === 'connected';
    const hasBleTarget = isBle && bleTransport.getTargetContact().length > 0;
    const contacts = isBle
      ? bleTransport.getContacts().map((c) => ({ pkHex: c.pkHex, name: c.name }))
      : [{ pkHex: 'b0b0b0b0b001', name: 'V43-Repeater-BBS (Demo)' }];

    if (isBle && !hasBleTarget) {
      return {
        nodeName: bleTransport.deviceName || 'BLE Companion',
        motd: 'Connected via BLE. Select a Repeater contact to sync BBS.',
        unreadMail: 0,
        pendingTurns: 0,
        boardsCount: 0,
        transportLabel: `BLE (${bleTransport.mode})`,
        isBle: true,
        bleSupported: WebBleTransport.isSupported(),
        selectedContactPk: '',
        contacts,
        telemetryLine: 'Waiting for Repeater contact selection',
        linkError: lastLinkError,
      };
    }

    const info = await client.hello();
    let telemetryLine = 'Offline demo simulator';
    try {
      const node = await client.nodeInfo();
      telemetryLine = `${node.batteryMv} mV · SNR ${node.snrDb} dB · RSSI ${node.rssiDbm} dBm · ${node.neighbors} nbrs`;
    } catch {
      // Keep default telemetry string if NODE isn't supported yet
    }

    return {
      nodeName: info.nodeName,
      motd: info.motd,
      unreadMail: info.unreadMail,
      pendingTurns: info.pendingTurns,
      boardsCount: info.boardsCount,
      transportLabel: isBle ? `BLE (${bleTransport.mode})` : 'Demo Offline',
      isBle,
      bleSupported: WebBleTransport.isSupported(),
      selectedContactPk: isBle ? bleTransport.getTargetContact() : 'b0b0b0b0b001',
      contacts,
      telemetryLine,
      linkError: lastLinkError,
    };
  },

  connectBleLink: async (): Promise<Result<'connectBleLink'>> => {
    lastLinkError = '';
    try {
      await bleTransport.connect();
      client.setTransport(bleTransport);
      return { ok: true, error: '' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'BLE connection cancelled or failed.';
      lastLinkError = msg;
      return { ok: false, error: msg };
    }
  },

  useDemoLink: async (): Promise<Result<'useDemoLink'>> => {
    lastLinkError = '';
    if (bleTransport.status === 'connected') {
      await bleTransport.disconnect();
    }
    client.setTransport(mockTransport);
    await client.connect();
    return { ok: true, error: '' };
  },

  selectBleContact: async ([pkHex]): Promise<Result<'selectBleContact'>> => {
    bleTransport.setTargetContact(pkHex);
    return { ok: true, error: '' };
  },

  loadBoards: async (): Promise<Result<'loadBoards'>> => {
    const boards = await client.listBoards();
    return boards.map((b) => ({
      id: String(b.id),
      name: b.name,
      postCount: b.postCount,
    }));
  },

  loadBulletins: async (): Promise<Result<'loadBulletins'>> => {
    const items = await client.listBulletins();
    return items.map((b) => ({
      id: String(b.id),
      key: b.key,
      title: b.title,
    }));
  },

  loadBulletinDetail: async ([bulletinId]): Promise<Result<'loadBulletinDetail'>> => {
    if (!bulletinId) return { id: '', title: '', body: '' };
    const detail = await client.readBulletin(Number(bulletinId));
    return {
      id: String(detail.id),
      title: detail.title,
      body: detail.body,
    };
  },

  loadBoardPosts: async ([boardId]): Promise<Result<'loadBoardPosts'>> => {
    if (!boardId) return [];
    const id = Number(boardId);
    const posts = await client.readBoard(id);
    return posts.map((p) => ({
      id: String(p.seq),
      author: p.author,
      text: p.text,
      pinned: p.pinned,
    }));
  },

  postToBoard: async ([boardId, message]): Promise<Result<'postToBoard'>> => {
    const text = message.trim();
    if (!text) return { ok: false, error: 'Write a message before sending.' };
    try {
      await client.postBoard(Number(boardId || 1), text);
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Failed to post message.' };
    }
  },

  loadMail: async (): Promise<Result<'loadMail'>> => {
    const list = await client.listMail();
    return list.map((m) => ({
      id: String(m.id),
      unread: m.unread,
      from: m.from,
      preview: m.preview,
    }));
  },

  loadMailDetail: async ([mailId]): Promise<Result<'loadMailDetail'>> => {
    if (!mailId) return { id: '', from: '', body: '' };
    const detail = await client.readMail(Number(mailId));
    return {
      id: String(detail.id),
      from: detail.from,
      body: detail.body,
    };
  },

  sendMailMsg: async ([to, message]): Promise<Result<'sendMailMsg'>> => {
    const recipient = to.trim();
    const text = message.trim();
    if (!recipient || !text) {
      return { ok: false, error: 'Recipient and message are required.' };
    }
    try {
      await client.sendMail(recipient, text);
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Failed to send mail.' };
    }
  },

  deleteMailMsg: async ([mailId]): Promise<Result<'deleteMailMsg'>> => {
    try {
      await client.deleteMail(Number(mailId || 0));
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Failed to delete mail.' };
    }
  },

  loadGames: async (): Promise<Result<'loadGames'>> => {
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

  createGame: async ([kind]): Promise<Result<'createGame'>> => {
    try {
      const k = kind === 'k' ? 'k' : 'c';
      const created = await client.newGame(k, 'bot', 'w');
      return { ok: true, error: `${created.kind}:${created.id}` };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Failed to create match.' };
    }
  },

  loadGameDetail: async ([kind, idStr]): Promise<Result<'loadGameDetail'>> => {
    if (!idStr) {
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

  submitGameMove: async ([kind, idStr, moveStr]): Promise<Result<'submitGameMove'>> => {
    const k = kind === 'k' ? 'k' : 'c';
    const mv = moveStr.trim();
    if (!mv) return { ok: false, error: 'Select squares or enter a move.' };
    try {
      await client.gameMove(k, Number(idStr || 1), mv);
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Move failed.' };
    }
  },

  resignGame: async ([kind, idStr]): Promise<Result<'resignGame'>> => {
    const k = kind === 'k' ? 'k' : 'c';
    try {
      await client.gameResign(k, Number(idStr || 1));
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Resign failed.' };
    }
  },

  loadDoorsPanel: async (): Promise<Result<'loadDoorsPanel'>> => {
    const hof = await client.listHof();
    return {
      lastReply: lastDoorReply,
      hof: hof.map((h) => ({ handle: h.handle, score: h.score })),
    };
  },

  playDoor: async ([game, arg]): Promise<Result<'playDoor'>> => {
    const g = game === 'hangman' ? 'hangman' : game === 'bj' ? 'bj' : 'wordle';
    try {
      lastDoorReply = await client.doorAction(g, arg.trim());
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Door command failed.' };
    }
  },

  loadFeeds: async (): Promise<Result<'loadFeeds'>> => {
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

  loadMediaList: async (): Promise<Result<'loadMediaList'>> => {
    const items = await client.mediaList();
    return items.map((m) => ({
      id: String(m.id),
      kind: m.kind,
      sizeBytes: m.sizeBytes,
      chunks: m.chunks,
      title: m.title,
    }));
  },

  downloadMedia: async ([mediaId]): Promise<Result<'downloadMedia'>> => {
    if (!mediaId) {
      return {
        id: '',
        title: '',
        author: '',
        kind: 'ansi',
        sizeBytes: 0,
        crcHex: '0000',
        crcOk: false,
        preview: '',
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
    };
  },

  uploadMediaAnsi: async ([title, content]): Promise<Result<'uploadMediaAnsi'>> => {
    const cleanTitle = title.trim();
    if (!cleanTitle || !content.trim()) {
      return { ok: false, error: 'Title and ANSI text are required.' };
    }
    try {
      const bytes = utf8Encode(content);
      const id = await client.mediaUpload('ansi', cleanTitle, bytes);
      return { ok: true, error: String(id) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Media upload failed.' };
    }
  },

  deleteMediaItem: async ([mediaId]): Promise<Result<'deleteMediaItem'>> => {
    try {
      await client.mediaDelete(Number(mediaId || 0));
      return { ok: true, error: '' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Media delete failed.' };
    }
  },
};

export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);
