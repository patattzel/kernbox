import type { HostCommandContext, WorkerKernel } from "unkernel/node";

// ARM64 FEAT_LRCPC (ARMv8.3-A) LDAPR / LDAPRB / LDAPRH (unscaled, offset 0):
//   size(31:30) 111000 101 11111 110000 Rn(9:5) Rt(4:0)
//   mask: 0x3ffffc00, value: 0x38bfc000
// Equivalent ARMv8.0-A LDAR / LDARB / LDARH (strictly stronger acquire ordering):
//   size(31:30) 001000 110 11111 111111 Rn(9:5) Rt(4:0)
//   (size | 0x08dffc00 | (insn & 0x3ff))
const LDAPR_MASK = 0x3ffffc00;
const LDAPR_MATCH = 0x38bfc000;
const LDAR_BASE = 0x08dffc00;
const SHF_EXECINSTR = 0x4n;
const EM_AARCH64 = 183;

export interface ExecRange {
  start: number;
  end: number;
}

export interface PatchSummary {
  patched: number;
  execSections: number;
}

/**
 * Parses an ELF64 little-endian aarch64 header (first 64 bytes) and returns
 * section header table geometry.
 */
export function parseElf64Header(hdr: Uint8Array): {
  shoff: number;
  shentsize: number;
  shnum: number;
  phoff: number;
  phentsize: number;
  phnum: number;
} {
  if (hdr.byteLength < 64) {
    throw new Error("File is too small to be an ELF64 binary");
  }
  const buf = Buffer.from(hdr.buffer, hdr.byteOffset, hdr.byteLength);
  if (buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
    throw new Error("Not an ELF binary");
  }
  if (buf[4] !== 2) {
    throw new Error("Only 64-bit ELF binaries are supported");
  }
  if (buf[5] !== 1) {
    throw new Error("Only little-endian ELF binaries are supported");
  }
  const machine = buf.readUInt16LE(18);
  if (machine !== EM_AARCH64) {
    throw new Error(`Not an aarch64 ELF binary (e_machine=${machine})`);
  }
  return {
    phoff: Number(buf.readBigUInt64LE(32)),
    shoff: Number(buf.readBigUInt64LE(40)),
    phentsize: buf.readUInt16LE(54),
    phnum: buf.readUInt16LE(56),
    shentsize: buf.readUInt16LE(58),
    shnum: buf.readUInt16LE(60)
  };
}

/**
 * Extracts sorted executable byte ranges (`SHF_EXECINSTR`) from raw ELF64 section header table bytes.
 */
export function parseElf64ExecRanges(shTable: Uint8Array, shentsize: number, shnum: number): ExecRange[] {
  const buf = Buffer.from(shTable.buffer, shTable.byteOffset, shTable.byteLength);
  const ranges: ExecRange[] = [];
  for (let i = 0; i < shnum; i++) {
    const off = i * shentsize;
    if (off + 40 > buf.byteLength) break;
    const flags = buf.readBigUInt64LE(off + 8);
    if ((flags & SHF_EXECINSTR) === 0n) continue;
    const fileOff = Number(buf.readBigUInt64LE(off + 24));
    const fileSize = Number(buf.readBigUInt64LE(off + 32));
    if (fileSize >= 4) {
      ranges.push({ start: fileOff, end: fileOff + fileSize });
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  return ranges;
}

/**
 * Rewrites ARMv8.3-A LDAPR/LDAPRB/LDAPRH instructions to ARMv8.0-A LDAR/LDARB/LDARH
 * inside an in-memory buffer slice starting at `baseOffset`, restricted to `execRanges`.
 */
export function patchArm64ChunkInPlace(chunk: Buffer, baseOffset: number, execRanges: readonly ExecRange[]): number {
  let count = 0;
  const chunkEnd = baseOffset + chunk.byteLength;
  for (const range of execRanges) {
    if (range.end <= baseOffset) continue;
    if (range.start >= chunkEnd) break;
    const start = Math.max(range.start, baseOffset);
    const end = Math.min(range.end, chunkEnd);
    // Align to 4-byte instruction boundary relative to range.start
    const alignOffset = (4 - ((start - range.start) % 4)) % 4;
    for (let filePos = start + alignOffset; filePos + 4 <= end; filePos += 4) {
      const localOff = filePos - baseOffset;
      const insn = chunk.readUInt32LE(localOff);
      if ((insn & LDAPR_MASK) === LDAPR_MATCH) {
        const size = insn & 0xc0000000;
        const rnrt = insn & 0x000003ff;
        const ldar = (size | LDAR_BASE | rnrt) >>> 0;
        chunk.writeUInt32LE(ldar, localOff);
        count++;
      }
    }
  }
  return count;
}

/**
 * Convenience helper for patching a full ELF64 aarch64 buffer in-memory (used by tests).
 */
export function patchElf64Buffer(buf: Buffer): PatchSummary {
  const hdr = parseElf64Header(buf);
  if (!hdr.shoff || !hdr.shnum || !hdr.shentsize) {
    throw new Error("ELF binary has no section header table");
  }
  const shEnd = hdr.shoff + hdr.shnum * hdr.shentsize;
  if (shEnd > buf.byteLength) {
    throw new Error("Truncated ELF section header table");
  }
  const ranges = parseElf64ExecRanges(buf.subarray(hdr.shoff, shEnd), hdr.shentsize, hdr.shnum);
  const patched = patchArm64ChunkInPlace(buf, 0, ranges);
  return { patched, execSections: ranges.length };
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Registers the `kernbox-compat` host command inside a running unkernel VM.
 * Allows users to patch ARMv8.3-A FEAT_LRCPC (`ldapr`/`ldaprb`/`ldaprh`) binaries
 * in-place to ARMv8.0-A (`ldar`/`ldarb`/`ldarh`) in constant ~2 MiB memory via streaming.
 */
export async function registerKernboxCompatCommand(vm: WorkerKernel): Promise<void> {
  await vm.addCommand("kernbox-compat", async (ctx: HostCommandContext) => {
    const outWriter = ctx.stdout.getWriter();
    const errWriter = ctx.stderr.getWriter();
    const writeOut = (s: string) => outWriter.write(s);
    const writeErr = (s: string) => errWriter.write(s);

    try {
      const args = ctx.args;
      if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
        await writeOut(
          "Usage: kernbox-compat <path-to-aarch64-binary> [...]\n" +
            "\n" +
            "Patches ARMv8.3-A FEAT_LRCPC (ldapr/ldaprb/ldaprh) instructions in ELF64 aarch64\n" +
            "binaries to semantically equivalent ARMv8.0-A (ldar/ldarb/ldarh) instructions so\n" +
            "third-party binaries built for newer ARM CPUs run cleanly inside Kernbox/unkernel.\n" +
            "\n" +
            "Example:\n" +
            "  kernbox-compat ~/.local/bin/agy && ~/.local/bin/agy install\n"
        );
        return 0;
      }

      for (const target of args) {
        const resolved = target.startsWith("/") ? target : `${ctx.cwd.replace(/\/+$/, "")}/${target}`;
        const qPath = shellQuote(resolved);

        // 1. Resolve symlinks and read 64-byte ELF header via head -c 64
        const realRes = await vm.exec("sh", ["-c", `readlink -f ${qPath} 2>/dev/null || echo ${qPath}`], {
          user: ctx.uid
        });
        const filePath = realRes.stdout.trim() || resolved;
        const qFile = shellQuote(filePath);

        const hdrRes = await vm.exec("head", ["-c", "64", filePath], {
          encoding: "buffer",
          user: ctx.uid
        });
        const hdrBytes = Buffer.from(hdrRes.stdout);
        if (hdrRes.exitCode !== 0 || hdrBytes.byteLength < 64) {
          const reason = Buffer.from(hdrRes.stderr).toString("utf8").trim() || `got ${hdrBytes.byteLength} bytes (exit ${hdrRes.exitCode})`;
          await writeErr(`kernbox-compat: cannot read ELF header of ${filePath}: ${reason}\n`);
          return 1;
        }

        let hdr;
        try {
          hdr = parseElf64Header(hdrBytes);
        } catch (err) {
          await writeErr(`kernbox-compat: ${filePath}: ${err instanceof Error ? err.message : String(err)}\n`);
          return 1;
        }
        if (!hdr.shoff || !hdr.shnum || !hdr.shentsize) {
          await writeErr(`kernbox-compat: ${filePath}: ELF binary has no section header table\n`);
          return 1;
        }

        // 2. Read only the ELF section header table (uses tail -c +N for O(1) lseek on large binaries)
        const shBytesLen = hdr.shnum * hdr.shentsize;
        const shRes = await vm.exec(
          "sh",
          ["-c", `tail -c +${hdr.shoff + 1} ${qFile} | head -c ${shBytesLen}`],
          { encoding: "buffer", user: ctx.uid }
        );
        const shBytes = Buffer.from(shRes.stdout);
        if (shBytes.byteLength < shBytesLen) {
          await writeErr(`kernbox-compat: ${filePath}: truncated section header table (${shBytes.byteLength}/${shBytesLen} bytes)\n`);
          return 1;
        }
        const execRanges = parseElf64ExecRanges(shBytes, hdr.shentsize, hdr.shnum);

        // 3. Stream-patch the binary in 1 MiB aligned chunks into a sibling temp file
        const tmpFile = `${filePath}.kernbox-compat.tmp`;
        const qTmp = shellQuote(tmpFile);
        const readerProc = await vm.spawn("cat", [filePath], { pty: false, user: ctx.uid });
        readerProc.stderr.cancel().catch(() => {});
        const writerProc = await vm.spawn("sh", ["-c", `cat > ${qTmp}`], { pty: false, user: ctx.uid });
        writerProc.stdout.cancel().catch(() => {});
        writerProc.stderr.cancel().catch(() => {});

        const srcReader = readerProc.stdout.getReader();
        const dstWriter = writerProc.stdin.getWriter();

        let patchedTotal = 0;
        let fileOffset = 0;
        let carry: Buffer = Buffer.alloc(0);

        try {
          while (true) {
            const { done, value } = await srcReader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            const incoming = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            const combined = carry.byteLength > 0 ? Buffer.concat([carry, incoming]) : incoming;
            const alignedLen = combined.byteLength - (combined.byteLength % 4);
            if (alignedLen > 0) {
              const block = Buffer.from(combined.subarray(0, alignedLen));
              patchedTotal += patchArm64ChunkInPlace(block, fileOffset, execRanges);
              await dstWriter.write(block);
              fileOffset += alignedLen;
            }
            carry = alignedLen < combined.byteLength ? Buffer.from(combined.subarray(alignedLen)) : Buffer.alloc(0);
          }
          if (carry.byteLength > 0) {
            await dstWriter.write(carry);
            fileOffset += carry.byteLength;
          }
          await dstWriter.close();
        } catch (err) {
          await dstWriter.abort().catch(() => {});
          await vm.exec("rm", ["-f", tmpFile], { user: ctx.uid }).catch(() => {});
          throw err;
        } finally {
          srcReader.releaseLock();
        }

        const [rEnd, wEnd] = await Promise.all([readerProc.ended, writerProc.ended]);
        if (rEnd.type !== "exit" || rEnd.code !== 0 || wEnd.type !== "exit" || wEnd.code !== 0) {
          await vm.exec("rm", ["-f", tmpFile], { user: ctx.uid }).catch(() => {});
          await writeErr(`kernbox-compat: I/O error while streaming ${filePath}\n`);
          return 1;
        }

        if (patchedTotal === 0) {
          await vm.exec("rm", ["-f", tmpFile], { user: ctx.uid });
          await writeOut(`kernbox-compat: ${filePath} is already ARMv8.0-A compatible (0 LDAPR instructions found)\n`);
          continue;
        }

        // Preserve executable mode & atomically replace the target binary
        const swap = await vm.exec(
          "sh",
          ["-c", `chmod +x ${qTmp} && mv -f ${qTmp} ${qFile}`],
          { user: ctx.uid }
        );
        if (swap.exitCode !== 0) {
          await vm.exec("rm", ["-f", tmpFile], { user: ctx.uid }).catch(() => {});
          await writeErr(`kernbox-compat: failed to replace ${filePath}: ${swap.stderr}\n`);
          return 1;
        }

        await writeOut(
          `kernbox-compat: patched ${patchedTotal} ARMv8.3 LDAPR instruction${patchedTotal === 1 ? "" : "s"} -> ARMv8.0 LDAR in ${filePath}\n`
        );
      }

      return 0;
    } catch (err) {
      await writeErr(`kernbox-compat: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    } finally {
      outWriter.releaseLock();
      errWriter.releaseLock();
    }
  });
}
