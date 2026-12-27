/** Makes a view remember what it read, and fall back to it when the BBS does not answer. */
import { isRefusal } from './errors.ts';
import { ago } from './gauges.ts';
import { t } from './i18n.ts';
import { readingCache } from './reading-cache.ts';
import type { Batch, OnPage } from './pages.ts';
import type { Detail, ResourceView, Row } from './views.ts';

/** Only what can be saved: rows and messages, not the functions attached to them. */
const plainRow = ({ id, cells, accent }: Row): Row => ({ id, cells, accent });
const plainDetail = ({ title, crumb, body, messages }: Detail): Detail => ({ title, crumb, body, messages });

const age = (savedAt: number): string => ago(Math.round((Date.now() - savedAt) / 1000));

interface Copy<T, S> {
  key: string;
  read(onPage: OnPage | undefined): Promise<T>;
  keep(fresh: T): S;
  size(saved: S): number;
  restore(saved: S, at: number): T;
}

async function orSaved<T extends { failure?: string }, S>({ key, read, keep, size, restore }: Copy<T, S>, onPage?: OnPage): Promise<T> {
  const cache = readingCache();
  let stopped = false;
  try {
    const fresh = await read(onPage && ((page, total) => {
      const goOn = onPage(page, total);
      stopped ||= !goOn;
      return goOn;
    }));
    if (fresh.failure || stopped) cache?.savePartial(key, keep(fresh), size);
    else cache?.save(key, keep(fresh));
    return fresh;
  } catch (err) {
    // A refusal is an answer: an old copy would hide the reason.
    if (isRefusal(err)) throw err;
    const saved = cache?.read<S>(key);
    if (!saved) throw err;
    return restore(saved.value, saved.at);
  }
}

export function remembered(view: ResourceView): ResourceView {
  const { open } = view;
  return {
    ...view,
    load: (client, onPage) =>
      orSaved<Batch<Row>, Row[]>({
        key: `rows:${view.name}`,
        read: (next) => view.load(client, next),
        keep: (batch) => batch.entries.map(plainRow),
        size: (entries) => entries.length,
        restore: (entries, at) => ({ entries, notice: t('no answer: saved copy from {age}', { age: age(at) }) }),
      }, onPage),
    open:
      open &&
      ((client, row, onPage) =>
        orSaved<Detail, Detail>({
          key: `detail:${view.name}:${row.id}`,
          read: (next) => open(client, row, next),
          keep: plainDetail,
          size: (detail) => detail.messages?.length ?? 0,
          restore: (detail, at) => ({ ...detail, title: `${detail.title} · ${t('saved {age}', { age: age(at) })}` }),
        }, onPage)),
  };
}
