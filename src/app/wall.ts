/**
 * Turns a list of products into a wall of loops: for each product, fetch its photo, place it
 * on a 16:9 frame, animate it with mischief, and save the clip. Used by both the web app
 * (src/app/server.ts) and the CLI (scripts/test-run.ts).
 *
 * Spend guards: the whole wall is priced before anything is submitted. budget.approve()
 * asks for confirmation above $5 and refuses past $20. Each clip reserves its estimate
 * before it is submitted, so the hard stop holds even mid-run. At most 3 clips run at once.
 * A clip whose poll or download fails is resumed by job id, never submitted again. The
 * template's batch guard stops the rest of the wall on a 401, 402 or 403 on submit, after
 * 3 server errors in a row, or after 5 submits that may have been billed.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createBudget,
  estimateCostUsd,
  generate as mischiefGenerate,
  mapWithConcurrency,
  resume as mischiefResume,
  resumableJob,
  createBatchGuard,
  type Duration,
  type MischiefRequest,
  type MischiefResult,
  type ClientOptions,
  type Resolution,
  type VideoJob,
} from "../mischief.ts";
import { toWideFrame, type Fill } from "./canvas.ts";
import { fillPrompt } from "./prompts.ts";
import { fetchImage as defaultFetchImage, storeSlug, type Product } from "./shopify.ts";

export const CONCURRENCY = 3;
export const CONFIRM_ABOVE_USD = 5;
export const HARD_STOP_USD = 20;

export type Budget = ReturnType<typeof createBudget>;

export type ItemStatus = "queued" | "framing" | "generating" | "done" | "framed" | "failed" | "skipped";

export interface WallItem {
  product: Product;
  status: ItemStatus;
  prompt: string;
  /** Paths relative to the wall folder. */
  frame?: string;
  video?: string;
  fill?: string;
  jobId?: string;
  costUsd: number | null;
  /** True when OpenRouter reported no cost and costUsd is the estimate. */
  costIsEstimate?: boolean;
  estimatedCostUsd: number;
  wallTimeMs: number | null;
  error?: string;
}

export interface WallManifest {
  id: string;
  store: string;
  origin: string;
  createdAt: string;
  finishedAt: string | null;
  dryRun: boolean;
  settings: { duration: Duration; resolution: Resolution; fill: Fill; promptTemplate: string; concurrency: number };
  items: WallItem[];
  totals: { costUsd: number; estimatedCostUsd: number; wallTimeMs: number | null; done: number; failed: number; skipped: number };
}

export interface WallOptions {
  origin: string;
  products: Product[];
  promptTemplate: string;
  duration?: Duration;
  resolution?: Resolution;
  fill?: Fill;
  /** Where walls are written. A new folder media/<store>/<id>/ is made inside it. */
  mediaDir?: string;
  budget: Budget;
  /** Frames only: fetches and frames every photo, submits nothing, costs nothing. */
  dryRun?: boolean;
  concurrency?: number;
  signal?: AbortSignal;
  onUpdate?: (manifest: WallManifest) => void;
  /** Injected in tests. */
  generate?: (req: MischiefRequest, opts: ClientOptions) => Promise<MischiefResult>;
  /** Injected in tests. Finishes a submitted job without paying again. */
  resume?: typeof mischiefResume;
  fetchImage?: (src: string) => Promise<Uint8Array>;
  clientOptions?: ClientOptions;
  now?: () => Date;
}

/** What a wall will cost before anything runs. Products without a photo are left out. */
export function priceWall(products: Product[], duration: Duration = 3, resolution: Resolution = "480p") {
  const runnable = products.filter((p) => p.imageUrl);
  const perClip = estimateCostUsd(duration, resolution);
  return {
    clips: runnable.length,
    perClipUsd: perClip,
    totalUsd: Math.round(perClip * runnable.length * 10_000) / 10_000,
    needsConfirm: perClip * runnable.length > CONFIRM_ABOVE_USD,
    overHardStop: perClip * runnable.length > HARD_STOP_USD,
  };
}

export function wallId(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

export async function runWall(opts: WallOptions): Promise<WallManifest> {
  const duration = opts.duration ?? 3;
  const resolution = opts.resolution ?? "480p";
  const fill = opts.fill ?? "auto";
  const template = opts.promptTemplate.trim();
  if (!template) throw new Error("A motion prompt is required: mischief rejects requests without one.");
  const generate = opts.generate ?? mischiefGenerate;
  const resumeJob = opts.resume ?? mischiefResume;
  const getImage = opts.fetchImage ?? ((src: string) => defaultFetchImage(src, { signal: opts.signal }));
  const now = opts.now ?? (() => new Date());
  const perClip = estimateCostUsd(duration, resolution);

  const created = now();
  const store = storeSlug(opts.origin);
  // Two walls started in the same second get -2, -3 and so on, never the same folder.
  await mkdir(join(opts.mediaDir ?? "media", store), { recursive: true });
  let id = wallId(created);
  for (let n = 2; ; n++) {
    try {
      await mkdir(join(opts.mediaDir ?? "media", store, id));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n > 99) throw err;
      id = `${wallId(created)}-${n}`;
    }
  }
  const dir = join(opts.mediaDir ?? "media", store, id);

  const manifest: WallManifest = {
    id,
    store,
    origin: opts.origin,
    createdAt: created.toISOString(),
    finishedAt: null,
    dryRun: Boolean(opts.dryRun),
    settings: { duration, resolution, fill, promptTemplate: template, concurrency: opts.concurrency ?? CONCURRENCY },
    items: opts.products.map((product) => ({
      product,
      status: product.imageUrl ? "queued" : "skipped",
      prompt: fillPrompt(template, product),
      costUsd: null,
      estimatedCostUsd: product.imageUrl ? perClip : 0,
      wallTimeMs: null,
      ...(product.imageUrl ? {} : { error: "No product photo." }),
    })),
    totals: { costUsd: 0, estimatedCostUsd: 0, wallTimeMs: null, done: 0, failed: 0, skipped: 0 },
  };

  // Writes are chained so manifest.json is never written by two clips at once.
  let writing = Promise.resolve();
  const save = () => {
    recount(manifest);
    opts.onUpdate?.(structuredClone(manifest));
    const snapshot = JSON.stringify(manifest, null, 2);
    writing = writing.then(() => writeFile(join(dir, "manifest.json"), snapshot + "\n"));
    return writing;
  };

  const runnable = manifest.items.filter((i) => i.status === "queued");
  const batch = opts.dryRun ? null : await opts.budget.approve(perClip * runnable.length);
  await save();
  // Set when the batch guard says stop: a bad key or no credits, or a provider outage that
  // would keep failing (and maybe billing) submits.
  const guard = createBatchGuard();
  let stopReason: string | null = null;
  const stopped = () => opts.signal?.aborted || stopReason !== null;

  const started = Date.now();
  try {
    await mapWithConcurrency(runnable, opts.concurrency ?? CONCURRENCY, async (item) => {
      if (stopped()) {
        item.status = "skipped";
        item.error = stopReason ?? "Stopped before it started.";
        return save();
      }
      const name = fileName(item.product);
      try {
        item.status = "framing";
        await save();
        const frame = await toWideFrame(await getImage(item.product.imageUrl!), { resolution, fill });
        item.frame = `${name}.jpg`;
        item.fill = frame.fill;
        await writeFile(join(dir, item.frame), frame.jpeg);

        if (opts.dryRun) {
          item.status = "framed";
          return save();
        }

        if (stopped()) throw new Stopped(stopReason ?? "Stopped before it started.");
        // Throws once the next clip would pass the hard stop; nothing is submitted.
        const hold = opts.budget.reserve(perClip, batch ?? undefined);
        item.status = "generating";
        const clipStarted = Date.now();
        await save();
        let result!: Pick<MischiefResult, "job" | "video" | "costUsd" | "wallTimeMs">;
        let lastJob: VideoJob | undefined;
        try {
          result = await generate(
            { image: `data:image/jpeg;base64,${Buffer.from(frame.jpeg).toString("base64")}`, prompt: item.prompt, duration, resolution },
            // No stop signal here: a submitted clip is paid for, so it is always seen through.
            { ...opts.clientOptions, onUpdate: (job) => { item.jobId = job.id; lastJob = job; } },
          );
        } catch (err) {
          let failure: unknown = err;
          // A poll or download failure: the job exists and may be billed, so finish it by id
          // instead of submitting again. resume() never pays twice.
          const job = resumableJob(err);
          if (job) {
            try {
              result = await resumeJob(job, opts.clientOptions);
              failure = null;
            } catch (again) {
              failure = again;
            }
          }
          if (failure !== null) {
            // Releases the estimate when nothing was billed (4xx on submit, job failed), and keeps it
            // when it may have been (5xx or network error on submit, poll timeout, failed download).
            hold.fail(failure);
            if (guard.failed(failure) && stopReason === null) stopReason = `Stopped after: ${(failure as Error).message}`;
            // Completed and then the download failed: it was billed, so show what it cost.
            const last = resumableJob(failure) ?? lastJob;
            if (last?.status === "completed") {
              const cost = typeof last.usage?.cost === "number" ? last.usage.cost : null;
              item.costUsd = cost ?? item.estimatedCostUsd;
              item.costIsEstimate = cost === null;
            }
            throw failure;
          }
        }
        guard.succeeded();
        hold.settle(result.costUsd);
        item.jobId = result.job.id;
        // Record the cost before writing, so a failed write still shows what the clip cost.
        item.costUsd = result.costUsd ?? item.estimatedCostUsd;
        item.costIsEstimate = result.costUsd === null;
        // From submit to clip, including any resume.
        item.wallTimeMs = Date.now() - clipStarted;
        item.video = `${name}.mp4`;
        await writeFile(join(dir, item.video), result.video);
        item.status = "done";
      } catch (err) {
        item.status = err instanceof Stopped || (opts.signal?.aborted && !item.jobId) ? "skipped" : "failed";
        item.error = (err as Error).message;
      }
      return save();
    });
  } finally {
    // Give back the approved spend the wall did not use (stopped, failed to frame, ...).
    batch?.close();
  }

  manifest.finishedAt = now().toISOString();
  manifest.totals.wallTimeMs = Date.now() - started;
  await save();
  await writing;
  return manifest;
}

/** Thrown for a clip the wall stopped before submitting, so it is listed as stopped, not failed. */
class Stopped extends Error {}

function recount(m: WallManifest) {
  const t = m.totals;
  t.done = m.items.filter((i) => i.status === "done" || i.status === "framed").length;
  t.failed = m.items.filter((i) => i.status === "failed").length;
  t.skipped = m.items.filter((i) => i.status === "skipped").length;
  t.costUsd = round(m.items.reduce((s, i) => s + (i.costUsd ?? 0), 0));
  t.estimatedCostUsd = round(m.items.reduce((s, i) => s + i.estimatedCostUsd, 0));
}

/** handle is unique per store, but keep the id too so two runs never collide on odd handles. */
function fileName(p: Product): string {
  return `${p.handle.replace(/[^a-z0-9-]/gi, "-").slice(0, 60)}-${p.id}`;
}

function round(usd: number): number {
  return Math.round(usd * 10_000) / 10_000;
}
