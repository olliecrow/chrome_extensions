// Minimal streaming PNG reader for the E2E tests: reads the size and samples
// chosen pixels without holding the whole decoded image in memory.
import { Readable } from 'node:stream';
import zlib from 'node:zlib';

const SIGNATURE = '89504e470d0a1a0a';
const CHANNELS = { 2: 3, 6: 4 }; // Color type -> channels (RGB, RGBA).

function chunks(png) {
  if (png.subarray(0, 8).toString('hex') !== SIGNATURE) {
    throw new Error('Not a PNG file');
  }
  const found = [];
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    found.push({ type, data: png.subarray(offset + 8, offset + 8 + length) });
    offset += 12 + length;
  }
  return found;
}

/** @returns {{ width: number, height: number, bitDepth: number, colorType: number, interlace: number }} */
export function pngHeader(png) {
  const [ihdr] = chunks(png);
  if (ihdr?.type !== 'IHDR') {
    throw new Error('PNG has no IHDR chunk');
  }
  return {
    width: ihdr.data.readUInt32BE(0),
    height: ihdr.data.readUInt32BE(4),
    bitDepth: ihdr.data[8],
    colorType: ihdr.data[9],
    interlace: ihdr.data[12],
  };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) {
    return a;
  }
  return pb <= pc ? b : c;
}

function unfilter(filter, row, previous, bpp) {
  for (let i = 0; i < row.length; i += 1) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = previous[i];
    const upLeft = i >= bpp ? previous[i - bpp] : 0;
    const add = [0, left, up, (left + up) >> 1, paeth(left, up, upLeft)][filter];
    if (add === undefined) {
      throw new Error(`Unknown PNG filter ${filter}`);
    }
    row[i] = (row[i] + add) & 0xff;
  }
}

/**
 * @param {Buffer} png
 * @param {Array<[number, number]>} points [x, y] pairs; negative values count from the far edge.
 * @returns {Promise<{ width: number, height: number, pixels: number[][] }>} RGBA per point.
 */
export async function samplePng(png, points) {
  const header = pngHeader(png);
  const channels = CHANNELS[header.colorType];
  if (header.bitDepth !== 8 || !channels || header.interlace !== 0) {
    throw new Error(`Unsupported PNG format: ${JSON.stringify(header)}`);
  }
  const { width, height } = header;
  const resolved = points.map(([x, y]) => {
    const point = [x < 0 ? width + x : x, y < 0 ? height + y : y];
    if (point[0] < 0 || point[0] >= width || point[1] < 0 || point[1] >= height) {
      throw new Error(`Point [${x}, ${y}] is outside the ${width}x${height} image`);
    }
    return point;
  });
  const pixels = new Array(points.length);
  const stride = width * channels;
  let previous = new Uint8Array(stride);
  let pending = Buffer.alloc(0);
  let y = 0;
  const idat = chunks(png)
    .filter((chunk) => chunk.type === 'IDAT')
    .map((chunk) => chunk.data);
  for await (const data of Readable.from(idat).pipe(zlib.createInflate())) {
    pending = pending.length ? Buffer.concat([pending, data]) : data;
    let offset = 0;
    for (; offset + stride + 1 <= pending.length && y < height; offset += stride + 1, y += 1) {
      const row = new Uint8Array(pending.subarray(offset + 1, offset + 1 + stride));
      unfilter(pending[offset], row, previous, channels);
      resolved.forEach(([px, py], index) => {
        if (py === y) {
          const start = px * channels;
          const rgba = [...row.subarray(start, start + channels)];
          pixels[index] = channels === 3 ? [...rgba, 255] : rgba;
        }
      });
      previous = row;
    }
    pending = pending.subarray(offset);
  }
  if (y !== height) {
    throw new Error(`PNG ended after ${y} of ${height} rows`);
  }
  return { width, height, pixels };
}
