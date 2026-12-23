import zlib from "node:zlib";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(chunks: readonly Uint8Array[]): number {
  let crc = 0xffffffff;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.byteLength; i++) {
      crc = CRC32_TABLE[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  if (typeBytes.byteLength !== 4) {
    throw new Error(`Invalid PNG chunk type: ${type}`);
  }
  const out = Buffer.allocUnsafe(4 + 4 + data.byteLength + 4);
  out.writeUInt32BE(data.byteLength, 0);
  typeBytes.copy(out, 4);
  if (data.byteLength > 0) {
    out.set(data, 8);
  }
  const checksum = crc32([typeBytes, data]);
  out.writeUInt32BE(checksum, 8 + data.byteLength);
  return out;
}

/**
 * Encodes a raw 8-bit RGBA pixel buffer (`width * height * 4` bytes) into a
 * standards-compliant 8-bit RGBA PNG (`colorType = 6`) using `node:zlib` with
 * zero external dependencies.
 */
export function encodeRgbaToPng(
  rgba: Uint8Array | Uint8ClampedArray | Buffer,
  width: number,
  height: number
): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width > 16384 || height > 16384) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  const expectedBytes = width * height * 4;
  if (!rgba || rgba.byteLength < expectedBytes) {
    throw new Error(`RGBA buffer too small: expected at least ${expectedBytes} bytes, got ${rgba?.byteLength ?? 0}`);
  }

  const src = new Uint8Array(rgba.buffer, rgba.byteOffset, expectedBytes);
  const rowBytes = width * 4;
  const scanlineStride = 1 + rowBytes;
  const rawScanlines = Buffer.allocUnsafe(height * scanlineStride);

  for (let y = 0; y < height; y++) {
    const dstOff = y * scanlineStride;
    rawScanlines[dstOff] = 0; // Filter type 0 (None)
    const srcOff = y * rowBytes;
    rawScanlines.set(src.subarray(srcOff, srcOff + rowBytes), dstOff + 1);
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8 bits per channel
  ihdr[9] = 6; // Truecolour with alpha (RGBA)
  ihdr[10] = 0; // Deflate compression
  ihdr[11] = 0; // Standard adaptive filter method
  ihdr[12] = 0; // Non-interlaced

  const compressed = zlib.deflateSync(rawScanlines, { level: 6 });

  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0))
  ]);
}

/**
 * Validates a PNG byte buffer (signature, IHDR CRC32, and IEND presence) and
 * returns its parsed dimensions and color metadata.
 */
export function parsePngDimensions(buf: Uint8Array | Buffer): {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
} {
  const view = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.byteLength < 8 + 25 + 12) {
    throw new Error("Buffer is too short to be a valid PNG");
  }
  if (!view.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Invalid PNG signature");
  }

  const ihdrLen = view.readUInt32BE(8);
  const ihdrType = view.subarray(12, 16).toString("ascii");
  if (ihdrType !== "IHDR" || ihdrLen !== 13) {
    throw new Error("Missing or malformed PNG IHDR chunk");
  }
  const ihdrData = view.subarray(16, 29);
  const expectedCrc = view.readUInt32BE(29);
  const actualCrc = crc32([view.subarray(12, 16), ihdrData]);
  if (actualCrc !== expectedCrc) {
    throw new Error("PNG IHDR CRC32 mismatch");
  }

  const width = ihdrData.readUInt32BE(0);
  const height = ihdrData.readUInt32BE(4);
  const bitDepth = ihdrData[8];
  const colorType = ihdrData[9];
  if (width <= 0 || height <= 0) {
    throw new Error("PNG dimensions must be positive");
  }

  // Walk remaining chunks to confirm structurally valid framing through IEND
  let offset = 33;
  let sawIend = false;
  while (offset + 12 <= view.byteLength) {
    const chunkLen = view.readUInt32BE(offset);
    const chunkEnd = offset + 12 + chunkLen;
    if (chunkEnd > view.byteLength) {
      throw new Error("Truncated PNG chunk");
    }
    const chunkType = view.subarray(offset + 4, offset + 8).toString("ascii");
    const chunkData = view.subarray(offset + 8, offset + 8 + chunkLen);
    const chunkCrc = view.readUInt32BE(offset + 8 + chunkLen);
    if (crc32([view.subarray(offset + 4, offset + 8), chunkData]) !== chunkCrc) {
      throw new Error(`PNG ${chunkType} CRC32 mismatch`);
    }
    offset = chunkEnd;
    if (chunkType === "IEND") {
      sawIend = true;
      break;
    }
  }
  if (!sawIend) {
    throw new Error("Missing PNG IEND chunk");
  }

  return { width, height, bitDepth, colorType };
}
