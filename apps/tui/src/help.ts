import { t } from './i18n.ts';
import { VIEWS } from './views.ts';
import type { Detail } from './views.ts';

export function helpDetail(): Detail {
  const views = VIEWS.map((v) => `  :${t(v.name)}`).join('\n');
  return {
    title: t('help'),
    body: [
      t('NAVIGATION'),
      t('  up/down, j / k   move (scroll when reading)'),
      t('  Home/End, g / G first / last row'),
      t('  PgUp / PgDn     jump 10 rows'),
      t('  Enter, right    open the selected row'),
      t('  Esc, left       go back'),
      t('  r               refresh'),
      t('  m               load more'),
      '',
      t('PROMPTS'),
      t('  :name           switch view (see below)'),
      t('  /text           filter rows, Esc clears it'),
      t('  :q  or  q       quit'),
      '',
      t('VIEWS'),
      views,
      '',
      t('Each view lists its own actions in the key bar at the top (post, new mail, delete...).'),
    ].join('\n'),
  };
}
