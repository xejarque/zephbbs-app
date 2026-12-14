import type { ModemContact } from 'bbs-core';
import { t } from './i18n.ts';

const ZBBS_NAME = /\bz?bbs\b/i;
/** Meshtastic nodes seen through the mesh carry this suffix; they never run a BBS. */
const MESHTASTIC_NAME = /\(MT\)\s*$/;
/** A BBS advertises as a chat identity; the repeater hosting it is another contact that never answers. */
const REPEATER_TYPE = 2;

/** Advert timestamps come from the sender's clock, so wildly old or future ones are not shown. */
const MAX_CLOCK_SKEW_SECS = 300;
const MAX_PLAUSIBLE_AGE_SECS = 30 * 24 * 3600;

const hops = (c: ModemContact): number => c.pathLen ?? Number.POSITIVE_INFINITY;

/**
 * BBS candidates, best first: direct links, then fewer hops, then unknown routes, and the most
 * recent advert breaks ties. Both ZBBS labels and firmware BBS suffixes qualify, unless `wanted` asks for a
 * name explicitly. Repeaters and Meshtastic nodes are always left out.
 */
export function rankContacts(contacts: ModemContact[], wanted?: string): ModemContact[] {
  const matches = (c: ModemContact): boolean =>
    wanted ? c.name.toLowerCase().includes(wanted.toLowerCase()) : ZBBS_NAME.test(c.name);
  return contacts
    .filter((c) => c.type !== REPEATER_TYPE && !MESHTASTIC_NAME.test(c.name) && matches(c))
    .sort((a, b) => hops(a) - hops(b) || (b.lastAdvert ?? 0) - (a.lastAdvert ?? 0));
}

export function describeRoute(c: ModemContact): string {
  if (c.pathLen === undefined) return t('route unknown');
  if (c.pathLen === 0) return t('direct');
  return c.pathLen === 1 ? t('1 hop') : t('{n} hops', { n: c.pathLen });
}

export function describeAge(lastAdvert: number | undefined, nowSecs: number): string {
  if (!lastAdvert) return '';
  const age = nowSecs - lastAdvert;
  if (age < -MAX_CLOCK_SKEW_SECS || age > MAX_PLAUSIBLE_AGE_SECS) return '';
  if (age < 60) return t('just now');
  if (age < 3600) return t('{n} min ago', { n: Math.floor(age / 60) });
  if (age < 86400) return t('{n} h ago', { n: Math.floor(age / 3600) });
  return t('{n} d ago', { n: Math.floor(age / 86400) });
}
