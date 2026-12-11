import { StyledText, bg, fg } from '@opentui/core';
import { clipLine, parseAnsi } from './ansi.ts';
import { t } from './i18n.ts';
import { wrap } from './text.ts';
import { theme } from './theme.ts';
import type { Detail, Message } from './views.ts';

export interface Span {
  text: string;
  fg: string;
  bg?: string;
}
export type StyledLine = Span[];

const BODY_BAR = ' │ ';

/** Lays a detail out as styled, width-wrapped lines so the app can scroll through them. */
export function layoutDetail(detail: Detail, width: number): StyledLine[] {
  if (detail.lines) {
    return detail.lines(width).map((line) => line.map(([text, fg, bg]) => ({ text, fg, bg })));
  }
  if (detail.ansi) {
    return parseAnsi(detail.body ?? '').map((line) => clipLine(line, Math.max(1, width - 1)));
  }
  const lines: StyledLine[] = [];
  if (detail.messages?.length) {
    detail.messages.forEach((message, i) => {
      if (i > 0) lines.push([]);
      lines.push(messageHeader(message, width));
      for (const text of wrap(message.text, Math.max(10, width - BODY_BAR.length))) {
        lines.push([
          { text: BODY_BAR, fg: message.accent ? theme.amber : theme.dim },
          { text, fg: theme.value },
        ]);
      }
    });
    if (detail.more) lines.push([], [{ text: ` ▼ m  ${t('load more')}`, fg: theme.key }]);
    return lines;
  }
  for (const text of wrap(detail.body ?? '', Math.max(10, width - 1))) {
    lines.push([{ text: ` ${text}`, fg: theme.fg }]);
  }
  return lines;
}

/** `[#1] label @author  ★ flag ─────────`: badge, who sent it, marks, then a rule to the edge. */
function messageHeader(message: Message, width: number): StyledLine {
  const spans: Span[] = [];
  if (message.badge) spans.push({ text: ` ${message.badge} `, fg: message.accent ? theme.bg : theme.value, bg: message.accent ? theme.amber : theme.selectedBg });
  if (message.authorLabel) spans.push({ text: ` ${message.authorLabel}`, fg: theme.dim });
  spans.push({ text: ` ${message.author} `, fg: theme.amber });
  for (const flag of message.flags ?? []) spans.push({ text: `${flag} `, fg: theme.key });
  const used = spans.reduce((sum, s) => sum + Bun.stringWidth(s.text), 0);
  spans.push({ text: '─'.repeat(Math.max(0, width - used - 1)), fg: theme.faint });
  return clipLine(spans, width);
}

export function toStyledText(lines: StyledLine[]): StyledText {
  const chunks = lines.flatMap((line, i) => {
    const spans = i < lines.length - 1 ? [...line, { text: '\n', fg: theme.fg }] : line;
    return spans.map((s) => (s.bg ? bg(s.bg)(fg(s.fg)(s.text)) : fg(s.fg)(s.text)));
  });
  return new StyledText(chunks);
}
