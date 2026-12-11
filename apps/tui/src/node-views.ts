/** Sections about the repeater and the mesh around it. They are ordinary views: same keys as the rest. */
import type { ModemContact, TraceResult } from 'bbs-core';
import { describeRoute } from './bbs-directory.ts';
import { CLI_COMMANDS } from './cli-reference.ts';
import { ago, bar, duration, snrBar, sparkline, volts } from './gauges.ts';
import { t } from './i18n.ts';
import { type NodeData, type NodeService, REPEATER_TYPE, type Sample, node } from './node-service.ts';
import type { Detail, ResourceView, Row, ViewAction } from './views.ts';

const isYes = (answer: string | undefined): boolean => /^(y|yes|s|si|sí)$/i.test(answer?.trim() ?? '');

// ---- node ---------------------------------------------------------------

function repeaterChoices(service: NodeService): Row[] {
  const repeaters = service.repeaters();
  if (repeaters.length === 0) throw new Error(t('No repeater among your contacts yet. Wait for its advert and press r.'));
  return repeaters.map((repeater) => {
    const hint = service.seemsHost(repeater) ? `${t('looks like the one of this BBS')} · ` : '';
    return {
      id: repeater.pkHex,
      accent: service.seemsHost(repeater),
      cells: [repeater.name, hint + describeRoute(repeater)],
      onSelect: () => {
        service.choose(repeater);
        return t('repeater chosen: {name}', { name: repeater.name });
      },
    };
  });
}

function nodeRows(name: string, { stats, owner, sensors, neighbours }: NodeData): Row[] {
  const rows: [string, string | undefined][] = [
    [t('Name'), owner?.name || name],
    [t('Firmware'), owner?.firmware],
    [t('Owner'), owner?.owner],
  ];
  if (stats) {
    const airtime = (secs: number) => `${duration(secs)}  (${((secs / Math.max(1, stats.uptimeSecs)) * 100).toFixed(1)} %)`;
    rows.push(
      [t('Uptime'), duration(stats.uptimeSecs)],
      [t('Battery'), `${bar(stats.batteryMv, 3300, 4200, 10)}  ${volts(stats.batteryMv)}`],
      [t('Temperature'), sensors?.temperatureC === undefined ? undefined : `${sensors.temperatureC} °C`],
      [t('Last SNR'), `${snrBar(stats.lastSnrDb, 10)}  ${stats.lastSnrDb} dB`],
      [t('Last RSSI'), `${stats.lastRssiDbm} dBm`],
      [t('Noise floor'), `${stats.noiseFloorDbm} dBm`],
      [t('Airtime sending'), airtime(stats.txAirtimeSecs)],
      [t('Airtime receiving'), airtime(stats.rxAirtimeSecs)],
      [t('Packets received'), `${stats.packetsReceived}  (flood ${stats.receivedFlood} · ${t('direct')} ${stats.receivedDirect})`],
      [t('Packets sent'), `${stats.packetsSent}  (flood ${stats.sentFlood} · ${t('direct')} ${stats.sentDirect})`],
      [t('Duplicates'), String(stats.duplicates)],
      [t('Receive errors'), String(stats.receiveErrors)],
      [t('Send queue'), String(stats.txQueue)],
    );
  }
  if (neighbours) rows.push([t('Neighbours'), String(neighbours.length)]);
  return rows.filter(([, value]) => value).map(([label, value]) => ({ id: label, cells: [label, value!] }));
}

const nodeView: ResourceView = {
  name: 'node',
  hotkey: '9',
  description: 'My repeater: battery, radio and traffic',
  aliases: ['n', 'nodo', 'stats'],
  columns: [
    { title: 'ITEM', width: 20 },
    { title: 'VALUE', width: 0 },
  ],
  actions: [
    {
      key: 'c',
      label: 'change repeater',
      needsRow: false,
      prompts: [],
      async run() {
        node().forget();
        return t('choose a repeater');
      },
    },
  ],
  async load(_client, onPage) {
    const service = node();
    if (!service.repeater) return { entries: repeaterChoices(service) };
    return { entries: nodeRows(service.repeater.name, await service.refresh(onPage)) };
  },
};

// ---- neighbours, trace and map -------------------------------------------

export function traceDetail(service: NodeService, target: ModemContact, result: TraceResult): Detail {
  const hop = (name: string, snr: number, last: boolean) =>
    `  ${last ? '└' : '├'}─▶ ${name.padEnd(24)} ${snrBar(snr, 10)}  ${snr} dB`;
  const lines = [
    `  ${t('YOU')}`,
    '  │',
    ...result.hops.map((h) => hop(service.hopName(h.hash), h.snrDb, false)),
    hop(t('YOU'), result.returnSnrDb, true),
    '',
    `  ${t('Round trip: {secs} s', { secs: (result.roundTripMs / 1000).toFixed(1) })}`,
    `  ${t('The SNR next to each node is how well it heard the previous one.')}`,
  ];
  return { title: t('trace / {name}', { name: target.name }), body: lines.join('\n') };
}

async function openTrace(target: ModemContact | undefined): Promise<Detail> {
  const service = node();
  if (!target || target.type !== REPEATER_TYPE) throw new Error(t('Only repeaters answer a trace.'));
  return traceDetail(service, target, await service.trace(target));
}

const neighboursView: ResourceView = {
  name: 'neighbours',
  hotkey: 'v',
  description: 'Nodes your repeater hears, with their signal',
  aliases: ['nb', 'vecinos', 'neighbors'],
  columns: [
    { title: 'NODE', width: 0 },
    { title: 'SIGNAL', width: 8 },
    { title: 'SNR', width: 9 },
    { title: 'HEARD', width: 14 },
  ],
  async load() {
    const service = node();
    const neighbours = await service.readNeighbours();
    return {
      entries: neighbours.map((n) => ({
        id: n.keyPrefix,
        cells: [service.contactByPrefix(n.keyPrefix)?.name ?? n.keyPrefix, snrBar(n.snrDb), `${n.snrDb} dB`, ago(n.heardSecsAgo)],
      })),
    };
  },
  open: (_client, row) => openTrace(node().contactByPrefix(String(row.id))),
};

const traceView: ResourceView = {
  name: 'trace',
  hotkey: 't',
  description: 'Measure the path to any repeater, hop by hop',
  aliases: ['tr', 'traceroute'],
  columns: [
    { title: 'NODE', width: 0 },
    { title: 'ROUTE', width: 16 },
  ],
  async load() {
    const reachable = node().repeaters().filter((r) => r.pathLen !== undefined);
    return { entries: reachable.map((r) => ({ id: r.pkHex, cells: [r.name, describeRoute(r)] })) };
  },
  open: (_client, row) => openTrace(node().contactByPrefix(String(row.id))),
};

interface Branch {
  label: string;
  children: Map<string, Branch>;
}

/** Every known route merged into one tree, with us at the root. */
export function meshTree(contacts: ModemContact[]): string[] {
  const repeaterName = (hash: string) => contacts.find((c) => c.type === REPEATER_TYPE && c.publicKey?.startsWith(hash))?.name ?? hash;
  const root: Branch = { label: t('YOU'), children: new Map() };
  const grow = (from: Branch, hash: string, label: string): Branch => {
    const branch = from.children.get(hash) ?? { label, children: new Map() };
    from.children.set(hash, branch);
    return branch;
  };
  for (const contact of contacts) {
    if (contact.pathLen === undefined) continue;
    const parent = (contact.path ?? []).reduce((at, hash) => grow(at, hash, `◆ ${repeaterName(hash)}`), root);
    const mark = contact.type === REPEATER_TYPE ? '◆' : '●';
    const hash = (contact.publicKey ?? contact.pkHex).slice(0, contact.path?.[0]?.length ?? 2);
    grow(parent, hash, `${mark} ${contact.name}`).label = `${mark} ${contact.name}`;
  }
  const draw = (branch: Branch, indent: string): string[] => {
    const children = [...branch.children.values()];
    return children.flatMap((child, i) => {
      const last = i === children.length - 1;
      return [`${indent}${last ? '└─' : '├─'} ${child.label}`, ...draw(child, `${indent}${last ? '   ' : '│  '}`)];
    });
  };
  return [root.label, ...draw(root, '')];
}

const mapView: ResourceView = {
  name: 'map',
  hotkey: 'p',
  description: 'Tree of the mesh: who is reached through whom',
  aliases: ['mapa'],
  columns: [{ title: 'MESH  (◆ repeater  ● user)', width: 0 }],
  async load() {
    return { entries: meshTree(node().contacts()).map((line, i) => ({ id: i, cells: [line] })) };
  },
};

// ---- graphs -------------------------------------------------------------

const GRAPH_POINTS = 40;

function graphRows(samples: Sample[]): Row[] {
  const recent = samples.slice(-GRAPH_POINTS - 1);
  const traffic = (read: (s: Sample) => number) => recent.slice(1).map((s, i) => Math.max(0, read(s) - read(recent[i]!)));
  const series: [string, number[], (v: number) => string][] = [
    [t('Battery'), recent.map((s) => s.batteryMv), volts],
    [t('Last SNR'), recent.map((s) => s.snrDb), (v) => `${v} dB`],
    [t('Last RSSI'), recent.map((s) => s.rssiDbm), (v) => `${v} dBm`],
    [t('Noise floor'), recent.map((s) => s.noiseDbm), (v) => `${v} dBm`],
    [t('Packets received'), traffic((s) => s.received), (v) => `+${v}`],
    [t('Packets sent'), traffic((s) => s.sent), (v) => `+${v}`],
  ];
  return series
    .filter(([, values]) => values.length > 0)
    .map(([label, values, format]) => ({ id: label, cells: [label, sparkline(values), format(values.at(-1)!)] }));
}

const graphsView: ResourceView = {
  name: 'graphs',
  hotkey: 'h',
  description: 'How battery, signal and traffic change over time',
  aliases: ['graficas', 'gráficas', 'history'],
  columns: [
    { title: 'METRIC', width: 20 },
    { title: 'TREND  (r adds a reading)', width: GRAPH_POINTS },
    { title: 'NOW', width: 10 },
  ],
  async load() {
    const service = node();
    await service.readStats();
    return { entries: graphRows(service.history()) };
  },
};

// ---- administration -----------------------------------------------------

const ADMIN_SETTINGS: { name: string; label: () => string }[] = [
  { name: 'name', label: () => t('Node name') },
  { name: 'owner.info', label: () => t('Owner') },
  { name: 'tx', label: () => t('Transmit power (dBm)') },
  { name: 'radio', label: () => t('Radio (freq,bw,sf,cr)') },
  { name: 'repeat', label: () => t('Forward packets') },
  { name: 'advert.interval', label: () => t('Local advert every (min)') },
  { name: 'flood.max', label: () => t('Maximum hops') },
  { name: 'guest.password', label: () => t('Guest password') },
  { name: 'lat', label: () => t('Latitude') },
  { name: 'lon', label: () => t('Longitude') },
];

const login: ViewAction = {
  key: 'l',
  label: 'admin login',
  needsRow: false,
  secret: true,
  prompts: ['Admin password'],
  async run(_client, _row, [password]) {
    if (!password) return null;
    if (!(await node().loginAdmin(password))) throw new Error(t('That password only gives guest access.'));
    return t('logged in as admin');
  },
};

const adminView: ResourceView = {
  name: 'admin',
  hotkey: 'a',
  description: 'Configure your repeater (needs its password)',
  aliases: ['administracion', 'administración', 'config-node'],
  columns: [
    { title: 'SETTING', width: 28 },
    { title: 'VALUE', width: 0 },
  ],
  actions: [
    login,
    {
      key: 'v',
      label: 'read values',
      needsRow: false,
      prompts: [],
      async run() {
        for (const { name } of ADMIN_SETTINGS) await node().readSetting(name);
        return t('settings read');
      },
    },
    {
      key: 'e',
      label: 'edit',
      needsRow: true,
      prompts: ['New value'],
      initial: (row) => node().settings.get(String(row?.id)) ?? '',
      async run(_client, row, [value]) {
        if (!value?.trim()) return null;
        return node().changeSetting(String(row!.id), value.trim());
      },
    },
    {
      key: 'a',
      label: 'send advert',
      needsRow: false,
      prompts: [],
      run: () => node().run('advert'),
    },
    {
      key: 'b',
      label: 'reboot',
      needsRow: false,
      prompts: ['Reboot the repeater? (y/N)'],
      async run(_client, _row, [answer]) {
        return isYes(answer) ? node().run('reboot') : null;
      },
    },
  ],
  async load() {
    const service = node();
    if (!service.repeater) throw new Error(t('Choose your repeater first, in "node".'));
    if (!service.isAdmin) {
      return { entries: [{ id: 'login', enter: 'l', cells: [t('Log in as admin'), t('press enter and type the password')] }] };
    }
    return {
      entries: ADMIN_SETTINGS.map(({ name, label }) => ({
        id: name,
        enter: 'e',
        cells: [label(), service.settings.get(name) ?? t('— (v reads them all)')],
      })),
    };
  },
};

const terminalView: ResourceView = {
  name: 'terminal',
  hotkey: 'x',
  description: 'Send commands to your repeater, with help for each one',
  aliases: ['cli', 'cmd', 'comandos'],
  columns: [
    { title: 'COMMAND', width: 28 },
    { title: 'WHAT IT DOES', width: 0 },
  ],
  actions: [
    login,
    {
      key: 'x',
      label: 'command',
      needsRow: false,
      prompts: ['Command'],
      suggestions: [async () => CLI_COMMANDS.map((c) => c.command)],
      initial: (row) => (String(row?.id).startsWith('help:') ? String(row!.id).slice('help:'.length) : ''),
      async run(_client, _row, [command]) {
        return command?.trim() ? node().run(command.trim()) : null;
      },
    },
  ],
  async load() {
    const history = node().console.toReversed().map((entry, i): Row => ({
      id: `run:${i}`,
      accent: true,
      cells: [`> ${entry.command}`, entry.reply.split('\n')[0]!],
      detail: { title: `> ${entry.command}`, body: entry.reply },
    }));
    const help = CLI_COMMANDS.map(({ command, about }): Row => ({ id: `help:${command}`, enter: 'x', cells: [command.trim(), about()] }));
    return { entries: [...history, ...help] };
  },
};

export const NODE_VIEWS: ResourceView[] = [nodeView, neighboursView, traceView, mapView, graphsView, adminView, terminalView];
