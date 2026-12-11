import { BoxRenderable, type CliRenderer, TextRenderable } from '@opentui/core';
import { type Line, fitLine, focusLine, toStyled } from './full-screen.ts';
import { t } from './i18n.ts';
import { newMessages } from './radio-view.ts';
import { fit, scrollOffset } from './text.ts';
import { LOGO, theme } from './theme.ts';

export const HEADER_HEIGHT = 1;
export type Hint = readonly [key: string, description: string];
export const WIDE_MENU_WIDTH = 34;
export const COMPACT_MENU_WIDTH = 19;

export interface NavigationItem {
  title: string;
  current: boolean;
  focused: boolean;
}

/** The link and unread indicator remain visible on every screen. */
export class Header {
  readonly root: BoxRenderable;
  private readonly text: TextRenderable;

  constructor(renderer: CliRenderer) {
    this.root = new BoxRenderable(renderer, {
      id: 'header',
      height: HEADER_HEIGHT,
      backgroundColor: theme.bg,
      paddingLeft: 1,
      paddingRight: 1,
    });
    this.text = new TextRenderable(renderer, { id: 'header-text', height: HEADER_HEIGHT, content: '' });
    this.root.add(this.text);
  }

  paint(): void {
    this.root.backgroundColor = theme.bg;
  }

  update(width: number, link: string, radioUnread: number | undefined): void {
    const room = width - 2;
    const radio = radioUnread === undefined ? '' : radioUnread ? `F4 Radio · ${newMessages(radioUnread)}` : 'F4 Radio';
    const linkWidth = Math.max(0, room - (radio ? Bun.stringWidth(radio) + 2 : 0));
    const shortLink = width < 50 ? link.replace(' · ', ' ') : link;
    const status: Line = [[' ZBBS ', theme.amber, theme.panel], [' ' + fit(shortLink, linkWidth - 7), theme.value]];
    if (radio) status.push(['  ' + radio, radioUnread ? theme.amber : theme.key]);
    this.text.content = toStyled([fitLine(status, room, true)]);
  }
}

const SMALL_LOGO = ['╺━┓ ┏┓  ┏┓  ┏━╸', '┏━┛ ┣┻┓ ┣┻┓ ┗━┓', '┗━╸ ┗━┛ ┗━┛ ╺━┛'];

export function sidebarLines(items: NavigationItem[], width: number, height: number, offset: number) {
  const logo = width >= WIDE_MENU_WIDTH && height >= 19 ? LOGO : height >= 12 ? SMALL_LOGO : [];
  const lines: Line[] = logo.map((row): Line => [[' ' + row, theme.amber]]);
  if (logo.length) lines.push([]);
  const groups = height - lines.length >= items.length + 3;
  const room = Math.max(1, height - lines.length - (groups ? 3 : 0));
  const focused = items.findIndex((item) => item.focused);
  const selected = Math.max(0, focused < 0 ? items.findIndex((item) => item.current) : focused);
  const first = scrollOffset(offset, selected, items.length, room);
  for (const [index, item] of items.slice(first, first + room).entries()) {
    const group = index + first;
    if (groups && (group === 0 || group === 4 || group === 5)) {
      const title = group === 0 ? 'BBS' : group === 4 ? 'Companion' : t('Tools');
      lines.push([[' ' + title, theme.dim]]);
    }
    const label: Line = [[item.title, item.current ? theme.fg : theme.value]];
    lines.push(item.current && !item.focused
      ? fitLine([['│ ', theme.amber], ...label], width - 1, true)
      : focusLine(label, item.focused, width - 1));
  }
  return { lines: lines.map((line) => fitLine(line, width, true)), offset: first };
}
