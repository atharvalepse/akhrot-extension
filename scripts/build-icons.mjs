// Rasterize icons/logo.png to PNGs at 16/32/48/128 → public/icons/
// Run automatically by the npm "prebuild" script before vite build.
// If icons/logo.png is missing, generate a flat purple placeholder so the
// build still succeeds (manifest icons paths must resolve).

import sharp from "sharp";
import { mkdir, readFile, access } from "node:fs/promises";
import { constants as FS } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const SRC  = resolve(ROOT, "icons/logo.png");
const OUT  = resolve(ROOT, "public/icons");
const SIZES = [16, 32, 48, 128];

await mkdir(OUT, { recursive: true });

let srcBuffer;
try {
  await access(SRC, FS.R_OK);
  srcBuffer = await readFile(SRC);
  console.log(`[icons] using ${SRC}`);
} catch {
  console.warn(`[icons] ${SRC} not found — generating flat purple placeholder`);
  srcBuffer = await sharp({
    create: {
      width: 256,
      height: 256,
      channels: 4,
      background: { r: 167, g: 139, b: 250, alpha: 1 }
    }
  })
    .png()
    .toBuffer();
}

for (const size of SIZES) {
  const out = resolve(OUT, `icon-${size}.png`);
  await sharp(srcBuffer)
    .resize(size, size, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    })
    .png()
    .toFile(out);
  console.log(`[icons] wrote icon-${size}.png`);
}
