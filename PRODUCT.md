# Product

<!-- impeccable:product-schema 1 -->

Inferred from the build brief (no interview round: the owner asked for autonomous work). Every fact below comes from that brief.

## Platform

web

## Stack

Delegated: plain HTML, CSS and JavaScript served by a dependency-free Node server, so a developer who forks the kit reads every line with no build step.

## Users

Developers who fork this starter kit to see what tbc/mischief-1 can do for an online store, and the store owners they show it to. They run it locally, paste a Shopify store address, and watch a wall of product loops fill in.

## Product Purpose

Turn a Shopify store's product photos into short animated loops in one pass, and show what each loop cost. Success is a wall of 12 to 20 good loops for under a dollar, made from a fresh clone in a few minutes.

## Positioning

It reads any public Shopify store's products.json, so there is no upload or setup step, and it places square or portrait product photos on a 16:9 frame instead of letting the model crop them.

## Constraints

- mischief outputs 16:9 only, 3 or 5 seconds, 480p or 720p, and needs a prompt on every clip.
- Spend guards: confirm above $5, hard stop at $20, at most 3 clips at once.
- The only secret is OPENROUTER_API_KEY in a local .env.
- Product photos belong to the store. The kit shows them; it does not claim them.
