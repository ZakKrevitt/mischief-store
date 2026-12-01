/**
 * The web app: a small local server with no framework. It serves public/, a JSON API, and
 * the clips in media/.
 *
 *   GET  /api/config                     presets, spend guards, whether a key is set
 *   GET  /api/products?store=...         read a store's products.json
 *   POST /api/walls                      start a wall (priced and guarded first)
 *   GET  /api/walls                      past walls, newest first
 *   GET  /api/walls/:store/:id           one wall's manifest (the page polls this)
 *   POST /api/walls/:store/:id/stop      stop submitting new clips
 *   GET  /media/:store/:id/:file         frames and clips
 *
 * It listens on 127.0.0.1 only: anyone who can reach it can spend from your key.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream, existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { createBudget, MischiefError, DURATIONS, RESOLUTIONS, type Duration, type Resolution } from "../mischief.ts";
import type { Fill } from "./canvas.ts";
import { PRESETS } from "./prompts.ts";
import { fetchProducts, parseStoreUrl, StoreError, type Product } from "./shopify.ts";
import {
  CONCURRENCY,
  CONFIRM_ABOVE_USD,
  HARD_STOP_USD,
  priceWall,
  runWall,
  type Budget,
  type WallManifest,
  type WallOptions,
} from "./wall.ts";

export interface ServerOptions {
  mediaDir?: string;
  publicDir?: string;
  /** One budget for the whole server session, so several walls cannot add up past the hard stop. */
  budget?: Budget;
  /** Injected in tests. */
  fetchProducts?: typeof fetchProducts;
  wallOverrides?: Partial<WallOptions>;
  hasKey?: () => boolean;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".jpg": "image/jpeg",
  ".mp4": "video/mp4",
  ".gif": "image/gif",
};

export function createApp(opts: ServerOptions = {}) {
  const mediaDir = resolve(opts.mediaDir ?? "media");
  const publicDir = resolve(opts.publicDir ?? "public");
  const readProducts = opts.fetchProducts ?? fetchProducts;
  const hasKey = opts.hasKey ?? (() => Boolean(process.env.OPENROUTER_API_KEY));
  // The confirm step lives in the page: POST /api/walls answers 409 until it is sent again with
  // confirmed: true, so by the time a wall reaches the budget it has been confirmed.
  // The budget still enforces the hard stop on every clip.
  const budget =
    opts.budget ?? createBudget({ confirmAboveUsd: CONFIRM_ABOVE_USD, hardStopUsd: HARD_STOP_USD, confirm: () => true });
  const catalogue = new Map<string, { origin: string; collection: string | null; products: Product[] }>();
  const running = new Map<string, { controller: AbortController; manifest: WallManifest | null }>();

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;

    // Any web page you visit can send requests to localhost. Refuse ones that did not come
    // from this app, so a page elsewhere cannot start a wall and spend from your key.
    const refusal = foreignRequest(req);
    if (refusal) return json(res, 403, { error: refusal });

    if (req.method === "GET" && path === "/api/config") {
      return json(res, 200, {
        presets: PRESETS,
        durations: DURATIONS,
        resolutions: RESOLUTIONS,
        confirmAboveUsd: CONFIRM_ABOVE_USD,
        hardStopUsd: HARD_STOP_USD,
        concurrency: CONCURRENCY,
        spentUsd: budget.spentUsd,
        hasKey: hasKey(),
      });
    }

    if (req.method === "GET" && path === "/api/products") {
      const store = url.searchParams.get("store") ?? "";
      const limit = clampInt(url.searchParams.get("limit"), 1, 250, 60);
      const result = await readProducts(store, { limit });
      catalogue.set(catalogueKey(store), result);
      return json(res, 200, result);
    }

    if (req.method === "POST" && path === "/api/walls") {
      const body = await readJson(req);
      const store = String(body.store ?? "");
      const ids = new Set((Array.isArray(body.productIds) ? body.productIds : []).map(Number));
      const duration = Number(body.duration ?? 3) as Duration;
      const resolution = String(body.resolution ?? "480p") as Resolution;
      const fill = (["auto", "color", "blur"].includes(body.fill) ? body.fill : "auto") as Fill;
      const prompt = String(body.prompt ?? "").trim();
      const dryRun = body.dryRun === true;
      if (!DURATIONS.includes(duration)) return json(res, 400, { error: `Duration must be ${DURATIONS.join(" or ")} seconds.` });
      if (!RESOLUTIONS.includes(resolution)) return json(res, 400, { error: `Resolution must be ${RESOLUTIONS.join(" or ")}.` });
      if (!prompt) return json(res, 400, { error: "Write a motion prompt. mischief needs one for every clip." });
      if (!dryRun && !hasKey()) {
        return json(res, 400, { error: "OPENROUTER_API_KEY is not set. Copy .env.example to .env, add your key, and restart." });
      }

      const key = catalogueKey(store);
      const cat = catalogue.get(key) ?? (await readProducts(store, { limit: 250 }));
      catalogue.set(key, cat);
      const products = cat.products.filter((p) => ids.has(p.id));
      if (products.length === 0) return json(res, 400, { error: "Pick at least one product." });

      const price = priceWall(products, duration, resolution);
      if (!dryRun) {
        // Walls still running have approved spend that is not reserved yet; count it too.
        const after = budget.spentUsd + budget.committedUsd + price.totalUsd;
        if (after > HARD_STOP_USD) {
          return json(res, 400, {
            error: `This wall would bring this session to $${after.toFixed(2)}, past the $${HARD_STOP_USD} hard stop. Pick fewer products, or use 480p or 3 s clips.`,
            ...price,
          });
        }
        if (after > CONFIRM_ABOVE_USD && body.confirmed !== true) {
          return json(res, 409, { ...price, needsConfirm: true, sessionTotalUsd: round(after) });
        }
      }

      const controller = new AbortController();
      let resolveStarted!: (m: WallManifest) => void;
      let rejectStarted!: (e: unknown) => void;
      const started = new Promise<WallManifest>((ok, fail) => ((resolveStarted = ok), (rejectStarted = fail)));
      const entry: { controller: AbortController; manifest: WallManifest | null } = { controller, manifest: null };

      const run = runWall({
        origin: cat.origin,
        products,
        promptTemplate: prompt,
        duration,
        resolution,
        fill,
        dryRun,
        mediaDir,
        budget,
        signal: controller.signal,
        ...opts.wallOverrides,
        onUpdate: (m) => {
          if (!entry.manifest) {
            running.set(`${m.store}/${m.id}`, entry);
            resolveStarted(m);
          }
          entry.manifest = m;
        },
      });
      run
        .catch((err) => rejectStarted(err))
        .finally(() => {
          if (entry.manifest) running.delete(`${entry.manifest.store}/${entry.manifest.id}`);
        });
      const first = await started;
      return json(res, 202, { store: first.store, id: first.id, ...price });
    }

    if (req.method === "GET" && path === "/api/walls") {
      return json(res, 200, { walls: await listWalls(mediaDir, running) });
    }

    const wallMatch = path.match(/^\/api\/walls\/([a-z0-9.-]+)\/([0-9-]+)(\/stop)?$/i);
    if (wallMatch) {
      const [, store, id, stop] = wallMatch;
      const live = running.get(`${store}/${id}`);
      if (req.method === "POST" && stop) {
        if (!live) return json(res, 404, { error: "That wall is not running." });
        live.controller.abort(new Error("Stopped"));
        return json(res, 200, { stopping: true });
      }
      if (req.method === "GET" && !stop) {
        if (live?.manifest) return json(res, 200, { ...live.manifest, running: true });
        const file = safeJoin(mediaDir, store!, id!, "manifest.json");
        if (!file || !existsSync(file)) return json(res, 404, { error: "No such wall." });
        return json(res, 200, { ...JSON.parse(await readFile(file, "utf8")), running: false });
      }
    }

    if (req.method === "GET" && path.startsWith("/media/")) {
      const file = safeJoin(mediaDir, ...path.slice("/media/".length).split("/").map(decodeURIComponent));
      return sendFile(req, res, file);
    }

    if (req.method === "GET") {
      const file = safeJoin(publicDir, path === "/" ? "index.html" : path.slice(1));
      return sendFile(req, res, file);
    }

    return json(res, 405, { error: "Method not allowed." });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = err instanceof StoreError ? 502 : err instanceof SyntaxError || err instanceof MischiefError ? 400 : 500;
      if (status === 500) console.error(err);
      if (!res.headersSent) json(res, status, { error: (err as Error).message });
      else res.end();
    });
  });
  return { server, budget };
}

/** Same store pasted two ways ("allbirds.com", "https://www.allbirds.com/") is one catalogue. */
function catalogueKey(store: string): string {
  try {
    const { origin, collection } = parseStoreUrl(store);
    return `${origin}|${collection ?? ""}`;
  } catch {
    return store;
  }
}

async function listWalls(mediaDir: string, running: Map<string, { manifest: WallManifest | null }>) {
  const walls: object[] = [];
  if (!existsSync(mediaDir)) return walls;
  for (const store of await readdir(mediaDir, { withFileTypes: true })) {
    if (!store.isDirectory()) continue;
    for (const id of await readdir(join(mediaDir, store.name), { withFileTypes: true })) {
      const file = join(mediaDir, store.name, id.name, "manifest.json");
      if (!id.isDirectory() || !existsSync(file)) continue;
      try {
        const m = JSON.parse(await readFile(file, "utf8")) as WallManifest;
        walls.push({
          store: m.store,
          id: m.id,
          origin: m.origin,
          createdAt: m.createdAt,
          dryRun: m.dryRun,
          clips: m.items.length,
          totals: m.totals,
          poster: m.items.find((i) => i.frame)?.frame ?? null,
          running: running.has(`${m.store}/${m.id}`),
        });
      } catch {
        // A manifest mid-write or hand-edited; skip it.
      }
    }
  }
  return walls.sort((a: any, b: any) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

function safeJoin(root: string, ...parts: string[]): string | null {
  const full = normalize(join(root, ...parts));
  return full === root || full.startsWith(root + sep) ? full : null;
}

async function sendFile(req: IncomingMessage, res: ServerResponse, file: string | null) {
  if (!file || !existsSync(file) || !(await stat(file)).isFile()) return json(res, 404, { error: "Not found." });
  const size = (await stat(file)).size;
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  // Safari will not play an mp4 without range requests.
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, {
      "Content-Type": type,
      "Content-Length": end - start + 1,
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Accept-Ranges": "bytes",
    });
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes", "Cache-Control": "no-cache" });
  createReadStream(file).pipe(res);
}

/**
 * Returns why a request is refused, or null when it came from this app.
 * - Host must be localhost or 127.0.0.1 on this port (blocks DNS rebinding).
 * - Origin, when the browser sends one, must be that same host (blocks other sites).
 * - POSTs must be application/json, which a cross-site page cannot send without a preflight
 *   that this server never approves.
 */
function foreignRequest(req: IncomingMessage): string | null {
  const port = req.socket.localPort;
  const allowed = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
  if (!allowed.has(String(req.headers.host ?? "").toLowerCase())) return "Open the app at http://localhost:" + port + ".";
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let host = "";
    try {
      const o = new URL(origin);
      if (o.protocol === "http:") host = o.host.toLowerCase();
    } catch {}
    if (!allowed.has(host)) return "Requests from other sites are refused.";
  }
  if (req.method === "POST" && !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
    return "Send JSON (Content-Type: application/json).";
  }
  return null;
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<any> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new SyntaxError("Request body too large.");
  }
  return raw ? JSON.parse(raw) : {};
}

function clampInt(value: string | null, min: number, max: number, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function round(usd: number): number {
  return Math.round(usd * 10_000) / 10_000;
}
