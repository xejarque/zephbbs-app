export interface Palette {
  bg: string;
  fg: string;
  value: string;
  dim: string;
  faint: string;
  border: string;
  selectedBg: string;
  amber: string;
  key: string;
  red: string;
  panel: string;
  shadow: string;
}

/** Monitors of the old days. `amber` is the highlight colour of each, whatever its hue. */
export const PALETTES = {
  phosphor: {
    bg: '#020a04', fg: '#3dff7a', value: '#b9ffd0', dim: '#72c48d', faint: '#0f5a28', border: '#2bd95f',
    selectedBg: '#133921', amber: '#ffb000', key: '#63bcff', red: '#ff7272', panel: '#07240f', shadow: '#000000',
  },
  amber: {
    bg: '#0b0600', fg: '#ffb000', value: '#ffe0a3', dim: '#d1ac69', faint: '#5a3e00', border: '#d99600',
    selectedBg: '#3c280b', amber: '#ffd866', key: '#ffa55f', red: '#ff7272', panel: '#241700', shadow: '#000000',
  },
  ice: {
    bg: '#020812', fg: '#58c8ff', value: '#d4f0ff', dim: '#8abeda', faint: '#14405c', border: '#3fb0e8',
    selectedBg: '#15334d', amber: '#ffffff', key: '#8affc8', red: '#ff7979', panel: '#0a1f33', shadow: '#000000',
  },
  synthwave: {
    bg: '#12061f', fg: '#ff89e0', value: '#f6e6ff', dim: '#c7a2dc', faint: '#4f2a6b', border: '#c774e8',
    selectedBg: '#3d2450', amber: '#ffe66d', key: '#5ef2ff', red: '#ff8181', panel: '#26103d', shadow: '#000000',
  },
  paper: {
    bg: '#0c0c0c', fg: '#d8d8d8', value: '#ffffff', dim: '#b5b5b5', faint: '#4a4a4a', border: '#b4b4b4',
    selectedBg: '#333333', amber: '#ffcf5c', key: '#8ac6ff', red: '#ff8181', panel: '#202020', shadow: '#000000',
  },
} satisfies Record<string, Palette>;

export type ThemeName = keyof typeof PALETTES;
export const THEME_NAMES = Object.keys(PALETTES) as ThemeName[];
export const DEFAULT_THEME: ThemeName = 'phosphor';

/** The colours in use. Read them when drawing, not at import time: the theme can change. */
export const theme: Palette = { ...PALETTES[DEFAULT_THEME] };

export function applyTheme(name: ThemeName): void {
  Object.assign(theme, PALETTES[name]);
}

export const LOGO = [
  '███████╗██████╗ ██████╗ ███████╗',
  '╚══███╔╝██╔══██╗██╔══██╗██╔════╝',
  '  ███╔╝ ██████╔╝██████╔╝███████╗',
  ' ███╔╝  ██╔══██╗██╔══██╗╚════██║',
  '███████╗██████╔╝██████╔╝███████║',
  '╚══════╝╚═════╝ ╚═════╝ ╚══════╝',
  '    ZephCore  ·  LoRa mesh      ',
];
