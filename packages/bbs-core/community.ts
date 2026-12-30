import type { BbsClient } from './client.ts';
import { assertTextFits, BIO_MAX, parseKv, WALL_TEXT_MAX } from './protocol.ts';

export interface WallEntry {
  id: number;
  author: string;
  text: string;
}

export interface WallPage {
  page: number;
  totalPages: number;
  entries: WallEntry[];
}

export interface PollOption {
  id: number;
  label: string;
  votes: number;
}

export interface BbsPoll {
  id: number;
  question: string;
  options: PollOption[];
}

export type ProfileField = 'nick' | 'bio' | 'lang' | 'notify';

export class BbsCommunityError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'BbsCommunityError';
  }
}

const errors: Record<string, string> = {
  AUTH_REQ: 'Inicia sesión para continuar.',
  BAD_ARG: 'La BBS no aceptó los datos enviados.',
  BAD_LANG: 'La BBS no admite ese idioma.',
  DUP_OR_CLOSED: 'Ya votaste o la encuesta está cerrada.',
  NOT_FOUND: 'La encuesta o la opción ya no está disponible.',
  POLL_FULL: 'La encuesta no admite más votos.',
  READ_ONLY: 'Este enlace solo permite leer.',
};

const invalidReply = () =>
  new BbsCommunityError('INVALID_REPLY', 'La BBS envió una respuesta incompleta o inválida.');

function positiveInteger(value: number, max = 0xffffffff): boolean {
  return Number.isInteger(value) && value >= 1 && value <= max;
}

export class BbsCommunity {
  constructor(private readonly client: Pick<BbsClient, 'sendCommand'> & Partial<Pick<BbsClient, 'pages'>>) {}

  private async request(command: string, args: string) {
    const reply = await this.client.sendCommand(command, args);
    if (!reply.ok) {
      const code = reply.payload || 'REFUSED';
      const message = Object.prototype.hasOwnProperty.call(errors, code)
        ? errors[code]!
        : 'La BBS rechazó la operación.';
      throw new BbsCommunityError(code, message);
    }
    return reply;
  }

  async listWall(page = 1): Promise<WallPage> {
    if (!positiveInteger(page)) throw new RangeError('La página no es válida.');
    const { pages } = this.client;
    if (!pages) return this.readWall(page);
    return pages.read('wall', page, async (first) => {
      const res = await this.readWall(first);
      return { total: res.totalPages, entries: res.entries };
    });
  }

  private async readWall(at: number): Promise<WallPage> {
    const reply = await this.request('LIST', `wall:${at}`);
    const entries = reply.payload ? reply.payload.split('|').map((item) => {
      const match = /^(\d+)@([^:]+):(.*)$/s.exec(item);
      if (!match || !positiveInteger(Number(match[1]))) throw invalidReply();
      return { id: Number(match[1]), author: match[2]!, text: match[3]! };
    }) : [];
    return { page: reply.page, totalPages: reply.totalPages, entries };
  }

  async postWall(text: string): Promise<number> {
    const message = text.trim();
    if (!message) throw new RangeError('Escribe un mensaje antes de publicar.');
    assertTextFits(message, WALL_TEXT_MAX);
    const reply = await this.request('WALL_POST', message);
    const id = Number(parseKv(reply.payload).id);
    if (!positiveInteger(id)) throw invalidReply();
    return id;
  }

  async latestPoll(): Promise<BbsPoll | null> {
    const reply = await this.request('LIST', 'polls:1');
    if (!reply.payload) return null;
    const match = /^(\d+):([^:]+):(.+)$/.exec(reply.payload);
    if (!match || !positiveInteger(Number(match[1]))) throw invalidReply();
    const options = match[3]!.split(/,(?=\d+=)/).map((field) => {
      const option = /^(\d+)=(.+)\((\d+)\)$/.exec(field);
      if (!option || !positiveInteger(Number(option[1]), 255)) throw invalidReply();
      return { id: Number(option[1]), label: option[2]!, votes: Number(option[3]) };
    });
    return { id: Number(match[1]), question: match[2]!, options };
  }

  async vote(pollId: number, option: number): Promise<void> {
    if (!positiveInteger(pollId) || !positiveInteger(option, 255)) {
      throw new RangeError('Elige una opción válida antes de votar.');
    }
    await this.request('POLL_VOTE', `${pollId}:${option}`);
  }

  async updateProfile(field: ProfileField, value: string): Promise<string> {
    if (field === 'bio') assertTextFits(value, BIO_MAX);
    const reply = await this.request('PROFILE', `${field}:${value}`);
    return reply.payload;
  }
}
