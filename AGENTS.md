# AGENTS.md

Notes for coding agents working in this repo or building the same thing elsewhere.

## What this repo is

A small local web app (and a CLI) that reads a Shopify store's `products.json`, puts every product photo on a 16:9 frame, animates each one with tbc/mischief-1 on OpenRouter, and shows the loops as a wall with the cost of each.

- `src/mischief.ts`: the shared client, copied unchanged from [mischief-template](https://github.com/ZakKrevitt/mischief-template). Change it there first, then copy it here.
- `src/app/`: the kit. `shopify.ts` (feed), `canvas.ts` (16:9 frame), `prompts.ts` (motion presets), `wall.ts` (one wall, with the spend guards), `server.ts` (web server and JSON API), `main.ts` (`npm run dev`).
- `public/`: the page. Plain HTML, CSS and JavaScript with no build step, so it reads top to bottom.
- `scripts/test-run.ts` (a wall from the CLI), `scripts/wall-gif.ts` (tiles a wall into one GIF), `scripts/check-keys.sh` (the pre-push key check).

## The model, in short

The full table and its sources are in mischief-template's AGENTS.md. What matters here:

- Every clip needs a start image (`first_frame`) and a prompt. A missing prompt is a free 400.
- Output is 16:9 only: 480p is 832x480, 720p is 1280x720, 16 fps, 3 or 5 seconds, no audio.
- Non-16:9 input is center-cropped by the model. That is why `canvas.ts` exists.
- 0.5 cents per second at 480p, 1 cent at 720p. `usage.cost` is on the completed job.
- 16 to 27 s per clip. Outputs can be downloaded for 24 hours; this kit saves the MP4 at once.
- The seed is not repeatable, so the kit does not send one.

## Shopify products.json

- `GET <store>/products.json?limit=250&page=N` returns `{ products: [...] }`. A page shorter than the limit is the last one. Collections work the same at `/collections/<handle>/products.json`; an unknown collection returns an empty list, not a 404.
- Each product has `id`, `handle`, `title`, `product_type`, `vendor`, `variants[].price` (a string) and `images[]` with `src`, `width`, `height`. Image `src` can be protocol-relative (`//cdn.shopify.com/...`).
- Shopify's CDN resizes on request: `?width=1600`. The kit asks for 1600 px (frames) and 480 px (thumbnails on the page) instead of 4000 px originals.
- 404 means not Shopify or the feed is off. 401, 403 and 430 mean password protected or blocking scripts. 429 is rate limiting.
- In testing, requests sent with a desktop browser User-Agent got 403 from several stores, while the default Node `fetch` User-Agent was served. Do not dress requests up as a browser.

## The 16:9 frame (canvas.ts)

1. Rotate by EXIF and flatten transparency onto white.
2. Within 3% of 16:9 already: scale to fill, done.
3. Otherwise fit the whole photo inside 88% of the frame height, centred, and fill the sides:
   - `color`: when at least 80% of the border pixels sit within 14 levels of the border's median colour. The photo's edge pixels are extended outward and faded into that colour, so there is no seam.
   - `blur`: otherwise. A blurred (sigma 28), slightly darker copy of the photo fills the frame behind it.
4. Encode JPEG at quality 90, at exactly 832x480 or 1280x720, and send it as a `data:` URL.

Motion prompts should keep the product whole and the camera steady: big camera moves reveal the padding. The presets in `prompts.ts` say "the product" rather than `{title}`, because store titles are long and noisy ("Melon Seeds, Oliver's Pearl Cluster") and the model sees the product in the frame anyway.

## Spend guards (wall.ts, server.ts)

- `priceWall()` prices a wall before anything runs. The server answers `409 { needsConfirm }` when the session would pass $5 and the request lacks `confirmed: true`, and `400` when it would pass $20.
- `runWall()` calls `budget.approve(total)` once for the wall, `budget.reserve(estimate, batch)` before each submit, and `batch.close()` at the end to give back unused spend. A clip that fails before submitting releases its hold. A poll or download failure is finished with `resume(job)`, never submitted again. Otherwise `hold.fail(err)` releases or keeps the estimate by `billingOutcome(err)`. `createBatchGuard()` stops the rest of the wall on a 401, 402 or 403 on submit, after 3 server errors in a row, or after 5 submits that may have been billed.
- `src/mischief.ts` is copied byte for byte from mischief-template main. Change it there, then copy it here.
- One budget per server process, so several walls in one session cannot add up past $20. Restarting the server starts a new session.
- At most 3 clips at once (`mapWithConcurrency`). Stop skips clips that have not been submitted; submitted clips are always polled to the end and saved, because they are paid for.
- Never retry a submit. The client retries polls and downloads only.

## Files a wall writes

`media/<store>/<YYYYMMDD-HHMMSS>/` (with `-2`, `-3` for walls started in the same second):

- `<handle>-<id>.jpg`: the exact first frame sent to mischief
- `<handle>-<id>.mp4`: the loop
- `manifest.json`: store, settings, and per product the prompt, status, cost, wall time and any error. The page polls this through `GET /api/walls/:store/:id`.
- `wall.gif` (`wall.jpg` for a frame preview): written by the CLI, or by `npm run wall-gif`.

## Rules

- The key comes from `OPENROUTER_API_KEY` in `.env`, and only the client sends it, only to openrouter.ai.
- The server listens on 127.0.0.1. Anyone who can reach it can spend the key. Do not expose it without sign-in and a per-user budget.
- Store data is untrusted: the page writes titles with `textContent`, and the server only serves files inside `public/` and `media/`.
- Run `npm test` (offline: Shopify and OpenRouter are faked) and `npm run typecheck` before pushing.

## What broke or surprised

- Downsampling a photo to judge its border flattens fine noise to flat grey, so the plain-border test uses the share of pixels near the median colour, not their spread. A product that touches one edge (a beet's tail) still counts as plain.
- Some product photos include people, often children. Pick a collection without them for anything you publish.
