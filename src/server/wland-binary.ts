import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

const brotliDecompressAsync = promisify(zlib.brotliDecompress);
const require = createRequire(import.meta.url);

export function getInstalledWlandVersion(): string {
  try {
    const pkgPath = require.resolve("wland/package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version?.trim() || "0.1.0";
  } catch {
    return "0.1.0";
  }
}

export function getBundledWlandrBrPath(): string | null {
  try {
    const pkgPath = require.resolve("wland/package.json");
    const brPath = path.join(path.dirname(pkgPath), "dist", "wlandr-linux-arm64.br");
    return fs.existsSync(brPath) ? brPath : null;
  } catch {
    return null;
  }
}

/**
 * Extracts and caches the statically linked Linux ARM64 `wlandr` Wayland relay binary
 * bundled inside the installed `wland` npm package (`dist/wlandr-linux-arm64.br`) so
 * Alpine, Debian, and imported OCI VMs can run native Wayland windows 100% offline
 * with guaranteed protocol compatibility with `wland/client`.
 */
export class WlandBinaryManager {
  private readonly cacheDir: string;
  private readonly version: string;
  private inFlight: Promise<string> | null = null;

  constructor(dataDir: string) {
    this.version = getInstalledWlandVersion();
    this.cacheDir = path.join(path.resolve(dataDir), "cache", "bin", `wlandr-${this.version}`);
  }

  get cachedBinPath(): string {
    return path.join(this.cacheDir, "wlandr");
  }

  get wlandVersion(): string {
    return this.version;
  }

  isAvailable(): boolean {
    return fs.existsSync(this.cachedBinPath) || getBundledWlandrBrPath() !== null;
  }

  /**
   * Ensures `<dataDir>/cache/bin/wlandr-<ver>/wlandr` is extracted and executable (0755),
   * returning the directory path ready to be mounted read-only into guest VMs.
   */
  async ensureBinaryDir(): Promise<string> {
    if (fs.existsSync(this.cachedBinPath)) {
      return this.cacheDir;
    }
    if (this.inFlight) {
      return this.inFlight;
    }
    this.inFlight = (async () => {
      const brPath = getBundledWlandrBrPath();
      if (!brPath) {
        throw new Error("Bundled wlandr-linux-arm64.br not found in installed wland package");
      }
      await fsp.mkdir(this.cacheDir, { recursive: true });
      const compressed = await fsp.readFile(brPath);
      const binary = await brotliDecompressAsync(compressed);
      const tmpPath = `${this.cachedBinPath}.tmp-${process.pid}-${Date.now()}`;
      await fsp.writeFile(tmpPath, binary, { mode: 0o755 });
      await fsp.chmod(tmpPath, 0o755);
      await fsp.rename(tmpPath, this.cachedBinPath);
      return this.cacheDir;
    })().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }
}
