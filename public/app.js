// mischief-store page. No framework: state lives in `state`, and render*() functions
// redraw the parts that changed. Store data is untrusted, so text goes in with textContent.

const $ = (id) => document.getElementById(id);
const DEFAULT_PICK = 12;
const PRODUCT_LIMIT = 60;

const state = {
  config: null,
  catalogue: null, // { origin, collection, products }
  selected: new Set(),
  wall: null, // the manifest of the wall on screen
  pollTimer: null,
  busy: false,
};

// Clip prices have a tenth of a cent ($0.015), so show three places only when they are needed.
const money = (usd, digits) => {
  const v = usd ?? 0;
  const d = digits ?? (Math.round(v * 1000) % 10 !== 0 ? 3 : 2);
  return `$${v.toFixed(d)}`;
};
const seconds = (ms) => (ms == null ? "" : ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.filter((c) => c != null));
  return node;
}

async function api(path, init) {
  const res = await fetch(path, init && { ...init, headers: { "Content-Type": "application/json" } });
  const body = await res.json().catch(() => ({ error: `The server answered ${res.status}.` }));
  if (!res.ok && res.status !== 409) throw Object.assign(new Error(body.error ?? `The server answered ${res.status}.`), { body });
  return { status: res.status, body };
}

function settings() {
  const form = $("setup");
  return {
    prompt: $("prompt").value.trim(),
    fill: form.elements.fill.value,
    duration: Number(form.elements.duration.value),
    resolution: form.elements.resolution.value,
  };
}

// Header: session spend against the hard stop.

function renderSpend() {
  const c = state.config;
  if (!c) return;
  const node = $("spend");
  node.replaceChildren("Spent this session ", el("strong", { text: money(c.spentUsd) }), ` of ${money(c.hardStopUsd, 0)}`);
  $("no-key").hidden = c.hasKey;
}

// Setup panel: presets, and the price on the primary button.

function renderPresets() {
  const wrap = $("presets");
  wrap.replaceChildren(
    ...state.config.presets.map((p, i) =>
      el("label", {},
        el("input", { type: "radio", name: "preset", value: p.id, checked: i === 0, onchange: () => { $("prompt").value = p.prompt; $("prompt-error").hidden = true; } }),
        el("span", { text: p.label }),
      ),
    ),
  );
  $("prompt").value = state.config.presets[0].prompt;
  $("prompt").addEventListener("input", () => {
    const match = state.config.presets.find((p) => p.prompt === $("prompt").value.trim());
    for (const input of wrap.querySelectorAll("input")) input.checked = match?.id === input.value;
  });
}

function pickedProducts() {
  return (state.catalogue?.products ?? []).filter((p) => state.selected.has(p.id) && p.imageUrl);
}

function renderPrice() {
  const { duration, resolution } = settings();
  const perClip = duration * (resolution === "720p" ? 0.01 : 0.005);
  const n = pickedProducts().length;
  const total = perClip * n;
  const picking = Boolean(state.catalogue) && !state.wall?.running;
  const animate = $("animate");
  const preview = $("preview");
  animate.textContent = n ? `Animate ${plural(n, "product")}, about ${money(total)}` : "Animate products";
  animate.disabled = !picking || n === 0 || state.busy || !state.config?.hasKey;
  preview.disabled = !picking || n === 0 || state.busy;
  // Nothing to act on before a store is loaded: show the one line of guidance, not dead buttons.
  animate.hidden = preview.hidden = !state.catalogue;
  const price = $("price");
  if (!state.catalogue) price.textContent = "Load a store to pick products.";
  else if (state.wall?.running) price.textContent = "A wall is running. Stop it or wait for it to finish.";
  else if (n === 0) price.textContent = "Pick at least one product on the sheet.";
  else {
    const after = (state.config?.spentUsd ?? 0) + total;
    const note =
      after > state.config.hardStopUsd ? ` That passes the ${money(state.config.hardStopUsd, 0)} hard stop: pick fewer.`
      : after > state.config.confirmAboveUsd ? ` Over ${money(state.config.confirmAboveUsd, 0)} for this session, so you will be asked to confirm.`
      : "";
    price.replaceChildren(
      el("strong", { text: `${plural(n, "clip")} of ${duration} s at ${resolution}` }),
      `, ${money(perClip)} each. ${state.config.concurrency} run at once.${note}`,
    );
  }
  sizeDock();
}

/** On phones the dock is fixed to the bottom; keep the page's end clear of it. */
function sizeDock() {
  document.documentElement.style.setProperty("--dock-h", `${$("setup").querySelector(".dock").offsetHeight + 16}px`);
}

// The sheet in picking mode: every product is an unexposed frame you can toggle.

function renderPick() {
  const cat = state.catalogue;
  const products = cat.products;
  const withImage = products.filter((p) => p.imageUrl).length;
  $("sheet-title").textContent = cat.collection ? `${host(cat.origin)}, ${cat.collection}` : host(cat.origin);
  $("sheet-status").textContent =
    `${state.selected.size} of ${withImage} picked` + (products.length >= PRODUCT_LIMIT ? `, first ${PRODUCT_LIMIT} products shown` : "");
  $("sheet-actions").replaceChildren(
    el("button", { type: "button", class: "link", text: "Pick all", onclick: () => { products.forEach((p) => p.imageUrl && state.selected.add(p.id)); renderPick(); renderPrice(); } }),
    el("button", { type: "button", class: "link", text: "Pick none", onclick: () => { state.selected.clear(); renderPick(); renderPrice(); } }),
  );
  $("empty").hidden = true;
  $("frames").replaceChildren(
    ...products.map((p, i) => {
      const on = state.selected.has(p.id);
      const input = el("input", {
        type: "checkbox", checked: on, disabled: !p.imageUrl, "aria-label": p.title,
        onchange: (e) => { e.target.checked ? state.selected.add(p.id) : state.selected.delete(p.id); renderPick(); renderPrice(); focusFrame(p.id); },
      });
      return el("label", { class: `frame pick${on ? " on" : ""}${p.imageUrl ? "" : " noimage"}`, "data-id": p.id },
        input,
        el("div", { class: "shot" }, p.imageUrl ? el("img", { class: "raw", src: thumb(p.imageUrl), alt: "", loading: "lazy", decoding: "async" }) : el("span", { class: "state", text: "No photo" })),
        edge(i, p.title, p.price ? p.price : "", null),
      );
    }),
  );
}

function focusFrame(id) {
  document.querySelector(`.frame[data-id="${id}"] input`)?.focus();
}

// The sheet as a wall: each frame develops in place.

function renderWall() {
  const m = state.wall;
  const t = m.totals;
  // Products with no photo never join a wall; everything else stays on it, stopped ones too.
  const live = m.items.filter((i) => i.product.imageUrl);
  const stopped = live.filter((i) => i.status === "skipped").length;
  $("empty").hidden = true;
  $("sheet-title").textContent = `${host(m.origin)}, ${m.dryRun ? "frame preview" : "wall of loops"}`;
  const finished = live.filter((i) => ["done", "framed", "failed"].includes(i.status)).length;
  const status = m.running
    ? `${finished} of ${live.length} ${m.dryRun ? "framed" : "done"}, ${money(t.costUsd)} so far`
    : m.dryRun
      ? `${plural(t.done, "frame")} ready, nothing spent. These are the exact first frames mischief would get.`
      : `${t.done} of ${live.length} done, ${money(t.costUsd)} total${t.wallTimeMs ? `, ${seconds(t.wallTimeMs)}` : ""}${t.failed ? `, ${t.failed} failed` : ""}${stopped ? `, ${stopped} stopped` : ""}`;
  $("sheet-status").textContent = status;
  const actions = [];
  if (m.running) {
    actions.push(el("button", { type: "button", class: "secondary", text: "Stop new clips", onclick: stopWall }));
  } else {
    actions.push(el("button", { type: "button", class: "secondary", text: state.catalogue ? "Back to products" : "Pick products from this store", onclick: backToProducts }));
  }
  $("sheet-actions").replaceChildren(...actions);

  const base = `/media/${m.store}/${m.id}/`;
  const frames = $("frames");
  const existing = new Map([...frames.querySelectorAll(".frame[data-key]")].map((n) => [n.dataset.key, n]));
  const nodes = live.map((item, i) => {
    const key = `${m.store}/${m.id}/${item.product.id}`;
    let node = existing.get(key);
    if (node && node.dataset.status === item.status) return node;
    const shot = el("div", { class: "shot" });
    if (item.status === "done" && item.video) {
      shot.append(el("video", { src: base + item.video, poster: item.frame ? base + item.frame : null, autoplay: true, loop: true, muted: true, playsinline: true, "aria-label": `Loop of ${item.product.title}` }));
    } else if (item.frame) {
      shot.append(el("img", { src: base + item.frame, alt: "" }));
    } else if (item.product.imageUrl) {
      shot.append(el("img", { class: "raw", src: thumb(item.product.imageUrl), alt: "" }));
    }
    const label = { queued: "Waiting", framing: "Framing", generating: "Animating", failed: "Failed", skipped: "Stopped", framed: item.fill === "none" ? "Already 16:9" : item.fill === "color" ? "Backdrop colour" : "Blurred photo" }[item.status];
    if (label) shot.append(el("span", { class: "state", text: label }));
    // "~" marks an estimate: OpenRouter reported no cost for that clip.
    const price = item.costUsd == null ? "" : `${item.costIsEstimate ? "~" : ""}${money(item.costUsd)}`;
    const cost = item.status === "done" ? `${price}, made in ${seconds(item.wallTimeMs)}` : price;
    node = el("figure", { class: "frame", "data-key": key, "data-status": item.status },
      shot,
      edge(i, item.product.title, cost, item.product.url),
      item.error && item.status !== "done" && item.status !== "skipped" ? el("p", { class: "error", text: item.error }) : null,
    );
    return node;
  });
  frames.replaceChildren(...nodes);
  // replaceChildren restarts every video; keep the loops in step instead of stuttering.
  for (const v of frames.querySelectorAll("video")) v.play().catch(() => {});
}

function edge(i, title, right, href) {
  return el("figcaption", { class: "edge" },
    el("span", { class: "num", text: String(i + 1).padStart(2, "0") }),
    href ? el("a", { class: "title", href, target: "_blank", rel: "noopener", text: title }) : el("span", { class: "title", text: title }),
    el("span", { text: right }),
  );
}

// Empty state: past walls on disk.

async function renderPast() {
  const { body } = await api("/api/walls");
  const walls = body.walls ?? [];
  const wrap = $("past");
  if (walls.length === 0) return wrap.replaceChildren();
  wrap.replaceChildren(
    el("div", { class: "past" },
      el("h2", { text: "Past walls" }),
      el("ul", {}, ...walls.slice(0, 12).map((w) =>
        el("li", {}, el("button", { type: "button", onclick: () => openWall(w.store, w.id) },
          w.poster ? el("img", { src: `/media/${w.store}/${w.id}/${w.poster}`, alt: "" }) : el("span"),
          el("span", { text: `${host(w.origin)}, ${new Date(w.createdAt).toLocaleString()}` }),
          el("span", { class: "meta", text: w.dryRun ? `${plural(w.clips, "frame")}, free` : `${plural(w.totals.done, "loop")}, ${money(w.totals.costUsd)}` }),
        )),
      )),
    ),
  );
}

// Actions

async function loadStore(event) {
  event?.preventDefault();
  const input = $("store");
  const store = input.value.trim();
  if (!store) return input.focus();
  const button = $("load");
  button.setAttribute("aria-busy", "true");
  button.textContent = "Loading products";
  setRunError("");
  try {
    const { body } = await api(`/api/products?store=${encodeURIComponent(store)}&limit=${PRODUCT_LIMIT}`);
    state.catalogue = body;
    state.selected = new Set(body.products.filter((p) => p.imageUrl).slice(0, DEFAULT_PICK).map((p) => p.id));
    stopPolling();
    state.wall = null;
    setUrl({ store });
    renderPick();
    renderPrice();
  } catch (err) {
    $("sheet-title").textContent = "That store did not load";
    $("sheet-status").textContent = err.message;
    $("sheet-actions").replaceChildren();
    $("frames").replaceChildren();
    $("empty").hidden = false;
  } finally {
    button.removeAttribute("aria-busy");
    button.textContent = "Load products";
  }
}

async function startWall({ dryRun = false, confirmed = false } = {}) {
  const s = settings();
  if (!s.prompt) {
    $("prompt-error").hidden = false;
    return $("prompt").focus();
  }
  const ids = pickedProducts().map((p) => p.id);
  state.busy = true;
  renderPrice();
  setRunError("");
  try {
    const { status, body } = await api("/api/walls", {
      method: "POST",
      body: JSON.stringify({ store: $("store").value.trim(), productIds: ids, ...s, dryRun, confirmed }),
    });
    if (status === 409 && body.needsConfirm) {
      state.busy = false;
      renderPrice();
      if (await confirmSpend(body)) return startWall({ dryRun, confirmed: true });
      return;
    }
    await openWall(body.store, body.id);
  } catch (err) {
    setRunError(err.message);
  } finally {
    state.busy = false;
    renderPrice();
  }
}

function confirmSpend(body) {
  const dialog = $("confirm");
  $("confirm-amount").textContent = money(body.totalUsd);
  $("confirm-body").textContent =
    `${plural(body.clips, "clip")} at ${money(body.perClipUsd)} each. That brings this session to ${money(body.sessionTotalUsd)}, over the ${money(state.config.confirmAboveUsd, 0)} check. The hard stop stays at ${money(state.config.hardStopUsd, 0)}.`;
  $("confirm-ok").textContent = `Spend ${money(body.totalUsd)} and animate`;
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true }));
}

async function openWall(store, id) {
  stopPolling();
  setUrl({ store: $("store").value.trim() || null, wall: `${store}/${id}` });
  const tick = async () => {
    try {
      const { body } = await api(`/api/walls/${store}/${id}`);
      state.wall = body;
      renderWall();
      renderPrice();
      // The header's session spend moves with every clip, so refresh it on each tick.
      await refreshConfig();
      if (body.running) state.pollTimer = setTimeout(tick, 1500);
    } catch (err) {
      setRunError(err.message);
    }
  };
  await tick();
}

async function stopWall() {
  const m = state.wall;
  if (!m) return;
  await api(`/api/walls/${m.store}/${m.id}/stop`, { method: "POST", body: "{}" }).catch((err) => setRunError(err.message));
}

function backToProducts() {
  stopPolling();
  const origin = state.wall?.origin;
  state.wall = null;
  setUrl({ store: $("store").value.trim() || null });
  if (state.catalogue) {
    renderPick();
    renderPrice();
  } else if (origin) {
    $("store").value = origin;
    loadStore();
  }
}

function stopPolling() {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

async function refreshConfig() {
  state.config = (await api("/api/config")).body;
  renderSpend();
  renderPrice();
}

function setRunError(message) {
  const node = $("run-error");
  node.textContent = message;
  node.hidden = !message;
}

function setUrl(params) {
  const url = new URL(location.href);
  url.search = "";
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  history.replaceState(null, "", url);
}

function host(origin) {
  try { return new URL(origin).hostname.replace(/^www\./, ""); } catch { return origin; }
}

function thumb(src) {
  try {
    const url = new URL(src);
    if (url.hostname === "cdn.shopify.com" || url.pathname.includes("/cdn/shop/")) url.searchParams.set("width", "480");
    return url.toString();
  } catch { return src; }
}

// Start

$("store-form").addEventListener("submit", loadStore);
$("setup").addEventListener("submit", (e) => { e.preventDefault(); startWall(); });
$("preview").addEventListener("click", () => startWall({ dryRun: true }));
$("setup").addEventListener("change", renderPrice);
$("prompt").addEventListener("input", () => { if ($("prompt").value.trim()) $("prompt-error").hidden = true; });

addEventListener("resize", sizeDock);
state.config = (await api("/api/config")).body;
renderSpend();
renderPresets();
renderPrice();

const params = new URLSearchParams(location.search);
if (params.get("store")) {
  $("store").value = params.get("store");
  await loadStore();
}
const wall = params.get("wall")?.split("/");
if (wall?.length === 2) await openWall(wall[0], wall[1]);
else if (!params.get("store")) await renderPast();
