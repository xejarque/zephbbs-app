import { BoxRenderable, type CliRenderer, StyledText, TextRenderable, fg } from '@opentui/core';
import type { BbsHelloInfo, BbsNodeTelemetry } from 'bbs-core';
import { t } from './i18n.ts';
import { LOGO, theme } from './theme.ts';

export const HEADER_HEIGHT = 7;
export type Hint = readonly [key: string, description: string];

const INFO_WIDTH = 38;
const HINT_COLUMN_WIDTH = 22;
const HINT_KEY_WIDTH = 9;
const LOGO_WIDTH = LOGO[0]!.length + 1;
const MAX_HINT_COLUMNS = 2;
const LABEL_WIDTH = 10;

type Part = readonly [text: string, color: string];

function styled(parts: Part[]): StyledText {
  return new StyledText(parts.map(([text, color]) => fg(color)(text)));
}

export interface HeaderState {
  hello: BbsHelloInfo | null;
  telemetry: BbsNodeTelemetry | null;
  link: string;
  hints: Hint[];
  width: number;
}

function formatUptime(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** k9s-style top bar: node info on the left, key hints in the middle, logo on the right. */
export class Header {
  readonly root: BoxRenderable;
  private readonly info: TextRenderable;
  private readonly hintBox: BoxRenderable;
  private readonly hintColumns: TextRenderable[] = [];
  private readonly logo: TextRenderable;

  constructor(renderer: CliRenderer) {
    this.root = new BoxRenderable(renderer, {
      id: 'header',
      height: HEADER_HEIGHT,
      flexDirection: 'row',
      backgroundColor: theme.bg,
      paddingLeft: 1,
    });
    this.info = new TextRenderable(renderer, { id: 'header-info', content: '', width: INFO_WIDTH });
    this.hintBox = new BoxRenderable(renderer, {
      id: 'header-hints',
      flexGrow: 1,
      flexDirection: 'row',
      backgroundColor: theme.bg,
    });
    for (let i = 0; i < MAX_HINT_COLUMNS; i++) {
      const column = new TextRenderable(renderer, {
        id: `header-hint-${i}`,
        content: '',
        width: HINT_COLUMN_WIDTH,
        visible: false,
      });
      this.hintColumns.push(column);
      this.hintBox.add(column);
    }
    this.logo = new TextRenderable(renderer, { id: 'header-logo', content: '', width: LOGO_WIDTH });
    this.root.add(this.info);
    this.root.add(this.hintBox);
    this.root.add(this.logo);
  }

  update(state: HeaderState): void {
    this.info.content = this.infoLines(state);

    const room = state.width - INFO_WIDTH - 2;
    const showLogo = room >= LOGO_WIDTH + HINT_COLUMN_WIDTH;
    this.logo.visible = showLogo;
    if (showLogo) this.logo.content = this.logoLines();

    const columns = Math.max(0, Math.min(MAX_HINT_COLUMNS, Math.floor((room - (showLogo ? LOGO_WIDTH : 0)) / HINT_COLUMN_WIDTH)));
    this.hintColumns.forEach((el, i) => {
      const slice = state.hints.slice(i * HEADER_HEIGHT, (i + 1) * HEADER_HEIGHT);
      el.visible = i < columns && slice.length > 0;
      if (el.visible) el.content = this.hintLines(slice);
    });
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

  private hintLines(hints: Hint[]): StyledText {
    return styled(
      hints.flatMap(([key, description], i): Part[] => [
        [`<${key}>`.padEnd(HINT_KEY_WIDTH), theme.key],
        [description + (i < hints.length - 1 ? '\n' : ''), theme.dim],
      ]),
    );
  }

  private logoLines(): StyledText {
    return styled(LOGO.map((line, i): Part => [line + (i < LOGO.length - 1 ? '\n' : ''), i === LOGO.length - 1 ? theme.dim : theme.amber]));
  }
}
