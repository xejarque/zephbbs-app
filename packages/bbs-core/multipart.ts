/** Long replies arrive as "@B1:PART:<seq>:<i>/<n>:<chunk>" frames; joined, they form one "@B1:OK" reply. */
import { type B1Response, parseB1Response } from './protocol.ts';

export interface B1Part {
  seq: number;
  index: number;
  count: number;
  chunk: string;
}

export function parseB1Part(line: string): B1Part | null {
  const match = /^@B1:PART:(\d+):(\d+)\/(\d+):([\s\S]*)$/.exec(line);
  if (!match) return null;
  const [seq, index, count] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return index >= 1 && index <= count ? { seq, index, count, chunk: match[4]! } : null;
}

export class B1Reassembler {
  private readonly replies = new Map<number, Map<number, string>>();

  /** The whole reply once its last missing part arrives; they may come in any order. */
  add({ seq, index, count, chunk }: B1Part): B1Response | null {
    const received = this.replies.get(seq) ?? new Map<number, string>();
    this.replies.set(seq, received.set(index, chunk));
    if (received.size < count) return null;
    this.replies.delete(seq);
    const body = Array.from({ length: count }, (_, i) => received.get(i + 1) ?? '').join('');
    return parseB1Response(`@B1:OK:${seq}:${body}`);
  }

  drop(seq: number): void {
    this.replies.delete(seq);
  }
}
