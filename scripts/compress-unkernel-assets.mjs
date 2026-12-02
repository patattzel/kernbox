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
}

main().catch((err) => {
  console.error("[compress-unkernel] Failed:", err);
  process.exit(1);
});
