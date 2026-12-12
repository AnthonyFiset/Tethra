// Reads the pictures the WebKit probe writes: PNG with 8 bits a channel, with
// or without alpha, not interlaced. Anything else is refused by name.
import { inflateSync } from "node:zlib";

/** {width, height, channels, data}: the samples, row after row. */
export function readPng(bytes) {
  if (bytes.length < 33 || bytes.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const [depth, colour, , , interlace] = bytes.subarray(24, 29);
  const channels = { 2: 3, 6: 4 }[colour];
  if (depth !== 8 || !channels || interlace !== 0) throw new Error(`a PNG of another kind: depth ${depth}, colour type ${colour}, interlace ${interlace}`);
  const parts = [];
  for (let at = 8; at < bytes.length; ) {
    const length = bytes.readUInt32BE(at);
    if (bytes.toString("latin1", at + 4, at + 8) === "IDAT") parts.push(bytes.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  if (raw.length !== (stride + 1) * height) throw new Error("a PNG that is cut off");
  const data = new Uint8Array(stride * height);
  for (let row = 0; row < height; row += 1) {
    const filter = raw[row * (stride + 1)];
    const from = row * (stride + 1) + 1;
    const to = row * stride;
    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? data[to + i - channels] : 0;
      const up = row > 0 ? data[to + i - stride] : 0;
      const corner = i >= channels && row > 0 ? data[to + i - stride - channels] : 0;
      let guess = 0;
      if (filter === 1) guess = left;
      else if (filter === 2) guess = up;
      else if (filter === 3) guess = (left + up) >> 1;
      else if (filter === 4) {
        const [a, b, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)];
        guess = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      data[to + i] = raw[from + i] + guess;
    }
  }
  return { width, height, channels, data };
}

/** The colour of one pixel. */
export function pixel(image, x, y) {
  const at = (y * image.width + x) * image.channels;
  return [image.data[at], image.data[at + 1], image.data[at + 2]];
}
