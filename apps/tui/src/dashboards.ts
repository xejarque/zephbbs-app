import type { BbsHelloInfo, BbsNodeTelemetry, CompanionTelemetry, ModemContact } from 'bbs-core';
import { describeRoute } from './bbs-directory.ts';
import { type Line, fitLine, lineWidth } from './full-screen.ts';
import { duration, measurement, volts } from './gauges.ts';
import { t } from './i18n.ts';
import { newsPreview } from './news.ts';
import { panel } from './panel.ts';
import type { RadioSession } from './radio.ts';
import { newMessages } from './radio-view.ts';
import { theme } from './theme.ts';

export interface MonitorState {
  companion: Readonly<CompanionTelemetry>;
  contacts: ModemContact[];
  radio?: RadioSession;
  hello: BbsHelloInfo | null;
  bbs: BbsNodeTelemetry | null;
  stationName?: string;
  link: string;
}

const safe = (value: string): string => value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ');
const stat = (label: string, value: string): Line => [[label.padEnd(10) + ' ', theme.dim], [value, theme.value]];
const dbm = (value: number | undefined): string => measurement(value || NaN, 'dBm');

function sideBySide(left: Line[], right: Line[], leftWidth: number): Line[] {
  return left.map((row, i) => [...row, [' '.repeat(Math.max(0, leftWidth - lineWidth(row))), theme.bg], ...right[i]!]);
}

function channelActivity(radio: RadioSession | undefined, limit: number): Line[] {
  const recent = radio?.recentChannels(limit) ?? [];
  if (!recent.length) {
    return [[[radio?.supported === false ? t('Channels need primary BLE') : t('Waiting for channel activity'), theme.dim]]];
  }
  return recent.map(({ id, name, text }) => [[safe(name ?? t('Channel {id}', { id })) + '  ', theme.amber], [safe(text), theme.value]]);
}

function bbsSignal(bbs: BbsNodeTelemetry | null): string {
  return bbs ? signal(Number(bbs.snrDb), bbs.rssiDbm) : '—';
}

function signal(snr: number | undefined, rssi: number | undefined): string {
  return `SNR ${measurement(snr ?? NaN, 'dB')} · RSSI ${dbm(rssi)}`;
}

function bbsCounts(hello: BbsHelloInfo | null): string {
  return hello ? `${t('{n} boards', { n: hello.boardsCount })} · ${t('{n} unread', { n: hello.unreadMail })}` : '—';
}

function bbsState({ bbs, hello, stationName }: MonitorState): Line[] {
  const access = hello?.access === 'open' ? t('open') : hello?.access === 'private' ? t('private') : hello?.access;
  return [
    stat(t('Station'), hello ? `${safe(stationName || hello.nodeName)} [${access}]` : safe(stationName ?? '—')),
    [[bbsCounts(hello), theme.value]],
    stat(t('Battery'), `${volts(bbs?.batteryMv ?? 0)}  ·  ${bbs ? duration(bbs.uptimeSecs) : '—'}`),
    [[bbsSignal(bbs), theme.value]],
    stat(t('Mesh status'), bbs ? `${t('{n} nbrs', { n: bbs.neighbors })} · ${bbs.hops ? t('{n} hops', { n: bbs.hops }) : t('direct')}` : '—'),
  ];
}

function companionState({ companion, link }: MonitorState): Line[] {
  const c = companion;
  const frequency = [
    c.frequencyMhz ? `${c.frequencyMhz} MHz` : '',
    c.bandwidthKhz ? `${c.bandwidthKhz} kHz` : '',
    c.spreadingFactor ? `SF${c.spreadingFactor}` : '',
  ].filter(Boolean).join(' · ');
  const power = c.rxAirSecs !== undefined && c.txAirSecs !== undefined
    ? `${t('Airtime')} ↓ ${c.rxAirSecs}s ↑ ${c.txAirSecs}s` : '';
  return [
    stat(t('Device'), safe(c.name ?? link)),
    stat(t('RF setup'), frequency || '—'),
    stat(t('Battery'), `${volts(c.batteryMv ?? 0)}  ·  ${c.uptimeSecs === undefined ? '—' : duration(c.uptimeSecs)}`),
    [['RX  ', theme.dim], [signal(c.lastSnrDb, c.lastRssiDbm), theme.value]],
    stat(t('Traffic'), c.packetsReceived === undefined
      ? t('{n} observed on this link', { n: c.observedRx })
      : `↓ ${c.packetsReceived}  ↑ ${c.packetsSent ?? '—'}  ·  ${t('errors {n}', { n: c.receiveErrors ?? '—' })}`),
    ...(power ? [[[power, theme.dim]] as Line] : []),
    ...(c.noiseDbm === undefined ? [] : [stat(t('Noise'), measurement(c.noiseDbm, 'dBm'))]),
  ];
}

function localActivity({ contacts, radio }: MonitorState, limit: number): Line[] {
  const known = [...contacts].sort((a, b) => (b.lastAdvert ?? 0) - (a.lastAdvert ?? 0)).slice(0, limit >= 6 ? 2 : limit >= 4 ? 1 : 0);
  const names = known.map((contact): Line => [[safe(contact.name) + '  ', theme.value], [describeRoute(contact), theme.dim]]);
  const activity: Line = [[t('Channels'), theme.key],
    ['  ·  ' + (radio?.unread ? newMessages(radio.unread) : 'F4'), radio?.unread ? theme.amber : theme.dim]];
  return [
    [[t('Known contacts') + ` · ${contacts.length}`, theme.key]],
    ...names,
    activity,
    ...channelActivity(radio, Math.max(1, limit - 2 - names.length)),
  ];
}

const fill = (rows: Line[], height: number): Line[] => Array.from({ length: height }, (_, i) => rows[i] ?? []);

/** Monitoring stays mounted while the workspace navigates. */
export function monitorRail(state: MonitorState, width: number, height: number): Line[] {
  const news = newsPreview();
  if (height >= 30) {
    const activityRoom = height >= 35 ? 7 : 5;
    return [
      ...panel('Companion · ' + t('Status'), fill(companionState(state), 7), width), [],
      ...panel('Companion · ' + t('Local mesh'), fill(localActivity(state, activityRoom), activityRoom), width), [],
      ...panel('BBS · ' + t('Station'), bbsState(state), width), [],
      ...panel('BBS · ' + t('Board activity'), news, width),
    ];
  }
  const room = height - 5; // two borders per panel, plus the gap
  const companionBudget = Math.floor(room * 0.59);
  const bbsBudget = room - companionBudget;
  const activityRoom = companionBudget >= 12 ? 6 : companionBudget >= 9 ? 5 : 4;
  const companion = [...companionState(state).slice(0, companionBudget - activityRoom), ...localActivity(state, activityRoom)];
  const bbs = [...bbsState(state), ...(bbsBudget >= 8 ? [[[t('Board activity'), theme.key]] as Line] : []), ...news];
  return [...panel('Companion', fill(companion, companionBudget), width), [], ...panel('BBS', fill(bbs, bbsBudget), width)];
}

export function monitorBand(state: MonitorState, width: number, hasRoom: boolean): Line[] {
  const c = state.companion;
  const b = state.bbs;
  const bbsName = safe(state.stationName || state.hello?.nodeName || '—');
  const local: Line = [[safe(c.name || state.link), theme.value],
    [c.frequencyMhz ? ` · ${c.frequencyMhz} MHz` : '', theme.dim]];
  const activity = channelActivity(state.radio, 2);
  if (width >= 75 && hasRoom) {
    const leftWidth = Math.floor((width - 1) / 2);
    return sideBySide(
      panel('Companion', fill([
        local,
        stat(t('Battery'), `${volts(c.batteryMv ?? 0)} · ${t('{n} contacts', { n: state.contacts.length })}`),
        ...activity,
      ], 4), leftWidth),
      panel('BBS', fill([
        [[bbsName, theme.value]], [[bbsCounts(state.hello), theme.value]],
        ...(b ? [[[bbsSignal(b), theme.value]] as Line] : []),
        ...newsPreview().slice(0, 1),
      ], 4), width - leftWidth - 1),
      leftWidth + 1,
    );
  }
  return [
    fitLine([['Companion  ', theme.key], ...local], width, true),
    fitLine([['LoRa  ', theme.key], ...activity[0]!], width, true),
    fitLine([['BBS  ', theme.key], [bbsName + '  ·  ', theme.value],
      [state.hello ? t('{n} unread', { n: state.hello.unreadMail }) : '—', theme.dim],
      [b ? ` · SNR ${measurement(Number(b.snrDb), 'dB')}` : '', theme.dim]], width, true),
  ];
}
