export interface Palette {
  bg: string;
  fg: string;
  value: string;
  dim: string;
  faint: string;
  border: string;
  selectedBg: string;
  selectedFg: string;
  amber: string;
  key: string;
  red: string;
  panel: string;
  shadow: string;
}

/** Monitors of the old days. `amber` is the highlight colour of each, whatever its hue. */
export const PALETTES = {
  phosphor: {
    bg: '#020a04', fg: '#3dff7a', value: '#b9ffd0', dim: '#1f9c4a', faint: '#0f5a28', border: '#2bd95f',
    selectedBg: '#3dff7a', selectedFg: '#021208', amber: '#ffb000', key: '#3aa0ff', red: '#ff4d4d', panel: '#07240f', shadow: '#000000',
  },
  amber: {
    bg: '#0b0600', fg: '#ffb000', value: '#ffe0a3', dim: '#a87400', faint: '#5a3e00', border: '#d99600',
    selectedBg: '#ffb000', selectedFg: '#140b00', amber: '#ffd866', key: '#ff7a1a', red: '#ff4d4d', panel: '#241700', shadow: '#000000',
  },
  ice: {
    bg: '#020812', fg: '#58c8ff', value: '#d4f0ff', dim: '#2c7fae', faint: '#14405c', border: '#3fb0e8',
    selectedBg: '#58c8ff', selectedFg: '#02101c', amber: '#ffffff', key: '#8affc8', red: '#ff6b6b', panel: '#0a1f33', shadow: '#000000',
  },
  synthwave: {
    bg: '#12061f', fg: '#ff6ad5', value: '#f6e6ff', dim: '#a152c9', faint: '#4f2a6b', border: '#c774e8',
    selectedBg: '#ff6ad5', selectedFg: '#1a0526', amber: '#ffe66d', key: '#5ef2ff', red: '#ff5c5c', panel: '#26103d', shadow: '#000000',
  },
  paper: {
    bg: '#0c0c0c', fg: '#d8d8d8', value: '#ffffff', dim: '#8c8c8c', faint: '#4a4a4a', border: '#b4b4b4',
    selectedBg: '#e8e8e8', selectedFg: '#101010', amber: '#ffcf5c', key: '#6cb6ff', red: '#ff6b6b', panel: '#202020', shadow: '#000000',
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
