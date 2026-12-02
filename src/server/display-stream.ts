import { promisify } from "node:util";
import zlib from "node:zlib";

const deflateRawAsync = promisify(zlib.deflateRaw);

export const DISPLAY_PKT_FULL = 0x01;
export const DISPLAY_PKT_IDLE = 0x02;
export const DISPLAY_PKT_RECT = 0x03;

export type FrameDiffResult =
  | { kind: "unchanged" }
  | { kind: "full" }
  | { kind: "rect"; x: number; y: number; w: number; h: number };

/**
 * Exact, fast 32-bit pixel comparison between two RGBA framebuffers.
 * Never misses single-pixel changes (blinking cursors, small text edits) and computes
 * the tight dirty bounding box so unchanged screen regions don't waste bandwidth.
 */
export function diffFramebuffer(
  prev: Uint8Array | null,
  curr: Uint8Array,
  width: number,
  height: number
): FrameDiffResult {
  const expectedBytes = width * height * 4;
  if (expectedBytes <= 0 || curr.byteLength < expectedBytes) {
    return { kind: "unchanged" };
  }
  if (!prev || prev.byteLength !== expectedBytes) {
    return { kind: "full" };
  }

  // Use aligned Uint32Array views when possible for 4x faster word comparison
  const curr32 =
    curr.byteOffset % 4 === 0
      ? new Uint32Array(curr.buffer, curr.byteOffset, width * height)
      : new Uint32Array(curr.slice(0, expectedBytes).buffer);
  const prev32 =
    prev.byteOffset % 4 === 0
      ? new Uint32Array(prev.buffer, prev.byteOffset, width * height)
      : new Uint32Array(prev.slice(0, expectedBytes).buffer);

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    let rowMinX = -1;
    let rowMaxX = -1;
    for (let x = 0; x < width; x++) {
      if (curr32[rowOff + x] !== prev32[rowOff + x]) {
        rowMinX = x;
        break;
      }
    }
    if (rowMinX === -1) continue;
    for (let x = width - 1; x >= rowMinX; x--) {
      if (curr32[rowOff + x] !== prev32[rowOff + x]) {
        rowMaxX = x;
        break;
      }
    }
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (rowMinX < minX) minX = rowMinX;
    if (rowMaxX > maxX) maxX = rowMaxX;
  }

  if (maxX < minX || maxY < minY) {
    return { kind: "unchanged" };
  }

  const dirtyW = maxX - minX + 1;
  const dirtyH = maxY - minY + 1;
  // If more than 65% of pixels changed, send a full-frame packet for simplicity
  if (dirtyW * dirtyH > width * height * 0.65) {
    return { kind: "full" };
  }

  return { kind: "rect", x: minX, y: minY, w: dirtyW, h: dirtyH };
}

/**
 * Encodes a framebuffer update asynchronously (using libuv's threadpool for deflateRaw)
 * so large 1280x720 desktop streams never block Node.js's main event loop.
 */
export async function encodeDisplayFramePacket(
  frame: { width: number; height: number; data: Uint8Array | Uint8ClampedArray },
  prevState: { width: number; height: number; pixels: Uint8Array | null }
): Promise<{ packet: Buffer | null; nextPixels: Uint8Array | null }> {
  const { width, height } = frame;
  const expectedBytes = width * height * 4;
  if (width <= 0 || height <= 0 || frame.data.byteLength < expectedBytes) {
    return { packet: null, nextPixels: prevState.pixels };
  }

  const currView = new Uint8Array(frame.data.buffer, frame.data.byteOffset, expectedBytes);
  const sameSize = prevState.width === width && prevState.height === height;
  const diff = diffFramebuffer(sameSize ? prevState.pixels : null, currView, width, height);

  if (diff.kind === "unchanged") {
    return { packet: null, nextPixels: prevState.pixels };
  }

  // Copy current frame into an owned buffer before yielding to async deflate
  // (SharedArrayBuffer backing `frame.data` can be mutated by the VM concurrently).
  const snapshot = new Uint8Array(expectedBytes);
  snapshot.set(currView);

  if (diff.kind === "full") {
    const compressed = await deflateRawAsync(snapshot, { level: 1 });
    const pkt = Buffer.allocUnsafe(5 + compressed.byteLength);
    pkt[0] = DISPLAY_PKT_FULL;
    pkt.writeUInt16LE(width, 1);
    pkt.writeUInt16LE(height, 3);
    compressed.copy(pkt, 5);
    return { packet: pkt, nextPixels: snapshot };
  }

  // Dirty sub-rectangle packet (0x03): pack only changed rows
  const { x, y, w, h } = diff;
  const rectBytes = new Uint8Array(w * h * 4);
  const srcStride = width * 4;
  const dstStride = w * 4;
  const srcXOff = x * 4;
  for (let row = 0; row < h; row++) {
    const srcStart = (y + row) * srcStride + srcXOff;
    rectBytes.set(snapshot.subarray(srcStart, srcStart + dstStride), row * dstStride);
  }

  const compressed = await deflateRawAsync(rectBytes, { level: 1 });
  const pkt = Buffer.allocUnsafe(13 + compressed.byteLength);
  pkt[0] = DISPLAY_PKT_RECT;
  pkt.writeUInt16LE(width, 1);
  pkt.writeUInt16LE(height, 3);
  pkt.writeUInt16LE(x, 5);
  pkt.writeUInt16LE(y, 7);
  pkt.writeUInt16LE(w, 9);
  pkt.writeUInt16LE(h, 11);
  compressed.copy(pkt, 13);
  return { packet: pkt, nextPixels: snapshot };
}
