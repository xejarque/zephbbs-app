/** The start-up animation: the logo appears line by line while the "modem" wakes up. */
import { type FullScreen, type Line, center, centerBlock, logoLines } from './full-screen.ts';
import { t } from './i18n.ts';
import { theme } from './theme.ts';

export const BOOT_FRAMES = 22;
const FRAMES_PER_STEP = 3;
const BAR_WIDTH = 32;

const steps = (): string[] => ['ATZ  ·········· OK', `${t('LoRa radio')}  ··· OK`, `${t('Mesh network')}  · OK`, `ATDT ZBBS  ····· CONNECT`];

export function bootLines(frame: number, width: number): Line[] {
  const logo = logoLines(width).map((line, i): Line => (i <= frame ? line : []));
  const done = Math.floor(frame / FRAMES_PER_STEP);
  const log = steps().map((step, i): Line => (i < done ? [[step, theme.dim]] : []));
  const filled = Math.min(BAR_WIDTH, Math.round((frame / BOOT_FRAMES) * BAR_WIDTH));
  return [
    ...logo,
    [],
    center([[t('Z E P H C O R E   B B S   T E R M I N A L'), theme.value]], width),
    [],
    ...centerBlock(log, width),
    [],
    center([['█'.repeat(filled), theme.fg], ['░'.repeat(BAR_WIDTH - filled), theme.faint]], width),
    [],
    center([[t('press a key to skip'), theme.dim]], width),
  ];
}

/** Resolves when the animation ends or a key is pressed. */
export function playBoot(screen: FullScreen): Promise<void> {
  return new Promise((resolve) => {
    let start: number | undefined;
    screen.show({
      lines: (frame, width, height) => {
        const elapsed = frame - (start ??= frame);
        if (elapsed >= BOOT_FRAMES) resolve();
        const lines = bootLines(elapsed, width);
        return lines.slice(Math.max(0, lines.length - height));
      },
      onKey: () => resolve(),
    });
  });
}
