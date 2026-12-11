import { BoxRenderable, type CliRenderer, StyledText, TextRenderable, fg } from '@opentui/core';
import type { BbsHelloInfo, BbsNodeTelemetry } from 'bbs-core';
import { t } from './i18n.ts';
import { LOGO, theme } from './theme.ts';

export const HEADER_HEIGHT = 7;
export type Hint = readonly [key: string, description: string];

const INFO_WIDTH = 40;
const LOGO_WIDTH = LOGO[0]!.length + 4;
const LABEL_WIDTH = 10;

type Part = readonly [text: string, color: string];

function styled(parts: Part[]): StyledText {
  return new StyledText(parts.map(([text, color]) => fg(color)(text)));
}

export interface HeaderState {
  hello: BbsHelloInfo | null;
  telemetry: BbsNodeTelemetry | null;
  link: string;
  width: number;
}

function formatUptime(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** Top bar: the logo on the left and what we know about the node next to it. */
export class Header {
  readonly root: BoxRenderable;
  private readonly logo: TextRenderable;
  private readonly info: TextRenderable;

  constructor(renderer: CliRenderer) {
    this.root = new BoxRenderable(renderer, {
      id: 'header',
      height: HEADER_HEIGHT,
      flexDirection: 'row',
      backgroundColor: theme.bg,
      paddingLeft: 1,
    });
    this.logo = new TextRenderable(renderer, { id: 'header-logo', content: '', width: LOGO_WIDTH });
    this.info = new TextRenderable(renderer, { id: 'header-info', content: '', flexGrow: 1 });
    this.root.add(this.logo);
    this.root.add(this.info);
  }

  paint(): void {
    this.root.backgroundColor = theme.bg;
  }

  update(state: HeaderState): void {
    this.logo.visible = state.width >= LOGO_WIDTH + INFO_WIDTH;
    this.logo.content = this.logoLines();
    this.info.content = this.infoLines(state);
  }

  private infoLines({ hello, telemetry, link }: HeaderState): StyledText {
    const rows: [string, string][] = [
      [t('Node:'), hello ? `${hello.nodeName} [${hello.access}]` : '…'],
      [t('Link:'), link],
      [t('Mail:'), hello ? t('{n} unread', { n: hello.unreadMail }) : '…'],
      [t('Boards:'), hello ? String(hello.boardsCount) : '…'],
      [t('Radio:'), telemetry ? `SNR ${telemetry.snrDb} dB  RSSI ${telemetry.rssiDbm}` : '…'],
      [t('Battery:'), telemetry ? `${(telemetry.batteryMv / 1000).toFixed(2)} V` : '…'],
      [t('Uptime:'), telemetry ? `${formatUptime(telemetry.uptimeSecs)} · ${t('{n} nbrs', { n: telemetry.neighbors })}` : '…'],
    ];
    return styled(
      rows.flatMap(([label, value], i): Part[] => [
        [label.padEnd(LABEL_WIDTH), theme.amber],
        [value + (i < rows.length - 1 ? '\n' : ''), theme.value],
      ]),
    );
  }

  private logoLines(): StyledText {
    return styled(LOGO.map((line, i): Part => [line + (i < LOGO.length - 1 ? '\n' : ''), i === LOGO.length - 1 ? theme.dim : theme.amber]));
  }
}
