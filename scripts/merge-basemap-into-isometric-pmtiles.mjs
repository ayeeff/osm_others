#!/usr/bin/env node
/**
 * scripts/merge-basemap-into-isometric-pmtiles.mjs
 *
 * Merges sub-minZoom (< 12) + missing z12..z14 basemap tiles from `<slug>.pmtiles`
 * (styled in the Isometric Metro Skirt palette) into `<slug>-<style>.pmtiles`,
 * preserving 100% of existing AI CBD and patched suburb tiles (z14..z16) and
 * cleanly compositing existing z14 AI tiles over z12/z13 base tiles.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { FileSource, PMTiles, tileIdToZxy } from "pmtiles";
import { writePmtilesV3, verifyPmtilesV3 } from "./lib/pmtiles-v3-writer.mjs";
import { renderStyledBasemapTiles } from "./lib/pmtiles-merge-render.mjs";

const args = process.argv.slice(2);
const flag = (k, def) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : true) : def;
};

const SLUG = String(flag("slug", "melbourne")).toLowerCase();
const STYLE = String(flag("style", "isometric")).toLowerCase();
const MIN_ZOOM = Number(flag("min-zoom", 8));
const DO_UPLOAD = String(flag("upload", "true")) !== "false";

async function streamToFile(body, outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const chunks = [];
  for await (const c of body) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  fs.writeFileSync(outPath, Buffer.concat(chunks));
}

async function downloadFirst(s3, keys, outPath) {
  for (const key of keys) {
    try {
      console.log(`Downloading r2:globe/${key}...`);
      const obj = await s3.send(new GetObjectCommand({ Bucket: "globe", Key: key }));
      await streamToFile(obj.Body, outPath);
      console.log(`  Saved ${(fs.statSync(outPath).size / 1024 / 1024).toFixed(2)} MB`);
      return outPath;
    } catch (e) {
      console.log(`  Not at ${key} (${e?.name || e?.message})`);
    }
  }
  return null;
}

async function enumerateTiles(pmPath) {
  const buf = fs.readFileSync(pmPath);
  const pm = new PMTiles(new FileSource(new Blob([buf])));
  const h = await pm.getHeader();
  const meta = await pm.getMetadata().catch(() => ({}));
  const entriesList = [];
  const root = await pm.cache.getDirectory(pm.source, h.rootDirectoryOffset, h.rootDirectoryLength, h);
  for (const e of root) {
    const entries = e.runLength === 0
      ? await pm.cache.getDirectory(pm.source, h.leafDirectoryOffset + e.offset, e.length, h)
      : [e];
    for (const le of entries) {
      if (le.runLength === 0) continue;
      for (let i = 0; i < le.runLength; i++) entriesList.push(tileIdToZxy(le.tileId + i));
    }
  }
  return { pm, h, meta, coords: entriesList };
}

function tileBounds(z, x, y) {
  const n = 2 ** z;
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const north = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  const south = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n))) * 180) / Math.PI;
  return [west, south, east, north];
}

async function compositeAiOverBase(baseTileMap, aiZ14Map, targetZoom) {
  const div = 2 ** (14 - targetZoom);
  const cellPx = 512 / div;
  const buckets = new Map();
  for (const t of aiZ14Map.values()) {
    const px = Math.floor(t.x / div);
    const py = Math.floor(t.y / div);
    const bk = `${targetZoom}/${px}/${py}`;
    if (!buckets.has(bk)) buckets.set(bk, { px, py, children: [] });
    buckets.get(bk).children.push({ dx: t.x - px * div, dy: t.y - py * div, data: t.data });
  }
  let patched = 0;
  for (const [bk, info] of buckets.entries()) {
    const baseRec = baseTileMap.get(bk);
    const comps = [];
    for (const ch of info.children) {
      const resized = await sharp(ch.data).resize(cellPx, cellPx, { kernel: "lanczos3" }).toBuffer();
      comps.push({ input: resized, left: ch.dx * cellPx, top: ch.dy * cellPx });
    }
    const baseImg = baseRec
      ? sharp(baseRec.data).resize(512, 512)
      : sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 221, g: 213, b: 194, alpha: 1 } } });
    const outBuf = await baseImg.composite(comps).webp({ quality: 88 }).toBuffer();
    baseTileMap.set(bk, { z: targetZoom, x: info.px, y: info.py, data: outBuf });
    patched++;
  }
  console.log(`  Composited ${patched} z${targetZoom} parent tiles with existing AI z14 children`);
}

async function main() {
  const accountId = process.env.CF_ACCOUNT_ID || process.env.R2_DATALAKE_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || process.env.R2_DATALAKE_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || process.env.R2_DATALAKE_SECRET_ACCESS_KEY;
  if (!accountId || !accessKeyId || !secretAccessKey) throw new Error("Missing R2 credentials in environment");

  const s3 = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });

  const workDir = path.join(os.tmpdir(), "pmtiles-merge", SLUG);
  const isoPath = await downloadFirst(s3, [`data/${SLUG}-2d/${SLUG}-${STYLE}.pmtiles`], path.join(workDir, `${SLUG}-${STYLE}.orig.pmtiles`));
  const basePath = await downloadFirst(s3, [`data/${SLUG}-2d/${SLUG}.pmtiles`, `basemaps/${SLUG}.pmtiles`], path.join(workDir, `${SLUG}.pmtiles`));
  const terrainPath = await downloadFirst(s3, [`basemaps/${SLUG}-terrain.pmtiles`, `data/${SLUG}-2d/${SLUG}-terrain.pmtiles`], path.join(workDir, `${SLUG}-terrain.pmtiles`));
  if (!isoPath || !basePath) throw new Error(`Missing source PMTiles (iso=${isoPath}, base=${basePath})`);

  console.log("Enumerating existing AI tiles...");
  const iso = await enumerateTiles(isoPath);
  const tileMap = new Map();
  const aiZ14Map = new Map();
  let discardedBlank = 0;
  for (const [z, x, y] of iso.coords) {
    if (z < 14) continue;
    const r = await iso.pm.getZxy(z, x, y);
    if (r && r.data) {
      const buf = Buffer.from(r.data);
      if (z === 14 && buf.byteLength < 4000) {
        try {
          const st = await sharp(buf).stats();
          const c = st.channels;
          const isBlack = c.length >= 3 && c[0].max < 20 && c[1].max < 20 && c[2].max < 20;
          const isTransparent = c.length >= 4 && c[3].max < 20;
          if (isBlack || isTransparent) { discardedBlank++; continue; }
        } catch {}
      }
      const rec = { z, x, y, data: buf };
      tileMap.set(`${z}/${x}/${y}`, rec);
      if (z === 14) aiZ14Map.set(`${x}/${y}`, rec);
    }
  }
  console.log(`Preserved ${tileMap.size} existing non-blank tiles (${aiZ14Map.size} at z14, discarded ${discardedBlank} blank z14 tiles).`);

  console.log("Enumerating vector basemap tiles...");
  const base = await enumerateTiles(basePath);
  const neededByZoom = new Map();
  let z14Bounds = [1e9, 1e9, -1e9, -1e9];
  for (const [z, x, y] of base.coords) {
    if (z < MIN_ZOOM || z > 14) continue;
    if (z === 14) {
      if (x < z14Bounds[0]) z14Bounds[0] = x;
      if (y < z14Bounds[1]) z14Bounds[1] = y;
      if (x > z14Bounds[2]) z14Bounds[2] = x;
      if (y > z14Bounds[3]) z14Bounds[3] = y;
    }
    if (z === 14 && aiZ14Map.has(`${x}/${y}`)) continue;
    if (!neededByZoom.has(z)) neededByZoom.set(z, []);
    neededByZoom.get(z).push({ x, y });
  }

  console.log(`Rendering missing basemap tiles (z${MIN_ZOOM}..z14) in ${STYLE} palette...`);
  await renderStyledBasemapTiles({ basePath, terrainPath, styleKey: STYLE, neededByZoom, outTileMap: tileMap });

  await compositeAiOverBase(tileMap, aiZ14Map, 13);
  await compositeAiOverBase(tileMap, aiZ14Map, 12);

  const sw = tileBounds(14, z14Bounds[0], z14Bounds[3]);
  const ne = tileBounds(14, z14Bounds[2], z14Bounds[1]);
  const fullBounds = z14Bounds[2] >= z14Bounds[0]
    ? [sw[0], sw[1], ne[2], ne[3]]
    : [iso.h.minLon, iso.h.minLat, iso.h.maxLon, iso.h.maxLat];

  const outPath = path.join(workDir, `${SLUG}-${STYLE}.merged.pmtiles`);
  writePmtilesV3(outPath, [...tileMap.values()], {
    minZoom: MIN_ZOOM,
    maxZoom: iso.h.maxZoom || 16,
    tileType: 4,
    bounds: fullBounds,
    centerZoom: iso.h.centerZoom || 16,
    center: [iso.h.centerLon || 144.9646, iso.h.centerLat || -37.8141],
    metadata: {
      ...(iso.meta || {}),
      name: `${SLUG} Full-Metro ${STYLE} (Merged z${MIN_ZOOM}-z${iso.h.maxZoom || 16})`,
      format: "webp",
      type: "baselayer",
    },
  });

  if (SLUG === "melbourne") {
    for (const c of [
      { z: 16, x: 59157, y: 40213 },
      { z: 14, x: 14796, y: 10054 },
      { z: 14, x: 14790, y: 10057 },
      { z: 14, x: 14795, y: 10054 },
      { z: 9, x: 461, y: 313 },
    ]) {
      const info = await verifyPmtilesV3(outPath, c);
      console.log(`Verified ${c.z}/${c.x}/${c.y}: ${info.sampleBytes}B`);
      if (info.sampleBytes < 1800) throw new Error(`Tile ${c.z}/${c.x}/${c.y} looks blank (${info.sampleBytes}B)`);
    }
  }
  const stat = fs.statSync(outPath);
  console.log(`Built ${outPath}: ${(stat.size / 1024 / 1024).toFixed(2)} MB, ${tileMap.size} tiles (z${MIN_ZOOM}..z${iso.h.maxZoom || 16})`);

  if (DO_UPLOAD) {
    const r2Key = `data/${SLUG}-2d/${SLUG}-${STYLE}.pmtiles`;
    console.log(`Uploading to r2:globe/${r2Key}...`);
    await s3.send(new PutObjectCommand({
      Bucket: "globe",
      Key: r2Key,
      Body: fs.readFileSync(outPath),
      ContentType: "application/octet-stream",
      CacheControl: "public, max-age=86400",
    }));
    console.log(`Uploaded r2:globe/${r2Key} (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
