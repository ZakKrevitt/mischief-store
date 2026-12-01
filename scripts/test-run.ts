/**
 * Builds a wall from the command line, without the web page.
 *
 *   npm run test-run -- greenstalkgarden.com                      first 12 products, 3 s at 480p
 *   npm run test-run -- https://shop.example.com/collections/tea --limit 16 --preset float
 *   npm run test-run -- greenstalkgarden.com --dry-run                frames only, free, no key needed
 *   npm run test-run -- greenstalkgarden.com --prompt "Slow push in on the {title}" --duration 5 --resolution 720p
 *   npm run test-run -- greenstalkgarden.com --exclude some-handle,other-handle   leave products out
 *   npm run test-run -- greenstalkgarden.com --handles one-handle,another-handle   exactly these products
 *
 * Writes media/<store>/<id>/: one .jpg first frame and one .mp4 per product, manifest.json with
 * cost and wall time per product, and wall.gif (a grid of the loops) when ffmpeg is installed.
 * Spend guards: asks before passing $5, refuses to pass $20, runs 3 clips at a time.
 */

import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createBudget, DURATIONS, estimateCostUsd, RESOLUTIONS, type Duration, type Resolution } from "../src/mischief.ts";
import type { Fill } from "../src/app/canvas.ts";
import { DEFAULT_PROMPT, PRESETS } from "../src/app/prompts.ts";
import { fetchProducts } from "../src/app/shopify.ts";
import { CONFIRM_ABOVE_USD, HARD_STOP_USD, priceWall, runWall } from "../src/app/wall.ts";
import { makeWallGif } from "./wall-gif.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    limit: { type: "string", default: "12" },
    prompt: { type: "string" },
    preset: { type: "string" },
    duration: { type: "string", default: "3" },
    resolution: { type: "string", default: "480p" },
    fill: { type: "string", default: "auto" },
    exclude: { type: "string", default: "" },
    handles: { type: "string", default: "" },
    "dry-run": { type: "boolean", default: false },
    yes: { type: "boolean", default: false },
  },
});

const store = positionals[0];
if (!store) {
  console.error("Usage: npm run test-run -- <shopify store or /collections/ link> [--limit 12] [--dry-run]");
  process.exit(1);
}
const dryRun = values["dry-run"];
if (!dryRun && !process.env.OPENROUTER_API_KEY) {
  console.error("OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your key, or pass --dry-run to make the frames only.");
  process.exit(1);
}

const preset = values.preset ? PRESETS.find((p) => p.id === values.preset) : undefined;
if (values.preset && !preset) {
  console.error(`Unknown preset "${values.preset}". Choose one of: ${PRESETS.map((p) => p.id).join(", ")}.`);
  process.exit(1);
}
const promptTemplate = values.prompt ?? preset?.prompt ?? DEFAULT_PROMPT;
const duration = Number(values.duration) as Duration;
const resolution = values.resolution as Resolution;
const fill = values.fill as Fill;
const limit = Number(values.limit);
if (!DURATIONS.includes(duration)) fail(`--duration must be ${DURATIONS.join(" or ")}.`);
if (!RESOLUTIONS.includes(resolution)) fail(`--resolution must be ${RESOLUTIONS.join(" or ")}.`);
if (!["auto", "color", "blur"].includes(fill)) fail("--fill must be auto, color or blur.");
if (!Number.isInteger(limit) || limit < 1) fail("--limit must be a whole number, 1 or more.");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const { origin, collection, products: all } = await fetchProducts(store, { limit: values.handles ? 1000 : Math.max(limit * 2, limit + 10) });
// --exclude handle1,handle2 leaves products out, for example ones whose photos show people.
const excluded = new Set(values.exclude.split(",").map((h) => h.trim()).filter(Boolean));
// --handles a,b,c picks exactly those products, in that order (for a curated demo wall).
const wanted = values.handles.split(",").map((h) => h.trim()).filter(Boolean);
const products = wanted.length
  ? wanted.flatMap((h) => all.filter((p) => p.handle === h && p.imageUrl)).slice(0, limit)
  : all.filter((p) => p.imageUrl && !excluded.has(p.handle)).slice(0, limit);
const missing = wanted.filter((h) => !products.some((p) => p.handle === h));
if (missing.length) console.warn(`Not found (or no photo): ${missing.join(", ")}`);
const price = priceWall(products, duration, resolution);

console.log(`${origin}${collection ? ` (collection ${collection})` : ""}: ${products.length} products with photos`);
console.log(`prompt: ${promptTemplate}`);
console.log(
  dryRun
    ? "dry run: framing only, nothing is sent to OpenRouter"
    : `${price.clips} clips of ${duration} s at ${resolution}, $${estimateCostUsd(duration, resolution)} each, about $${price.totalUsd} in all`,
);

const budget = createBudget({
  confirmAboveUsd: CONFIRM_ABOVE_USD,
  hardStopUsd: HARD_STOP_USD,
  confirm: async (planned) => {
    if (values.yes) return true;
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`This wall costs about $${planned}, over $${CONFIRM_ABOVE_USD}. Spend it? (y/N) `);
    rl.close();
    return /^y(es)?$/i.test(answer.trim());
  },
});

const seen = new Map<number, string>();
const manifest = await runWall({
  origin,
  products,
  promptTemplate,
  duration,
  resolution,
  fill,
  dryRun,
  budget,
  onUpdate: (m) => {
    for (const item of m.items) {
      if (seen.get(item.product.id) === item.status) continue;
      seen.set(item.product.id, item.status);
      if (item.status === "done") {
        console.log(`  done     ${item.product.title}: ${item.costIsEstimate ? "~" : ""}$${item.costUsd}, made in ${((item.wallTimeMs ?? 0) / 1000).toFixed(1)} s`);
      } else if (item.status === "framed") {
        console.log(`  framed   ${item.product.title} (${item.fill})`);
      } else if (item.status === "failed" || item.status === "skipped") {
        console.log(`  ${item.status.padEnd(8)} ${item.product.title}: ${item.error}`);
      }
    }
  },
});

const dir = join("media", manifest.store, manifest.id);
const gif = makeWallGif(dir, manifest);
const t = manifest.totals;
console.log(`\nsaved ${dir}${gif ? ` and ${gif}` : ""}`);
console.log(
  dryRun
    ? `${t.done} frames, nothing spent`
    : `${t.done} loops, ${t.failed} failed, $${t.costUsd} total, ${((t.wallTimeMs ?? 0) / 1000).toFixed(0)} s wall time`,
);
if (t.failed) process.exitCode = 1;
