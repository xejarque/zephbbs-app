import { CompanionChannelError, type CompanionChannel, type CompanionChannelMessage } from 'bbs-core';

export interface RadioLink {
  readonly mode: string;
  readonly status: string;
  listChannels(): Promise<CompanionChannel[]>;
  sendChannelText(channel: number, text: string): Promise<number>;
  onChannelMessage(listener: (message: CompanionChannelMessage) => void): () => void;
  onDisconnect(listener: () => void): () => void;
}

export interface RadioMessage {
  timestamp: number;
  text: string;
  outgoing?: boolean;
  arrival: number;
}

interface ChannelHistory {
  id: number;
  name?: string;
  messages: RadioMessage[];
  unread: number;
  draft?: string;
}

const MESSAGES_PER_CHANNEL = 100;

/** Histories belong to this Companion session and stay in memory. */
export class RadioSession {
  private readonly histories = new Map<number, ChannelHistory>();
  private readonly listeners = new Set<() => void>();
  private readonly stopReceiving: () => void;
  private readonly stopDisconnect: () => void;
  private loading?: Promise<void>;
  private arrival = 0;

  constructor(private readonly link: RadioLink) {
    this.stopReceiving = link.onChannelMessage(({ channel, text, timestamp }) => {
      if (this.supported) this.append(channel, { text, timestamp });
    });
    this.stopDisconnect = link.onDisconnect(() => this.changed());
  }

  get supported(): boolean {
    return this.link.mode === 'ble-nus' || this.link.mode === 'mock';
  }

  get connected(): boolean {
    return this.link.status === 'connected';
  }

  get unread(): number {
    return [...this.histories.values()].reduce((total, channel) => total + channel.unread, 0);
  }

  channels(): ChannelHistory[] {
    return [...this.histories.values()].sort((a, b) => a.id - b.id);
  }

  /** Latest reception per channel, ordered by when this session received it. */
  recentChannels(limit: number) {
    return this.channels().flatMap(({ id, name, messages }) => {
      const last = messages.findLast((message) => !message.outgoing);
      return last ? [{ id, name, text: last.text, arrival: last.arrival }] : [];
    }).sort((a, b) => b.arrival - a.arrival).slice(0, limit);
  }

  channel(id: number): ChannelHistory | undefined {
    return this.histories.get(id);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  stop(): void {
    this.stopReceiving();
    this.stopDisconnect();
    this.listeners.clear();
  }

  async refresh(): Promise<void> {
    if (!this.supported) throw new CompanionChannelError('main-link');
    if (!this.connected) throw new CompanionChannelError('disconnected');
    this.loading ??= this.link.listChannels().then((channels) => {
      const directory = new Map(channels.map(({ id, name }) => [id, name]));
      for (const [id, history] of this.histories) {
        const name = directory.get(id);
        // A slot assigned to a different channel starts a fresh conversation.
        if (history.name && name && history.name !== name) this.histories.delete(id);
        else if (!name && !history.messages.length) this.histories.delete(id);
        else history.name = name;
      }
      for (const { id, name } of channels) this.history(id).name = name;
      this.changed();
    }).finally(() => { this.loading = undefined; });
    return this.loading;
  }

  markRead(id: number): boolean {
    const channel = this.histories.get(id);
    if (!channel?.unread) return false;
    channel.unread = 0;
    return true;
  }

  async send(id: number, text: string): Promise<void> {
    const channel = this.histories.get(id);
    if (!channel?.name) throw new CompanionChannelError('refused');
    channel.draft = text;
    const timestamp = await this.link.sendChannelText(id, text);
    this.append(id, { text, timestamp, outgoing: true });
    channel.draft = undefined;
  }

  private history(id: number): ChannelHistory {
    const previous = this.histories.get(id);
    if (previous) return previous;
    const channel: ChannelHistory = { id, messages: [], unread: 0 };
    this.histories.set(id, channel);
    return channel;
  }

  private append(id: number, message: Omit<RadioMessage, 'arrival'>): void {
    const channel = this.history(id);
    if (channel.messages.some((item) => item.timestamp === message.timestamp &&
      item.text === message.text && item.outgoing === message.outgoing)) return;
    channel.messages.push({ ...message, arrival: ++this.arrival });
    if (channel.messages.length > MESSAGES_PER_CHANNEL) channel.messages.shift();
    if (!message.outgoing) channel.unread = Math.min(channel.messages.length, channel.unread + 1);
    this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}

export function demoRadio(): RadioSession {
  return new RadioSession({
    mode: 'mock',
    status: 'connected',
    listChannels: async () => [{ id: 0, name: 'Public' }, { id: 2, name: '#montaña' }],
    sendChannelText: async () => Math.floor(Date.now() / 1000),
    onChannelMessage: (listener) => {
      const timestamp = Math.floor(Date.now() / 1000);
      listener({ channel: 0, timestamp, text: 'EA3ZEP: 73 desde el repetidor.' });
      listener({ channel: 2, timestamp, text: 'EA3MNT: Probando la cobertura desde la cima.' });
      return () => undefined;
    },
    onDisconnect: () => () => undefined,
  });
}
