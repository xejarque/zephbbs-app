import { t } from './i18n.ts';
import { SECTIONS, VIEWS } from './views.ts';
import type { Detail } from './views.ts';

export function helpDetail(): Detail {
  const views = [...SECTIONS, ...VIEWS].map((v) => `  :${t(v.name)}`).join('\n');
  return {
    title: t('help'),
    body: [
      t('NAVIGATION'),
      t('  up/down, j / k   move (scroll when reading)'),
      t('  Home/End, g / G first / last row'),
      t('  PgUp / PgDn     jump 10 rows'),
      t('  Enter, right    open the selected row'),
      t('  Esc, left       go back'),
      t('  At a section root, ← returns focus to the menu'),
      t('  Menu: ↑/↓ choose, Enter or → opens'),
      t('  r               refresh'),
      t('  m               load more'),
      t('  F4              open Radio'),
      t('  n               write in the open channel'),
      '',
      t('PROMPTS'),
      t('  :name           switch view (see below)'),
      t('  /text           filter rows, Esc clears it'),
      t('  Tab             complete (Enter sends what you typed)'),
      t('  :q  or  q       quit'),
      '',
      t('VIEWS'),
      views,
      '',
      t('Each view lists its actions in the key bar at the bottom.'),
    ].join('\n'),
  };
}
