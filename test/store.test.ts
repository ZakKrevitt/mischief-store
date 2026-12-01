// Offline tests for the store kit. Shopify and OpenRouter are faked, so nothing is fetched or billed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { request as httpRequest } from "node:http";
import sharp from "sharp";
import { createBudget, MischiefError, type MischiefRequest, type MischiefResult } from "../src/mischief.ts";
import { borderStats, toWideFrame } from "../src/app/canvas.ts";
import { cleanTitle, fillPrompt, PRESETS } from "../src/app/prompts.ts";
import { fetchProducts, parseStoreUrl, sizedImageUrl, StoreError, type Product } from "../src/app/shopify.ts";
import { priceWall, runWall, type WallManifest } from "../src/app/wall.ts";
import { createApp } from "../src/app/server.ts";

// Fixtures

function shopifyProduct(id: number, opts: { image?: boolean; prices?: string[] } = {}) {
  return {
    id,
    handle: `product-${id}`,
    title: `Product ${id} - Sage Green (Large)`,
    product_type: "Planter",
    vendor: "Test Co",
    variants: (opts.prices ?? ["24.00", "19.50"]).map((price) => ({ price })),
    images: opts.image === false ? [] : [{ src: `//cdn.shopify.com/s/files/p${id}.jpg?v=1`, width: 1000, height: 1000 }],
  };
}

function fakeShop(total: number, opts: { status?: number; body?: string; noImage?: number[] } = {}) {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    if (opts.status) return new Response(opts.body ?? "", { status: opts.status });
    if (opts.body !== undefined) return new Response(opts.body, { status: 200 });
    const limit = Number(url.searchParams.get("limit"));
    const page = Number(url.searchParams.get("page"));
    const ids = Array.from({ length: total }, (_, i) => i + 1).slice((page - 1) * limit, page * limit);
    return Response.json({ products: ids.map((id) => shopifyProduct(id, { image: !opts.noImage?.includes(id) })) });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function product(id: number, image = true): Product {
  return {
    id,
    handle: `product-${id}`,
    title: `Product ${id}`,
    productType: "Planter",
    vendor: "Test Co",
    imageUrl: image ? `https://cdn.shopify.com/p${id}.jpg` : null,
    imageWidth: 1000,
    imageHeight: 1000,
    price: "19.50",
    url: `https://shop.test/products/product-${id}`,
  };
}

/** A square studio shot: a dark block on white. */
async function studioPhoto(size = 600): Promise<Uint8Array> {
  const block = await sharp({ create: { width: size / 2, height: size / 2, channels: 3, background: "#2a5d3b" } }).png().toBuffer();
  return new Uint8Array(
    await sharp({ create: { width: size, height: size, channels: 3, background: "#ffffff" } })
      .composite([{ input: block, left: size / 4, top: size / 4 }])
      .jpeg()
      .toBuffer(),
  );
}

/** A busy photo: colour and shapes to the edges, like a lifestyle shot. */
async function busyPhoto(width = 600, height = 800): Promise<Uint8Array> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3d7a4a"/><stop offset="1" stop-color="#e3a35b"/></linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#g)"/>
    <circle cx="0" cy="${height / 3}" r="${width / 4}" fill="#6b3d8f"/><rect x="${width * 0.7}" y="${height * 0.8}" width="${width}" height="${height}" fill="#1d3557"/>
  </svg>`;
  return new Uint8Array(await sharp(Buffer.from(svg)).jpeg().toBuffer());
}

type FailKind = "failed" | "timeout" | "download";

function fakeGenerate(opts: { failFor?: number[]; failKind?: FailKind; cost?: number | null; delayMs?: number } = {}) {
  const requests: MischiefRequest[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const generate = async (req: MischiefRequest, clientOpts: { onUpdate?: (job: any) => void } = {}): Promise<MischiefResult> => {
    requests.push(req);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const n = requests.length;
    clientOpts.onUpdate?.({ id: `gen-${n}`, status: "pending", polling_url: "" });
    await new Promise((r) => setTimeout(r, opts.delayMs ?? 5));
    inFlight--;
    if (opts.failFor?.includes(n)) {
      const kind = opts.failKind ?? "failed";
      if (kind === "failed") {
        throw new MischiefError(`Job gen-${n} failed: provider error`, undefined, undefined, { id: `gen-${n}`, polling_url: "", status: "failed" } as any, "job");
      }
      if (kind === "timeout") {
        throw new MischiefError(`Timed out waiting for job gen-${n}.`, undefined, undefined, { id: `gen-${n}`, polling_url: "", status: "in_progress" } as any, "poll");
      }
      // Completed and billed, then the download broke.
      const done = { id: `gen-${n}`, status: "completed", polling_url: "", usage: { cost: 0.016 } };
      clientOpts.onUpdate?.(done);
      throw new MischiefError("OpenRouter 502 on GET /content", 502, undefined, done as any, "download");
    }
    return {
      job: { id: `gen-${n}`, polling_url: "", status: "completed" },
      video: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
      costUsd: opts.cost === undefined ? 0.015 : opts.cost,
      estimatedCostUsd: 0.015,
      wallTimeMs: 20_000,
      request: { prompt: req.prompt, duration: req.duration ?? 3, resolution: req.resolution ?? "480p" },
    };
  };
  return { generate, requests, maxInFlight: () => maxInFlight };
}

async function tempMedia() {
  return mkdtemp(join(tmpdir(), "mischief-store-"));
}

// Shopify

test("parseStoreUrl accepts what people paste", () => {
  assert.deepEqual(parseStoreUrl("allbirds.com"), { origin: "https://allbirds.com", collection: null });
  assert.deepEqual(parseStoreUrl("  http://www.Shop.test/products/x?y=1 "), { origin: "https://www.shop.test", collection: null });
  assert.deepEqual(parseStoreUrl("https://shop.test/collections/beetroot-seeds?page=2"), { origin: "https://shop.test", collection: "beetroot-seeds" });
  assert.deepEqual(parseStoreUrl("shop.test/collections/all"), { origin: "https://shop.test", collection: null });
  assert.throws(() => parseStoreUrl(""), StoreError);
  assert.throws(() => parseStoreUrl("not a store"), StoreError);
  assert.throws(() => parseStoreUrl("ftp://shop.test"), StoreError);
});

test("fetchProducts pages through products.json and maps each product", async () => {
  const { fetchImpl, calls } = fakeShop(300, { noImage: [2] });
  const { origin, products } = await fetchProducts("shop.test", { limit: 260, fetch: fetchImpl });
  assert.equal(origin, "https://shop.test");
  assert.equal(products.length, 260);
  assert.deepEqual(calls, ["/products.json?limit=250&page=1", "/products.json?limit=250&page=2"]);
  const first = products[0]!;
  assert.equal(first.imageUrl, "https://cdn.shopify.com/s/files/p1.jpg?v=1");
  assert.equal(first.price, "19.50");
  assert.equal(first.url, "https://shop.test/products/product-1");
  assert.equal(products[1]!.imageUrl, null);
});

test("fetchProducts reads a collection feed when given a collection link", async () => {
  const { fetchImpl, calls } = fakeShop(3);
  const result = await fetchProducts("https://shop.test/collections/tea", { fetch: fetchImpl });
  assert.equal(result.collection, "tea");
  assert.equal(calls[0], "/collections/tea/products.json?limit=250&page=1");
});

test("fetchProducts explains stores that are not Shopify or that block scripts", async () => {
  await assert.rejects(fetchProducts("shop.test", { fetch: fakeShop(0, { status: 404 }).fetchImpl }), /not a Shopify store/);
  await assert.rejects(fetchProducts("shop.test", { fetch: fakeShop(0, { status: 403 }).fetchImpl }), /refused/);
  await assert.rejects(fetchProducts("shop.test", { fetch: fakeShop(0, { body: "<html>" }).fetchImpl }), /did not return JSON/);
  await assert.rejects(fetchProducts("shop.test", { fetch: fakeShop(0, { body: "{}" }).fetchImpl }), /no products list/);
  await assert.rejects(fetchProducts("shop.test", { fetch: fakeShop(0).fetchImpl }), /lists no products/);
});

test("sizedImageUrl asks Shopify's CDN for a smaller copy and leaves other hosts alone", () => {
  assert.equal(sizedImageUrl("https://cdn.shopify.com/a.jpg?v=1"), "https://cdn.shopify.com/a.jpg?v=1&width=1600");
  assert.equal(sizedImageUrl("https://shop.test/cdn/shop/files/a.jpg"), "https://shop.test/cdn/shop/files/a.jpg?width=1600");
  assert.equal(sizedImageUrl("https://images.example.com/a.jpg"), "https://images.example.com/a.jpg");
});

// Prompts

test("prompts fill placeholders and trim store title noise", () => {
  assert.equal(cleanTitle("Women's Tree Glider - Warm White/Multi (Natural White Sole)"), "Women's Tree Glider");
  assert.equal(cleanTitle("Individual Original Planter | Blueberry"), "Individual Original Planter");
  assert.equal(fillPrompt("Slow push in on the {title}, a {type}", { title: "Wool Runner - Navy", productType: "Shoes", vendor: "" }), "Slow push in on the Wool Runner, a Shoes");
  assert.equal(fillPrompt("Orbit the {title}", { title: "", productType: "", vendor: "" }), "Orbit the product");
  for (const p of PRESETS) assert.ok(p.prompt.length > 20 && !p.prompt.includes("\u2014"));
});

// 16:9 framing

test("a square studio photo goes on a seamless backdrop of its own colour", async () => {
  const frame = await toWideFrame(await studioPhoto(), { resolution: "480p" });
  assert.equal(frame.fill, "color");
  assert.equal(frame.color, "#ffffff");
  const meta = await sharp(frame.jpeg).metadata();
  assert.deepEqual([meta.width, meta.height, meta.format], [832, 480, "jpeg"]);
  // The far corners are the backdrop, and the product is still in the middle, uncropped.
  const { data, info } = await sharp(frame.jpeg).raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
  assert.ok(at(5, 5).every((v) => v > 245));
  const centre = at(416, 240);
  assert.ok(centre[1]! < 120 && centre[0]! < 80, `centre pixel ${centre} should be the green block`);
});

test("a busy portrait photo gets a blurred backdrop at 720p", async () => {
  const frame = await toWideFrame(await busyPhoto(), { resolution: "720p" });
  assert.equal(frame.fill, "blur");
  const meta = await sharp(frame.jpeg).metadata();
  assert.deepEqual([meta.width, meta.height], [1280, 720]);
  assert.ok(Math.abs(frame.sourceAspect - 0.75) < 0.01);
});

test("a photo that is already 16:9 fills the frame, and fill can be forced", async () => {
  const wide = new Uint8Array(await sharp({ create: { width: 1600, height: 900, channels: 3, background: "#808080" } }).jpeg().toBuffer());
  assert.equal((await toWideFrame(wide)).fill, "none");
  assert.equal((await toWideFrame(await studioPhoto(), { fill: "blur" })).fill, "blur");
  assert.equal((await toWideFrame(await busyPhoto(), { fill: "color" })).fill, "color");
});

test("transparent PNGs sit on white, the way stores show them", async () => {
  const png = new Uint8Array(await sharp({ create: { width: 400, height: 400, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer());
  const stats = await borderStats(await sharp(png).flatten({ background: "#ffffff" }).toBuffer());
  assert.equal(stats.hex, "#ffffff");
  assert.equal((await toWideFrame(png)).fill, "color");
});

// The wall

test("runWall frames, animates and prices every product, 3 at a time", async () => {
  const mediaDir = await tempMedia();
  const fake = fakeGenerate({ delayMs: 15 });
  const updates: WallManifest[] = [];
  const photo = await studioPhoto();
  const products = [1, 2, 3, 4, 5, 6, 7].map((id) => product(id, id !== 7));
  const manifest = await runWall({
    origin: "https://shop.test",
    products,
    promptTemplate: "Slow push in on the {title}",
    budget: createBudget(),
    mediaDir,
    generate: fake.generate as any,
    fetchImage: async () => photo,
    onUpdate: (m) => updates.push(m),
    now: () => new Date("2026-12-01T10:00:00Z"),
  });
  assert.equal(manifest.id, "20261201-100000");
  assert.equal(fake.requests.length, 6);
  assert.ok(fake.maxInFlight() <= 3, `max in flight ${fake.maxInFlight()}`);
  assert.ok(fake.maxInFlight() >= 2, "clips should run concurrently");
  assert.equal(manifest.totals.done, 6);
  assert.equal(manifest.totals.skipped, 1);
  assert.equal(manifest.totals.costUsd, 0.09);
  assert.equal(manifest.items[6]!.error, "No product photo.");
  const req = fake.requests.find((r) => r.prompt === "Slow push in on the Product 1")!;
  assert.ok(req, "each product gets its own filled prompt");
  assert.equal(req.duration, 3);
  assert.equal(req.resolution, "480p");
  assert.match(String(req.image), /^data:image\/jpeg;base64,/);
  const dir = join(mediaDir, "shop.test", manifest.id);
  const saved = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as WallManifest;
  assert.equal(saved.totals.done, 6);
  assert.ok(saved.finishedAt);
  assert.ok(existsSync(join(dir, manifest.items[0]!.video!)));
  assert.ok(existsSync(join(dir, manifest.items[0]!.frame!)));
  assert.ok(updates.some((m) => m.items.some((i) => i.status === "generating")));
  await rm(mediaDir, { recursive: true, maxRetries: 5 });
});

test("a failed clip is reported and the rest of the wall still finishes", async () => {
  const mediaDir = await tempMedia();
  const fake = fakeGenerate({ failFor: [2] });
  const budget = createBudget();
  const manifest = await runWall({
    origin: "https://shop.test",
    products: [1, 2, 3].map((id) => product(id)),
    promptTemplate: "Turntable",
    budget,
    mediaDir,
    concurrency: 1,
    generate: fake.generate as any,
    fetchImage: async () => studioPhoto(),
  });
  assert.equal(manifest.totals.done, 2);
  assert.equal(manifest.totals.failed, 1);
  assert.match(manifest.items[1]!.error!, /provider error/);
  // The job failed without a clip and OpenRouter reported no cost, so its hold is released.
  assert.equal(budget.spentUsd, 0.03);
  assert.equal(manifest.items[1]!.costUsd, null);
  await rm(mediaDir, { recursive: true, maxRetries: 5 });
});

test("a poll or download failure is resumed by job id, never submitted again", async () => {
  for (const kind of ["timeout", "download"] as const) {
    const mediaDir = await tempMedia();
    const fake = fakeGenerate({ failFor: [2], failKind: kind });
    const resumed: string[] = [];
    const manifest = await runWall({
      origin: "https://shop.test",
      products: [1, 2, 3].map((id) => product(id)),
      promptTemplate: "Turntable",
      budget: createBudget(),
      mediaDir,
      concurrency: 1,
      generate: fake.generate as any,
      resume: (async (job: any) => {
        resumed.push(job.id);
        return { job: { ...job, status: "completed" }, video: new Uint8Array([0, 0, 0, 24]), costUsd: 0.015, wallTimeMs: 30_000 };
      }) as any,
      fetchImage: async () => studioPhoto(),
    });
    assert.equal(manifest.totals.done, 3, kind);
    assert.deepEqual(resumed, ["gen-2"], kind);
    assert.equal(fake.requests.length, 3, kind);
    await rm(mediaDir, { recursive: true, maxRetries: 5 });
  }
});

test("when resuming fails too, the clip stays counted, and a billed clip shows its cost", async () => {
  for (const [kind, itemCost] of [["timeout", null], ["download", 0.016]] as const) {
    const mediaDir = await tempMedia();
    const fake = fakeGenerate({ failFor: [2], failKind: kind });
    const budget = createBudget();
    const manifest = await runWall({
      origin: "https://shop.test",
      products: [1, 2, 3].map((id) => product(id)),
      promptTemplate: "Turntable",
      budget,
      mediaDir,
      concurrency: 1,
      generate: fake.generate as any,
      resume: (async (job: any) => {
        throw new MischiefError("still down", 503, undefined, job, kind === "timeout" ? "poll" : "download");
      }) as any,
      fetchImage: async () => studioPhoto(),
    });
    assert.equal(manifest.totals.failed, 1, kind);
    // May have been billed: the estimate stays counted against the hard stop.
    assert.equal(budget.spentUsd, 0.045, kind);
    assert.equal(budget.committedUsd, 0, kind);
    assert.equal(manifest.items[1]!.costUsd, itemCost, kind);
    await rm(mediaDir, { recursive: true, maxRetries: 5 });
  }
});

test("a submit that fails with a 5xx may have started a job, so its estimate stays counted", async () => {
  for (const [status, spent] of [[502, 0.015], [400, 0]] as const) {
    const mediaDir = await tempMedia();
    const budget = createBudget();
    const manifest = await runWall({
      origin: "https://shop.test",
      products: [product(1)],
      promptTemplate: "Turntable",
      budget,
      mediaDir,
      generate: (async () => {
        throw new MischiefError(`OpenRouter ${status} on POST /api/v1/videos`, status, undefined, undefined, "submit");
      }) as any,
      fetchImage: async () => studioPhoto(),
    });
    assert.equal(manifest.totals.failed, 1, String(status));
    assert.equal(budget.spentUsd, spent, String(status));
    assert.equal(budget.committedUsd, 0, String(status));
    await rm(mediaDir, { recursive: true, maxRetries: 5 });
  }
});

test("three server errors in a row stop the wall, so an outage cannot keep billing", async () => {
  const mediaDir = await tempMedia();
  let submits = 0;
  const budget = createBudget();
  const manifest = await runWall({
    origin: "https://shop.test",
    products: [1, 2, 3, 4, 5, 6].map((id) => product(id)),
    promptTemplate: "Turntable",
    budget,
    mediaDir,
    concurrency: 1,
    generate: (async () => {
      submits++;
      throw new MischiefError("OpenRouter 502 on POST /api/v1/videos", 502, undefined, undefined, "submit");
    }) as any,
    fetchImage: async () => studioPhoto(),
  });
  assert.equal(submits, 3);
  assert.equal(manifest.totals.failed, 3);
  assert.equal(manifest.totals.skipped, 3);
  assert.match(manifest.items[5]!.error!, /502/);
  // Each 502 may have started a job, so all three estimates stay counted; the rest is given back.
  assert.equal(budget.spentUsd, 0.045);
  assert.equal(budget.committedUsd, 0);
  await rm(mediaDir, { recursive: true, maxRetries: 5 });
});

test("a bad key stops the rest of the wall and gives back its approved spend", async () => {
  const mediaDir = await tempMedia();
  let submits = 0;
  const budget = createBudget();
  const manifest = await runWall({
    origin: "https://shop.test",
    products: [1, 2, 3, 4].map((id) => product(id)),
    promptTemplate: "Turntable",
    budget,
    mediaDir,
    concurrency: 1,
    generate: (async () => {
      submits++;
      throw new MischiefError("OpenRouter 401 on POST /api/v1/videos: invalid key", 401, undefined, undefined, "submit");
    }) as any,
    fetchImage: async () => studioPhoto(),
  });
  assert.equal(submits, 1);
  assert.equal(manifest.totals.failed, 1);
  assert.equal(manifest.totals.skipped, 3);
  assert.match(manifest.items[3]!.error!, /401/);
  assert.equal(budget.spentUsd, 0);
  assert.equal(budget.committedUsd, 0);
  await rm(mediaDir, { recursive: true, maxRetries: 5 });
});

test("a wall over $5 needs confirmation, and nothing is submitted without it", async () => {
  const mediaDir = await tempMedia();
  const fake = fakeGenerate();
  const products = Array.from({ length: 120 }, (_, i) => product(i + 1));
  const price = priceWall(products, 5, "720p");
  assert.equal(price.totalUsd, 6);
  assert.equal(price.needsConfirm, true);
  await assert.rejects(
    runWall({ origin: "https://shop.test", products, promptTemplate: "x", duration: 5, resolution: "720p", budget: createBudget({ confirm: () => false }), mediaDir, generate: fake.generate as any, fetchImage: async () => studioPhoto() }),
    /not confirmed/,
  );
  assert.equal(fake.requests.length, 0);
  await rm(mediaDir, { recursive: true, maxRetries: 5 });
});

test("the $20 hard stop holds across walls in one session", async () => {
  const mediaDir = await tempMedia();
  const fake = fakeGenerate({ cost: 0.05 });
  const budget = createBudget({ confirm: () => true });
  const products = Array.from({ length: 250 }, (_, i) => product(i + 1));
  const photo = await studioPhoto(200);
  const base = { origin: "https://shop.test", promptTemplate: "x", duration: 5 as const, resolution: "720p" as const, budget, mediaDir, generate: fake.generate as any, fetchImage: async () => photo };
  // 250 clips at $0.05 is $12.50: allowed.
  await runWall({ ...base, products, concurrency: 10 });
  assert.equal(budget.spentUsd, 12.5);
  // Another 250 would make $25: refused before any submit.
  await assert.rejects(runWall({ ...base, products, now: () => new Date(Date.now() + 1000) }), /hard stop/);
  assert.equal(fake.requests.length, 250);
  await rm(mediaDir, { recursive: true, maxRetries: 5 });
});

test("a dry run frames every photo and submits nothing", async () => {
  const mediaDir = await tempMedia();
  const fake = fakeGenerate();
  const manifest = await runWall({
    origin: "https://shop.test",
    products: [product(1), product(2)],
    promptTemplate: "x",
    budget: createBudget({ hardStopUsd: 0 }),
    dryRun: true,
    mediaDir,
    generate: fake.generate as any,
    fetchImage: async () => busyPhoto(),
  });
  assert.equal(fake.requests.length, 0);
  assert.deepEqual(manifest.items.map((i) => [i.status, i.fill]), [["framed", "blur"], ["framed", "blur"]]);
  assert.equal(manifest.totals.costUsd, 0);
  await rm(mediaDir, { recursive: true, maxRetries: 5 });
});

test("two walls started in the same second get their own folders", async () => {
  const mediaDir = await tempMedia();
  const at = () => new Date("2026-12-01T10:00:00Z");
  const base = { origin: "https://shop.test", products: [product(1)], promptTemplate: "x", dryRun: true, mediaDir, now: at, fetchImage: async () => studioPhoto(200) };
  const [a, b] = await Promise.all([runWall({ ...base, budget: createBudget() }), runWall({ ...base, budget: createBudget() })]);
  assert.deepEqual([a.id, b.id].sort(), ["20261201-100000", "20261201-100000-2"]);
  await rm(mediaDir, { recursive: true, maxRetries: 5 });
});

test("a wall needs a prompt", async () => {
  await assert.rejects(
    runWall({ origin: "https://shop.test", products: [product(1)], promptTemplate: "  ", budget: createBudget(), mediaDir: await tempMedia() }),
    /prompt is required/,
  );
});

test("stopping a wall skips the clips that have not started", async () => {
  const mediaDir = await tempMedia();
  const controller = new AbortController();
  const fake = fakeGenerate({ delayMs: 20 });
  const manifest = await runWall({
    origin: "https://shop.test",
    products: [1, 2, 3, 4, 5, 6].map((id) => product(id)),
    promptTemplate: "x",
    budget: createBudget(),
    mediaDir,
    concurrency: 2,
    signal: controller.signal,
    generate: async (req, opts) => {
      controller.abort(new Error("Stopped"));
      return fake.generate(req, opts as any);
    },
    fetchImage: async () => studioPhoto(200),
  });
  // The clip that was already submitted finishes; nothing new is submitted after the stop.
  assert.ok(fake.requests.length >= 1 && fake.requests.length <= 2, `requests ${fake.requests.length}`);
  assert.equal(manifest.totals.done, fake.requests.length);
  assert.equal(manifest.totals.failed, 0);
  assert.equal(manifest.totals.skipped, 6 - fake.requests.length);
  await rm(mediaDir, { recursive: true, maxRetries: 5 });
});

// The server

async function startServer(opts: { hasKey?: boolean } = {}) {
  const mediaDir = await tempMedia();
  const fake = fakeGenerate();
  const photo = await studioPhoto(200);
  const { server, budget } = createApp({
    mediaDir,
    publicDir: join(import.meta.dirname, "..", "public"),
    hasKey: () => opts.hasKey ?? true,
    fetchProducts: (store, o) => fetchProducts(store, { ...o, fetch: fakeShop(400).fetchImpl }),
    // A wide concurrency keeps the 250-clip tests fast; the real limit of 3 is tested on runWall.
    wallOverrides: { generate: fake.generate as any, fetchImage: async () => photo, concurrency: 25 },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, body?: unknown) => {
    const res = await fetch(base + path, body === undefined ? undefined : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text(), headers: res.headers };
  };
  const close = async () => {
    server.close();
    await rm(mediaDir, { recursive: true, maxRetries: 5 });
  };
  return { call, close, fake, budget, base };
}

/** A raw request, so a test can set Host and Origin the way a hostile page or DNS rebinding would. */
function rawRequest(base: string, opts: { method?: string; path: string; headers?: Record<string, string>; body?: string }) {
  const { hostname, port } = new URL(base);
  return new Promise<{ status: number; body: string }>((ok, fail) => {
    const req = httpRequest({ hostname, port, method: opts.method ?? "GET", path: opts.path, headers: opts.headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => ok({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", fail);
    req.end(opts.body);
  });
}

async function waitForWall(call: (p: string) => Promise<any>, store: string, id: string) {
  let body: any;
  for (let i = 0; i < 500; i++) {
    ({ body } = await call(`/api/walls/${store}/${id}`));
    if (!body.running && body.finishedAt) return body;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`wall did not finish: ${JSON.stringify(body?.totals)} running=${body?.running}`);
}

test("server: load a store, run a wall, serve its clips", async () => {
  const { call, close, fake } = await startServer();
  try {
    const config = await call("/api/config");
    assert.equal(config.body.hasKey, true);
    assert.equal(config.body.confirmAboveUsd, 5);
    assert.equal(config.body.hardStopUsd, 20);
    assert.equal(config.body.concurrency, 3);

    const products = await call("/api/products?store=shop.test&limit=20");
    assert.equal(products.status, 200);
    assert.equal(products.body.products.length, 20);

    const started = await call("/api/walls", { store: "shop.test", productIds: [1, 2, 3], prompt: "Turntable", duration: 3, resolution: "480p" });
    assert.equal(started.status, 202);
    assert.equal(started.body.clips, 3);
    const wall = await waitForWall(call, started.body.store, started.body.id);
    assert.equal(wall.totals.done, 3);
    assert.equal(fake.requests.length, 3);

    const listed = await call("/api/walls");
    assert.equal(listed.body.walls.length, 1);
    assert.equal(listed.body.walls[0].totals.costUsd, 0.045);

    const clip = wall.items[0].video;
    const full = await call(`/media/${wall.store}/${wall.id}/${clip}`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("content-type"), "video/mp4");

    const spent = await call("/api/config");
    assert.equal(spent.body.spentUsd, 0.045);
  } finally {
    await close();
  }
});

test("server: asks for confirmation above $5 and refuses past $20", async () => {
  const { call, close, fake, budget } = await startServer();
  try {
    await call("/api/products?store=shop.test&limit=250");
    const ids = Array.from({ length: 120 }, (_, i) => i + 1);
    const ask = await call("/api/walls", { store: "shop.test", productIds: ids, prompt: "x", duration: 5, resolution: "720p" });
    assert.equal(ask.status, 409);
    assert.equal(ask.body.needsConfirm, true);
    assert.equal(ask.body.totalUsd, 6);
    assert.equal(fake.requests.length, 0);

    // Earlier walls this session already spent $15: another $6 would pass $20.
    const earlier = await budget.approve(15);
    budget.reserve(15, earlier).settle(15);
    earlier.close();
    const again = await call("/api/walls", { store: "shop.test", productIds: ids, prompt: "x", duration: 5, resolution: "720p", confirmed: true });
    assert.equal(again.status, 400);
    assert.match(again.body.error, /hard stop/);
  } finally {
    await close();
  }
});

test("server: validates input and never spends without a key", async () => {
  const { call, close, fake } = await startServer({ hasKey: false });
  try {
    await call("/api/products?store=shop.test");
    const noKey = await call("/api/walls", { store: "shop.test", productIds: [1], prompt: "x" });
    assert.equal(noKey.status, 400);
    assert.match(noKey.body.error, /OPENROUTER_API_KEY/);
    assert.equal((await call("/api/walls", { store: "shop.test", productIds: [1], prompt: "" , dryRun: true })).status, 400);
    assert.equal((await call("/api/walls", { store: "shop.test", productIds: [1], prompt: "x", duration: 4, dryRun: true })).status, 400);
    assert.equal((await call("/api/walls", { store: "shop.test", productIds: [], prompt: "x", dryRun: true })).status, 400);
    // A dry run works without a key.
    const preview = await call("/api/walls", { store: "shop.test", productIds: [1, 2], prompt: "x", dryRun: true });
    assert.equal(preview.status, 202);
    await waitForWall(call, preview.body.store, preview.body.id);
    assert.equal(fake.requests.length, 0);
  } finally {
    await close();
  }
});

test("server: serves the page, ranges for Safari, and nothing outside its folders", async () => {
  const { call, close, base } = await startServer();
  try {
    const page = await call("/");
    assert.equal(page.status, 200);
    assert.match(String(page.body), /<title>mischief-store<\/title>/);
    await call("/api/products?store=shop.test");
    const started = await call("/api/walls", { store: "shop.test", productIds: [1], prompt: "x" });
    const wall = await waitForWall(call, started.body.store, started.body.id);
    const ranged = await fetch(`${base}/media/${wall.store}/${wall.id}/${wall.items[0].video}`, { headers: { Range: "bytes=0-3" } });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get("content-range"), "bytes 0-3/8");
    assert.equal((await ranged.arrayBuffer()).byteLength, 4);
    assert.equal((await fetch(`${base}/media/..%2F..%2Fpackage.json`)).status, 404);
    assert.equal((await fetch(`${base}/..%2Fpackage.json`)).status, 404);
    assert.equal((await call("/api/walls/shop.test/20260101-000000")).status, 404);
  } finally {
    await close();
  }
});

test("server: refuses requests from other sites, so a web page cannot spend the key", async () => {
  const { call, close, fake, base } = await startServer();
  try {
    const { body: cat } = await call("/api/products?store=shop.example.com&limit=2");
    const port = new URL(base).port;
    const wall = JSON.stringify({ store: "shop.example.com", productIds: cat.products.map((p: Product) => p.id), prompt: "x", confirmed: true });

    // The attack: a page elsewhere posts text/plain (no preflight) with its own Origin.
    const crossSite = await rawRequest(base, { method: "POST", path: "/api/walls", headers: { Host: `localhost:${port}`, Origin: "https://evil.example", "Content-Type": "text/plain" }, body: wall });
    assert.equal(crossSite.status, 403);
    // Same-origin text/plain is refused too: only JSON starts a wall.
    const plain = await rawRequest(base, { method: "POST", path: "/api/walls", headers: { Host: `localhost:${port}`, "Content-Type": "text/plain" }, body: wall });
    assert.equal(plain.status, 403);
    // JSON with a foreign Origin.
    const foreignJson = await rawRequest(base, { method: "POST", path: "/api/walls", headers: { Host: `127.0.0.1:${port}`, Origin: "http://evil.example:" + port, "Content-Type": "application/json" }, body: wall });
    assert.equal(foreignJson.status, 403);
    // DNS rebinding: the page's own name resolves to 127.0.0.1, so Host is foreign.
    const rebound = await rawRequest(base, { path: "/api/config", headers: { Host: `evil.example:${port}` } });
    assert.equal(rebound.status, 403);
    assert.equal(fake.requests.length, 0);

    // The app itself still works, with or without an Origin header.
    const ok = await rawRequest(base, { method: "POST", path: "/api/walls", headers: { Host: `localhost:${port}`, Origin: `http://localhost:${port}`, "Content-Type": "application/json" }, body: JSON.stringify({ ...JSON.parse(wall), dryRun: true }) });
    assert.equal(ok.status, 202);
    const started = JSON.parse(ok.body);
    await waitForWall(call, started.store, started.id);
    assert.equal((await call("/api/config")).status, 200);
  } finally {
    await close();
  }
});
