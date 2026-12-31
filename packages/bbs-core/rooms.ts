/** The node's own chat room, and the rooms it hears on the mesh. */
import type { BbsClient } from './client.ts';
import { ROOM_TEXT_MAX, assertTextFits, parseKv } from './protocol.ts';

export interface KnownRoom {
  /** The room this node serves: the only one readable through the BBS. */
  local: boolean;
  pkHex: string;
  name: string;
  ageSecs: number;
  hops: number;
}

export interface LocalRoom {
  on: boolean;
  access: 'open' | 'ro' | 'priv';
  canRead: boolean;
  canPost: boolean;
  name: string;
  posts: number;
}

export interface RoomMessage {
  timestamp: number;
  author: string;
  text: string;
}

export class BbsRooms {
  constructor(private readonly client: Pick<BbsClient, 'request'> & Partial<Pick<BbsClient, 'pages'>>) {}

  async list(): Promise<KnownRoom[]> {
    const rooms: KnownRoom[] = [];
    for (let page = 1, pages = 1; page <= pages; page++) {
      const reply = await this.client.request('LIST', `rooms:${page}`);
      pages = Math.min(9, reply.totalPages); // the node keeps 17 at most, two per page
      for (const item of reply.payload ? reply.payload.split('|') : []) {
        const match = /^([LR])([0-9a-fA-F]{12}):(.*):(\d+):(\d+)$/.exec(item);
        if (!match) continue;
        rooms.push({ local: match[1] === 'L', pkHex: match[2]!, name: match[3]!, ageSecs: Number(match[4]), hops: Number(match[5]) });
      }
    }
    return rooms;
  }

  async info(): Promise<LocalRoom> {
    const kv = parseKv((await this.client.request('ROOM_INFO')).payload);
    return {
      on: kv.on === '1',
      access: kv.acc === 'ro' || kv.acc === 'priv' ? kv.acc : 'open',
      canRead: kv.rd === '1',
      canPost: kv.wr === '1',
      name: kv.n ?? '',
      posts: Number(kv.cnt ?? 0),
    };
  }

  /** Sent once, like the password of the BBS. */
  async signIn(password: string): Promise<void> {
    if (!password || password.length > 19 || /[:\r\n]/.test(password)) {
      throw new RangeError('La contraseña de la sala tiene de 1 a 19 caracteres, sin dos puntos.');
    }
    await this.client.request('ROOM_AUTH', password);
  }

  async read(page = 1): Promise<{ page: number; totalPages: number; messages: RoomMessage[] }> {
    const read = async (at: number) => {
      const reply = await this.client.request('ROOM_READ', String(at));
      const entries = (reply.payload ? reply.payload.split('|') : []).flatMap((item) => {
        const match = /^(\d+)@([^:]*):([\s\S]*)$/.exec(item);
        return match ? [{ timestamp: Number(match[1]), author: match[2]!, text: match[3]! }] : [];
      });
      return { page: reply.page, total: reply.totalPages, entries };
    };
    const { pages } = this.client;
    const res = pages
      ? await pages.read('room', page, read)
      : await read(page).then((r) => ({ page: r.page, totalPages: Math.max(1, r.total), entries: r.entries }));
    return { page: res.page, totalPages: res.totalPages, messages: res.entries };
  }

  async post(text: string): Promise<void> {
    assertTextFits(text, ROOM_TEXT_MAX);
    await this.client.request('ROOM_POST', text);
  }
}
