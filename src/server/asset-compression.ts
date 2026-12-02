import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type { Request, Response } from "express";

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

export const UNKERNEL_BROWSER_ASSETS = new Set([
  "unkernel.wasm",
  "virgl.mjs",
  "virgl.wasm",
  "kwvk-naga.wasm"
]);

let cachedUnkernelVersion: string | null = null;

export function getInstalledUnkernelVersion(cwd = process.cwd()): string {
  if (cachedUnkernelVersion) return cachedUnkernelVersion;
  try {
    const pkgPath = path.resolve(cwd, "node_modules/unkernel/package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    if (parsed.version && typeof parsed.version === "string") {
      cachedUnkernelVersion = parsed.version;
      return cachedUnkernelVersion;
    }
  } catch {
    // ignore
  }
  cachedUnkernelVersion = "unknown";
  return cachedUnkernelVersion;
}

interface CachedCompressedAsset {
  br?: Buffer;
  gz?: Buffer;
  inFlightBr?: Promise<Buffer>;
  inFlightGz?: Promise<Buffer>;
}

/**
 * Serves unkernel browser assets (`.wasm` and `.mjs`) with:
 *  - Precompressed Brotli (`.br`) / Gzip (`.gz`) files from `dist/unkernel-cache/` when present
 *  - Lazy async in-memory compression fallback (dev/test mode) so the main thread never blocks
 *  - Immutable 1-year Cache-Control when `?v=<installedVersion>` matches, short TTL otherwise
 */
export function createUnkernelAssetHandler(opts?: {
  unkernelDistDir?: string;
  precompressedDir?: string;
  version?: string;
}): (req: Request, res: Response) => void {
  const distDir = opts?.unkernelDistDir ?? path.resolve(process.cwd(), "node_modules/unkernel/dist");
  const cacheDir = opts?.precompressedDir ?? path.resolve(process.cwd(), "dist/unkernel-cache");
  const version = opts?.version ?? getInstalledUnkernelVersion();
  const memCache = new Map<string, CachedCompressedAsset>();

  const getOrCreateEntry = (asset: string): CachedCompressedAsset => {
    let entry = memCache.get(asset);
    if (!entry) {
      entry = {};
      memCache.set(asset, entry);
    }
    return entry;
  };

  const hasMatchingPrecompressedCache = (): boolean => {
    try {
      const marker = fs.readFileSync(path.join(cacheDir, ".version"), "utf8").trim();
      return Boolean(marker) && marker === version;
    } catch {
      return false;
    }
  };

  return (req: Request, res: Response) => {
    const rawParam = req.params.asset;
    const asset = Array.isArray(rawParam) ? String(rawParam[0] ?? "") : String(rawParam ?? "");
    if (!UNKERNEL_BROWSER_ASSETS.has(asset)) {
      res.status(404).end();
      return;
    }

    const rawPath = path.join(distDir, asset);
    if (!fs.existsSync(rawPath)) {
      res.status(404).end();
      return;
    }

    const queryVersion = typeof req.query.v === "string" ? req.query.v : "";
    const isVersionPinned = version !== "unknown" && queryVersion === version;
    res.setHeader(
      "Cache-Control",
      isVersionPinned ? "public, max-age=31536000, immutable" : "public, max-age=300"
    );
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Vary", "Accept-Encoding");
    if (asset.endsWith(".wasm")) res.type("application/wasm");
    else if (asset.endsWith(".mjs")) res.type("application/javascript");

    const accept = String(req.headers["accept-encoding"] ?? "").toLowerCase();
    const wantsBr = /\bbr\b/.test(accept);
    const wantsGz = /\bgzip\b/.test(accept);

    // 1. Fast path: precompressed files built during `npm run build` (only if version matches)
    if (hasMatchingPrecompressedCache()) {
      if (wantsBr) {
        const brPath = path.join(cacheDir, `${asset}.br`);
        if (fs.existsSync(brPath)) {
          res.setHeader("Content-Encoding", "br");
          res.sendFile(brPath);
          return;
        }
      }
      if (wantsGz) {
        const gzPath = path.join(cacheDir, `${asset}.gz`);
        if (fs.existsSync(gzPath)) {
          res.setHeader("Content-Encoding", "gzip");
          res.sendFile(gzPath);
          return;
        }
      }
    }

    // 2. On-demand async compression with in-memory cache (dev/test mode)
    if (wantsBr || wantsGz) {
      const entry = getOrCreateEntry(asset);
      const sendBuffer = (encoding: "br" | "gzip", buf: Buffer) => {
        if (res.headersSent) return;
        res.setHeader("Content-Encoding", encoding);
        res.setHeader("Content-Length", String(buf.byteLength));
        res.end(buf);
      };

      if (wantsBr) {
        if (entry.br) {
          sendBuffer("br", entry.br);
          return;
        }
        if (!entry.inFlightBr) {
          entry.inFlightBr = fsp
            .readFile(rawPath)
            .then((raw) =>
              brotliCompressAsync(raw, {
                params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 }
              })
            )
            .then((buf) => {
              entry.br = buf;
              return buf;
            })
            .finally(() => {
              entry.inFlightBr = undefined;
            });
        }
        void entry.inFlightBr
          .then((buf) => sendBuffer("br", buf))
          .catch(() => {
            if (!res.headersSent) res.sendFile(rawPath);
          });
        return;
      }

      if (wantsGz) {
        if (entry.gz) {
          sendBuffer("gzip", entry.gz);
          return;
        }
        if (!entry.inFlightGz) {
          entry.inFlightGz = fsp
            .readFile(rawPath)
            .then((raw) => gzipAsync(raw, { level: 6 }))
            .then((buf) => {
              entry.gz = buf;
              return buf;
            })
            .finally(() => {
              entry.inFlightGz = undefined;
            });
        }
        void entry.inFlightGz
          .then((buf) => sendBuffer("gzip", buf))
          .catch(() => {
            if (!res.headersSent) res.sendFile(rawPath);
          });
        return;
      }
    }

    // 3. Uncompressed fallback
    res.sendFile(rawPath);
  };
}
