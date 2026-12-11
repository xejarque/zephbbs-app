import type { GattBbsTransport, ModemContact } from 'bbs-core';
import { describeAge, describeRoute, rankContacts } from './bbs-directory.ts';
import { type FullScreen, type Line, center, centerBlock, focusLine, logoLines, spinner } from './full-screen.ts';
import { t } from './i18n.ts';
import { fit, scrollOffset } from './text.ts';
import { theme } from './theme.ts';

const MAX_CARDS = 4;
const REFRESH_MS = 30000;
const CARD_WIDTH = 48;

export interface PickerModel {
  entries: ModemContact[];
  selected: number;
  contactsRead: number;
  loading: boolean;
}

/** Filled dots show how good the route is: the fewer hops, the more of them. */
function signalDots({ pathLen }: ModemContact): string {
  if (pathLen === undefined) return '○○○';
  if (pathLen === 0) return '●●●';
  return pathLen <= 2 ? '●●○' : '●○○';
}

/** Two rows per BBS: its name and route, then when we last heard it. */
function card(c: ModemContact, selected: boolean, nowSecs: number, width: number): Line[] {
  const dots = signalDots(c);
  const name = fit(c.name, width - dots.length - 3);
  const age = describeAge(c.lastAdvert, nowSecs);
  const route = [describeRoute(c), age].filter(Boolean).join(' · ');
  const row = (line: Line): Line => [['│ ', theme.dim], ...line, [' │', theme.dim]];
  return [
    row(focusLine([[name + ' ', theme.value], [dots, theme.dim]], selected, width)),
    row([[fit('  ' + route, width), theme.dim]]),
  ];
}

function statusLine({ loading, entries, contactsRead }: PickerModel, frame: number): Line {
  const busy: Line[number] = [`${spinner(frame)}  `, theme.amber];
  if (loading) return [busy, [t('Looking for BBSes… {n} contacts read', { n: contactsRead }), theme.value]];
  if (entries.length === 0) return [busy, [t('No zbbs BBS yet. Listening for adverts…'), theme.value]];
  return [['✓  ', theme.fg], [t('BBS found: {n} · still listening', { n: entries.length }), theme.value]];
}

/** The visible slice of the list, framed and scrolled so the highlighted BBS is always on screen. */
function entryLines({ entries, selected }: PickerModel, nowSecs: number, width: number, first: number, limit: number): Line[] {
  if (entries.length === 0) return [];
  const gap: Line = [['│' + ' '.repeat(width + 2) + '│', theme.dim]];
  const cards = entries
    .slice(first, first + limit)
    .flatMap((c, i) => [...(i > 0 ? [gap] : []), ...card(c, first + i === selected, nowSecs, width)]);
  const edge = '─'.repeat(width + 2);
  return [[[`╭${edge}╮`, theme.dim]], ...cards, [[`╰${edge}╯`, theme.dim]]];
}

export function pickerLines(model: PickerModel, frame: number, width: number, nowSecs: number, height = 28, offset = 0): Line[] {
  const limit = cardLimit(height);
  const first = scrollOffset(offset, model.selected, model.entries.length, limit);
  return [
    ...(height >= 24 ? logoLines(width) : [center([['ZBBS', theme.amber]], width)]),
    [],
    center(statusLine(model, frame), width),
    [],
    ...centerBlock(entryLines(model, nowSecs, Math.max(4, Math.min(CARD_WIDTH, width - 4)), first, limit), width),
    [],
    ...t('↑/↓ choose · enter connect · r refresh · q quit').split(' · ').reduce<string[]>((lines, item) => {
      const previous = lines.at(-1);
      if (previous && Bun.stringWidth(previous + ' · ' + item) <= width) lines[lines.length - 1] = previous + ' · ' + item;
      else lines.push(item);
      return lines;
    }, []).map((text) => center([[text, theme.value]], width)),
  ];
}

function cardLimit(height: number): number {
  return Math.max(1, Math.min(MAX_CARDS, Math.floor((height - (height >= 24 ? 14 : 8)) / 3)));
}

/**
 * Live list of the BBSes the Companion knows; resolves with the chosen one, or null to quit.
 * The highlight sits on the best BBS until the user moves it (or `highlightedKey` is given); from
 * then on it follows that contact, not its row, because the list re-sorts as contacts arrive.
 */
export function pickBbs(screen: FullScreen, link: GattBbsTransport, highlightedKey?: string): Promise<ModemContact | null> {
  return new Promise((resolve) => {
    let selectedKey = highlightedKey;
    let offset = 0;
    const entries = (): ModemContact[] => rankContacts(link.getContacts());
    const indexIn = (list: ModemContact[]): number => Math.max(0, list.findIndex((c) => c.pkHex === selectedKey));
    const refresh = (): void => void link.refreshContacts().catch(() => undefined);
    const refreshTimer = setInterval(refresh, REFRESH_MS);
    const finish = (choice: ModemContact | null): void => {
      clearInterval(refreshTimer);
      resolve(choice);
    };

    screen.show({
      lines: (frame, width, height) => {
        const list = entries();
        const model = { entries: list, selected: indexIn(list), contactsRead: link.getContacts().length, loading: !link.hasSyncedContacts() };
        offset = scrollOffset(offset, model.selected, list.length, cardLimit(height));
        return pickerLines(model, frame, width, Date.now() / 1000, height, offset);
      },
      onKey: (key) => {
        const list = entries();
        const current = indexIn(list);
        const highlight = (i: number): void => {
          selectedKey = list[Math.min(list.length - 1, Math.max(0, i))]?.pkHex;
        };
        if (key.name === 'up' || key.name === 'k') highlight(current - 1);
        else if (key.name === 'down' || key.name === 'j') highlight(current + 1);
        else if (key.name === 'return' && list[current]) finish(list[current]);
        else if (key.name === 'r') refresh();
        else if (key.name === 'q' || key.name === 'escape') finish(null);
      },
    });
  });
}
