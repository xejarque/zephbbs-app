import {
  type FrameLink,
  type ModemContact,
  type Neighbour,
  type OwnerInfo,
  type RepeaterAccess,
  RepeaterClient,
  type RepeaterStats,
  type Sensors,
  type TraceResult,
} from 'bbs-core';
import { t } from './i18n.ts';
import { readJson, writeJson } from './json-file.ts';
import type { OnPage } from './pages.ts';

/** What the app can see of the mesh through the Companion. */
export interface Mesh {
  link: FrameLink;
  contacts(): ModemContact[];
  bbsName(): string;
}

export interface NodeData {
  stats?: RepeaterStats;
  owner?: OwnerInfo;
  sensors?: Sensors;
  neighbours?: Neighbour[];
}

/** One status reading, kept for the graphs. */
export interface Sample {
  repeater: string;
  at: number;
  batteryMv: number;
  snrDb: number;
  rssiDbm: number;
  noiseDbm: number;
  received: number;
  sent: number;
}

export interface ConsoleEntry {
  command: string;
  reply: string;
}

export interface NodeOptions {
  /** Where readings are kept between runs; without it they last as long as the app. */
  historyPath?: string;
  timeoutMs?: number;
}

export const REPEATER_TYPE = 2;
const BBS_SUFFIX = /\s*Z?BBS(\s*\[(RO|Priv)\])?(\s*\(MT\))?\s*$/i;
const MAX_SAMPLES = 500;

/** The repeater the user picked, what it last told us and our session with it. */
export class NodeService {
  data: NodeData = {};
  readonly console: ConsoleEntry[] = [];
  /** Settings read from the repeater, by CLI name. */
  readonly settings = new Map<string, string>();
  private samples: Sample[];
  private chosen: ModemContact | null = null;
  private client: RepeaterClient | null = null;
  private access: RepeaterAccess | null = null;

  constructor(
    private readonly mesh: Mesh,
    private readonly options: NodeOptions = {},
  ) {
    this.samples = readJson<Sample[]>(options.historyPath) ?? [];
    if (!Array.isArray(this.samples)) this.samples = [];
  }

  get repeater(): ModemContact | null {
    return this.chosen;
  }

  get isAdmin(): boolean {
    return this.access === 'admin';
  }

  contacts(): ModemContact[] {
    return this.mesh.contacts();
  }

  /** Repeaters to choose from, the one that seems to host this BBS first. Never picks for the user. */
  repeaters(): ModemContact[] {
    const hops = (c: ModemContact) => c.pathLen ?? Number.MAX_SAFE_INTEGER;
    return this.contacts()
      .filter((c) => c.type === REPEATER_TYPE && c.publicKey)
      .sort((a, b) => Number(this.seemsHost(b)) - Number(this.seemsHost(a)) || hops(a) - hops(b) || a.name.localeCompare(b.name));
  }

  /** A BBS is advertised as "<repeater name> ZBBS". */
  seemsHost(contact: ModemContact): boolean {
    const base = this.mesh.bbsName().replace(BBS_SUFFIX, '').trim().toLowerCase();
    return base !== '' && contact.name.toLowerCase().startsWith(base);
  }

  choose(repeater: ModemContact): void {
    this.forget();
    this.chosen = repeater;
    this.client = this.clientFor(repeater);
  }

  forget(): void {
    this.chosen = null;
    this.client = null;
    this.access = null;
    this.data = {};
    this.settings.clear();
    this.console.length = 0;
  }

  /** Status, owner, sensors and neighbours, one request each. */
  async refresh(onStep: OnPage = () => true): Promise<NodeData> {
    const client = await this.session();
    await this.readStats();
    // Choosing another repeater replaces `data`; late answers stay with this one.
    const { data } = this;
    const extras = [
      async () => void (data.owner = await client.ownerInfo()),
      async () => void (data.sensors = await client.sensors()),
      async () => void (data.neighbours = await client.neighbours()),
    ];
    for (const [i, read] of extras.entries()) {
      if (!onStep(i + 2, extras.length + 1)) break;
      // The status already proved the node answers; older firmware may lack some of these.
      await read().catch(() => undefined);
    }
    return data;
  }

  async readStats(): Promise<RepeaterStats> {
    const client = await this.session();
    const stats = this.current(client, await client.status());
    this.data.stats = stats;
    this.record(stats);
    return stats;
  }

  async readNeighbours(): Promise<Neighbour[]> {
    const client = await this.session();
    this.data.neighbours = this.current(client, await client.neighbours());
    return this.data.neighbours;
  }

  /** Readings of the chosen repeater, oldest first. */
  history(): Sample[] {
    return this.samples.filter((s) => s.repeater === this.chosen?.pkHex);
  }

  async loginAdmin(password: string): Promise<boolean> {
    const client = this.requireClient();
    this.access = this.current(client, await client.login(password));
    return this.isAdmin;
  }

  /** A command typed in the terminal. */
  async run(command: string): Promise<string> {
    const client = this.admin();
    const reply = this.current(client, await client.run(command));
    this.console.push({ command, reply });
    return reply;
  }

  async readSetting(name: string): Promise<string> {
    const client = this.admin();
    const value = this.current(client, await client.run(`get ${name}`)).replace(/^>\s*/, '');
    this.settings.set(name, value);
    return value;
  }

  async changeSetting(name: string, value: string): Promise<string> {
    const client = this.admin();
    const reply = this.current(client, await client.run(`set ${name} ${value}`));
    if (!/^(err|\?\?)/i.test(reply)) this.settings.set(name, value);
    return reply;
  }

  /** Out along the stored route to `target` and back the same way. */
  trace(target: ModemContact): Promise<TraceResult> {
    if (!target.publicKey || target.pathLen === undefined) throw new Error(t('No known route to {name}.', { name: target.name }));
    const hash = (hex: string) => Number.parseInt(hex.slice(0, 2), 16);
    const way = (target.path ?? []).map(hash);
    return this.clientFor(target).trace([...way, hash(target.publicKey), ...way.toReversed()]);
  }

  contactByPrefix(prefix: string): ModemContact | undefined {
    return this.contacts().find((c) => (c.publicKey ?? c.pkHex).startsWith(prefix));
  }

  /** Name of the repeater a path hash stands for. */
  hopName(hash: string): string {
    return this.contacts().find((c) => c.type === REPEATER_TYPE && c.publicKey?.startsWith(hash))?.name ?? hash;
  }

  private clientFor(contact: ModemContact): RepeaterClient {
    return new RepeaterClient(this.mesh.link, contact.publicKey!, { timeoutMs: this.options.timeoutMs });
  }

  private requireClient(): RepeaterClient {
    if (!this.client) throw new Error(t('Choose your repeater first, in "node".'));
    return this.client;
  }

  private admin(): RepeaterClient {
    const client = this.requireClient();
    if (!this.isAdmin) throw new Error(t('You need to log in as admin first (key l).'));
    return client;
  }

  /** Logs in as guest the first time something is asked. */
  private async session(): Promise<RepeaterClient> {
    const client = this.requireClient();
    if (!this.access) {
      const access = this.current(client, await client.login());
      this.access ??= access;
    }
    return client;
  }

  /** An answer that arrives after the user left that repeater belongs to nobody. */
  private current<T>(client: RepeaterClient, answer: T): T {
    if (client !== this.client) throw new Error(t('cancelled'));
    return answer;
  }

  private record(stats: RepeaterStats): void {
    this.samples.push({
      repeater: this.chosen!.pkHex,
      at: Date.now(),
      batteryMv: stats.batteryMv,
      snrDb: stats.lastSnrDb,
      rssiDbm: stats.lastRssiDbm,
      noiseDbm: stats.noiseFloorDbm,
      received: stats.packetsReceived,
      sent: stats.packetsSent,
    });
    this.samples = this.samples.slice(-MAX_SAMPLES);
    writeJson(this.options.historyPath, this.samples);
  }
}

let current: NodeService | null = null;

export function useMesh(mesh: Mesh | null, options?: NodeOptions): NodeService | null {
  current = mesh ? new NodeService(mesh, options) : null;
  return current;
}

export const currentNode = (): NodeService | null => current;

export function node(): NodeService {
  if (!current) throw new Error(t('This connection cannot reach repeaters.'));
  return current;
}
