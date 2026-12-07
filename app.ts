import type { Answer, Result, Sources } from './app.contract.d.ts';
import { BbsClient, MockTransport, utf8Decode } from './bbs-core/index.ts';

export const grants = '';

const client = new BbsClient(new MockTransport({ latencyMs: 0 }));

const sources: Sources = {
  bbsStatus: async (): Promise<Result<'bbsStatus'>> => {
    const info = await client.hello();
    return {
      nodeName: info.nodeName,
      motd: info.motd,
      unreadMail: info.unreadMail,
      boardsCount: info.boardsCount,
      transportLabel: 'Demo Offline',
    };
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

  loadBoardPosts: async ([boardId]): Promise<Result<'loadBoardPosts'>> => {
    const id = Number(boardId || 1);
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
    if (!text) {
      return { ok: false, error: 'Write a message before sending.' };
    }
    try {
      await client.postBoard(Number(boardId || 1), text);
      return { ok: true, error: '' };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to post message.',
      };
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
    const dl = await client.mediaDownload(Number(mediaId || 1));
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
};

export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);
