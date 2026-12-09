import { MEDIA_MAX_BYTES, base64Encode } from './protocol.ts';

export function mediaPreviewSource(kind: string, bytes: Uint8Array): string {
  if (bytes.length > MEDIA_MAX_BYTES) return '';
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number) => header.getUint16(offset, true);
  const u32 = (offset: number) => header.getUint32(offset, true);
  const tag = (offset: number, value: string) =>
    [...value].every((letter, i) => bytes[offset + i] === letter.charCodeAt(0));

  if (kind === 'img' && bytes.length >= 54 && tag(0, 'BM')) {
    const width = header.getInt32(18, true);
    const height = Math.abs(header.getInt32(22, true));
    const raster = Math.ceil(width * 3 / 4) * 4 * height;
    if (u32(2) === bytes.length && u32(10) === 54 && u32(14) === 40 &&
        width > 0 && height > 0 && u16(26) === 1 && u16(28) === 24 && u32(30) === 0 &&
        raster === bytes.length - 54 && (u32(34) === 0 || u32(34) === raster)) {
      return `data:image/bmp;base64,${base64Encode(bytes)}`;
    }
  }

  if (kind === 'aud' && bytes.length >= 44 && tag(0, 'RIFF') && tag(8, 'WAVE') &&
      u32(4) === bytes.length - 8) {
    let blockAlign = 0;
    let hasSamples = false;
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const size = u32(offset + 4);
      const next = offset + 8 + size + size % 2;
      if (next > bytes.length) break;
      if (tag(offset, 'fmt ') && size >= 16) {
        const channels = u16(offset + 10);
        const rate = u32(offset + 12);
        const bits = u16(offset + 22);
        blockAlign = u16(offset + 20);
        if (u16(offset + 8) !== 1 || (channels !== 1 && channels !== 2) ||
            rate === 0 || (bits !== 8 && bits !== 16) || blockAlign !== channels * bits / 8 ||
            u32(offset + 16) !== rate * blockAlign) break;
      } else if (tag(offset, 'data') && size > 0 && blockAlign > 0 && size % blockAlign === 0) {
        hasSamples = true;
      }
      if (next === bytes.length && hasSamples) return `data:audio/wav;base64,${base64Encode(bytes)}`;
      offset = next;
    }
  }

  return '';
}
