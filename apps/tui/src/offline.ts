/** Makes a view remember what it read, and fall back to it when the BBS does not answer. */
import { ago } from './gauges.ts';
import { t } from './i18n.ts';
import { readingCache } from './reading-cache.ts';
import type { Detail, ResourceView, Row } from './views.ts';

/** Only what can be saved: rows and messages, not the functions attached to them. */
const plainRow = ({ id, cells, accent }: Row): Row => ({ id, cells, accent });
const plainDetail = ({ title, crumb, body, messages }: Detail): Detail => ({ title, crumb, body, messages });

const age = (savedAt: number): string => ago(Math.round((Date.now() - savedAt) / 1000));

async function orSaved<T>(key: string, read: () => Promise<T>, keep: (fresh: T) => unknown, restore: (saved: never, at: number) => T): Promise<T> {
  const cache = readingCache();
  try {
    const fresh = await read();
    cache?.save(key, keep(fresh));
    return fresh;
  } catch (err) {
    const saved = cache?.read<never>(key);
    if (!saved) throw err;
    return restore(saved.value, saved.at);
  }
}

export function remembered(view: ResourceView): ResourceView {
  const { open } = view;
  return {
    ...view,
    load: (client, onPage) =>
      orSaved(
        `rows:${view.name}`,
        () => view.load(client, onPage),
        (batch) => batch.entries.map(plainRow),
        (entries: Row[], at) => ({ entries, notice: t('no answer: saved copy from {age}', { age: age(at) }) }),
      ),
    open:
      open &&
      ((client, row, onPage) =>
        orSaved(
          `detail:${view.name}:${row.id}`,
          () => open(client, row, onPage),
          plainDetail,
          (detail: Detail, at) => ({ ...detail, title: `${detail.title} · ${t('saved {age}', { age: age(at) })}` }),
        )),
  };
}
