# Design

The page (`public/`) is one working screen. Visitor mode: Operate. The person pastes a store, picks products, picks a motion, approves the price, and watches the wall fill in.

## Direction

A photographer's contact sheet. Every product is a frame on a strip of film; its number, title, cost and time are printed under it in amber, like edge code on a negative. Intensity: restrained. The world supplies type, palette, density and that one signature; the controls are standard form controls.

## Tokens

| Token | Value | Use |
| --- | --- | --- |
| `--paper` | #f3f4f1 | page ground |
| `--film` | #151614 | the strip behind the frames, selected segments |
| `--edge` | #e0a43a | edge code: cost and time under each frame |
| `--marker` | #c8321f | the primary button and picked frames only |
| `--ink` / `--ink-2` | #1b1c1a / #5a5e57 | text / secondary text |

System UI sans in two weights, tabular numbers for every price and time, square corners (2 px), no italic.

## Screen

- Goal: a wall of product loops with the cost of each.
- Primary action: "Animate N products, about $X", at the end of the settings, red, the only filled button. "Preview frames, free" sits under it.
- Decision order: store (top bar), products (on the sheet: the whole frame is the checkbox), motion preset and prompt, square and tall photo fill, length and quality, then the price and the action.
- States: empty (one line of purpose and past walls), loading (the Load button says "Loading products"), error (the store's problem in plain words, input kept), picking, running (frames go from grey to framing to animating to looping, without moving), done (the wall with totals), failed clip (marked on its frame with the reason).
- Phones: the sheet comes first, settings below, and the price with both buttons docked to the bottom of the screen.
- Above $5 for the session, a dialog names the amount with Cancel first and "Spend $X and animate" last.
