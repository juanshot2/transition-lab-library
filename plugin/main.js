// Transition Lab 0.2 — builds transitions from JSON recipes synced from a GitHub library.
//
// Recipe times are seconds relative to the cut (negative = before). Each layer becomes
// an adjustment layer on a free track above the playhead; each effect is created by
// match name and its keys are baked to one linear keyframe per sequence frame, so the
// easing comes out the same at any frame rate.

const ppro = require("premierepro");
const uxp = require("uxp");
const lfs = uxp.storage.localFileSystem;
const Easing = globalThis.TLEasing || require("./easing.js");
const pako = globalThis.pako || require("./pako_deflate.min.js");

const TPS = 254016000000;            // Premiere ticks per second
const CLIP = 1;                       // Constants.TrackItemType.Clip
const DEFAULT_LIB = "https://raw.githubusercontent.com/juanshot2/transition-lab-library/main/";
const MEDIA_BIN = "Transition Lab Media";
const PLUGIN_VERSION = "0.4.1";
const TEMPLATE_SEQ = "TL Template Sequence";

const $ = id => document.getElementById(id);

// ---------- logging & settings ----------
function log(...a) {
  const line = a.map(x => (typeof x === "object" ? JSON.stringify(x) : String(x))).join(" ");
  $("log").textContent += line + "\n";
  $("log").scrollTop = $("log").scrollHeight;
  console.log(line);
}
const settings = {
  get libUrl() { return localStorage.getItem("tl.libUrl") || DEFAULT_LIB; },
  set libUrl(v) { localStorage.setItem("tl.libUrl", v.endsWith("/") ? v : v + "/"); },
  get seqTime() { return localStorage.getItem("tl.seqTime") === "1"; },
  set seqTime(v) { localStorage.setItem("tl.seqTime", v ? "1" : "0"); }
};

// ---------- Premiere helpers ----------
const TT = {
  ticks: t => ppro.TickTime.createWithTicks(String(Math.round(t))),
  n: tt => Number(tt.ticksNumber !== undefined ? tt.ticksNumber : tt.ticks)
};
const maybe = async v => await v;

function run(project, label, build) {
  let ok = false;
  project.lockedAccess(() => {
    ok = project.executeTransaction(c => { for (const a of build()) if (a) c.addAction(a); }, label);
  });
  return ok;
}

async function frameTicksOf(seq) {
  const tb = Number(await seq.getTimebase());
  return tb > 0 ? tb : TPS / 25;
}

async function walkItems(folder, visit, depth = 0) {
  if (depth > 6) return;
  for (const it of await folder.getItems()) {
    if (await visit(it, folder) === "stop") return "stop";
    const sub = await asFolder(it);
    if (sub && await walkItems(sub, visit, depth + 1) === "stop") return "stop";
  }
}
async function asFolder(item) {
  try { const f = ppro.FolderItem.cast(item); const k = await f.getItems(); return Array.isArray(k) ? f : null; }
  catch (e) { return null; }
}
async function getMediaBin(project) {
  const root = await project.getRootItem();
  let bin = (await root.getItems()).find(i => i.name === MEDIA_BIN);
  if (!bin) {
    run(project, "Transition Lab: media bin", () => [root.createBinAction(MEDIA_BIN, false)]);
    bin = (await root.getItems()).find(i => i.name === MEDIA_BIN);
  }
  return ppro.FolderItem.cast(bin);
}

// UXP can't create adjustment layers, so the panel ships a tiny Premiere project
// (template/adjustment-layer.xml) holding one. For each sequence size and frame rate
// it fills in the size, gzips it, imports it and keeps the resulting
// "TL Adjustment WxH @fps" item in the Transition Lab Media bin for reuse.
async function ensureAdjustmentLayer(project, w, h, frameTicks) {
  const fps = +(TPS / frameTicks).toFixed(3);
  const name = `TL Adjustment ${w}x${h} @${fps}`;
  const bin = await getMediaBin(project);
  for (const it of await bin.getItems()) if (it.name === name) return it;

  log(`  building ${name}`);
  const pluginDir = await lfs.getPluginFolder();
  const tpl = await (await pluginDir.getEntry("template/adjustment-layer.xml")).read();
  const xml = tpl.split("{{W}}").join(String(w)).split("{{H}}").join(String(h))
    .split("{{FRAME}}").join(String(Math.round(frameTicks)))
    .split("{{NAME}}").join(name).split("{{SEQ}}").join(TEMPLATE_SEQ);
  const data = await lfs.getDataFolder();
  const file = await data.createFile(name.replace(/[^A-Za-z0-9 @._-]/g, "_") + ".prproj", { overwrite: true });
  await file.write(pako.gzip(xml).buffer, { format: uxp.storage.formats.binary });

  const before = new Set((await bin.getItems()).map(i => i.name));
  if (!await project.importFiles([file.nativePath], true, bin, false)) throw new Error("Premiere refused the adjustment layer template");

  // The import arrives as a bin named after the file; pull the layer out, drop the rest.
  let layer = null;
  const wrappers = (await bin.getItems()).filter(i => !before.has(i.name));
  const scan = async (folderItem, parent) => {
    const f = await asFolder(folderItem);
    if (!f) { if (folderItem.name === name && !layer) layer = { item: folderItem, parent }; return; }
    for (const c of await f.getItems()) await scan(c, f);
  };
  for (const wr of wrappers) await scan(wr, bin);
  if (!layer) throw new Error("adjustment layer missing from the imported template");
  if (layer.parent !== bin) run(project, "Transition Lab: file adjustment layer", () => [layer.parent.createMoveItemAction(layer.item, bin)]);
  for (const sq of await project.getSequences()) {
    if (sq.name === TEMPLATE_SEQ) { try { await project.deleteSequence(sq); } catch (e) {} }
  }
  for (const wr of wrappers) {
    if (!await asFolder(wr)) continue; // only the imported wrapper bin, never the layer itself
    try { run(project, "Transition Lab: tidy", () => [bin.createRemoveItemAction(wr)]); } catch (e) {}
  }
  try { await file.delete(); } catch (e) {}
  return layer.item;
}

async function trackFree(track, from, to) {
  for (const it of await maybe(track.getTrackItems(CLIP, false))) {
    const s = TT.n(await it.getStartTime()), e = TT.n(await it.getEndTime());
    if (s < to && e > from) return false;
  }
  return true;
}
async function findFreeTracks(seq, kind, need, from, to) {
  if (!need) return -1;
  const count = kind === "video" ? await seq.getVideoTrackCount() : await seq.getAudioTrackCount();
  const free = [];
  for (let i = 0; i < count; i++) free.push(await trackFree(kind === "video" ? await seq.getVideoTrack(i) : await seq.getAudioTrack(i), from, to));
  for (let i = 0; i <= count; i++) {
    let ok = true;
    for (let k = 0; k < need; k++) if (i + k < count && !free[i + k]) { ok = false; break; }
    if (ok) return i;
  }
  return count;
}
async function itemAt(seq, kind, index, start, frameTicks) {
  const tr = kind === "video" ? await seq.getVideoTrack(index) : await seq.getAudioTrack(index);
  if (!tr) return null;
  for (const it of await maybe(tr.getTrackItems(CLIP, false))) {
    if (Math.abs(TT.n(await it.getStartTime()) - start) < frameTicks / 2) return it;
  }
  return null;
}

// Place `pi` for exactly [start, start+dur] on a track. Source in/out is set first so the
// overwrite never runs past the range we checked was free.
async function place(project, seq, editor, pi, kind, index, start, dur, frameTicks) {
  let clipPI = null, ranged = false;
  try { clipPI = ppro.ClipProjectItem.cast(pi); } catch (e) {}
  if (clipPI && clipPI.createSetInOutPointsAction) {
    try { ranged = run(project, "Transition Lab: range", () => [clipPI.createSetInOutPointsAction(TT.ticks(0), TT.ticks(dur))]); } catch (e) {}
  }
  const v = kind === "video" ? index : 0, a = kind === "audio" ? index : 0;
  let ok = false;
  try { ok = run(project, "Transition Lab: place", () => [editor.createOverwriteItemAction(pi, TT.ticks(start), v, a)]); }
  catch (e) { log("  overwrite failed:", e.message); }
  if (!ok) ok = run(project, "Transition Lab: place", () => [editor.createInsertProjectItemAction(pi, TT.ticks(start), v, a, true)]);
  if (ranged) { try { run(project, "Transition Lab: range", () => [clipPI.createClearInOutPointsAction()]); } catch (e) {} }

  const item = await itemAt(seq, kind, index, start, frameTicks);
  if (!item) throw new Error(`Couldn't find the placed clip on ${kind === "video" ? "V" : "A"}${index + 1}`);
  if (Math.abs(TT.n(await item.getEndTime()) - (start + dur)) >= frameTicks / 2) {
    run(project, "Transition Lab: trim", () => [item.createSetEndAction(TT.ticks(start + dur))]);
  }
  return item;
}

// ---------- effects ----------
let filterNames = null;
async function createEffect(spec) {
  try { return await ppro.VideoFilterFactory.createComponent(spec.matchName); }
  catch (e) {
    // fall back to the display name (match names can differ between versions)
    if (!filterNames) filterNames = { m: await ppro.VideoFilterFactory.getMatchNames(), d: await ppro.VideoFilterFactory.getDisplayNames() };
    const i = filterNames.d.findIndex(n => n.toLowerCase() === (spec.displayName || "").toLowerCase());
    if (i >= 0) return await ppro.VideoFilterFactory.createComponent(filterNames.m[i]);
    throw new Error(`effect ${spec.displayName || ""} (${spec.matchName}) isn't available`);
  }
}

async function resolveParam(comp, p, cache) {
  const count = await maybe(comp.getParamCount());
  if (!cache.names) {
    cache.names = [];
    for (let i = 0; i < count; i++) cache.names.push(((await maybe(comp.getParam(i))).displayName || "").toLowerCase());
  }
  for (const n of [p.name, ...(p.aliases || [])].filter(Boolean)) {
    const i = cache.names.indexOf(n.toLowerCase());
    if (i >= 0) return comp.getParam(i);
  }
  if (Number.isInteger(p.index) && p.index < count) return comp.getParam(p.index);
  return null;
}

function toPoint(v, ctx) {
  // Recipes give points as fractions of the frame; convert if this param works in pixels.
  const x = ctx.pixels ? v.x * ctx.w : v.x, y = ctx.pixels ? v.y * ctx.h : v.y;
  if (ppro.PointF) { try { return new ppro.PointF(x, y); } catch (e) {} }
  return { x, y };
}

async function writeParam(project, param, p, ctx) {
  const isPoint = p.unit === "frame" || [p.value, ...(p.keys || []).map(k => k.v)].some(v => v && typeof v === "object");
  if (isPoint) {
    // Decide pixels vs fractions from the param's current (default, centred) value.
    try {
      const cur = (await param.getValueAtTime(TT.ticks(ctx.timeBase))).value;
      const arr = Array.isArray(cur) ? cur : [cur.x, cur.y];
      ctx.pixels = Math.abs(arr[0]) > 2 || Math.abs(arr[1]) > 2;
    } catch (e) { ctx.pixels = false; }
  }
  const conv = v => (v && typeof v === "object" ? toPoint(v, ctx) : v);

  if ("value" in p) {
    run(project, "Transition Lab: value", () => [param.createSetValueAction(param.createKeyframe(conv(p.value)), true)]);
    return 1;
  }
  // Bake: one linear key per frame across the window this clip covers (the whole
  // layer in adjustment mode, the clip's share of the transition in clip mode).
  const keys = p.keys.map(k => ({ ...k, t: k.t * ctx.speed }));
  const [w0, w1] = ctx.window;
  const frame = ctx.frameTicks / TPS;
  const samples = [];
  const hold = typeof keys[0].v === "boolean" || typeof keys[0].v === "string";
  if (hold) {
    samples.push({ t: w0, v: Easing.valueAt(keys, w0) });
    for (const k of keys) if (k.t > w0 && k.t <= w1) samples.push({ t: k.t, v: k.v });
  } else {
    for (let t = w0; t < w1 - 1e-6; t += frame) samples.push({ t, v: Easing.valueAt(keys, t) });
    samples.push({ t: w1, v: Easing.valueAt(keys, w1) });
  }
  run(project, "Transition Lab: keyframes", () => {
    const acts = [param.createSetTimeVaryingAction(true)];
    for (const s of samples) {
      const kf = param.createKeyframe(conv(s.v));
      kf.position = TT.ticks(ctx.timeBase + (s.t - ctx.window[0]) * TPS);
      acts.push(param.createAddKeyframeAction(kf));
    }
    return acts;
  });
  return samples.length;
}

async function applyEffects(project, item, layer, ctx) {
  const chain = await item.getComponentChain();
  // Intrinsic components (Motion, Opacity…) already exist and get reused.
  const existing = [];
  for (let i = 0; i < await maybe(chain.getComponentCount()); i++) {
    const c = await maybe(chain.getComponentAtIndex(i));
    existing.push({ c, m: await c.getMatchName(), used: false });
  }
  for (const spec of layer.effects || []) {
    let comp;
    const ex = existing.find(e => !e.used && e.m === spec.matchName);
    if (ex) { ex.used = true; comp = ex.c; }
    else {
      try {
        const created = await createEffect(spec);
        run(project, "Transition Lab: add effect", () => [chain.createAppendComponentAction(created)]);
        comp = await maybe(chain.getComponentAtIndex(await maybe(chain.getComponentCount()) - 1));
      } catch (e) { log(`  ! ${e.message}`); continue; }
    }
    const cache = {};
    let keyCount = 0, missing = [];
    for (const p of spec.params || []) {
      const param = await resolveParam(comp, p, cache);
      if (!param) { missing.push(p.name || "#" + p.index); continue; }
      try { keyCount += await writeParam(project, param, p, ctx); }
      catch (e) { missing.push(`${p.name} (${e.message})`); }
    }
    log(`  + ${spec.displayName || spec.matchName}: ${keyCount} key(s)${missing.length ? " — not set: " + missing.join(", ") : ""}`);
  }
}

// ---------- audio ----------
async function importAudio(project, relPath) {
  const bin = await getMediaBin(project);
  const name = relPath.split("/").pop();
  let item = (await bin.getItems()).find(i => i.name === name);
  if (item) return item;
  const data = await lfs.getDataFolder();
  let file;
  try { file = await data.getEntry(name); }
  catch (e) {
    const res = await fetch(settings.libUrl + relPath);
    if (!res.ok) throw new Error(`download ${relPath}: HTTP ${res.status}`);
    file = await data.createFile(name, { overwrite: true });
    await file.write(await res.arrayBuffer(), { format: uxp.storage.formats.binary });
  }
  await project.importFiles([file.nativePath], true, bin, false);
  item = (await bin.getItems()).find(i => i.name === name);
  if (!item) throw new Error("couldn't import " + name);
  return item;
}

// ---------- insert ----------
async function insertTransition(id) {
  const recipe = await loadRecipe(id);
  const speed = currentSpeed();
  const t0 = Date.now();
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error("No open project");
  const seq = await project.getActiveSequence();
  if (!seq) throw new Error("No active sequence");
  const editor = ppro.SequenceEditor.getEditor(seq);
  const cut = TT.n(await seq.getPlayerPosition());
  const frameTicks = await frameTicksOf(seq);
  let w = 1920, h = 1080;
  try { const r = await seq.getFrameSize(); w = r.width; h = r.height; } catch (e) {}

  log(`\n▶ ${recipe.name} at ${(cut / TPS).toFixed(2)}s, ${speed}×`);
  const mode = $("mode").value;
  const spans = recipe.layers.map(L => {
    const s = (L.start ?? -recipe.durationIn) * speed, e = (L.end ?? recipe.durationOut) * speed;
    // snap clip edges to whole frames
    const a = Math.round((cut + s * TPS) / frameTicks) * frameTicks;
    const b = Math.round((cut + e * TPS) / frameTicks) * frameTicks;
    return { s: (a - cut) / TPS, e: (b - cut) / TPS, start: a, dur: Math.max(frameTicks, b - a) };
  });
  const from = Math.min(...spans.map(x => x.start)), to = Math.max(...spans.map(x => x.start + x.dur));

  let adj = null;
  if (mode !== "clips") {
    try { adj = await ensureAdjustmentLayer(project, w, h, frameTicks); }
    catch (e) {
      if (mode === "adjustment") throw e;
      log(`  adjustment layer unavailable (${e.message}); applying to clips instead`);
    }
  }

  if (adj) {
    const vBase = await findFreeTracks(seq, "video", recipe.layers.length, from, to);
    for (let i = 0; i < recipe.layers.length; i++) {
      const L = recipe.layers[i], sp = spans[i];
      const item = await place(project, seq, editor, adj, "video", vBase + i, sp.start, sp.dur, frameTicks);
      try { run(project, "Transition Lab: name", () => [item.createSetNameAction(recipe.name)]); } catch (e) {}
      const timeBase = settings.seqTime ? sp.start : TT.n(await item.getInPoint());
      log(` V${vBase + i + 1}: adjustment layer`);
      await applyEffects(project, item, L, { speed, frameTicks, w, h, timeBase, window: [sp.s, sp.e] });
    }
  } else {
    await applyToClips(project, seq, recipe, spans, cut, { speed, frameTicks, w, h });
  }

  if ($("withAudio").checked && recipe.audio && recipe.audio.length) {
    const aBase = await findFreeTracks(seq, "audio", recipe.audio.length, from, to);
    for (let i = 0; i < recipe.audio.length; i++) {
      const a = recipe.audio[i];
      try {
        const pi = await importAudio(project, a.file);
        const start = Math.round((cut + a.t * speed * TPS) / frameTicks) * frameTicks;
        const durTicks = (a.duration ? a.duration : recipe.durationOut + recipe.durationIn) * TPS;
        await place(project, seq, editor, pi, "audio", aBase + i, start, durTicks, frameTicks);
        log(` A${aBase + i + 1}: ${a.file}`);
      } catch (e) { log(`  ! audio ${a.file}: ${e.message}`); }
    }
  }
  await seq.setPlayerPosition(TT.ticks(cut));
  log(`✓ done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

// ---------- clip mode ----------
// Fallback that needs no adjustment layer: the effects go straight onto the clips either
// side of the cut on the topmost track that has an edit there. Titles above aren't affected.
async function applyToClips(project, seq, recipe, spans, cut, base) {
  const half = base.frameTicks / 2;
  const vCount = await seq.getVideoTrackCount();
  let pair = null;
  for (let v = vCount - 1; v >= 0 && !pair; v--) {
    const tr = await seq.getVideoTrack(v);
    let out = null, inc = null;
    for (const it of await maybe(tr.getTrackItems(CLIP, false))) {
      const s0 = TT.n(await it.getStartTime()), e0 = TT.n(await it.getEndTime());
      if (Math.abs(e0 - cut) < half) out = it;
      else if (Math.abs(s0 - cut) < half) inc = it;
      else if (s0 < cut - half && e0 > cut + half) out = inc = it; // playhead mid-clip
    }
    if (out || inc) pair = { v, out, inc };
  }
  if (!pair) throw new Error("No clip at the playhead. Put the playhead on a cut between two clips.");
  const items = pair.out === pair.inc ? [pair.out] : [pair.out, pair.inc].filter(Boolean);
  for (const item of items) {
    const s0 = TT.n(await item.getStartTime()), e0 = TT.n(await item.getEndTime());
    const inPt = TT.n(await item.getInPoint());
    log(` V${pair.v + 1}: ${await item.getName()}`);
    for (let i = 0; i < recipe.layers.length; i++) {
      const sp = spans[i];
      const ws = Math.max(sp.s, (s0 - cut) / TPS), we = Math.min(sp.e, (e0 - cut) / TPS);
      if (we <= ws) continue;
      const wsTicks = cut + ws * TPS;
      const timeBase = settings.seqTime ? wsTicks : inPt + (wsTicks - s0);
      await applyEffects(project, item, recipe.layers[i], { ...base, timeBase, window: [ws, we] });
    }
  }
}

// ---------- library ----------
let library = [];      // index entries
let recipes = {};      // id -> recipe
let selectedId = null;
const ui = { tab: "all", hoverId: null, seqFps: 25, frames: null, busy: false };
const store = {
  get: (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
};
let favs = new Set(store.get("tl.favs", []));
let recent = store.get("tl.recent", []);

async function cacheFolder() { return lfs.getDataFolder(); }
async function readCache(name) {
  try { const f = await (await cacheFolder()).getEntry(name); return JSON.parse(await f.read()); } catch (e) { return null; }
}
async function writeCache(name, obj) {
  try { const f = await (await cacheFolder()).createFile(name, { overwrite: true }); await f.write(JSON.stringify(obj)); } catch (e) {}
}

async function syncLibrary() {
  $("libStatus").textContent = "Syncing…";
  try {
    const res = await fetch(settings.libUrl + "index.json?t=" + Date.now());
    if (!res.ok) throw new Error("HTTP " + res.status);
    const index = await res.json();
    if (index.minPluginVersion && cmpVer(index.minPluginVersion, PLUGIN_VERSION) > 0) {
      toast(`Library needs panel ${index.minPluginVersion}. Update to see everything.`, "err");
    }
    await writeCache("index.json", index);
    library = index.transitions;
    const cached = (await readCache("recipes.json")) || {};
    for (const e of library) if (cached[e.id] && cached[e.id].version !== e.version) delete cached[e.id];
    recipes = cached;
    $("libStatus").textContent = `${library.length} transitions · synced ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  } catch (e) {
    const index = await readCache("index.json");
    if (index) { library = index.transitions; recipes = (await readCache("recipes.json")) || {}; }
    $("libStatus").textContent = `Offline · ${library.length} cached`;
    log("sync failed: " + e.message);
  }
  if (!selectedId && library.length) selectedId = (recent.find(id => library.some(e => e.id === id))) || library[0].id;
  renderCategories();
  renderGrid();
  updateDuration(true);
}

async function loadRecipe(id) {
  if (recipes[id]) return recipes[id];
  const entry = library.find(e => e.id === id);
  if (!entry) throw new Error("Unknown transition " + id);
  const res = await fetch(settings.libUrl + entry.file + "?v=" + entry.version);
  if (!res.ok) throw new Error(`download ${entry.file}: HTTP ${res.status}`);
  const r = await res.json();
  if (r.schema !== 1) throw new Error(`${r.name} needs a newer panel`);
  recipes[id] = r;
  await writeCache("recipes.json", recipes);
  return r;
}

function cmpVer(a, b) {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}

// ---------- UI ----------
function toast(msg, kind) {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast" + (kind ? " " + kind : "");
}

function visibleEntries() {
  const q = $("search").value.trim().toLowerCase();
  const cat = $("category").value;
  let list = library.slice();
  if (ui.tab === "favs") list = list.filter(e => favs.has(e.id));
  if (ui.tab === "recent") list = recent.map(id => list.find(e => e.id === id)).filter(Boolean);
  if (cat) list = list.filter(e => e.category === cat);
  if (q) list = list.filter(e => (e.name + " " + e.category + " " + (e.tags || []).join(" ")).toLowerCase().includes(q));
  if (ui.tab !== "recent") {
    const sort = $("sort").value;
    if (sort === "az") list.sort((a, b) => a.name.localeCompare(b.name));
    else if (sort === "short") list.sort((a, b) => a.duration - b.duration);
    else list.sort((a, b) => (b.added || "").localeCompare(a.added || "") || library.indexOf(b) - library.indexOf(a));
  }
  return list;
}

function renderCategories() {
  const sel = $("category"), cur = sel.value;
  const cats = [...new Set(library.map(e => e.category))].sort();
  sel.innerHTML = '<option value="">All categories</option>' + cats.map(c => `<option value="${c}">${c}</option>`).join("");
  sel.value = cats.includes(cur) ? cur : "";
}

function cardWidth() {
  const g = $("grid");
  const avail = (g.clientWidth || 320) - 26;             // padding + scrollbar
  const cols = avail > 620 ? 4 : avail > 400 ? 3 : 2;
  return { cols, w: Math.floor(avail / cols) - 8 };
}

const cards = new Map(); // id -> card state

function renderGrid() {
  stopPreview();
  const grid = $("grid");
  grid.innerHTML = "";
  cards.clear();
  const list = visibleEntries();
  $("count").textContent = list.length ? String(list.length) : "";
  const empty = $("empty");
  if (!list.length) {
    empty.textContent = ui.tab === "favs" ? "No favourites yet. Click the star on a transition to keep it here."
      : ui.tab === "recent" ? "Transitions you apply will show up here." : "No transitions match.";
    empty.classList.remove("hidden");
  } else empty.classList.add("hidden");

  // Rows are built by hand: Premiere's panel engine doesn't wrap flex items reliably.
  const { cols, w } = cardWidth();
  const h = Math.round(w * 9 / 16);
  let row = null;
  list.forEach((e, i) => {
    if (i % cols === 0) { row = document.createElement("div"); row.className = "grid-row"; grid.appendChild(row); }
    const card = document.createElement("div");
    card.className = "card" + (e.id === selectedId ? " selected" : "");
    card.style.width = w + "px";
    const thumb = document.createElement("div");
    thumb.className = "thumb";
    thumb.style.width = w + "px";
    thumb.style.height = h + "px";
    if (e.frames) {
      const poster = document.createElement("img");
      poster.className = "poster";
      poster.style.width = w + "px"; poster.style.height = h + "px";
      poster.src = frameUrl(e, e.frames.poster);
      thumb.appendChild(poster);
    }
    const badge = document.createElement("div");
    badge.className = "badge";
    badge.textContent = e.category;
    thumb.appendChild(badge);
    const star = document.createElement("div");
    star.className = "star";
    const si = document.createElement("img");
    si.src = favs.has(e.id) ? "icons/star-on@2x.png" : "icons/star@2x.png";
    star.appendChild(si);
    star.addEventListener("click", ev => { ev.stopPropagation(); toggleFav(e.id); });
    thumb.appendChild(star);
    card.appendChild(thumb);
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = e.name;
    card.appendChild(name);

    card.addEventListener("click", () => select(e.id));
    card.addEventListener("dblclick", () => { select(e.id); doInsert(); });
    const enter = () => { if (ui.hoverId !== e.id) { ui.hoverId = e.id; syncPreview(); } };
    const leave = () => { if (ui.hoverId === e.id) { ui.hoverId = null; syncPreview(); } };
    card.addEventListener("mouseenter", enter); card.addEventListener("mouseover", enter);
    card.addEventListener("mouseleave", leave);
    row.appendChild(card);
    cards.set(e.id, { el: card, thumb, entry: e, w, h, stack: null, video: null, frame: 0 });
  });
  syncPreview();
}

function frameUrl(e, i) {
  return settings.libUrl + e.frames.dir + String(i).padStart(3, "0") + ".jpg?v=" + e.version;
}

// ---------- previews ----------
// One card plays at a time: the hovered one, otherwise the selected one.
// "video" overlays the MP4; "frames" preloads the frame JPEGs as a stack of images and
// shows one at a time. Auto tries video once and falls back to frames if it doesn't play.
let videoOK = null;           // null = untested, true/false after the first try
let playing = null;           // card state currently playing
let timer = null;

function previewStyle() {
  const pref = store.get("tl.preview", "auto");
  if (pref === "video") return "video";
  if (pref === "frames") return "frames";
  return videoOK === false ? "frames" : "video";
}

function stopPreview() {
  if (timer) { clearInterval(timer); timer = null; }
  if (playing) {
    if (playing.stack) playing.stack.style.display = "none";
    if (playing.video) { try { playing.video.pause(); } catch (e) {} playing.video.style.display = "none"; }
  }
  playing = null;
}

function syncPreview() {
  const c = cards.get(ui.hoverId || selectedId);
  if (c === playing) return;
  stopPreview();
  if (!c || !c.entry.frames) return;
  playing = c;
  if (previewStyle() === "video" && c.entry.preview) playVideo(c);
  else playFrames(c);
}

function playVideo(c) {
  if (!c.video) {
    let v;
    try { v = document.createElement("video"); } catch (e) { v = null; }
    if (!v || typeof v.play !== "function") { videoOK = false; return playFrames(c); }
    v.muted = true; v.loop = true; v.autoplay = true;
    v.setAttribute("muted", ""); v.setAttribute("loop", ""); v.setAttribute("playsinline", "");
    v.style.width = c.w + "px"; v.style.height = c.h + "px";
    v.src = settings.libUrl + c.entry.preview + "?v=" + c.entry.version;
    c.thumb.insertBefore(v, c.thumb.children[1] || null);
    c.video = v;
    if (videoOK === null) {
      let ok = false;
      v.addEventListener("playing", () => { ok = true; videoOK = true; });
      v.addEventListener("timeupdate", () => { ok = true; videoOK = true; });
      v.addEventListener("error", () => { if (!ok) fallback(); });
      setTimeout(() => { if (!ok) fallback(); }, 2500);
      const fallback = () => {
        if (videoOK) return;
        videoOK = false;
        log("video previews unavailable here; using frames");
        if (c.video) { c.video.remove(); c.video = null; }
        if (playing === c) { playing = null; syncPreview(); }
      };
    }
  }
  c.video.style.display = "block";
  try { c.video.currentTime = 0; const p = c.video.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
}

function playFrames(c) {
  const f = c.entry.frames;
  if (!c.stack) {
    const stack = document.createElement("div");
    stack.className = "stack";
    stack.style.width = c.w + "px"; stack.style.height = c.h + "px";
    c.imgs = [];
    for (let i = 0; i < f.frames; i++) {
      const im = document.createElement("img");
      im.className = "frame";
      im.style.width = c.w + "px"; im.style.height = c.h + "px";
      im.style.display = "none";
      im.src = frameUrl(c.entry, i);
      stack.appendChild(im);
      c.imgs.push(im);
    }
    c.thumb.insertBefore(stack, c.thumb.children[1] || null);
    c.stack = stack;
  }
  c.stack.style.display = "block";
  c.imgs[c.frame].style.display = "block";
  timer = setInterval(() => {
    const prev = c.frame;
    c.frame = (c.frame + 1) % f.frames;
    c.imgs[c.frame].style.display = "block";
    c.imgs[prev].style.display = "none";
  }, Math.round(1000 / f.fps));
}

function select(id) {
  if (selectedId === id) return;
  const prev = cards.get(selectedId);
  if (prev) prev.el.className = "card";
  selectedId = id;
  const c = cards.get(id);
  if (c) c.el.className = "card selected";
  syncPreview();
  updateDuration(true);
}

function toggleFav(id) {
  favs.has(id) ? favs.delete(id) : favs.add(id);
  store.set("tl.favs", [...favs]);
  renderGrid();
}

// Duration is shown in frames of the active sequence; it maps to a speed multiplier.
function naturalFrames() {
  const e = library.find(x => x.id === selectedId);
  return e ? Math.max(2, Math.round(e.duration * ui.seqFps)) : 15;
}
async function refreshFps() {
  try {
    const project = await ppro.Project.getActiveProject();
    const seq = project && await project.getActiveSequence();
    if (seq) ui.seqFps = +(TPS / await frameTicksOf(seq)).toFixed(3);
  } catch (e) {}
}
async function updateDuration(reset) {
  await refreshFps();
  const n = naturalFrames();
  const sl = $("duration");
  const lo = Math.max(2, Math.round(n * 0.4)), hi = Math.round(n * 2.5);
  sl.setAttribute("min", String(lo)); sl.setAttribute("max", String(hi)); sl.min = lo; sl.max = hi;
  if (reset) { sl.setAttribute("value", String(n)); sl.value = n; }
  showDuration();
}
function showDuration() {
  const v = Number($("duration").value);
  const n = naturalFrames();
  $("durationLabel").textContent = `${v} frames`;
  $("applyLabel").textContent = selectedId ? `Apply ${(library.find(e => e.id === selectedId) || {}).name || ""}` : "Apply at playhead";
  ui.frames = v;
  $("duration").title = v === n ? "Default length" : `${(v / n).toFixed(2)}× default length`;
}
function currentSpeed() {
  const n = naturalFrames();
  return (Number($("duration").value) || n) / n;
}

async function doInsert() {
  if (ui.busy) return;
  if (!selectedId) { toast("Pick a transition first.", "err"); return; }
  ui.busy = true;
  $("apply").classList.add("busy");
  toast("Applying…");
  try {
    await insertTransition(selectedId);
    recent = [selectedId, ...recent.filter(id => id !== selectedId)].slice(0, 16);
    store.set("tl.recent", recent);
    const e = library.find(x => x.id === selectedId);
    toast(`✓ ${e ? e.name : "Transition"} applied`, "ok");
    if (ui.tab === "recent") renderGrid();
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    log("✗ " + msg);
    toast(msg, "err");
  } finally {
    ui.busy = false;
    $("apply").classList.remove("busy");
  }
}

// ---------- tools ----------
async function exportCatalogue() {
  log("\nReading effects…");
  const m = await ppro.VideoFilterFactory.getMatchNames();
  const d = await ppro.VideoFilterFactory.getDisplayNames();
  const out = { premiere: uxp.host && uxp.host.version, plugin: PLUGIN_VERSION, exported: new Date().toISOString(), effects: [] };
  for (let i = 0; i < m.length; i++) {
    const e = { matchName: m[i], displayName: d[i], params: [] };
    try {
      const c = await ppro.VideoFilterFactory.createComponent(m[i]);
      for (let p = 0; p < await maybe(c.getParamCount()); p++) {
        const prm = await maybe(c.getParam(p));
        const rec = { index: p, name: prm.displayName };
        try { rec.keyframes = await prm.areKeyframesSupported(); } catch (x) {}
        e.params.push(rec);
      }
    } catch (x) { e.error = x.message; }
    out.effects.push(e);
  }
  const file = await lfs.getFileForSaving("effect-catalogue.json", { types: ["json"] });
  if (!file) return;
  await file.write(JSON.stringify(out, null, 1));
  log(`✓ ${out.effects.length} effects saved to ${file.nativePath}`);
}

// Turn a hand-built adjustment layer into a recipe (playhead = cut). Keyed params are
// sampled every frame, since UXP can't read bezier handles.
async function captureSelection() {
  const project = await ppro.Project.getActiveProject();
  const seq = await project.getActiveSequence();
  const sel = await seq.getSelection();
  const items = await maybe(sel.getTrackItems());
  const item = items && items[0];
  if (!item || !item.getComponentChain) throw new Error("Select one video clip on the timeline first");
  const frameTicks = await frameTicksOf(seq);
  const cut = TT.n(await seq.getPlayerPosition());
  const start = TT.n(await item.getStartTime()), end = TT.n(await item.getEndTime()), inPt = TT.n(await item.getInPoint());
  const sec = t => +((t - cut) / TPS).toFixed(4);
  let w = 1920, h = 1080;
  try { const r = await seq.getFrameSize(); w = r.width; h = r.height; } catch (e) {}

  const chain = await item.getComponentChain();
  const effects = [];
  for (let c = 0; c < await maybe(chain.getComponentCount()); c++) {
    const comp = await maybe(chain.getComponentAtIndex(c));
    const fx = { matchName: await comp.getMatchName(), displayName: await comp.getDisplayName(), params: [] };
    for (let p = 0; p < await maybe(comp.getParamCount()); p++) {
      const prm = await maybe(comp.getParam(p));
      const rec = { name: prm.displayName, index: p };
      const norm = v => Array.isArray(v) ? (Math.abs(v[0]) > 2 || Math.abs(v[1]) > 2 ? { x: v[0] / w, y: v[1] / h } : { x: v[0], y: v[1] }) : v;
      try {
        if (await maybe(prm.isTimeVarying())) {
          rec.keys = [];
          for (let t = start; t <= end; t += frameTicks) {
            const mt = settings.seqTime ? t : inPt + (t - start);
            rec.keys.push({ t: sec(t), v: norm((await prm.getValueAtTime(TT.ticks(mt))).value) });
          }
        } else {
          rec.value = norm((await prm.getValueAtTime(TT.ticks(inPt))).value);
        }
        if ((rec.value && typeof rec.value === "object") || (rec.keys && typeof rec.keys[0].v === "object")) rec.unit = "frame";
        fx.params.push(rec);
      } catch (e) { /* unreadable param: skip */ }
    }
    effects.push(fx);
  }
  const name = (await item.getName()) || "Captured";
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "captured";
  const recipe = { schema: 1, id, version: 1, name, category: "Captured", tags: [], description: "Captured from Premiere.",
    durationIn: +((cut - start) / TPS).toFixed(4), durationOut: +((end - cut) / TPS).toFixed(4),
    layers: [{ type: "adjustment", effects }] };
  const file = await lfs.getFileForSaving(id + ".json", { types: ["json"] });
  if (!file) return;
  await file.write(JSON.stringify(recipe, null, 2));
  log(`✓ captured ${effects.length} effect(s) to ${file.nativePath}. Send it over and it can go in the library.`);
}

// ---------- wiring ----------
for (const t of document.querySelectorAll(".tab")) {
  t.addEventListener("click", () => {
    ui.tab = t.getAttribute("data-tab");
    for (const o of document.querySelectorAll(".tab")) o.classList.toggle("active", o === t);
    renderGrid();
  });
}
$("search").addEventListener("input", renderGrid);
$("category").addEventListener("change", renderGrid);
$("sort").addEventListener("change", renderGrid);
$("duration").addEventListener("input", showDuration);
$("apply").addEventListener("click", doInsert);
$("openSettings").addEventListener("click", () => $("settings").classList.remove("hidden"));
$("closeSettings").addEventListener("click", () => $("settings").classList.add("hidden"));
$("sync").addEventListener("click", syncLibrary);
$("catalogue").addEventListener("click", () => exportCatalogue().catch(e => log("✗ " + e.message)));
$("capture").addEventListener("click", () => captureSelection().catch(e => log("✗ " + e.message)));
$("clearLog").addEventListener("click", () => { $("log").textContent = ""; });
$("seqTime").checked = settings.seqTime;
$("seqTime").addEventListener("change", e => { settings.seqTime = e.target.checked; });
$("mode").value = store.get("tl.mode", "auto");
$("sort").value = store.get("tl.sort", "newest");
$("sort").addEventListener("change", e => store.set("tl.sort", e.target.value));
$("previewStyle").value = store.get("tl.preview", "auto");
$("previewStyle").addEventListener("change", e => { store.set("tl.preview", e.target.value); videoOK = null; renderGrid(); });
$("mode").addEventListener("change", e => store.set("tl.mode", e.target.value));
$("libUrl").value = settings.libUrl;
$("libUrl").addEventListener("change", e => { settings.libUrl = e.target.value.trim() || DEFAULT_LIB; syncLibrary(); });
$("version").textContent = "GRAPS Transitions " + PLUGIN_VERSION;

document.addEventListener("keydown", e => {
  const typing = document.activeElement && document.activeElement.tagName === "INPUT" && document.activeElement.type === "text";
  if (e.key === "/" && !typing) { e.preventDefault(); $("search").focus(); }
  else if (e.key === "Escape") { $("search").value = ""; renderGrid(); }
  else if (e.key === "Enter") { e.preventDefault(); doInsert(); }
});
let resizeTimer = null;
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(renderGrid, 120); });

syncLibrary();
