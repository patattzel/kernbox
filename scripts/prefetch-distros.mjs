#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fetchDistro } from "unkernel/node";

const raw = (process.env.PREFETCH_DISTROS || "alpine").trim();
const names = raw
  .split(/[\s,]+/)
  .map((s) => s.trim().toLowerCase())
  .filter((s) => s === "alpine" || s === "debian");

const targetDir = path.resolve(process.env.BUNDLED_DISTRO_DIR || path.join(process.cwd(), "distros-cache"));
fs.mkdirSync(targetDir, { recursive: true });

if (names.length === 0) {
  console.log("[prefetch] No distros requested; skipping.");
  process.exit(0);
}

for (const name of names) {
  let filePath = "";
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      console.log(`[prefetch] Fetching & verifying distro "${name}" into ${targetDir} (attempt ${attempt}/3)...`);
      filePath = await fetchDistro(name, {
        cacheDir: targetDir,
        local: false,
        onProgress: (p) => {
          if (p.stage === "done") {
            console.log(`[prefetch] ${name} ready at ${p.path} (cached=${Boolean(p.cached)})`);
          }
        }
      });
      lastErr = undefined;
      break;
    } catch (err) {
      lastErr = err;
      console.warn(`[prefetch] Attempt ${attempt}/3 failed for "${name}": ${err instanceof Error ? err.message : String(err)}`);
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, attempt * 3000));
      }
    }
  }
  if (lastErr) throw lastErr;
  if (!fs.existsSync(filePath)) {
    throw new Error(`Expected prefetched distro at ${filePath}`);
  }
}
