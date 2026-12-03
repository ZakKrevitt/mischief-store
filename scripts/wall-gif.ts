/**
 * Tiles a wall's loops into one looping GIF for the README, with ffmpeg.
 *
 *   npm run wall-gif -- media/<store>/<id>
 *
 * Also called by test-run. Skipped (returns null) when ffmpeg is missing or there is nothing to tile.
 * Frame previews (a --dry-run wall) tile into a still wall.jpg instead.
 * GitHub shows GIFs up to 10 MB inline, so a GIF over that is redone with smaller tiles and
 * fewer frames (16 tiles at 320 px and 12 fps come out near 19 MB; 240 px at 10 fps near 8 MB).
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { WallManifest } from "../src/app/wall.ts";

const MAX_MB = 10;
// Tile width and frame rate, tried in order until the GIF fits. Heights keep 16:9, rounded even.
const SIZES = [
  { tileW: 320, fps: 12 },
  { tileW: 240, fps: 10 },
  { tileW: 192, fps: 8 },
];
const tileHeight = (w: number) => Math.round((w * 9) / 16 / 2) * 2;

export function makeWallGif(dir: string, manifest: WallManifest, opts: { columns?: number; max?: number } = {}): string | null {
  const sizes = manifest.dryRun ? SIZES.slice(0, 1) : SIZES;
  for (const [n, size] of sizes.entries()) {
    const out = renderWall(dir, manifest, opts, size.tileW, size.fps);
    if (!out) return null;
    const mb = statSync(out).size / 1024 / 1024;
    if (mb <= MAX_MB) return out;
    if (n === sizes.length - 1) {
      console.warn(`${out} is ${mb.toFixed(1)} MB, over GitHub's 10 MB inline limit. Build a smaller wall, or call makeWallGif with a smaller max value or fewer columns.`);
      return out;
    }
  }
  return null;
}

function renderWall(dir: string, manifest: WallManifest, opts: { columns?: number; max?: number }, TILE_W: number, fps: number): string | null {
  const TILE_H = tileHeight(TILE_W);
  const clips = manifest.items.filter((i) => (manifest.dryRun ? i.frame : i.video)).slice(0, opts.max ?? 20);
  if (clips.length === 0) return null;
  const columns = opts.columns ?? Math.min(4, Math.ceil(Math.sqrt(clips.length)));
  const rows = Math.ceil(clips.length / columns);
  const inputs = clips.flatMap((i) => (manifest.dryRun ? ["-loop", "1", "-t", "1", "-i", join(dir, i.frame!)] : ["-stream_loop", "-1", "-t", "3", "-i", join(dir, i.video!)]));
  // Pad the grid with black tiles so xstack always gets a full rectangle.
  const blanks = columns * rows - clips.length;
  const scaled = clips.map((_, n) => `[${n}:v]fps=${fps},scale=${TILE_W}:${TILE_H}:force_original_aspect_ratio=increase,crop=${TILE_W}:${TILE_H},setsar=1[v${n}]`);
  const blankDefs = Array.from({ length: blanks }, (_, b) => `color=c=0x151614:s=${TILE_W}x${TILE_H}:r=${fps}:d=3[b${b}]`);
  const labels = [...clips.map((_, n) => `[v${n}]`), ...Array.from({ length: blanks }, (_, b) => `[b${b}]`)];
  const layout = labels.map((_, n) => `${(n % columns) * TILE_W}_${Math.floor(n / columns) * TILE_H}`).join("|");
  const grid = labels.length === 1 ? `${labels[0]}null[grid]` : `${labels.join("")}xstack=inputs=${labels.length}:layout=${layout}[grid]`;

  const output = join(dir, manifest.dryRun ? "wall.jpg" : "wall.gif");
  const tail = manifest.dryRun
    ? [`[grid]null[out]`]
    : [`[grid]split[a][b]`, `[a]palettegen=max_colors=160:stats_mode=diff[p]`, `[b][p]paletteuse=dither=sierra2_4a[out]`];
  const filter = [...scaled, ...blankDefs, grid, ...tail].join(";");
  try {
    execFileSync("ffmpeg", [
      "-loglevel", process.env.WALL_GIF_DEBUG ? "info" : "error", "-y", ...inputs,
      "-filter_complex", filter, "-map", "[out]",
      ...(manifest.dryRun ? ["-frames:v", "1", "-q:v", "3"] : ["-t", "3", "-loop", "0"]),
      output,
    ]);
  } catch (err) {
    if (process.env.WALL_GIF_DEBUG) console.error(err);
    return null;
  }
  return existsSync(output) ? output : null;
}

// CLI: npm run wall-gif -- media/<store>/<id>
if (process.argv[1]?.endsWith("wall-gif.ts")) {
  const dir = process.argv[2];
  if (!dir || !existsSync(join(dir, "manifest.json"))) {
    console.error("Usage: npm run wall-gif -- media/<store>/<id>");
    process.exit(1);
  }
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as WallManifest;
  const out = makeWallGif(dir, manifest);
  console.log(out ? `saved ${out}` : "Nothing to tile, or ffmpeg is not installed.");
}
