#!/usr/bin/env node
// Validates every recipe in transitions/ and regenerates index.json.
// Usage: node tools/build.js          (validate + write index.json)
//        node tools/build.js --check  (validate only; exit 1 on errors)
const fs = require("fs");
const path = require("path");
const easing = require("../plugin/easing.js");

const ROOT = path.join(__dirname, "..");
const SCHEMA = 1;
const errors = [];
const err = (id, msg) => errors.push(`${id}: ${msg}`);

function checkValue(id, where, v, unit) {
  const ok = typeof v === "number" || typeof v === "boolean" || typeof v === "string" ||
    (v && typeof v === "object" && typeof v.x === "number" && typeof v.y === "number");
  if (!ok) err(id, `${where}: value must be number, boolean, string or {x,y}`);
  if (unit === "frame" && !(v && typeof v === "object" && "x" in v)) err(id, `${where}: unit "frame" needs {x,y} values`);
}

function validate(r, file) {
  const id = r.id || file;
  if (r.schema !== SCHEMA) err(id, `schema must be ${SCHEMA}`);
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(r.id || "")) err(id, "id must be kebab-case");
  if (r.id + ".json" !== file) err(id, `file name must be ${r.id}.json`);
  for (const k of ["name", "category", "description"]) if (!r[k] || typeof r[k] !== "string") err(id, `missing ${k}`);
  if (!Number.isInteger(r.version) || r.version < 1) err(id, "version must be an integer ≥ 1");
  if (!(r.durationIn >= 0) || !(r.durationOut >= 0) || r.durationIn + r.durationOut <= 0) err(id, "durationIn/durationOut must be ≥ 0 and not both 0");
  if (!Array.isArray(r.layers) || !r.layers.length) err(id, "needs at least one layer");
  (r.layers || []).forEach((L, li) => {
    if (L.type !== "adjustment") err(id, `layer ${li}: only "adjustment" layers are supported`);
    const s = L.start ?? -r.durationIn, e = L.end ?? r.durationOut;
    if (s < -r.durationIn - 1e-9 || e > r.durationOut + 1e-9 || e <= s) err(id, `layer ${li}: start/end must sit inside the transition`);
    (L.effects || []).forEach((E, ei) => {
      const w = `layer ${li} effect ${ei}`;
      if (!E.matchName) err(id, `${w}: missing matchName`);
      (E.params || []).forEach((p, pi) => {
        const pw = `${w} param ${p.name || pi}`;
        if (!p.name && p.index === undefined) err(id, `${pw}: needs name or index`);
        if (("value" in p) === ("keys" in p)) err(id, `${pw}: give exactly one of value or keys`);
        if ("value" in p) checkValue(id, pw, p.value, p.unit);
        if (p.keys) {
          if (p.keys.length < 2) err(id, `${pw}: keys need at least 2 entries`);
          p.keys.forEach((k, ki) => {
            checkValue(id, `${pw} key ${ki}`, k.v, p.unit);
            if (ki && k.t <= p.keys[ki - 1].t) err(id, `${pw}: key times must increase`);
            if (k.t < s - 1e-9 || k.t > e + 1e-9) err(id, `${pw}: key at ${k.t}s is outside the layer`);
            try { easing.getEase(k.ease); } catch (x) { err(id, `${pw}: ${x.message}`); }
          });
        }
      });
    });
  });
  (r.audio || []).forEach((a, ai) => {
    if (!a.file || !fs.existsSync(path.join(ROOT, a.file))) err(id, `audio ${ai}: file ${a.file} not found`);
    if (typeof a.t !== "number") err(id, `audio ${ai}: needs t (seconds from cut)`);
  });
}

const files = fs.readdirSync(path.join(ROOT, "transitions")).filter(f => f.endsWith(".json")).sort();
const entries = [];
const ids = new Set();
for (const f of files) {
  let r;
  try { r = JSON.parse(fs.readFileSync(path.join(ROOT, "transitions", f), "utf8")); }
  catch (e) { err(f, "invalid JSON: " + e.message); continue; }
  validate(r, f);
  if (ids.has(r.id)) err(r.id, "duplicate id");
  ids.add(r.id);
  const sprite = `sprites/${r.id}.jpg`, spriteMeta = path.join(ROOT, `sprites/${r.id}.json`);
  const preview = `previews/${r.id}.mp4`, gif = `previews/${r.id}.gif`;
  entries.push({
    id: r.id, name: r.name, category: r.category, tags: r.tags || [], description: r.description,
    version: r.version, duration: +(r.durationIn + r.durationOut).toFixed(3),
    file: `transitions/${f}`,
    sprite: fs.existsSync(path.join(ROOT, sprite)) && fs.existsSync(spriteMeta)
      ? { file: sprite, ...JSON.parse(fs.readFileSync(spriteMeta, "utf8")) } : null,
    preview: fs.existsSync(path.join(ROOT, preview)) ? preview : null,
    gif: fs.existsSync(path.join(ROOT, gif)) ? gif : null,
    added: r.added || null,
    audio: (r.audio || []).map(a => a.file)
  });
}

if (errors.length) {
  console.error("✗ " + errors.length + " problem(s):\n  " + errors.join("\n  "));
  process.exit(1);
}
console.log(`✓ ${entries.length} recipe(s) valid`);
if (!process.argv.includes("--check")) {
  const index = { schema: SCHEMA, minPluginVersion: "0.4.0", updated: new Date().toISOString(), transitions: entries };
  fs.writeFileSync(path.join(ROOT, "index.json"), JSON.stringify(index, null, 2) + "\n");
  console.log("✓ index.json written");
}
