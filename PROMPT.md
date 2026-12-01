# Copy for AI

Paste this into your coding agent.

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
