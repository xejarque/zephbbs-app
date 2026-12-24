// Builds assets/ZephTerm.ttf: unscii-8 (Viznut, public domain) at double height, an 8x16 cell like
// an Amiga or CGA text screen, plus the 16x16 pixel icons of icons.txt in the private-use area.
//   bun tools/font/build-font.ts <unscii-8.ttf> assets/ZephTerm.ttf
import { readFileSync, writeFileSync } from 'node:fs';

const [, , sourcePath, outPath] = process.argv;
if (!sourcePath || !outPath) throw new Error('usage: build-font.ts <unscii-8.ttf> <out.ttf>');

type Bitmap = boolean[][]; // rows, top first
const ROWS = 16;
const UNIT = 64; // font units per pixel: 1024 per em
const ASCENT_ROWS = 14;

const wanted: number[] = [];
const range = (a: number, b: number) => { for (let c = a; c <= b; c++) wanted.push(c); };
range(0x20, 0x7e); range(0xa0, 0x17f); range(0x2010, 0x2027); range(0x2190, 0x2199);
range(0x2500, 0x25ff); range(0x2660, 0x266b);
wanted.push(0x20ac, 0x2122, 0x2212, 0x2248, 0x2260, 0x2264, 0x2265, 0x221e, 0x2713, 0x2714, 0x2717, 0x2605, 0x2606,
  0x263a, 0x263b, 0x263c, 0x2032, 0x2033, 0x2039, 0x203a);

// ---- source: a minimal TrueType reader ----------------------------------------------------------
const src = readFileSync(sourcePath);
const u16 = (o: number) => src.readUInt16BE(o);
const i16 = (o: number) => src.readInt16BE(o);
const u32 = (o: number) => src.readUInt32BE(o);
const tables = new Map<string, number>();
for (let i = 0; i < u16(4); i++) tables.set(src.toString('latin1', 12 + i * 16, 16 + i * 16), u32(12 + i * 16 + 8));
const T = (name: string) => { const at = tables.get(name); if (at === undefined) throw new Error('no ' + name); return at; };
const em = u16(T('head') + 18);
const longLoca = i16(T('head') + 50) === 1;
const loca = (g: number) => (longLoca ? u32(T('loca') + g * 4) : u16(T('loca') + g * 2) * 2);

const glyphOf = new Map<number, number>();
for (let i = 0; i < u16(T('cmap') + 2); i++) {
  const at = T('cmap') + u32(T('cmap') + 4 + i * 8 + 4);
  if (u16(at) === 12) {
    for (let g = 0; g < u32(at + 12); g++) {
      const [a, b, first] = [u32(at + 16 + g * 12), u32(at + 20 + g * 12), u32(at + 24 + g * 12)];
      for (let c = a; c <= b; c++) glyphOf.set(c, first + c - a);
    }
  } else if (u16(at) === 4) {
    const n = u16(at + 6) / 2;
    for (let s = 0; s < n; s++) {
      const end = u16(at + 14 + s * 2), start = u16(at + 16 + n * 2 + s * 2);
      const delta = u16(at + 16 + n * 4 + s * 2), roAt = at + 16 + n * 6 + s * 2, ro = u16(roAt);
      for (let c = start; c <= end && c !== 0xffff; c++) {
        const g = ro ? u16(roAt + ro + (c - start) * 2) : c;
        if (g) glyphOf.set(c, (g + delta) & 0xffff);
      }
    }
  }
}

type Point = [number, number];
function outline(g: number): Point[][] {
  if (loca(g) === loca(g + 1)) return [];
  let o = T('glyf') + loca(g);
  const contours = i16(o);
  o += 10;
  if (contours < 0) {
    const out: Point[][] = [];
    for (let more = true; more;) {
      const flags = u16(o), child = u16(o + 2);
      o += 4;
      const words = flags & 1;
      const dx = words ? i16(o) : src.readInt8(o), dy = words ? i16(o + 2) : src.readInt8(o + 1);
      o += words ? 4 : 2;
      if (flags & 8) o += 2; else if (flags & 0x40) o += 4; else if (flags & 0x80) o += 8;
      for (const c of outline(child)) out.push(c.map(([x, y]): Point => [x + dx, y + dy]));
      more = (flags & 0x20) !== 0;
    }
    return out;
  }
  const ends = Array.from({ length: contours }, (_, i) => u16(o + i * 2));
  o += contours * 2;
  o += 2 + u16(o);
  const count = (ends.at(-1) ?? -1) + 1;
  const flags: number[] = [];
  while (flags.length < count) {
    const f = src[o++]!;
    flags.push(f);
    if (f & 8) for (let r = src[o++]!; r > 0; r--) flags.push(f);
  }
  const axis = (short: number, same: number) => {
    let v = 0;
    return flags.map((f) => {
      if (f & short) v += f & same ? src[o++]! : -src[o++]!;
      else if (!(f & same)) { v += i16(o); o += 2; }
      return v;
    });
  };
  const xs = axis(2, 16), ys = axis(4, 32);
  let from = 0;
  return ends.map((end) => { const c = xs.slice(from, end + 1).map((x, i): Point => [x, ys[from + i]!]); from = end + 1; return c; });
}

/** Nonzero winding at a pixel's centre: the source outlines are already pixel-aligned. */
function inside(contours: Point[][], x: number, y: number): boolean {
  let wind = 0;
  for (const c of contours) for (let i = 0; i < c.length; i++) {
    const [x1, y1] = c[i]!, [x2, y2] = c[(i + 1) % c.length]!;
    if ((y1 <= y) !== (y2 <= y) && x < x1 + ((y - y1) / (y2 - y1)) * (x2 - x1)) wind += y2 > y1 ? 1 : -1;
  }
  return wind !== 0;
}
const px = em / 8;
const descent = i16(T('hhea') + 6);
const bottom = Math.round(descent / px) * px;
const bitmap8 = (g: number): Bitmap => {
  const c = outline(g);
  return Array.from({ length: 8 }, (_, r) => Array.from({ length: 8 }, (_, x) => inside(c, (x + 0.5) * px, bottom + (7 - r + 0.5) * px)));
};

/** Doubles each row, filling the half-steps of diagonals as the SAA5050 teletext chip did. */
function tall(b: Bitmap, smooth: boolean): Bitmap {
  const at = (r: number, x: number) => b[r]?.[x] ?? false;
  const out: Bitmap = [];
  for (let r = 0; r < 8; r++) for (const half of [-1, 1]) {
    out.push(b[r]!.map((on, x) => {
      if (on || !smooth) return on;
      const n = r + half;
      const step = (d: number) => at(r, x + d) && at(n, x) && !at(n, x + d);
      return step(-1) || step(1);
    }));
  }
  return out;
}

// ---- glyphs ---------------------------------------------------------------------------------------
interface Glyph { code: number; width: number; rows: Bitmap }
const glyphs: Glyph[] = [];
const missing: string[] = [];
const isArt = (c: number) => c >= 0x2500 && c <= 0x259f;

/** Accents redrawn on the 16 rows: one row of the 8x8 source cannot slant. Rows 0 to 2, by combining mark. */
const MARKS: Record<number, string[]> = {
  0x301: ['....##..', '...##...', '..##....'],
  0x300: ['..##....', '...##...', '....##..'],
  0x308: ['.##..##.', '.##..##.', '........'],
  0x303: ['.###..#.', '##.####.', '#...##..'],
  0x302: ['...##...', '..####..', '.##..##.'],
};
/** A letter with its accent, or null when the source's own drawing stays. */
function accented(code: number): Bitmap | null {
  const [base, mark, ...rest] = [...String.fromCodePoint(code).normalize('NFD')];
  const drawn = mark && !rest.length ? MARKS[mark.codePointAt(0)!] : undefined;
  if (!drawn || !base) return null;
  const upper = /[A-Z]/.test(base);
  const from = base === 'i' ? 0x131 : base.codePointAt(0)!;
  const g = glyphOf.get(from);
  if (g === undefined) return null;
  const body = tall(bitmap8(g), true);
  const accent = drawn.map((r) => [...r].map((ch) => ch === '#'));
  const blank = body[0]!.map(() => false);
  if (!upper) return [...accent, blank, ...body.slice(4)];
  // Capitals fill the cell: the accent stands two rows above it, over a body one row shorter.
  return [accent[mark.codePointAt(0) === 0x302 ? 1 : 0]!, accent[1]!, blank, ...body.filter((_, r) => r !== 3)];
}
/** Round marks drawn on square pixels. */
const DRAWN: Record<number, string[]> = {
  0x25cf: ['..####..', '.######.', '########', '########', '########', '########', '.######.', '..####..'],
  0x25cb: ['..####..', '.##..##.', '##....##', '#......#', '#......#', '##....##', '.##..##.', '..####..'],
  0x2022: ['........', '..####..', '.######.', '.######.', '.######.', '.######.', '..####..', '........'],
  0x25ba: ['.##.....', '.####...', '.######.', '.#######', '.######.', '.####...', '.##.....', '........'],
  0x25c4: ['.....##.', '...####.', '.######.', '#######.', '.######.', '...####.', '.....##.', '........'],
  0x25a0: ['........', '.######.', '.######.', '.######.', '.######.', '.######.', '.######.', '........'],
  0x25a1: ['........', '.######.', '.#....#.', '.#....#.', '.#....#.', '.#....#.', '.######.', '........'],
};
const square = (rows: string[]): Bitmap => Array.from({ length: ROWS }, (_, r) => [...(rows[r - 5] ?? '........')].map((ch) => ch === '#'));
for (const code of [...new Set(wanted)].sort((a, b) => a - b)) {
  const g = glyphOf.get(code);
  if (g === undefined) { missing.push(code.toString(16)); continue; }
  glyphs.push({ code, width: 8, rows: accented(code) ?? (DRAWN[code] ? square(DRAWN[code]!) : tall(bitmap8(g), !isArt(code))) });
}
for (const block of readFileSync(new URL('./icons.txt', import.meta.url), 'utf8').split(/^= /m).slice(1)) {
  const [head, ...lines] = block.trimEnd().split('\n');
  const rows = lines.map((l) => [...l].map((ch) => ch === '#'));
  if (rows.length !== ROWS || rows.some((r) => r.length !== 16)) throw new Error('icon ' + head + ' is not 16x16');
  glyphs.push({ code: Number.parseInt(head!, 16), width: 16, rows });
}

/** Traces the outline of the filled pixels, so neighbouring pixels share no edge to show a seam. */
function trace(rows: Bitmap): Point[][] {
  const top = ASCENT_ROWS + rows.length - ROWS; // an accented capital has rows above the cell
  const on = (r: number, x: number) => rows[r]?.[x] ?? false;
  const next = new Map<string, Point[]>();
  const edge = (a: Point, b: Point) => { const k = a.join(); next.set(k, [...(next.get(k) ?? []), b]); };
  rows.forEach((row, r) => row.forEach((set, x) => {
    if (!set) return;
    const y = top - r; // top edge
    if (!on(r - 1, x)) edge([x, y], [x + 1, y]);
    if (!on(r, x + 1)) edge([x + 1, y], [x + 1, y - 1]);
    if (!on(r + 1, x)) edge([x + 1, y - 1], [x, y - 1]);
    if (!on(r, x - 1)) edge([x, y - 1], [x, y]);
  }));
  const out: Point[][] = [];
  for (const key of [...next.keys()]) while (next.get(key)?.length) {
    const start = key.split(',').map(Number) as Point;
    const loop: Point[] = [start];
    let at = start, dir: Point = [0, 0];
    for (;;) {
      const options = next.get(at.join())!;
      // At a corner two pixels share, turn right: the two shapes stay apart.
      const right = options.findIndex((p) => p[0] - at[0] === dir[1] && p[1] - at[1] === -dir[0]);
      const to = options.splice(right >= 0 ? right : 0, 1)[0]!;
      const step: Point = [to[0] - at[0], to[1] - at[1]];
      if (step[0] === dir[0] && step[1] === dir[1]) loop.pop();
      if (to[0] === start[0] && to[1] === start[1]) break;
      loop.push(to);
      at = to; dir = step;
      if (loop.length > 5000) throw new Error('open outline');
      // the popped corner is the straight run's middle
    }
    out.push(loop);
  }
  return out;
}

const be = {
  u8: (...v: number[]) => Buffer.from(v.map((x) => x & 0xff)),
  u16: (...v: number[]) => { const b = Buffer.alloc(v.length * 2); v.forEach((x, i) => b.writeUInt16BE(x & 0xffff, i * 2)); return b; },
  u32: (...v: number[]) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4)); return b; },
};
let maxPoints = 0, maxContours = 0;
function glyf(rows: Bitmap): { data: Buffer; box: number[] } {
  const contours = trace(rows).map((c) => c.map(([x, y]): Point => [x * UNIT, y * UNIT]));
  if (!contours.length) return { data: Buffer.alloc(0), box: [0, 0, 0, 0] };
  const pts = contours.flat();
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  maxPoints = Math.max(maxPoints, pts.length);
  maxContours = Math.max(maxContours, contours.length);
  let end = -1;
  const ends = contours.map((c) => (end += c.length));
  const delta = (v: number[]) => be.u16(...v.map((x, i) => x - (i ? v[i - 1]! : 0)));
  const data = Buffer.concat([be.u16(contours.length, ...box), be.u16(...ends), be.u16(0), Buffer.alloc(pts.length, 1), delta(xs), delta(ys)]);
  return { data: Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)]), box };
}

const box16 = Array.from({ length: ROWS }, (_, r) => Array.from({ length: 8 }, (_, x) => r >= 2 && r < 14 && x >= 1 && x < 7 && (r < 4 || r >= 12 || x < 2 || x >= 6)));
const all = [{ code: -1, width: 8, rows: box16 }, ...glyphs].map((g) => ({ ...g, ...glyf(g.rows) }));
const offsets = [0];
for (const g of all) offsets.push(offsets.at(-1)! + g.data.length);
const ascent = ASCENT_ROWS * UNIT, down = (ROWS - ASCENT_ROWS) * UNIT;

function cmap4(): Buffer {
  const segs: { a: number; b: number; g: number }[] = [];
  glyphs.forEach((g, i) => {
    const last = segs.at(-1);
    if (last && last.b === g.code - 1) last.b = g.code; else segs.push({ a: g.code, b: g.code, g: i + 1 });
  });
  segs.push({ a: 0xffff, b: 0xffff, g: 0 });
  const n = segs.length, pow = 2 ** Math.floor(Math.log2(n));
  const body = Buffer.concat([
    be.u16(n * 2, pow * 2, Math.log2(pow), (n - pow) * 2), be.u16(...segs.map((s) => s.b)), be.u16(0),
    be.u16(...segs.map((s) => s.a)), be.u16(...segs.map((s) => (s.a === 0xffff ? 1 : s.g - s.a))), be.u16(...segs.map(() => 0)),
  ]);
  return Buffer.concat([be.u16(0, 1, 3, 1), be.u32(12), be.u16(4, body.length + 6, 0), body]);
}
function nameTable(): Buffer {
  const names: [number, string][] = [[0, 'Public domain. Text from unscii-8 by Viznut; icons by the ZephBBS project.'], [1, 'Zeph Term'],
    [2, 'Regular'], [3, 'ZephTerm-Regular'], [4, 'Zeph Term'], [5, 'Version 1.0'], [6, 'ZephTerm-Regular']];
  const strings = names.map(([, s]) => Buffer.from(s, 'utf16le').swap16());
  let at = 0;
  const records = names.map(([id], i) => { const r = be.u16(3, 1, 0x409, id, strings[i]!.length, at); at += strings[i]!.length; return r; });
  return Buffer.concat([be.u16(0, names.length, 6 + names.length * 12), ...records, ...strings]);
}
const codes = glyphs.map((g) => g.code);
const out: [string, Buffer][] = [
  ['OS/2', Buffer.concat([be.u16(4, 8 * UNIT, 400, 5, 0, 650, 700, 0, 140, 650, 700, 0, 480, 50, 260, 0),
    be.u8(2, 11, 6, 9, 0, 0, 0, 0, 0, 0), be.u32(3, 0, 0, 0), Buffer.from('ZBBS'), be.u16(0x40, Math.min(...codes), Math.max(...codes)),
    be.u16(ascent, -down, 0, ascent + 2 * UNIT, down), be.u32(1, 0), be.u16(10 * UNIT, 14 * UNIT, 0, 32, 1)])],
  ['cmap', cmap4()],
  ['glyf', Buffer.concat(all.map((g) => g.data))],
  ['head', Buffer.concat([be.u32(0x10000, 0x10000, 0, 0x5f0f3cf5), be.u16(3, UNIT * ROWS), be.u32(0, 0xe2000000, 0, 0xe2000000),
    be.u16(0, -down, 1024, ascent + 2 * UNIT, 0, 8, 2, 1, 0)])],
  ['hhea', Buffer.concat([be.u32(0x10000), be.u16(ascent, -down, 0, 1024, 0, 0, 1024, 1, 0, 0, 0, 0, 0, 0, 0, all.length)])],
  ['hmtx', be.u16(...all.flatMap((g) => [g.width * UNIT, g.box[0]!]))],
  ['loca', be.u32(...offsets)],
  ['maxp', Buffer.concat([be.u32(0x10000), be.u16(all.length, maxPoints, maxContours, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0)])],
  ['name', nameTable()],
  ['post', Buffer.concat([be.u32(0x30000, 0), be.u16(-128, 64), be.u32(1, 0, 0, 0, 0)])],
];
const sum = (b: Buffer) => { let s = 0; const p = Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]); for (let i = 0; i < p.length; i += 4) s = (s + p.readUInt32BE(i)) >>> 0; return s; };
const p2 = 2 ** Math.floor(Math.log2(out.length));
const header = [be.u32(0x10000), be.u16(out.length, p2 * 16, Math.log2(p2), (out.length - p2) * 16)];
let at = 12 + out.length * 16;
const bodies: Buffer[] = [];
let headAt = 0;
for (const [tag, data] of out) {
  if (tag === 'head') headAt = at;
  header.push(Buffer.from(tag), be.u32(sum(data), at, data.length));
  const padded = Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)]);
  bodies.push(padded);
  at += padded.length;
}
const font = Buffer.concat([...header, ...bodies]);
font.writeUInt32BE((0xb1b0afba - sum(font)) >>> 0, headAt + 8);
writeFileSync(outPath, font);
console.log(glyphs.length + ' glyphs, ' + font.length + ' bytes; not in the source: ' + (missing.join(' ') || 'none'));
