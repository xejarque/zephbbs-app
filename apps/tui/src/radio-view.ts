import { CHANNEL_TEXT_MAX_BYTES } from 'bbs-core';
import { layoutDetail } from './detail-render.ts';
import type { Line } from './full-screen.ts';
import { getLocale, t } from './i18n.ts';
import type { RadioSession } from './radio.ts';
import type { Detail, Message, ResourceView, Row } from './views.ts';

export const RADIO_VIEW: ResourceView = {
  name: 'radio',
  hotkey: 'F4',
  description: 'Live LoRa channel chat',
  aliases: ['channels', 'canales'],
  columns: [
    { title: 'CHANNEL', width: 0 },
    { title: 'NEW', width: 8 },
    { title: 'LAST MESSAGE', width: 0, hideBelow: 56 },
  ],
  async load() {
    return { entries: [] };
  },
};

const plain = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ');

export const newMessages = (n: number): string => n === 1 ? t('1 new') : t('{n} new', { n });

export function radioRows(radio: RadioSession): Row[] {
  return radio.channels().map(({ id, name, unread, messages }) => {
    const title = plain(name ?? t('Channel {id}', { id }));
    return {
      id,
      accent: unread > 0,
      cells: [title, unread ? String(unread) : '—', plain(messages.at(-1)?.text ?? '')],
      detail: channelDetail(radio, id, title, Boolean(name && radio.connected)),
    };
  });
}

function channelDetail(radio: RadioSession, id: number, title: string, canSend: boolean): Detail {
  const detail: Detail = {
    title,
    radioChannel: id,
    lines: (width): Line[] => {
      const times = new Intl.DateTimeFormat(getLocale(), { hour: '2-digit', minute: '2-digit' });
      const messages = (radio.channel(id)?.messages ?? []).map(({ outgoing, timestamp, text }): Message => {
        const separator = outgoing ? -1 : text.indexOf(': ');
        return {
          badge: timestamp > 0 ? times.format(new Date(timestamp * 1000)) : '—',
          author: outgoing ? t('You') : separator > 0 ? plain(text.slice(0, separator)) : t('Unknown sender'),
          flags: outgoing ? [t('accepted by Companion')] : undefined,
          text: plain(separator > 0 ? text.slice(separator + 2) : text),
        };
      });
      const body = messages.length ? undefined : t('No messages in this channel yet.');
      return layoutDetail({ title, messages, body }, width)
        .map((line) => line.map(({ text, fg, bg }) => [text, fg, bg]));
    },
  };
  if (!canSend) return detail;
  detail.actions = [{
    key: 'n',
    label: t('Send to channel'),
    needsRow: false,
    prompts: [t('Message to {channel}', { channel: title })],
    inputMaxBytes: CHANNEL_TEXT_MAX_BYTES,
    keepView: true,
    initial: () => radio.channel(id)?.draft ?? '',
    async run(_client, _row, [content]) {
      const text = content?.trim();
      if (!text) return null;
      await radio.send(id, text);
      return t('Companion accepted the message for {channel}.', { channel: title });
    },
  }];
  return detail;
}
