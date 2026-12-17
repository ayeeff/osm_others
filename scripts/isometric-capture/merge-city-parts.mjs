// Merge the per-shard capture artifacts into ONE part of a split merged tree.
//
// The capture script assigns plan task i to shard (i % shards). A "part" is a
// contiguous group of shards, so each part can be rebuilt from just that
// group's shard artifacts: no shard is downloaded twice, and every uploaded
// artifact stays well under the 10 GB per-artifact cap (london's full merged
// tree is ~11.6 GB and would not upload as one artifact).
//
// Usage:
//   node merge-city-parts.mjs --in merged --out out-final --plan plan.json \
//        --shards 20 --part 0 --parts 4
//
// Exit codes:
//   0  the part is complete and has no blank tiles
//   2  blank tiles found
//   3  a tile the plan expects is missing from the shard artifacts
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const sharp = require("sharp");

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const IN = path.resolve(arg("in", "merged"));
const OUT = path.resolve(arg("out", "out-final"));
const PLAN = path.resolve(arg("plan", "plan.json"));
const SHARDS = Math.max(1, parseInt(arg("shards", "1"), 10));
const PART = Math.max(0, parseInt(arg("part", "0"), 10));
const PARTS = Math.max(1, parseInt(arg("parts", "1"), 10));

const plan = JSON.parse(fs.readFileSync(PLAN, "utf8"));

// shard index -> the directory that holds its artifact tree
const shardDirs = new Map();
if (fs.existsSync(IN)) {
  for (const e of fs.readdirSync(IN, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const m = e.name.match(/-shard-(\d+)$/);
    if (m) shardDirs.set(parseInt(m[1], 10), path.join(IN, e.name));
  }
}

const perPart = Math.ceil(SHARDS / PARTS);
const myShards = [];
for (let s = PART * perPart; s < Math.min(SHARDS, (PART + 1) * perPart); s++) myShards.push(s);

const expected = [];
for (let i = 0; i < plan.tasks.length; i++) {
  const shard = i % SHARDS;
  if (!myShards.includes(shard)) continue;
  for (const o of plan.tasks[i].outputs || []) expected.push({ file: o.file, shard });
}
const expByDir = {};
for (const e of expected) {
  const d = e.file.includes("/") ? e.file.split("/")[0] : "_root";
  expByDir[d] = (expByDir[d] || 0) + 1;
}

fs.mkdirSync(OUT, { recursive: true });
const byDir = {};
const missing = [];
const copied = [];
for (const e of expected) {
  const dir = shardDirs.get(e.shard);
  const src = dir ? path.join(dir, e.file) : "";
  if (!src || !fs.existsSync(src)) { missing.push(e.file); continue; }
  const dst = path.join(OUT, e.file);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  copied.push(dst);
  const d = e.file.includes("/") ? e.file.split("/")[0] : "_root";
  byDir[d] = (byDir[d] || 0) + 1;
}

const blanks = [];
let minStd = Infinity;
const CONC = 16;
for (let i = 0; i < copied.length; i += CONC) {
  const batch = copied.slice(i, i + CONC);
  const stats = await Promise.all(batch.map((f) => sharp(f).stats().then((s) => ({
    f, sd: s.channels.reduce((a, c) => a + c.stdev, 0) / s.channels.length,
  })).catch(() => null)));
  for (const s of stats) {
    if (!s) { blanks.push({ file: path.basename(batch[0]), unreadable: true }); continue; }
    minStd = Math.min(minStd, s.sd);
    if (s.sd < 6) blanks.push({ file: path.relative(OUT, s.f), stddev: +s.sd.toFixed(2) });
  }
}

const manifest = {
  mergedAt: new Date().toISOString(),
  city: plan.city,
  scope: plan.scope,
  cameras: plan.camerasRequested,
  part: PART,
  parts: PARTS,
  shards: myShards,
  shardsTotal: SHARDS,
  counts: { actual: byDir, expected: expByDir, tiles: copied.length, missing: missing.length },
  audit: { tilesAudited: copied.length, minStdDev: Number.isFinite(minStd) ? +minStd.toFixed(2) : null, blanks: blanks.length, blankFiles: blanks.slice(0, 40) },
  missingFiles: missing.slice(0, 40),
};
fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 1));

console.log(`part ${PART}/${PARTS} shards [${myShards.join(",")}]  tiles=${copied.length} missing=${missing.length}`);
console.log(`actual  ${JSON.stringify(byDir)}`);
console.log(`expected ${JSON.stringify(expByDir)}`);
console.log(`audit: minStdDev=${manifest.audit.minStdDev} blanks=${blanks.length}`);
if (missing.length) console.error("MISSING: " + JSON.stringify(missing.slice(0, 20)));
if (blanks.length) console.error("BLANK: " + JSON.stringify(blanks.slice(0, 20)));
if (missing.length) process.exit(3);
if (blanks.length) process.exit(2);
