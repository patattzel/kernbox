import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import zlib from "node:zlib";
import { isValidDistroId } from "./distro-manager.js";
import type { DistroId, InstanceMeta } from "./types.js";

const TAR_BLOCK = 512;
const SPARSE_MAGIC = Buffer.from("KSP1", "ascii");
const SPARSE_SCAN_BLOCK = 64 * 1024; // 64 KiB
const SPARSE_MAX_EXTENT = 1024 * 1024; // 1 MiB
const MAX_WORK_EXTRACTED_BYTES = 1024 * 1024 * 1024; // 1 GiB
const MAX_KWDATA_LOGICAL_BYTES = 256 * 1024 * 1024 * 1024; // 256 GiB
const MAX_KWDATA_WRITTEN_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const MAX_ARCHIVE_ENTRIES = 20_000;

export interface ExportArchiveManifest {
  format: "kernbox-archive-v1";
  exportedAt: string;
  name: string;
  distro: DistroId;
  memoryMiB: number;
  cpus: number;
  swapMode?: "off" | "zram" | "zswap";
  diskSizeGiB?: number;
  network: boolean;
  keepAlive: boolean;
  autoStartOnBoot: boolean;
  startupCommand: string;
}

async function writeStreamChunk(stream: Writable, chunk: Buffer): Promise<void> {
  if (!stream.write(chunk)) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        stream.off("error", onErr);
        resolve();
      };
      const onErr = (err: Error) => {
        stream.off("drain", onDrain);
        reject(err);
      };
      stream.once("drain", onDrain);
      stream.once("error", onErr);
    });
  }
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const str = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, "0");
  if (str.length > length - 1) {
    throw new Error(`Tar header numeric overflow: ${value}`);
  }
  buf.write(str, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function buildPaxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = Buffer.byteLength(body, "utf8");
  let len = bodyBytes + 1;
  while (true) {
    const total = String(len).length + bodyBytes;
    if (total === len) break;
    len = total;
  }
  return Buffer.from(`${len}${body}`, "utf8");
}

function buildTarHeader(params: {
  name: string;
  size: number;
  typeflag: "0" | "2" | "5" | "x";
  mode: number;
  mtimeSec: number;
  linkname?: string;
}): Buffer {
  const header = Buffer.alloc(TAR_BLOCK);
  const nameBytes = Buffer.from(params.name, "utf8");
  nameBytes.subarray(0, 100).copy(header, 0);

  writeOctal(header, 100, 8, params.mode & 0o7777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, params.size);
  writeOctal(header, 136, 12, params.mtimeSec);

  // Checksum field filled with spaces during computation
  header.fill(0x20, 148, 156);
  header.write(params.typeflag, 156, 1, "ascii");

  if (params.linkname) {
    Buffer.from(params.linkname, "utf8").subarray(0, 100).copy(header, 157);
  }

  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");

  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK; i++) {
    checksum += header[i];
  }
  const chkStr = checksum.toString(8).padStart(6, "0");
  header.write(chkStr, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

async function writeTarEntryHeader(
  out: Writable,
  params: {
    name: string;
    size: number;
    typeflag: "0" | "2" | "5";
    mode: number;
    mtimeSec: number;
    linkname?: string;
  }
): Promise<void> {
  const needsPax =
    Buffer.byteLength(params.name, "utf8") > 99 ||
    /[^\x20-\x7e]/.test(params.name) ||
    (params.linkname ? Buffer.byteLength(params.linkname, "utf8") > 99 || /[^\x20-\x7e]/.test(params.linkname) : false) ||
    params.size > 0o77777777777;

  if (needsPax) {
    const records: Buffer[] = [buildPaxRecord("path", params.name)];
    if (params.linkname) records.push(buildPaxRecord("linkpath", params.linkname));
    if (params.size > 0o77777777777) records.push(buildPaxRecord("size", String(params.size)));
    const paxPayload = Buffer.concat(records);
    const paxHeader = buildTarHeader({
      name: `PaxHeaders/${crypto.randomBytes(4).toString("hex")}`,
      size: paxPayload.byteLength,
      typeflag: "x",
      mode: 0o644,
      mtimeSec: params.mtimeSec
    });
    await writeStreamChunk(out, paxHeader);
    await writeStreamChunk(out, paxPayload);
    const rem = paxPayload.byteLength % TAR_BLOCK;
    if (rem > 0) {
      await writeStreamChunk(out, Buffer.alloc(TAR_BLOCK - rem));
    }
  }

  const hdr = buildTarHeader({
    ...params,
    size: params.size > 0o77777777777 ? 0 : params.size
  });
  await writeStreamChunk(out, hdr);
}

async function writeTarBufferEntry(out: Writable, name: string, content: Buffer, mode = 0o644): Promise<void> {
  await writeTarEntryHeader(out, {
    name,
    size: content.byteLength,
    typeflag: "0",
    mode,
    mtimeSec: Math.floor(Date.now() / 1000)
  });
  if (content.byteLength > 0) {
    await writeStreamChunk(out, content);
    const rem = content.byteLength % TAR_BLOCK;
    if (rem > 0) {
      await writeStreamChunk(out, Buffer.alloc(TAR_BLOCK - rem));
    }
  }
}

async function writeTarFileEntry(out: Writable, name: string, filePath: string, st: fs.Stats): Promise<void> {
  await writeTarEntryHeader(out, {
    name,
    size: st.size,
    typeflag: "0",
    mode: st.mode & 0o7777,
    mtimeSec: Math.floor(st.mtimeMs / 1000)
  });
  let written = 0;
  const rs = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
  for await (const chunk of rs) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = st.size - written;
    if (remaining <= 0) break;
    const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
    await writeStreamChunk(out, slice);
    written += slice.byteLength;
  }
  if (written < st.size) {
    await writeStreamChunk(out, Buffer.alloc(st.size - written));
  }
  const rem = st.size % TAR_BLOCK;
  if (rem > 0) {
    await writeStreamChunk(out, Buffer.alloc(TAR_BLOCK - rem));
  }
}

/**
 * Encodes a sparse disk image into compact KSP1 extent format (only non-zero blocks),
 * skipping gigabytes of zero holes in milliseconds.
 */
async function encodeSparseImage(srcPath: string, dstPath: string): Promise<number> {
  const src = await fsp.open(srcPath, "r");
  const dst = await fsp.open(dstPath, "w");
  try {
    const st = await src.stat();
    const header = Buffer.alloc(12);
    SPARSE_MAGIC.copy(header, 0);
    header.writeBigUInt64BE(BigInt(st.size), 4);
    await dst.write(header);

    const COARSE_READ_BLOCK = 4 * 1024 * 1024; // 4 MiB coarse read skips large sparse holes rapidly
    const readBuf = Buffer.allocUnsafe(COARSE_READ_BLOCK);
    const zeroBuf = Buffer.alloc(COARSE_READ_BLOCK);
    const extentHeader = Buffer.alloc(12);

    let pendingOffset = -1;
    let pendingChunks: Buffer[] = [];
    let pendingLen = 0;

    const flushPending = async () => {
      if (pendingLen === 0 || pendingOffset < 0) return;
      extentHeader.writeBigUInt64BE(BigInt(pendingOffset), 0);
      extentHeader.writeUInt32BE(pendingLen, 8);
      await dst.write(extentHeader);
      for (const c of pendingChunks) {
        await dst.write(c);
      }
      pendingOffset = -1;
      pendingChunks = [];
      pendingLen = 0;
    };

    let offset = 0;
    while (offset < st.size) {
      const toRead = Math.min(COARSE_READ_BLOCK, st.size - offset);
      const { bytesRead } = await src.read(readBuf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      const coarseSlice = readBuf.subarray(0, bytesRead);
      if (coarseSlice.compare(zeroBuf.subarray(0, bytesRead)) === 0) {
        await flushPending();
        offset += bytesRead;
        continue;
      }
      for (let inner = 0; inner < bytesRead; inner += SPARSE_SCAN_BLOCK) {
        const subLen = Math.min(SPARSE_SCAN_BLOCK, bytesRead - inner);
        const slice = coarseSlice.subarray(inner, inner + subLen);
        const isZero = slice.compare(zeroBuf.subarray(0, subLen)) === 0;
        if (isZero) {
          await flushPending();
        } else {
          if (pendingOffset < 0) {
            pendingOffset = offset + inner;
          }
          pendingChunks.push(Buffer.from(slice));
          pendingLen += subLen;
          if (pendingLen >= SPARSE_MAX_EXTENT) {
            await flushPending();
          }
        }
      }
      offset += bytesRead;
    }
    await flushPending();
    const outStat = await dst.stat();
    return outStat.size;
  } finally {
    await src.close();
    await dst.close();
  }
}

/**
 * Decodes a KSP1 sparse extent file back into a true OS sparse file at `dstPath`.
 */
async function decodeSparseImage(
  srcPath: string,
  dstPath: string,
  maxLogicalBytes = MAX_KWDATA_LOGICAL_BYTES
): Promise<void> {
  const src = await fsp.open(srcPath, "r");
  const dst = await fsp.open(dstPath, "w");
  try {
    const fileStat = await src.stat();
    if (fileStat.size < 12) {
      throw new Error("Invalid sparse disk image (too short)");
    }
    const hdr = Buffer.alloc(12);
    await src.read(hdr, 0, 12, 0);
    if (hdr.subarray(0, 4).compare(SPARSE_MAGIC) !== 0) {
      throw new Error("Invalid sparse disk image magic");
    }
    const logicalSizeBig = hdr.readBigUInt64BE(4);
    const effectiveMax = Math.min(MAX_KWDATA_LOGICAL_BYTES, Math.max(4 * 1024 * 1024 * 1024, maxLogicalBytes));
    if (logicalSizeBig > BigInt(effectiveMax)) {
      throw new Error("Sparse disk image exceeds maximum allowed size");
    }
    const logicalSize = Number(logicalSizeBig);
    await dst.truncate(logicalSize);

    const extHdr = Buffer.alloc(12);
    let pos = 12;
    let totalWritten = 0;
    const chunkBuf = Buffer.allocUnsafe(256 * 1024);

    while (pos < fileStat.size) {
      if (fileStat.size - pos < 12) {
        throw new Error("Truncated sparse extent header");
      }
      await src.read(extHdr, 0, 12, pos);
      pos += 12;
      const offsetBig = extHdr.readBigUInt64BE(0);
      const length = extHdr.readUInt32BE(8);
      if (length === 0 || pos + length > fileStat.size) {
        throw new Error("Corrupted sparse extent length");
      }
      if (offsetBig + BigInt(length) > logicalSizeBig) {
        throw new Error("Sparse extent exceeds logical disk size");
      }
      totalWritten += length;
      if (totalWritten > MAX_KWDATA_WRITTEN_BYTES) {
        throw new Error("Sparse disk image exceeds maximum allocated data limit");
      }

      let dstOffset = Number(offsetBig);
      let rem = length;
      while (rem > 0) {
        const toCopy = Math.min(chunkBuf.byteLength, rem);
        const { bytesRead } = await src.read(chunkBuf, 0, toCopy, pos);
        if (bytesRead <= 0) throw new Error("Unexpected EOF while reading sparse extent");
        await dst.write(chunkBuf, 0, bytesRead, dstOffset);
        pos += bytesRead;
        dstOffset += bytesRead;
        rem -= bytesRead;
      }
    }
  } finally {
    await src.close();
    await dst.close();
  }
}

async function writeWorkDirEntries(out: Writable, rootWorkDir: string, relDir = ""): Promise<void> {
  const absDir = relDir ? path.join(rootWorkDir, relDir) : rootWorkDir;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    const abs = path.join(rootWorkDir, rel);
    const tarPath = `work/${rel}`;
    const st = await fsp.lstat(abs).catch(() => null);
    if (!st) continue;

    if (st.isDirectory()) {
      await writeTarEntryHeader(out, {
        name: `${tarPath}/`,
        size: 0,
        typeflag: "5",
        mode: st.mode & 0o7777,
        mtimeSec: Math.floor(st.mtimeMs / 1000)
      });
      await writeWorkDirEntries(out, rootWorkDir, rel);
    } else if (st.isSymbolicLink()) {
      const target = await fsp.readlink(abs);
      await writeTarEntryHeader(out, {
        name: tarPath,
        size: 0,
        typeflag: "2",
        mode: 0o777,
        mtimeSec: Math.floor(st.mtimeMs / 1000),
        linkname: target
      });
    } else if (st.isFile()) {
      await writeTarFileEntry(out, tarPath, abs, st);
    }
  }
}

export async function exportInstanceArchive(params: {
  meta: InstanceMeta;
  dataImgPath: string;
  workDir: string;
  outStream: Writable;
}): Promise<void> {
  const tmpSparsePath = path.join(os.tmpdir(), `kernbox-sparse-${crypto.randomBytes(6).toString("hex")}.bin`);
  const gzip = zlib.createGzip({ level: 6 });
  const pipeDone = new Promise<void>((resolve, reject) => {
    gzip.on("error", reject);
    params.outStream.on("error", reject);
    params.outStream.on("finish", resolve);
  });
  gzip.pipe(params.outStream);

  try {
    const manifest: ExportArchiveManifest = {
      format: "kernbox-archive-v1",
      exportedAt: new Date().toISOString(),
      name: params.meta.name,
      distro: params.meta.distro,
      memoryMiB: params.meta.memoryMiB,
      cpus: params.meta.cpus,
      swapMode: params.meta.swapMode,
      diskSizeGiB: params.meta.diskSizeGiB,
      network: params.meta.network,
      keepAlive: params.meta.keepAlive,
      autoStartOnBoot: params.meta.autoStartOnBoot,
      startupCommand: params.meta.startupCommand
    };
    await writeTarBufferEntry(gzip, "manifest.json", Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8"));

    if (fs.existsSync(params.dataImgPath)) {
      await encodeSparseImage(params.dataImgPath, tmpSparsePath);
      const st = await fsp.stat(tmpSparsePath);
      await writeTarFileEntry(gzip, "kwdata.sparse.bin", tmpSparsePath, st);
    }

    await writeWorkDirEntries(gzip, params.workDir);

    // Two 512-byte zero blocks terminate a POSIX tar archive
    await writeStreamChunk(gzip, Buffer.alloc(TAR_BLOCK * 2));
    gzip.end();
    await pipeDone;
  } catch (err) {
    gzip.destroy();
    throw err;
  } finally {
    await fsp.rm(tmpSparsePath, { force: true }).catch(() => {});
  }
}

function parseOctalField(buf: Buffer, offset: number, length: number): number {
  const raw = buf.subarray(offset, offset + length).toString("ascii").replace(/\0.*$/, "").trim();
  if (!raw) return 0;
  const val = Number.parseInt(raw, 8);
  if (!Number.isFinite(val) || val < 0) throw new Error(`Invalid tar octal field: ${raw}`);
  return val;
}

function parseStringField(buf: Buffer, offset: number, length: number): string {
  return buf.subarray(offset, offset + length).toString("utf8").replace(/\0.*$/, "");
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let pos = 0;
  while (pos < data.byteLength) {
    const spaceIdx = data.indexOf(0x20, pos);
    if (spaceIdx < 0) break;
    const len = Number.parseInt(data.subarray(pos, spaceIdx).toString("ascii"), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > data.byteLength) break;
    const record = data.subarray(spaceIdx + 1, pos + len - 1).toString("utf8");
    const eqIdx = record.indexOf("=");
    if (eqIdx > 0) {
      out[record.slice(0, eqIdx)] = record.slice(eqIdx + 1);
    }
    pos += len;
  }
  return out;
}

function validateSafeArchiveRelPath(rawPath: string): string {
  if (!rawPath || rawPath.includes("\0") || rawPath.startsWith("/") || rawPath.startsWith("\\")) {
    throw new Error(`Unsafe archive path: ${rawPath}`);
  }
  const normalized = path.posix.normalize(rawPath).replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw new Error(`Unsafe archive path traversal: ${rawPath}`);
  }
  return normalized;
}

class AsyncStreamReader {
  private readonly iter: AsyncIterator<Buffer>;
  private chunks: Buffer[] = [];
  private buffered = 0;
  private eof = false;

  constructor(readable: AsyncIterable<Buffer>) {
    this.iter = readable[Symbol.asyncIterator]();
  }

  private async fill(minBytes: number): Promise<void> {
    while (this.buffered < minBytes && !this.eof) {
      const next = await this.iter.next();
      if (next.done) {
        this.eof = true;
        break;
      }
      const buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      if (buf.byteLength > 0) {
        this.chunks.push(buf);
        this.buffered += buf.byteLength;
      }
    }
  }

  async readExact(n: number): Promise<Buffer | null> {
    if (n === 0) return Buffer.alloc(0);
    await this.fill(n);
    if (this.buffered === 0) return null;
    if (this.buffered < n) {
      throw new Error("Unexpected end of tar archive");
    }
    if (this.chunks[0].byteLength === n) {
      const exact = this.chunks.shift()!;
      this.buffered -= n;
      return exact;
    }
    const out = Buffer.allocUnsafe(n);
    let copied = 0;
    while (copied < n) {
      const head = this.chunks[0];
      const take = Math.min(head.byteLength, n - copied);
      head.copy(out, copied, 0, take);
      copied += take;
      this.buffered -= take;
      if (take === head.byteLength) {
        this.chunks.shift();
      } else {
        this.chunks[0] = head.subarray(take);
      }
    }
    return out;
  }

  async streamToFile(size: number, filePath: string, mode = 0o644): Promise<void> {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const fh = await fsp.open(filePath, "w", mode & 0o777);
    try {
      let remaining = size;
      while (remaining > 0) {
        await this.fill(1);
        if (this.buffered === 0) throw new Error("Unexpected EOF inside tar entry");
        const head = this.chunks[0];
        const take = Math.min(head.byteLength, remaining);
        await fh.write(head, 0, take);
        remaining -= take;
        this.buffered -= take;
        if (take === head.byteLength) {
          this.chunks.shift();
        } else {
          this.chunks[0] = head.subarray(take);
        }
      }
    } finally {
      await fh.close();
    }
  }
}

export interface ExtractedInstanceArchive {
  manifest: ExportArchiveManifest;
  stagingDir: string;
  dataImgPath: string | null;
  workDir: string;
}

/**
 * Safely extracts and validates a `.kernbox.tar.gz` archive into a temporary staging directory.
 * Caller is responsible for cleaning up `stagingDir`.
 */
export async function extractInstanceArchive(
  archivePath: string,
  opts?: { maxLogicalBytes?: number }
): Promise<ExtractedInstanceArchive> {
  const stagingDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-import-"));
  const workDir = path.join(stagingDir, "work");
  await fsp.mkdir(workDir, { recursive: true });
  const sparseTmpPath = path.join(stagingDir, "kwdata.sparse.bin");
  const dataImgOutPath = path.join(stagingDir, "kwdata.img");

  const gunzip = zlib.createGunzip();
  const rs = fs.createReadStream(archivePath, { highWaterMark: 256 * 1024 });
  rs.on("error", (err) => gunzip.destroy(err));
  rs.pipe(gunzip);
  const reader = new AsyncStreamReader(gunzip as AsyncIterable<Buffer>);

  let manifest: ExportArchiveManifest | null = null;
  let hasSparseImg = false;
  let entryCount = 0;
  let totalWorkBytes = 0;
  let paxOverrides: Record<string, string> = {};

  try {
    while (true) {
      const header = await reader.readExact(TAR_BLOCK);
      if (!header) break;
      // Check for all-zero EOF block
      let allZero = true;
      for (let i = 0; i < TAR_BLOCK; i++) {
        if (header[i] !== 0) {
          allZero = false;
          break;
        }
      }
      if (allZero) break;

      entryCount += 1;
      if (entryCount > MAX_ARCHIVE_ENTRIES) {
        throw new Error(`Archive exceeds maximum ${MAX_ARCHIVE_ENTRIES} entries`);
      }

      const rawType = String.fromCharCode(header[156]);
      const prefix = parseStringField(header, 345, 155);
      const rawName = parseStringField(header, 0, 100);
      const rawLink = parseStringField(header, 157, 100);
      const mode = parseOctalField(header, 100, 8) || 0o644;
      let size = parseOctalField(header, 124, 12);

      if (rawType === "x") {
        if (size > 64 * 1024) throw new Error("PAX header too large");
        const paxBuf = await reader.readExact(size);
        const pad = (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK;
        if (pad > 0) await reader.readExact(pad);
        if (paxBuf) {
          paxOverrides = { ...paxOverrides, ...parsePaxRecords(paxBuf) };
        }
        continue;
      }

      const fullName = paxOverrides.path ?? (prefix ? `${prefix}/${rawName}` : rawName);
      const linkTarget = paxOverrides.linkpath ?? rawLink;
      if (paxOverrides.size) {
        const parsedSize = Number.parseInt(paxOverrides.size, 10);
        if (Number.isFinite(parsedSize) && parsedSize >= 0) size = parsedSize;
      }
      paxOverrides = {};

      const safeRel = validateSafeArchiveRelPath(fullName);
      const pad = (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK;

      if (safeRel === "manifest.json" && (rawType === "0" || rawType === "\0")) {
        if (size > 256 * 1024) throw new Error("manifest.json is too large");
        const buf = await reader.readExact(size);
        if (pad > 0) await reader.readExact(pad);
        if (!buf) throw new Error("Missing manifest.json payload");
        const parsed = JSON.parse(buf.toString("utf8")) as Partial<ExportArchiveManifest>;
        if (parsed.format !== "kernbox-archive-v1") {
          throw new Error("Unsupported archive format (expected kernbox-archive-v1)");
        }
        if (!isValidDistroId(parsed.distro)) {
          throw new Error(`Invalid distro in archive manifest: ${String(parsed.distro)}`);
        }
        manifest = {
          format: "kernbox-archive-v1",
          exportedAt: typeof parsed.exportedAt === "string" ? parsed.exportedAt : new Date().toISOString(),
          name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim().slice(0, 48) : "imported-box",
          distro: parsed.distro,
          memoryMiB: typeof parsed.memoryMiB === "number" ? parsed.memoryMiB : 512,
          cpus: typeof parsed.cpus === "number" ? parsed.cpus : 2,
          swapMode:
            parsed.swapMode === "off" || parsed.swapMode === "zram" || parsed.swapMode === "zswap"
              ? parsed.swapMode
              : undefined,
          diskSizeGiB: typeof parsed.diskSizeGiB === "number" ? parsed.diskSizeGiB : undefined,
          network: typeof parsed.network === "boolean" ? parsed.network : true,
          keepAlive: Boolean(parsed.keepAlive),
          autoStartOnBoot: Boolean(parsed.autoStartOnBoot),
          startupCommand: typeof parsed.startupCommand === "string" ? parsed.startupCommand.trim().slice(0, 2000) : ""
        };
      } else if (safeRel === "kwdata.sparse.bin" && (rawType === "0" || rawType === "\0")) {
        if (size > MAX_KWDATA_WRITTEN_BYTES) {
          throw new Error("kwdata.sparse.bin exceeds maximum allowed size");
        }
        await reader.streamToFile(size, sparseTmpPath, 0o600);
        if (pad > 0) await reader.readExact(pad);
        hasSparseImg = true;
      } else if (safeRel === "work" || safeRel.startsWith("work/")) {
        const subRel = safeRel === "work" ? "" : safeRel.slice("work/".length);
        const destAbs = subRel ? path.resolve(workDir, subRel) : workDir;
        if (destAbs !== workDir && !destAbs.startsWith(workDir + path.sep)) {
          throw new Error(`Archive work path escape: ${safeRel}`);
        }
        if (rawType === "5") {
          await fsp.mkdir(destAbs, { recursive: true });
          if (pad > 0) await reader.readExact(pad);
        } else if (rawType === "2") {
          if (!linkTarget || linkTarget.includes("\0") || path.isAbsolute(linkTarget)) {
            throw new Error(`Unsafe symlink target in archive: ${linkTarget}`);
          }
          const resolvedLink = path.resolve(path.dirname(destAbs), linkTarget);
          if (resolvedLink !== workDir && !resolvedLink.startsWith(workDir + path.sep)) {
            throw new Error(`Symlink escapes /work: ${safeRel} -> ${linkTarget}`);
          }
          await fsp.mkdir(path.dirname(destAbs), { recursive: true });
          await fsp.symlink(linkTarget, destAbs);
          if (pad > 0) await reader.readExact(pad);
        } else if (rawType === "0" || rawType === "\0") {
          totalWorkBytes += size;
          if (totalWorkBytes > MAX_WORK_EXTRACTED_BYTES) {
            throw new Error("Extracted /work files exceed 1 GiB limit");
          }
          await reader.streamToFile(size, destAbs, mode);
          if (pad > 0) await reader.readExact(pad);
        } else {
          throw new Error(`Unsupported tar entry type '${rawType}' for ${safeRel}`);
        }
      } else {
        throw new Error(`Unexpected file in Kernbox archive: ${safeRel}`);
      }
    }

    if (!manifest) {
      throw new Error("Invalid Kernbox archive: missing manifest.json");
    }

    if (hasSparseImg) {
      await decodeSparseImage(sparseTmpPath, dataImgOutPath, opts?.maxLogicalBytes);
      await fsp.rm(sparseTmpPath, { force: true });
    }

    return {
      manifest,
      stagingDir,
      dataImgPath: hasSparseImg ? dataImgOutPath : null,
      workDir
    };
  } catch (err) {
    rs.destroy();
    gunzip.destroy();
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}
