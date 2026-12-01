#!/usr/bin/env bash
# The README demo: 16 GreenStalk products, 3 s at 480p, about $0.24.
# Run from the repo root with OPENROUTER_API_KEY in .env. Add --dry-run to make the frames only (free).
set -euo pipefail
cd "$(dirname "$0")/.."

HANDLES=greenstalk-garden-lid-blueberry,3-tier-greenstalk-original-vertical-planter-blueberry-basket-weave-texture,individual-original-planter-blueberry-basic-texture,top-water-reservoir-blueberry-basic-texture,5-tier-greenstalk-original-vertical-planter-blueberry-basic-texture,7-tier-greenstalk-leaf-vertical-planter-blueberry-basic-texture,greenstalk-spring-watering-system-blueberry,seed-starter-iridescent-dome-set-of-6,greenstalk-mini-tier-tomato,cutest-little-garden-bundle,4-tier-greenstalk-original-vertical-planter-razzleberry-basket-weave-texture,greenstalk-berry-cup,greenstalk-ultimate-mover-blueberry,wooden-plant-marker-set-of-100,sprout-markers,greenstalk-bee-magnet

npm run test-run -- greenstalkgarden.com --limit 16 --handles "$HANDLES" \
  --prompt "A gentle breeze moves the leaves and flowers, dappled sunlight drifts slowly across the scene, slow push in, steady camera" \
  "$@"
