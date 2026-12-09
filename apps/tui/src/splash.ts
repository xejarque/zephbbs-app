import { t } from './i18n.ts';
import { LOGO } from './theme.ts';

export const SPLASH_MS = 1400;

export function splashScreen(width: number, height: number, link: string): string {
  const lines = [
    ...LOGO,
    '',
    t('Z E P H C O R E   B B S   T E R M I N A L'),
    '',
    `ATDT ${link.toUpperCase()}`,
    'CONNECT 9600/LORA',
    '',
    t('HANDSHAKING . . .'),
  ];
  const top = Math.max(0, Math.floor((height - lines.length) / 2) - 1);
  const centered = lines.map((l) => ' '.repeat(Math.max(0, Math.floor((width - l.length) / 2))) + l);
  return `${'\n'.repeat(top)}${centered.join('\n')}`;
}
