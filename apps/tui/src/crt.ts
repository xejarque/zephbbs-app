/** Makes the terminal look like an old tube monitor: dark scan lines and corners. */
import { type CliRenderer, type OptimizedBuffer, TargetChannel, VignetteEffect } from '@opentui/core';

const SCANLINE_BRIGHTNESS = 0.7;
const vignette = new VignetteEffect(0.4);
const b = SCANLINE_BRIGHTNESS;
const DIM = new Float32Array([b, 0, 0, 0, 0, b, 0, 0, 0, 0, b, 0, 0, 0, 0, 1]);

/** [x, y, strength] of every cell in the odd rows. */
function oddRows(width: number, height: number): Float32Array {
  const cells: number[] = [];
  for (let y = 1; y < height; y += 2) {
    for (let x = 0; x < width; x++) cells.push(x, y, 1);
  }
  return Float32Array.from(cells);
}

/** The library's own scan lines only darken the background, which here is almost black already. */
function scanlines(buffer: OptimizedBuffer): void {
  buffer.colorMatrix(DIM, oddRows(buffer.width, buffer.height), 1, TargetChannel.Both);
}

function tube(buffer: OptimizedBuffer): void {
  scanlines(buffer);
  vignette.apply(buffer);
}

export function showCrtEffect(renderer: CliRenderer, enabled: boolean): void {
  renderer.removePostProcessFn(tube);
  if (enabled) renderer.addPostProcessFn(tube);
  renderer.requestRender();
}
