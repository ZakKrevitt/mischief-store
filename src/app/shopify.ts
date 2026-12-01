/**
 * Reads a Shopify store's public catalogue from /products.json.
 *
 * Most Shopify stores serve /products.json without auth. It pages with ?limit (max 250)
 * and ?page. Some stores turn it off or sit behind a bot wall; those fail with a clear error.
 */

export interface Product {
  id: number;
  handle: string;
  title: string;
  productType: string;
  vendor: string;
  /** The first product image, or null when the product has none. */
  imageUrl: string | null;
  imageWidth: number | null;
  imageHeight: number | null;
  /** Lowest variant price as the store reports it (a string, in the store's currency). */
  price: string | null;
  /** The product page on the store. */
  url: string;
}

export class StoreError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "StoreError";
  }
}

/**
 * Accepts what people paste: "allbirds.com", "https://www.allbirds.com/collections/mens",
 * "shop.example.com/products/x". Returns the https origin.
 */
export function normalizeStoreUrl(input: string): string {
  return parseStoreUrl(input).origin;
}

/**
 * Like normalizeStoreUrl, and also keeps a collection: a pasted
 * ".../collections/beetroot-seeds" reads only that collection's products.
 */
export function parseStoreUrl(input: string): { origin: string; collection: string | null } {
  const trimmed = input.trim();
  if (!trimmed) throw new StoreError("Paste a store address, for example greenstalkgarden.com.");
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    throw new StoreError(`"${trimmed}" is not a web address.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new StoreError("Use an http or https store address.");
  }
  if (!url.hostname.includes(".")) throw new StoreError(`"${trimmed}" is not a web address.`);
  const collection = url.pathname.match(/\/collections\/([^/?#]+)/)?.[1] ?? null;
  // Shopify always serves https; upgrading avoids a redirect and a plain-text request.
  return { origin: `https://${url.host}`, collection: collection && collection !== "all" ? decodeURIComponent(collection) : null };
}

/** A short, file-safe name for a store, used for media/<slug>/. */
export function storeSlug(origin: string): string {
  return new URL(origin).hostname.replace(/^www\./, "").replace(/[^a-z0-9.-]/gi, "-").toLowerCase();
}

export async function fetchProducts(
  storeInput: string,
  opts: { limit?: number; fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ origin: string; collection: string | null; products: Product[] }> {
  const { origin, collection } = parseStoreUrl(storeInput);
  const feed = collection ? `/collections/${encodeURIComponent(collection)}/products.json` : "/products.json";
  const limit = Math.max(1, Math.min(opts.limit ?? 250, 1000));
  const doFetch = opts.fetch ?? fetch;
  const products: Product[] = [];
  const perPage = Math.min(250, limit);

  for (let page = 1; products.length < limit; page++) {
    const url = `${origin}${feed}?limit=${perPage}&page=${page}`;
    let res: Response;
    try {
      res = await doFetch(url, { headers: { Accept: "application/json" }, signal: opts.signal });
    } catch (err) {
      throw new StoreError(`Could not reach ${origin}: ${(err as Error).message}`);
    }
    if (res.status === 404) {
      throw new StoreError(`${origin} has no /products.json. It is not a Shopify store, or the store turned the feed off.`, 404);
    }
    if (res.status === 401 || res.status === 403 || res.status === 430) {
      throw new StoreError(`${origin} refused the request (${res.status}). The store may be password protected or blocking scripts.`, res.status);
    }
    if (res.status === 429) {
      throw new StoreError(`${origin} is rate limiting requests (429). Wait a minute and try again.`, 429);
    }
    if (!res.ok) throw new StoreError(`${origin} answered ${res.status} for /products.json.`, res.status);

    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new StoreError(`${origin}/products.json did not return JSON. It is probably not a Shopify store.`);
    }
    const raw = (data as { products?: unknown }).products;
    if (!Array.isArray(raw)) {
      throw new StoreError(`${origin}/products.json has no products list. It is probably not a Shopify store.`);
    }
    for (const item of raw) {
      const product = toProduct(item, origin);
      if (product) products.push(product);
      if (products.length >= limit) break;
    }
    if (raw.length < perPage) break;
  }

  if (products.length === 0) {
    throw new StoreError(collection ? `The collection "${collection}" on ${origin} is empty or does not exist.` : `${origin} lists no products.`);
  }
  return { origin, collection, products };
}

function toProduct(item: any, origin: string): Product | null {
  if (!item || typeof item.id !== "number" || typeof item.handle !== "string") return null;
  const image = Array.isArray(item.images) ? item.images.find((i: any) => typeof i?.src === "string") : undefined;
  const prices: number[] = (Array.isArray(item.variants) ? item.variants : [])
    .map((v: any) => Number(v?.price))
    .filter((n: number) => Number.isFinite(n));
  const lowest = prices.length ? Math.min(...prices) : null;
  return {
    id: item.id,
    handle: item.handle,
    title: String(item.title ?? item.handle).trim(),
    productType: String(item.product_type ?? "").trim(),
    vendor: String(item.vendor ?? "").trim(),
    imageUrl: image ? httpsUrl(image.src) : null,
    imageWidth: typeof image?.width === "number" ? image.width : null,
    imageHeight: typeof image?.height === "number" ? image.height : null,
    price: lowest === null ? null : lowest.toFixed(2),
    url: `${origin}/products/${item.handle}`,
  };
}

function httpsUrl(src: string): string {
  return src.startsWith("//") ? `https:${src}` : src.replace(/^http:/, "https:");
}

/**
 * Asks Shopify's CDN for a smaller copy: product photos are often 3000 px or more,
 * and mischief only needs 1280x720. Other hosts are left alone.
 */
export function sizedImageUrl(src: string, width = 1600): string {
  const url = new URL(src);
  if (url.hostname === "cdn.shopify.com" || url.pathname.includes("/cdn/shop/")) {
    url.searchParams.set("width", String(width));
  }
  return url.toString();
}

/** Downloads a product image. https only, and capped at 25 MB. */
export async function fetchImage(src: string, opts: { fetch?: typeof fetch; signal?: AbortSignal } = {}): Promise<Uint8Array> {
  const url = new URL(src);
  if (url.protocol !== "https:") throw new StoreError(`Refusing a non-https image: ${src}`);
  const res = await (opts.fetch ?? fetch)(sizedImageUrl(src), { signal: opts.signal });
  if (!res.ok) throw new StoreError(`Image download failed (${res.status}): ${src}`, res.status);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > 25 * 1024 * 1024) throw new StoreError(`Image is over 25 MB: ${src}`);
  return bytes;
}
