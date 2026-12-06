#!/usr/bin/env node
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

const brotliCompress = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

const ASSETS = ["unkernel.wasm", "virgl.mjs", "virgl.wasm", "kwvk-naga.wasm"];

async function main() {
  const srcDir = path.resolve(process.cwd(), "node_modules/unkernel/dist");
  const pkgPath = path.resolve(process.cwd(), "node_modules/unkernel/package.json");
  const outDir = path.resolve(process.cwd(), "dist/unkernel-cache");
  await fsp.mkdir(outDir, { recursive: true });
  let unkernelVersion = "unknown";
  try {
    const pkg = JSON.parse(await fsp.readFile(pkgPath, "utf8"));
    if (typeof pkg.version === "string" && pkg.version) unkernelVersion = pkg.version;
  } catch {
    // ignore
  }

  for (const name of ASSETS) {
    const src = path.join(srcDir, name);
    if (!fs.existsSync(src)) continue;
    const raw = await fsp.readFile(src);
    const [br, gz] = await Promise.all([
      brotliCompress(raw, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength
        }
      }),
      gzip(raw, { level: 9 })
    ]);
    await Promise.all([
      fsp.writeFile(path.join(outDir, `${name}.br`), br),
      fsp.writeFile(path.join(outDir, `${name}.gz`), gz)
    ]);
    const mb = (n) => (n / (1024 * 1024)).toFixed(2);
    console.log(`[compress-unkernel] ${name}: ${mb(raw.byteLength)} MB -> br ${mb(br.byteLength)} MB, gz ${mb(gz.byteLength)} MB`);
  }
  await fsp.writeFile(path.join(outDir, ".version"), `${unkernelVersion}\n`, "utf8");

  // Prune redundant unkernel WASM/virgl copies that Vite emits into dist/web/assets
  // (Kernbox always serves them version-pinned & pre-compressed via /unkernel/:asset),
  // saving ~15 MB in the Docker image, and pre-compress hashed JS/CSS bundles (.br + .gz).
  const webAssetsDir = path.resolve(process.cwd(), "dist/web/assets");
  if (fs.existsSync(webAssetsDir)) {
    const REDUNDANT_RE = /^(unkernel|kwvk-naga|virgl)-[^/]+\.(wasm|mjs)$/;
    const entries = await fsp.readdir(webAssetsDir);
    let prunedBytes = 0;
    for (const file of entries) {
      const full = path.join(webAssetsDir, file);
      if (REDUNDANT_RE.test(file)) {
        const st = await fsp.stat(full);
        prunedBytes += st.size;
        await fsp.rm(full, { force: true });
        continue;
      }
      if (!file.endsWith(".js") && !file.endsWith(".css")) continue;
      const raw = await fsp.readFile(full);
      if (raw.byteLength < 1024) continue;
      const [br, gz] = await Promise.all([
        brotliCompress(raw, {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength
          }
        }),
        gzip(raw, { level: 9 })
      ]);
      await Promise.all([
        fsp.writeFile(`${full}.br`, br),
        fsp.writeFile(`${full}.gz`, gz)
      ]);
    }
    if (prunedBytes > 0) {
      console.log(`[compress-unkernel] pruned ${(prunedBytes / (1024 * 1024)).toFixed(2)} MB duplicate unkernel assets from dist/web/assets`);
    }
  }
}

main().catch((err) => {
  console.error("[compress-unkernel] Failed:", err);
  process.exit(1);
});
