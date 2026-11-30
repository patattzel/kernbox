import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

export const NETBIRD_VERSION = "0.84.0";
export const NETBIRD_TARBALL_URL = `https://github.com/netbirdio/netbird/releases/download/v${NETBIRD_VERSION}/netbird_${NETBIRD_VERSION}_linux_arm64.tar.gz`;
export const NETBIRD_TARBALL_SHA256 = "8099c6095ff6dfe4468ae23095c65850d5c4ae3c823492e73574984d3553816e";

/**
 * Pure-Node tar extractor that pulls a single named entry (`netbird`) from a `.tar.gz` buffer.
 */
function extractEntryFromTarGz(tgz: Buffer, wantedBaseName: string): Buffer {
  const tar = zlib.gunzipSync(tgz);
  let offset = 0;
  let paxPath: string | null = null;
  let longName: string | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    // Two zero blocks signal end of archive
    if (header.every((b) => b === 0)) break;

    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const sizeStr = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    const typeFlag = String.fromCharCode(header[156] || 48);
    const size = sizeStr ? Number.parseInt(sizeStr, 8) : 0;
    if (!Number.isFinite(size) || size < 0) {
      throw new Error("Invalid tar entry size in NetBird archive");
    }

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) {
      throw new Error("Truncated tar entry in NetBird archive");
    }

    const effectiveName = paxPath ?? longName ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    paxPath = null;
    longName = null;

    if (typeFlag === "L") {
      longName = tar.subarray(dataStart, dataEnd).toString("utf8").replace(/\0+$/, "");
    } else if (typeFlag === "x") {
      const paxText = tar.subarray(dataStart, dataEnd).toString("utf8");
      for (const line of paxText.split("\n")) {
        const eq = line.indexOf(" path=");
        if (eq >= 0) {
          paxPath = line.slice(eq + 6).trim();
        }
      }
    } else if ((typeFlag === "0" || typeFlag === "\0") && path.posix.basename(effectiveName) === wantedBaseName) {
      return Buffer.from(tar.subarray(dataStart, dataEnd));
    }

    offset = dataStart + Math.ceil(size / 512) * 512;
  }

  throw new Error(`Entry '${wantedBaseName}' not found in NetBird tarball`);
}

/**
 * Resolves the official statically linked `netbird` Linux ARM64 binary:
 *   1. `NETBIRD_BIN_PATH` env override or pre-bundled `/app/code/bin/netbird`
 *   2. Cached on-demand inside `<dataDir>/cache/bin/netbird-v<ver>/netbird`
 *      (downloaded once from GitHub Releases and verified against pinned SHA-256).
 */
export class NetBirdBinaryManager {
  private readonly cacheDir: string;
  private readonly bundledPath: string;
  private inFlight: Promise<string> | null = null;

  constructor(dataDir: string, bundledPath?: string) {
    this.cacheDir = path.join(path.resolve(dataDir), "cache", "bin", `netbird-${NETBIRD_VERSION}`);
    this.bundledPath = bundledPath ?? process.env.NETBIRD_BIN_PATH ?? "/app/code/bin/netbird";
  }

  get cachedBinDir(): string {
    return this.cacheDir;
  }

  get cachedBinPath(): string {
    return path.join(this.cacheDir, "netbird");
  }

  isCached(): boolean {
    if (this.bundledPath && fs.existsSync(this.bundledPath)) return true;
    return fs.existsSync(this.cachedBinPath);
  }

  /**
   * Returns a directory containing a single executable `netbird` binary ready to be
   * mounted read-only into guest VMs at `/run/kernbox/netbird-bin`.
   */
  async ensureBinaryDir(): Promise<string> {
    if (this.bundledPath && fs.existsSync(this.bundledPath)) {
      // Ensure we expose a dedicated directory containing only `netbird`
      const bundledDir = path.dirname(this.bundledPath);
      if (path.basename(this.bundledPath) === "netbird") {
        // Copy or link into cacheDir if bundledPath shares a dir with other files
        const entries = await fsp.readdir(bundledDir).catch(() => []);
        if (entries.length === 1 && entries[0] === "netbird") {
          return bundledDir;
        }
        await fsp.mkdir(this.cacheDir, { recursive: true });
        if (!fs.existsSync(this.cachedBinPath)) {
          await fsp.copyFile(this.bundledPath, this.cachedBinPath);
          await fsp.chmod(this.cachedBinPath, 0o755);
        }
        return this.cacheDir;
      }
    }

    if (fs.existsSync(this.cachedBinPath)) {
      return this.cacheDir;
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    this.inFlight = this.downloadAndCache().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async downloadAndCache(): Promise<string> {
    await fsp.mkdir(this.cacheDir, { recursive: true });
    console.log(`[netbird] Downloading official NetBird v${NETBIRD_VERSION} (linux_arm64) binary...`);
    const res = await fetch(NETBIRD_TARBALL_URL, {
      redirect: "follow",
      signal: AbortSignal.timeout(120_000)
    });
    if (!res.ok) {
      throw new Error(`Failed to download NetBird v${NETBIRD_VERSION} (HTTP ${res.status})`);
    }
    const tgz = Buffer.from(await res.arrayBuffer());
    const digest = crypto.createHash("sha256").update(tgz).digest("hex");
    if (digest !== NETBIRD_TARBALL_SHA256) {
      throw new Error(`NetBird tarball SHA-256 mismatch (expected ${NETBIRD_TARBALL_SHA256}, got ${digest})`);
    }
    const bin = extractEntryFromTarGz(tgz, "netbird");
    const tmp = `${this.cachedBinPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fsp.writeFile(tmp, bin, { mode: 0o755 });
    await fsp.rename(tmp, this.cachedBinPath);
    console.log(`[netbird] Cached verified NetBird v${NETBIRD_VERSION} binary (${(bin.byteLength / (1024 * 1024)).toFixed(1)} MiB)`);
    return this.cacheDir;
  }
}
