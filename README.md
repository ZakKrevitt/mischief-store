# mischief-store

Paste a Shopify store address and get a wall of looping product videos, made with [tbc/mischief-1](https://openrouter.ai/tbc/mischief-1) on OpenRouter, with what each loop cost. A wall of 12 products is 18 cents at 480p.

![A wall of 16 GreenStalk product loops](docs/wall.gif)

The wall above: 16 GreenStalk products (`scripts/run-demo.sh`, Breeze preset), 3 s at 480p. It cost $0.24 and took 107 s with 3 clips at a time.

## Copy for AI

```text
Build a page in this project that turns a Shopify store's product photos into a wall of short
looping videos, using tbc/mischief-1 on OpenRouter.
Use https://github.com/ZakKrevitt/mischief-store as the reference implementation, especially
src/mischief.ts (copy it in as-is), src/app/shopify.ts, src/app/canvas.ts, src/app/wall.ts and AGENTS.md.
Read the products from <store>/products.json (or /collections/<handle>/products.json), paging
with ?limit=250&page=N. Use each product's first image.
mischief is image to video only: every clip needs a start image and a prompt. Output is 16:9 only,
3 or 5 seconds, 480p (832x480) or 720p (1280x720). Product photos are usually square or portrait
and mischief would center-crop them, so place the whole photo on a 16:9 canvas first: fill the
sides with the photo's own border colour for studio shots, or a blurred copy for busy photos.
The API is async: POST /api/v1/videos, poll the polling_url until completed, then download
/api/v1/videos/{id}/content?index=0.
Read the key from OPENROUTER_API_KEY in .env and never hardcode it.
Price the whole wall before submitting anything. Ask the user to confirm above $5, refuse to pass
$20, and run at most 3 clips at once. Never retry a submit automatically.
Show the cost and wall time of every clip and the total.
```

## Quickstart

Needs Node 20.12 or newer. ffmpeg is optional (for the wall GIF).

```bash
git clone https://github.com/ZakKrevitt/mischief-store && cd mischief-store
npm install
cp .env.example .env        # then paste your key from openrouter.ai/settings/keys
npm run dev                 # open http://localhost:5173
```

Paste a store (`greenstalkgarden.com`) or one collection (`greenstalkgarden.com/collections/bestsellers`), pick products, pick a motion, and press Animate. Each frame fills in with its loop, its cost and how long it took. Walls are saved in `media/<store>/<id>/` and listed on the start page.

No key yet? Load a store and press **Preview frames, free**: it shows the exact 16:9 first frames mischief would get, without calling OpenRouter.

## From the command line

```bash
npm run test-run -- greenstalkgarden.com                           # first 12 products, 3 s at 480p
npm run test-run -- greenstalkgarden.com --preset breeze --limit 16
npm run test-run -- greenstalkgarden.com --dry-run                 # frames only, free, no key
npm run test-run -- greenstalkgarden.com --prompt "Slow push in on the {title}" --duration 5 --resolution 720p
scripts/run-demo.sh                                                # the 16-product wall at the top of this page
```

It writes one `.jpg` first frame and one `.mp4` per product, `manifest.json` with the prompt, cost and wall time of each, and `wall.gif` (the loops tiled into one GIF) when ffmpeg is installed. `npm run wall-gif -- media/<store>/<id>` rebuilds the GIF. GitHub only shows GIFs up to 10 MB inline, so a bigger one is redone with smaller tiles and fewer frames until it fits.

## Square and tall product photos

mischief only makes 16:9, and it center-crops any other input shape. On a square product shot that cuts off the top and bottom of the product. So every photo is placed whole on a 16:9 frame first (`src/app/canvas.ts`):

| Fill | When | Looks like |
| --- | --- | --- |
| Colour | The photo's border is one plain colour (most studio shots) | The product on one seamless backdrop |
| Blur | Busy photos, lifestyle shots | A blurred, dimmed copy of the photo behind it |
| Auto (default) | Checks the border and picks one per photo | |

## What it costs

| Wall | Cost |
| --- | --- |
| 12 products, 3 s at 480p | $0.18 |
| 20 products, 5 s at 480p | $0.50 |
| 20 products, 5 s at 720p | $1.00 |

Every clip shows the cost OpenRouter reported. A clip takes about 16 to 27 seconds, and 3 run at once, so a wall of 12 takes about two minutes.

Spend guards, for the whole session the server is running:

- The wall is priced before anything is sent.
- Above $5 the page asks you to confirm the amount (the CLI asks in the terminal).
- At $20 it stops: a wall that would pass it is refused, and each clip reserves its cost before it is submitted, so the stop holds mid-run.
- At most 3 clips run at once. **Stop new clips** lets the running ones finish and starts no more.

## When not to use it

mischief is for fast, cheap drafts: a whole catalogue in motion for the cost of a coffee. It does not do vertical video for stories and reels (crop the 16:9 loop with ffmpeg), clips longer than 5 seconds, sound, or anything above 720p. For a hero product video, take the best loop's first frame and prompt to [Seedance](https://openrouter.ai/bytedance/seedance-2.0) on OpenRouter.

It reads public `products.json` feeds. Some stores turn the feed off or block scripts; the page says so. Product photos belong to the store: animate your own store, or ask before you publish loops made from someone else's.

It runs on your machine on purpose. There is no Deploy button: a public copy would let anyone who finds it spend your key, and the clips are written to local disk. To put it online, add sign-in and a per-user budget first.

## Layout

```text
src/mischief.ts       the shared client (copied unchanged from mischief-template)
src/app/shopify.ts    reads products.json, store and collection links
src/app/canvas.ts     puts each photo on a 16:9 frame
src/app/prompts.ts    motion presets and {title} placeholders
src/app/wall.ts       one wall: frame, reserve, animate, save, with the spend guards
src/app/server.ts     the local web server and JSON API
src/app/main.ts       npm run dev
public/               the page: plain HTML, CSS and JavaScript, no build step
scripts/test-run.ts   a wall from the command line
scripts/wall-gif.ts   tiles a wall into one GIF
test/                 offline tests: Shopify and OpenRouter are faked
media/                walls from test runs
AGENTS.md             API facts and rules for coding agents
PROMPT.md             the Copy for AI prompt
```

`npm test` runs offline (nothing is fetched or billed). `npm run typecheck` checks types. `npm run check-keys` looks for API keys in the repo and runs before every push.

## License

MIT
