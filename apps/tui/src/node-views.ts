/** Sections about the repeater and the mesh around it. They are ordinary views: same keys as the rest. */
import type { ModemContact, TraceResult } from 'bbs-core';
import { describeRoute } from './bbs-directory.ts';
import { GattBbsTransport } from 'bbs-core';
import { readPages } from './pages.ts';
import { CLI_COMMANDS } from './cli-reference.ts';
import type { Line } from './full-screen.ts';
import { ago, duration, measurement, meterLine, snrBar, sparkline, volts } from './gauges.ts';
import { t } from './i18n.ts';
import { type NodeData, type NodeService, REPEATER_TYPE, type Sample, node } from './node-service.ts';
import type { Detail, ResourceView, Row, ViewAction } from './views.ts';
import { fit, wrap } from './text.ts';
import { theme } from './theme.ts';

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
  const rows: [string, string | undefined, string?][] = [
    [t('Name'), owner?.name || name],
    [t('Firmware'), owner?.firmware],
    [t('Owner'), owner?.owner],
  ];
  if (stats) {
    const airtime = (secs: number) => `${duration(secs)}  (${((secs / Math.max(1, stats.uptimeSecs)) * 100).toFixed(1)} %)`;
    rows.push(
      [t('Uptime'), duration(stats.uptimeSecs)],
      [t('Battery'), volts(stats.batteryMv)],
      [t('Temperature'), measurement(sensors?.temperatureC ?? NaN, '°C')],
      [t('Last SNR'), measurement(stats.lastSnrDb, 'dB'), snrBar(stats.lastSnrDb)],
      [t('Last RSSI'), measurement(stats.lastRssiDbm, 'dBm')],
      [t('Noise floor'), measurement(stats.noiseFloorDbm, 'dBm')],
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
  return rows.filter(([, value]) => value).map(([label, value, meter]) => ({
    id: label, cells: [label, value!], meters: meter ? { 1: meter } : undefined,
  }));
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
  const hops = [...result.hops.map((hop) => ({ name: service.hopName(hop.hash), snr: hop.snrDb })),
    { name: t('YOU'), snr: result.returnSnrDb }];
  return {
    title: t('trace / {name}', { name: target.name }),
    lines: (width) => {
      const showBar = width >= 46;
      const values = hops.map(({ snr }) => measurement(snr, 'dB'));
      const valueWidth = Math.max(...values.map((value) => Bun.stringWidth(value)));
      const nameWidth = Math.max(1, Math.min(28, width - valueWidth - (showBar ? 16 : 7)));
      return [
        [[`  ${t('YOU')}`, theme.value]],
        [['  │', theme.dim]],
        ...hops.map(({ name, snr }, index): Line => [
          [`  ${index === hops.length - 1 ? '└' : '├'}─▶ `, theme.dim],
          [fit(name, nameWidth) + ' ', theme.value],
          ...(showBar ? [...meterLine(fit(snrBar(snr), 8)), [' ', theme.dim] as const] : []),
          [values[index]!, theme.value],
        ]),
        [],
        ...wrap(t('Round trip: {secs} s', { secs: (result.roundTripMs / 1000).toFixed(1) }), width).map((text): Line => [[text, theme.value]]),
        ...wrap(t('The SNR next to each node is how well it heard the previous one.'), width).map((text): Line => [[text, theme.dim]]),
      ];
    },
  };
}

async function openTrace(target: ModemContact | undefined): Promise<Detail> {
  const service = node();
  if (!target || target.type !== REPEATER_TYPE) throw new Error(t('Only repeaters answer a trace.'));
  return traceDetail(service, target, await service.trace(target));
}

const neighboursView: ResourceView = {
  name: 'neighbours',
  hotkey: 'v',
  description: 'MeshCore neighbours heard directly',
  aliases: ['mc', 'mc.neighbors', 'nb', 'vecinos', 'neighbors'],
  columns: [
    { title: 'NODE', width: 0 },
    { title: 'SNR', width: 19 },
    { title: 'HEARD', width: 14, hideBelow: 52 },
  ],
  async load() {
    const service = node();
    const neighbours = await service.readNeighbours();
    return {
      entries: neighbours.map((n) => ({
        id: n.keyPrefix,
        cells: [service.contactByPrefix(n.keyPrefix)?.name ?? n.keyPrefix, measurement(n.snrDb, 'dB'), ago(n.heardSecsAgo)],
        meters: { 1: snrBar(n.snrDb) },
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
  const recent = samples.slice(-GRAPH_POINTS);
  const traffic = (read: (s: Sample) => number) => recent.slice(1).map((s, i) => Math.max(0, read(s) - read(recent[i]!)));
  const series: [string, number[], (v: number) => string][] = [
    [t('Battery'), recent.map((s) => s.batteryMv > 0 ? s.batteryMv : NaN), volts],
    [t('Last SNR'), recent.map((s) => s.snrDb), (v) => measurement(v, 'dB')],
    [t('Last RSSI'), recent.map((s) => s.rssiDbm), (v) => measurement(v, 'dBm')],
    [t('Noise floor'), recent.map((s) => s.noiseDbm), (v) => measurement(v, 'dBm')],
    [t('Received between readings'), traffic((s) => s.received), (v) => measurement(v, t('packets'))],
    [t('Sent between readings'), traffic((s) => s.sent), (v) => measurement(v, t('packets'))],
  ];
  return series
    .map(([label, values, format]) => {
      const readings = values.filter(Number.isFinite);
      const current = values.at(-1);
      const now = current !== undefined ? format(current) : '—';
      const range = readings.length > 1
        ? `${format(Math.min(...readings))} / ${format(Math.max(...readings))}`
        : readings.length ? t('1 reading') : '—';
      return {
        id: label,
        cells: [label, now, range],
        trends: { 3: readings },
        detail: {
          title: label,
          lines: (width): Line[] => [
            [[`${t('NOW')}  ${now}`, theme.value]],
            ...wrap(`${t('MIN / MAX')}  ${range}`, width).map((text): Line => [[text, theme.dim]]),
            [[sparkline(readings, width), theme.fg]],
          ],
        },
      };
    });
}

const graphsView: ResourceView = {
  name: 'graphs',
  hotkey: 'h',
  description: 'How battery, signal and traffic change over time',
  aliases: ['graficas', 'gráficas', 'history'],
  columns: [
    { title: 'METRIC', width: 0 },
    { title: 'NOW', width: 14 },
    { title: 'MIN / MAX', width: 24, hideBelow: 57 },
    { title: 'TREND', width: 25, hideBelow: 65 },
  ],
  async load() {
    const service = node();
    await service.readStats();
    const history = service.history();
    return { entries: graphRows(history), notice: history.length === 1 ? t('1 reading') : undefined };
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

const mtNeighbours: ResourceView = {
  name: 'Meshtastic',
  hotkey: 'u',
  aliases: ['mt', 'mt.neighbors'],
  description: 'Meshtastic neighbours heard directly (admin)',
  columns: neighboursView.columns,
  actions: [login],
  load: (_client, onPage) => readPages(async (page) => {
    const reply = await node().run('mt.neighbors ' + page);
    const [header, ...lines] = reply.trim().split(/\r?\n/);
    if (header === 'Meshtastic neighbors: -none-') return { totalPages: 1, entries: [] };
    const title = /^Meshtastic neighbors \(\d+\) (\d+)\/(\d+)$/.exec(header ?? '');
    if (!title || Number(title[1]) !== page || Number(title[2]) > 4) throw new Error(reply);
    const entries = lines.map((line, i) => {
      const match = /^(.+) \((-?\d+(?:\.\d+)?), ([^)]+)\)$/.exec(line);
      if (!match) throw new Error(line);
      return {
        id: page + '-' + i,
        cells: [match[1]!, measurement(Number(match[2]), 'dB'), match[3]!],
        meters: { 1: snrBar(Number(match[2])) },
      };
    });
    return { totalPages: Number(title[2]), entries };
  }, onPage),
};

const rooms: ResourceView = {
  name: 'rooms',
  aliases: ['salas', 'room'],
  hotkey: 'o',
  description: 'Room Server chat over NUS',
  columns: [{ title: 'NODE', width: 0 }],
  async load(client) {
    const link = client.transport;
    if (!(link instanceof GattBbsTransport) || link.mode !== 'ble-nus') throw new Error(t('Choose NUS for room chat.'));
    return { entries: link.getContacts().filter((c) => c.type === 3 && c.publicKey)
      .map((c) => ({ id: c.pkHex, cells: [c.name] })) };
  },
  async open(client, row) {
    const link = client.transport;
    if (!(link instanceof GattBbsTransport)) throw new Error(t('Choose NUS for room chat.'));
    const key = String(row.id);
    const messages = link.roomMessages(key);
    return {
      title: row.cells[0]!,
      messages: messages?.length ? messages : undefined,
      body: messages ? t('Press r to read new messages.') : t('Press l to join this room.'),
      actions: [{
        key: 'l', label: t('Join room'), needsRow: false, secret: true, prompts: [t('Room password')], inputMaxBytes: 15,
        async run(_client, _row, [password]) {
          return await link.enterRoom(key, password ?? '') ? t('Joined room') : t('Read-only room');
        },
      }, {
        key: 'n', label: t('Post to room'), needsRow: false, prompts: ['Message'], inputMaxBytes: 140, draft: () => `room:${key}`,
        async run(_client, _row, [text]) {
          if (!text?.trim()) return null;
          await link.postRoom(key, text);
          return t('Sent to Companion');
        },
      }],
    };
  },
};

export const NODE_VIEWS: ResourceView[] = [nodeView, neighboursView, mtNeighbours, rooms, traceView, mapView, graphsView, adminView, terminalView];
