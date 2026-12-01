/**
 * Motion prompts for product loops. One prompt runs on every product. It can name the
 * product with {title}, {type} or {vendor}, filled per product. The presets say "the product"
 * instead: store titles are often long and noisy ("Melon Seeds, Oliver's Pearl Cluster"),
 * and the model sees the product in the frame anyway.
 *
 * mischief needs a prompt on every request (the API rejects an empty one). Describe the
 * camera move and what moves. Keep the product whole and steady: on a padded 16:9 frame,
 * big camera moves reveal the padding.
 */

import type { Product } from "./shopify.ts";

export interface MotionPreset {
  id: string;
  label: string;
  prompt: string;
}

// The first preset is the default. It says nothing about the background, so it suits both
// studio shots (colour fill) and lifestyle photos (blur fill).
export const PRESETS: MotionPreset[] = [
  {
    id: "push-in",
    label: "Slow push in",
    prompt: "Slow cinematic push in toward the product, soft light shifting across its surface, the product stays centred and whole",
  },
  {
    id: "breeze",
    label: "Breeze",
    prompt: "A gentle breeze moves the leaves and flowers, dappled sunlight drifts slowly across the scene, slow push in, steady camera",
  },
  {
    id: "turntable",
    label: "Turntable",
    prompt: "The product turns slowly in place, soft light sliding across it, steady locked-off camera, the background stays still",
  },
  {
    id: "float",
    label: "Float",
    prompt: "The product lifts a few centimetres and floats gently, drifting and settling, its soft shadow breathing below it, steady camera",
  },
  {
    id: "light-sweep",
    label: "Light sweep",
    prompt: "A bright sweep of light glides across the product from left to right, a subtle sheen on its surface, camera perfectly still",
  },
];

export const DEFAULT_PROMPT = PRESETS[0]!.prompt;

/** Fills {title}, {type} and {vendor}. Unknown placeholders are left as written. */
export function fillPrompt(template: string, product: Pick<Product, "title" | "productType" | "vendor">): string {
  const values: Record<string, string> = {
    title: cleanTitle(product.title) || "product",
    type: product.productType || "product",
    vendor: product.vendor,
  };
  return template
    .replace(/\{(title|type|vendor)\}/g, (_, key: string) => values[key] ?? "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Store titles carry colour and size noise ("Women's Tree Glider - Warm White/Multi (Natural White Sole)").
 * The part before the first " - " or " | " names the thing; that is what the motion model needs.
 */
export function cleanTitle(title: string): string {
  return title.split(/\s[-|–]\s/)[0]!.replace(/\s*\([^)]*\)\s*/g, " ").replace(/\s{2,}/g, " ").trim();
}
