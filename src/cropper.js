'use strict';

/**
 * Photo crop detection using recursive binary space partitioning + Sharp.
 *
 * The detector uses scanner-background RGB distance rather than plain luminance.
 * This is important for old black-and-white photos where bright sky/walls/clothes
 * are close to the scanner bed luminance but still differ in color/paper tone.
 */

const sharp = require('sharp');
const path  = require('path');
const fs    = require('fs');
const { autoRotateFile } = require('./autorotate');

const WORK_SIDE = 1100;  // max long side for work image (faster separator search)
const PADDING   = 24;    // minimum px added around each crop (original res)
const WORK_PADDING = 18; // px added on the work image before scaling back
const MIN_DIM_W = 40;    // minimum width  on work image
const MIN_DIM_H = 40;    // minimum height on work image
const MAX_DEPTH = 7;     // max recursion depth

const DEFAULT_DETECT = {
  colorDistance: 16,
  lumaDelta: 18,
  clearBorderRatio: 0.025,
  minAreaRatio: 0.004,
  sepThreshold: 0.18,
  minFillRatio: 0.08,
};

const DEFAULT_REFERENCE_DETECT = {
  colorDistance: 30,
  lumaDelta: 20,
  clearBorderRatio: 0.015,
};

const MODE_NEGATIVE = 'negative';

// ── background estimation (border mode) ──────────────────────────────────────

/**
 * Estimate background luminance from the image border pixels.
 * Uses histogram mode so edge-touching photos don't skew the result.
 */
function borderModeLuma(data, w, h) {
  const hist = new Int32Array(256);
  const addPx = (x, y) => {
    const o = (y * w + x) * 3;
    const l = Math.round(0.299*data[o] + 0.587*data[o+1] + 0.114*data[o+2]);
    hist[Math.min(255, l)]++;
  };
  // Sample all four border strips (up to 8px wide)
  const strip = Math.min(8, Math.floor(Math.min(w, h) * 0.02));
  for (let i = 0; i < strip; i++) {
    for (let x = 0; x < w; x++) { addPx(x, i); addPx(x, h - 1 - i); }
    for (let y = 0; y < h; y++) { addPx(i, y); addPx(w - 1 - i, y); }
  }
  // Smooth histogram and find peak in the bright range (>100)
  let bestBin = 200, bestCnt = 0;
  for (let l = 100; l <= 255; l++) {
    const cnt = (hist[Math.max(0,l-2)] + hist[Math.max(0,l-1)] + hist[l] +
                 hist[Math.min(255,l+1)] + hist[Math.min(255,l+2)]);
    if (cnt > bestCnt) { bestCnt = cnt; bestBin = l; }
  }
  return bestBin;
}

// ── photo mask ────────────────────────────────────────────────────────────────

function median(values) {
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)];
}

function borderMedianRgb(data, w, h) {
  const samples = [];
  const strip = Math.max(8, Math.round(Math.min(w, h) * 0.025));
  const addPx = (x, y) => {
    const o = (y * w + x) * 3;
    const r = data[o], g = data[o + 1], b = data[o + 2];
    samples.push({ r, g, b, lum: 0.299*r + 0.587*g + 0.114*b });
  };
  for (let i = 0; i < strip; i++) {
    for (let x = 0; x < w; x += 2) { addPx(x, i); addPx(x, h - 1 - i); }
    for (let y = 0; y < h; y += 2) { addPx(i, y); addPx(w - 1 - i, y); }
  }
  const lumas = samples.map(s => s.lum).sort((a, b) => a - b);
  const medianLum = lumas[Math.floor(lumas.length * 0.50)];
  const brightCutoff = lumas[Math.floor(lumas.length * 0.90)];
  const bright = samples.filter(s => s.lum >= brightCutoff);
  const source = medianLum >= 160
    ? samples
    : (bright.length >= samples.length * 0.04 ? bright : samples);
  return [
    median(source.map(s => s.r)),
    median(source.map(s => s.g)),
    median(source.map(s => s.b)),
  ];
}

function buildPhotoMask(rgb, w, h, options) {
  const cfg = { ...DEFAULT_DETECT, ...options };
  const bg = borderMedianRgb(rgb, w, h);
  const bgLum = 0.299*bg[0] + 0.587*bg[1] + 0.114*bg[2];
  const mask = new Uint8Array(w * h);

  for (let i = 0; i < w * h; i++) {
    const o = i * 3;
    const dr = rgb[o] - bg[0];
    const dg = rgb[o + 1] - bg[1];
    const db = rgb[o + 2] - bg[2];
    const colorDist = Math.sqrt(dr*dr + dg*dg + db*db);
    const lum = 0.299*rgb[o] + 0.587*rgb[o+1] + 0.114*rgb[o+2];
    if (colorDist > cfg.colorDistance || lum < bgLum - cfg.lumaDelta) mask[i] = 1;
  }

  // Scanner lid/bed edges often create dark connected noise at the image border.
  const clear = Math.max(0, Math.round(Math.min(w, h) * cfg.clearBorderRatio));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x < clear || y < clear || x >= w - clear || y >= h - clear) {
        mask[y * w + x] = 0;
      }
    }
  }
  return mask;
}

function borderChannelOffsets(rgb, background, w, h) {
  const channelDiffs = [[], [], []];
  const strip = Math.max(4, Math.round(Math.min(w, h) * 0.015));
  const addPx = (x, y) => {
    const o = (y * w + x) * 3;
    channelDiffs[0].push(rgb[o] - background[o]);
    channelDiffs[1].push(rgb[o + 1] - background[o + 1]);
    channelDiffs[2].push(rgb[o + 2] - background[o + 2]);
  };
  for (let i = 0; i < strip; i++) {
    for (let x = 0; x < w; x += 2) { addPx(x, i); addPx(x, h - 1 - i); }
    for (let y = strip; y < h - strip; y += 2) { addPx(i, y); addPx(w - 1 - i, y); }
  }
  return channelDiffs.map(values => median(values));
}

function dilateMask(mask, w, h) {
  const out = new Uint8Array(mask.length);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const p = y * w + x;
      if (mask[p] || mask[p - 1] || mask[p + 1] ||
          mask[p - w] || mask[p + w] || mask[p - w - 1] ||
          mask[p - w + 1] || mask[p + w - 1] || mask[p + w + 1]) {
        out[p] = 1;
      }
    }
  }
  return out;
}

function erodeMask(mask, w, h) {
  const out = new Uint8Array(mask.length);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const p = y * w + x;
      if (mask[p] && mask[p - 1] && mask[p + 1] &&
          mask[p - w] && mask[p + w] && mask[p - w - 1] &&
          mask[p - w + 1] && mask[p + w - 1] && mask[p + w + 1]) {
        out[p] = 1;
      }
    }
  }
  return out;
}

/**
 * Build a foreground mask by comparing a scan with an empty-bed reference.
 * A small global RGB shift is estimated from the border to compensate for
 * scanner auto exposure changes between the two acquisitions.
 */
function buildReferenceMask(rgb, background, w, h, options = {}) {
  const cfg = { ...DEFAULT_REFERENCE_DETECT, ...options };
  const offsets = borderChannelOffsets(rgb, background, w, h);
  const mask = new Uint8Array(w * h);

  for (let i = 0; i < w * h; i++) {
    const o = i * 3;
    const dr = rgb[o] - offsets[0] - background[o];
    const dg = rgb[o + 1] - offsets[1] - background[o + 1];
    const db = rgb[o + 2] - offsets[2] - background[o + 2];
    const colorDist = Math.sqrt(dr*dr + dg*dg + db*db);
    const lumaDelta = Math.abs(0.299*dr + 0.587*dg + 0.114*db);
    if (colorDist > cfg.colorDistance || lumaDelta > cfg.lumaDelta) mask[i] = 1;
  }

  // Closing joins small gaps caused by bright areas inside faded photographs.
  const closed = erodeMask(dilateMask(mask, w, h), w, h);

  applyPickedBackgroundSamples(closed, rgb, background, w, h, offsets, cfg);

  // Scanner/glass edges can form a thin line that touches several otherwise
  // separate photos and turns the entire page into one connected component.
  // Crop padding restores this small excluded margin in the final output.
  const clear = Math.max(2, Math.round(Math.min(w, h) * cfg.clearBorderRatio));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x < clear || y < clear || x >= w - clear || y >= h - clear) {
        closed[y * w + x] = 0;
      }
    }
  }
  return closed;
}

function normalizedBackgroundSamples(options, w, h) {
  if (!Array.isArray(options.backgroundSamples)) return [];
  return options.backgroundSamples
    .slice(0, 12)
    .map(sample => ({ x: Number(sample && sample.x), y: Number(sample && sample.y) }))
    .filter(sample => Number.isFinite(sample.x) && Number.isFinite(sample.y))
    .map(sample => ({
      x: Math.max(0, Math.min(w - 1, Math.round(sample.x * (w - 1)))),
      y: Math.max(0, Math.min(h - 1, Math.round(sample.y * (h - 1)))),
      normalizedX: Math.max(0, Math.min(1, sample.x)),
      normalizedY: Math.max(0, Math.min(1, sample.y)),
    }));
}

function sampleMedianDifference(rgb, background, w, h, offsets, cx, cy) {
  const channels = [[], [], []];
  const radius = 3;
  for (let y = Math.max(0, cy - radius); y <= Math.min(h - 1, cy + radius); y++) {
    for (let x = Math.max(0, cx - radius); x <= Math.min(w - 1, cx + radius); x++) {
      const o = (y * w + x) * 3;
      channels[0].push(rgb[o] - offsets[0] - background[o]);
      channels[1].push(rgb[o + 1] - offsets[1] - background[o + 1]);
      channels[2].push(rgb[o + 2] - offsets[2] - background[o + 2]);
    }
  }
  const center = channels.map(values => median(values));
  const distances = [];
  for (let i = 0; i < channels[0].length; i++) {
    const dr = channels[0][i] - center[0];
    const dg = channels[1][i] - center[1];
    const db = channels[2][i] - center[2];
    distances.push(Math.sqrt(dr*dr + dg*dg + db*db));
  }
  distances.sort((a, b) => a - b);
  return {
    difference: center,
    spread: distances[Math.floor(distances.length * 0.85)] || 0,
  };
}

function applyPickedBackgroundSamples(mask, rgb, background, w, h, offsets, cfg) {
  const samples = normalizedBackgroundSamples(cfg, w, h);
  if (samples.length === 0) return;

  const neighbors = [
    [-1, -1], [0, -1], [1, -1],
    [-1, 0],           [1, 0],
    [-1, 1],  [0, 1],  [1, 1],
  ];

  for (const sample of samples) {
    const measured = sampleMedianDifference(
      rgb, background, w, h, offsets, sample.x, sample.y,
    );
    const configuredTolerance = Number(cfg.sampleTolerance);
    const tolerance = Number.isFinite(configuredTolerance)
      ? Math.max(6, Math.min(60, configuredTolerance))
      : Math.max(12, Math.min(36, Math.max(cfg.colorDistance * 0.55, measured.spread * 2 + 6)));
    const toleranceSquared = tolerance * tolerance;
    const seen = new Uint8Array(w * h);
    const queue = new Int32Array(w * h);
    let read = 0;
    let write = 0;
    const seed = sample.y * w + sample.x;
    queue[write++] = seed;
    seen[seed] = 1;

    while (read < write) {
      const p = queue[read++];
      const x = p % w;
      const y = Math.floor(p / w);
      const o = p * 3;
      const dr = rgb[o] - offsets[0] - background[o] - measured.difference[0];
      const dg = rgb[o + 1] - offsets[1] - background[o + 1] - measured.difference[1];
      const db = rgb[o + 2] - offsets[2] - background[o + 2] - measured.difference[2];
      if (dr*dr + dg*dg + db*db > toleranceSquared) continue;

      mask[p] = 0;
      for (const [dx, dy] of neighbors) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const next = ny * w + nx;
        if (seen[next]) continue;
        seen[next] = 1;
        queue[write++] = next;
      }
    }
  }
}

function describeBackgroundSamples(rgb, w, h, options = {}) {
  return normalizedBackgroundSamples(options, w, h).map(sample => {
    const reds = [], greens = [], blues = [];
    const radius = 2;
    for (let y = Math.max(0, sample.y - radius); y <= Math.min(h - 1, sample.y + radius); y++) {
      for (let x = Math.max(0, sample.x - radius); x <= Math.min(w - 1, sample.x + radius); x++) {
        const o = (y * w + x) * 3;
        reds.push(rgb[o]);
        greens.push(rgb[o + 1]);
        blues.push(rgb[o + 2]);
      }
    }
    return {
      x: sample.normalizedX,
      y: sample.normalizedY,
      r: median(reds),
      g: median(greens),
      b: median(blues),
    };
  });
}

async function createMaskPreviewBuffer(rgb, mask, w, h) {
  const preview = Buffer.from(rgb);
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) continue;
    const o = i * 3;
    preview[o] = 0;
    preview[o + 1] = 255;
    preview[o + 2] = 0;
  }

  return await sharp(preview, { raw: { width: w, height: h, channels: 3 } })
    .png({ compressionLevel: 6 })
    .toBuffer();
}

async function saveMaskPreview(rgb, mask, w, h, outputPath) {
  const preview = await createMaskPreviewBuffer(rgb, mask, w, h);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  await fs.promises.writeFile(outputPath, preview);
}

function connectedRects(mask, w, h, options) {
  const cfg = { ...DEFAULT_DETECT, ...options };
  const seen = new Uint8Array(w * h);
  const queue = [];
  const rects = [];
  const minArea = w * h * cfg.minAreaRatio;

  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || seen[i]) continue;

    let x = i % w, y = Math.floor(i / w);
    let x0 = x, y0 = y, x1 = x, y1 = y, count = 0;
    queue.length = 0;
    queue.push(i);
    seen[i] = 1;

    for (let qi = 0; qi < queue.length; qi++) {
      const p = queue[qi];
      x = p % w; y = Math.floor(p / w);
      count++;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;

      const neighbors = [p - 1, p + 1, p - w, p + w];
      for (const n of neighbors) {
        if (n < 0 || n >= w * h || seen[n] || !mask[n]) continue;
        if ((p % w === 0 && n === p - 1) || (p % w === w - 1 && n === p + 1)) continue;
        seen[n] = 1;
        queue.push(n);
      }
    }

    const rw = x1 - x0 + 1;
    const rh = y1 - y0 + 1;
    if (count >= minArea && rw >= MIN_DIM_W && rh >= MIN_DIM_H) {
      rects.push({ x: x0, y: y0, x2: x1, y2: y1 });
    }
  }
  return rects;
}

function rectArea(rect) {
  return Math.max(0, rect.x2 - rect.x + 1) * Math.max(0, rect.y2 - rect.y + 1);
}

function rectIntersectionArea(a, b) {
  const iw = Math.min(a.x2, b.x2) - Math.max(a.x, b.x) + 1;
  const ih = Math.min(a.y2, b.y2) - Math.max(a.y, b.y) + 1;
  return iw > 0 && ih > 0 ? iw * ih : 0;
}

function axisOverlap(a0, a1, b0, b1) {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0) + 1);
}

function axisGap(a0, a1, b0, b1) {
  if (a1 < b0) return b0 - a1 - 1;
  if (b1 < a0) return a0 - b1 - 1;
  return 0;
}

function shouldMergePhotoRects(a, b, nearGap) {
  const aArea = rectArea(a);
  const bArea = rectArea(b);
  const intersection = rectIntersectionArea(a, b);
  if (intersection / Math.max(1, Math.min(aArea, bArea)) >= 0.12) return true;

  const aw = a.x2 - a.x + 1, ah = a.y2 - a.y + 1;
  const bw = b.x2 - b.x + 1, bh = b.y2 - b.y + 1;
  const xOverlap = axisOverlap(a.x, a.x2, b.x, b.x2);
  const yOverlap = axisOverlap(a.y, a.y2, b.y, b.y2);
  const xGap = axisGap(a.x, a.x2, b.x, b.x2);
  const yGap = axisGap(a.y, a.y2, b.y, b.y2);

  // Bright monochrome regions can cut one physical photo into nearby islands.
  // Join only along an axis with strong overlap, so separate laid-out photos
  // with a visible scanner-bed corridor remain independent.
  if (xOverlap / Math.max(1, Math.min(aw, bw)) >= 0.60 && yGap <= nearGap) return true;
  if (yOverlap / Math.max(1, Math.min(ah, bh)) >= 0.60 && xGap <= nearGap) return true;
  return false;
}

function mergePhotoRects(rects, w, h) {
  const nearGap = Math.max(4, Math.round(Math.min(w, h) * 0.015));
  const result = rects.map(r => ({ ...r }));
  let changed = true;

  while (changed) {
    changed = false;
    outer:
    for (let i = 0; i < result.length; i++) {
      for (let j = i + 1; j < result.length; j++) {
        if (!shouldMergePhotoRects(result[i], result[j], nearGap)) continue;
        result[i] = {
          x: Math.min(result[i].x, result[j].x),
          y: Math.min(result[i].y, result[j].y),
          x2: Math.max(result[i].x2, result[j].x2),
          y2: Math.max(result[i].y2, result[j].y2),
        };
        result.splice(j, 1);
        changed = true;
        break outer;
      }
    }
  }
  return result;
}

function removeReferenceFragments(rects, w, h) {
  const imageArea = w * h;
  return rects.filter((rect) => {
    const rw = rect.x2 - rect.x + 1;
    const rh = rect.y2 - rect.y + 1;
    const aspect = Math.max(rw, rh) / Math.max(1, Math.min(rw, rh));
    // Suppress narrow bands produced by a single surviving line/edge inside a
    // washed-out photograph, while retaining ordinary panoramic photographs.
    return !(aspect > 6.0 && rectArea(rect) < imageArea * 0.14);
  });
}

function removeScannerFrameComponents(rects, w, h) {
  if (rects.length <= 1) return rects;
  const edge = Math.max(3, Math.round(Math.min(w, h) * 0.02));
  const imageArea = w * h;
  return rects.filter((rect) => {
    const touchesLeft = rect.x <= edge;
    const touchesRight = rect.x2 >= w - 1 - edge;
    const touchesTop = rect.y <= edge;
    const touchesBottom = rect.y2 >= h - 1 - edge;
    const spansOppositeEdges = (touchesLeft && touchesRight) || (touchesTop && touchesBottom);
    return !(spansOppositeEdges && rectArea(rect) > imageArea * 0.65);
  });
}

function findBestColorSep(profile, lo, hi, options) {
  const cfg = { ...DEFAULT_DETECT, ...options };
  const margin = Math.round((hi - lo) * 0.06);
  const start = lo + margin;
  const end = hi - margin;
  if (end <= start) return null;

  let best = null;
  let inSep = false, sepStart = 0;
  for (let i = start; i <= end + 1; i++) {
    const f = i <= end ? profile[i] : cfg.sepThreshold + 1;
    if (f <= cfg.sepThreshold) {
      if (!inSep) { inSep = true; sepStart = i; }
    } else if (inSep) {
      const len = i - sepStart;
      if (len >= 2) {
        let sum = 0;
        for (let j = sepStart; j < i; j++) sum += profile[j];
        const score = sum / len;
        const candidate = { mid: Math.round((sepStart + i - 1) / 2), len, score };
        if (!best || candidate.len > best.len || (candidate.len === best.len && candidate.score < best.score)) {
          best = candidate;
        }
      }
      inSep = false;
    }
  }
  return best;
}

function splitColorRect(mask, w, rect, depth, out, options) {
  const cfg = { ...DEFAULT_DETECT, ...options };
  const rw = rect.x2 - rect.x + 1;
  const rh = rect.y2 - rect.y + 1;
  const fg = rectFgCount(mask, w, rect.x, rect.y, rect.x2, rect.y2);
  if (fg / (rw * rh) < cfg.minFillRatio) return;

  if (depth >= MAX_DEPTH || rw < MIN_DIM_W * 2 || rh < MIN_DIM_H * 2) {
    out.push(rect);
    return;
  }

  const rowProf = new Float32Array(rect.y2 + 1);
  for (let y = rect.y; y <= rect.y2; y++) rowProf[y] = rowFgFrac(mask, w, y, rect.x, rect.x2);
  const colProf = new Float32Array(rect.x2 + 1);
  for (let x = rect.x; x <= rect.x2; x++) colProf[x] = colFgFrac(mask, w, x, rect.y, rect.y2);

  const rowSep = findBestColorSep(rowProf, rect.y, rect.y2, cfg);
  const colSep = findBestColorSep(colProf, rect.x, rect.x2, cfg);
  if (!rowSep && !colSep) {
    out.push(rect);
    return;
  }

  const useRow = rowSep && (!colSep || rowSep.len >= colSep.len);
  if (useRow) {
    splitColorRect(mask, w, { x: rect.x, y: rect.y, x2: rect.x2, y2: rowSep.mid }, depth + 1, out, cfg);
    splitColorRect(mask, w, { x: rect.x, y: rowSep.mid + 1, x2: rect.x2, y2: rect.y2 }, depth + 1, out, cfg);
  } else {
    splitColorRect(mask, w, { x: rect.x, y: rect.y, x2: colSep.mid, y2: rect.y2 }, depth + 1, out, cfg);
    splitColorRect(mask, w, { x: colSep.mid + 1, y: rect.y, x2: rect.x2, y2: rect.y2 }, depth + 1, out, cfg);
  }
}

function findWhitespaceSep(profile, lo, hi) {
  const margin = Math.round((hi - lo) * 0.04);
  const start = lo + margin;
  const end = hi - margin;
  if (end <= start) return null;

  for (const threshold of [0.015, 0.035, 0.07, 0.12, 0.18]) {
    let best = null;
    let inSep = false, sepStart = 0;
    for (let i = start; i <= end + 1; i++) {
      const ok = i <= end && profile[i] <= threshold;
      if (ok && !inSep) {
        inSep = true;
        sepStart = i;
      } else if (!ok && inSep) {
        const len = i - sepStart;
        if (len >= 2) {
          let sum = 0;
          for (let j = sepStart; j < i; j++) sum += profile[j];
          const candidate = {
            mid: Math.round((sepStart + i - 1) / 2),
            len,
            score: sum / len,
          };
          if (!best || candidate.len > best.len || (candidate.len === best.len && candidate.score < best.score)) {
            best = candidate;
          }
        }
        inSep = false;
      }
    }
    if (best) return best;
  }
  return null;
}

function splitRectOnWhitespace(mask, w, rect) {
  const rw = rect.x2 - rect.x + 1;
  const rh = rect.y2 - rect.y + 1;
  if (rw < MIN_DIM_W * 2 && rh < MIN_DIM_H * 2) return null;

  const rowProf = new Float32Array(rect.y2 + 1);
  for (let y = rect.y; y <= rect.y2; y++) rowProf[y] = rowFgFrac(mask, w, y, rect.x, rect.x2);
  const colProf = new Float32Array(rect.x2 + 1);
  for (let x = rect.x; x <= rect.x2; x++) colProf[x] = colFgFrac(mask, w, x, rect.y, rect.y2);

  const rowSep = rh >= MIN_DIM_H * 2 ? findWhitespaceSep(rowProf, rect.y, rect.y2) : null;
  const colSep = rw >= MIN_DIM_W * 2 ? findWhitespaceSep(colProf, rect.x, rect.x2) : null;
  if (!rowSep && !colSep) return null;

  const useRow = rowSep && (!colSep || rowSep.len / rh >= colSep.len / rw);
  if (useRow) {
    return [
      { x: rect.x, y: rect.y, x2: rect.x2, y2: rowSep.mid },
      { x: rect.x, y: rowSep.mid + 1, x2: rect.x2, y2: rect.y2 },
    ];
  }
  return [
    { x: rect.x, y: rect.y, x2: colSep.mid, y2: rect.y2 },
    { x: colSep.mid + 1, y: rect.y, x2: rect.x2, y2: rect.y2 },
  ];
}

function splitToExpectedCount(mask, w, rects, expectedCount) {
  const result = rects.slice();
  while (result.length > 0 && result.length < expectedCount) {
    let bestIndex = -1;
    let bestArea = 0;
    let bestSplit = null;

    for (let i = 0; i < result.length; i++) {
      const rect = result[i];
      const area = (rect.x2 - rect.x + 1) * (rect.y2 - rect.y + 1);
      if (area <= bestArea) continue;
      const split = splitRectOnWhitespace(mask, w, rect);
      if (!split) continue;
      bestIndex = i;
      bestArea = area;
      bestSplit = split;
    }

    if (bestIndex < 0) break;
    result.splice(bestIndex, 1, ...bestSplit);
  }

  return result
    .map(r => tightenRect(mask, w, r))
    .filter(r => (r.x2 - r.x + 1) >= MIN_DIM_W && (r.y2 - r.y + 1) >= MIN_DIM_H);
}

// ── row / col profile helpers ─────────────────────────────────────────────────

function rowFgFrac(mask, w, y, x0, x1) {
  let cnt = 0;
  for (let x = x0; x <= x1; x++) if (mask[y * w + x]) cnt++;
  return cnt / (x1 - x0 + 1);
}

function colFgFrac(mask, w, x, y0, y1) {
  let cnt = 0;
  for (let y = y0; y <= y1; y++) if (mask[y * w + x]) cnt++;
  return cnt / (y1 - y0 + 1);
}

function rectFgCount(mask, w, x0, y0, x1, y1) {
  let cnt = 0;
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++)
      if (mask[y * w + x]) cnt++;
  return cnt;
}

// ── tight crop ────────────────────────────────────────────────────────────────

function tightenRect(mask, w, rect) {
  let { x, y, x2, y2 } = rect;
  while (y  < y2 && rowFgFrac(mask, w, y,  x, x2) < 0.01) y++;
  while (y2 > y  && rowFgFrac(mask, w, y2, x, x2) < 0.01) y2--;
  while (x  < x2 && colFgFrac(mask, w, x,  y, y2) < 0.01) x++;
  while (x2 > x  && colFgFrac(mask, w, x2, y, y2) < 0.01) x2--;
  return { x, y, x2, y2 };
}

function buildDetectionAttempts(expectedCount) {
  const attempts = [{ ...DEFAULT_DETECT }];
  if (!expectedCount || expectedCount <= 1) {
    attempts.push({ ...DEFAULT_DETECT, colorDistance: 24, lumaDelta: 24 });
    attempts.push({ ...DEFAULT_DETECT, colorDistance: 32, lumaDelta: 30, minAreaRatio: 0.0025 });
    attempts.push({ ...DEFAULT_DETECT, sepThreshold: 0.28, minFillRatio: 0.045 });
    return attempts;
  }

  for (const colorDistance of [12, 20, 28]) {
    for (const lumaDelta of [12, 24]) {
      attempts.push({ ...DEFAULT_DETECT, colorDistance, lumaDelta });
    }
  }
  for (const sepThreshold of [0.12, 0.24, 0.32, 0.42]) {
    attempts.push({ ...DEFAULT_DETECT, sepThreshold, minFillRatio: 0.04 });
  }
  for (const clearBorderRatio of [0.0, 0.012, 0.04]) {
    attempts.push({ ...DEFAULT_DETECT, clearBorderRatio });
  }
  attempts.push({ ...DEFAULT_DETECT, colorDistance: 10, lumaDelta: 10, sepThreshold: 0.32, minFillRatio: 0.035 });
  attempts.push({ ...DEFAULT_DETECT, colorDistance: 32, lumaDelta: 30, sepThreshold: 0.42, minFillRatio: 0.035, minAreaRatio: 0.0025 });

  const seen = new Set();
  return attempts.filter((attempt) => {
    const key = JSON.stringify(attempt);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function scoreDetection(rects, expectedCount, imgArea) {
  if (!expectedCount || expectedCount <= 0) {
    if (rects.length === 0) return Infinity;
    const countPenalty = rects.length === 1 ? 50000 : Math.max(0, rects.length - 12) * 10000;
    const area = rects.reduce((sum, r) => sum + (r.x2 - r.x + 1) * (r.y2 - r.y + 1), 0);
    const areaRatio = area / imgArea;
    const areaPenalty = areaRatio > 0.95 ? 20000 : Math.abs(areaRatio - 0.55) * 1000;
    return countPenalty + areaPenalty - rects.length * 100;
  }
  const countPenalty = Math.abs(rects.length - expectedCount) * 100000;
  const underPenalty = rects.length < expectedCount ? 25000 : 0;
  const area = rects.reduce((sum, r) => sum + (r.x2 - r.x + 1) * (r.y2 - r.y + 1), 0);
  const areaPenalty = Math.abs((area / imgArea) - 0.55) * 1000;
  return countPenalty + underPenalty + areaPenalty;
}

function rectCoverage(rects, imageArea) {
  return rects.reduce((sum, rect) => sum + rectArea(rect), 0) / Math.max(1, imageArea);
}

function shouldUseConservativeReference(primary, conservative, expectedCount, imageArea) {
  if (!conservative || conservative.rects.length < 2 || conservative.rects.length > 12) return false;
  if (expectedCount > 0) {
    return Math.abs(conservative.rects.length - expectedCount) < Math.abs(primary.rects.length - expectedCount);
  }
  if (primary.rects.length > 1) return false;

  const primaryCoverage = rectCoverage(primary.rects, imageArea);
  const conservativeCoverage = rectCoverage(conservative.rects, imageArea);
  return primaryCoverage > 0.90 ||
    (primaryCoverage < 0.38 && conservativeCoverage > primaryCoverage * 1.50);
}

function detectRects(rgbBuf, ww, wh, scale, origW, origH, expectedCount, detectOptions, maskOverride) {
  const mask = maskOverride || buildPhotoMask(rgbBuf, ww, wh, detectOptions);
  const effectiveOptions = maskOverride
    ? { ...detectOptions, minAreaRatio: Math.min(detectOptions.minAreaRatio, 0.0015) }
    : detectOptions;
  let componentRects = connectedRects(mask, ww, wh, effectiveOptions);
  const rawRects = [];
  if (maskOverride) {
    // Reference subtraction often creates holes inside bright B&W photos.
    // Their disconnected component boxes still describe the same physical
    // rectangle, so consolidate them before any content-based splitting.
    componentRects = removeScannerFrameComponents(componentRects, ww, wh);
    componentRects = mergePhotoRects(componentRects, ww, wh);
    rawRects.push(...componentRects);
  } else {
    for (const rect of componentRects) splitColorRect(mask, ww, rect, 0, rawRects, effectiveOptions);
  }

  let tightRects = rawRects
    .map(r => tightenRect(mask, ww, r))
    .filter(r => (r.x2 - r.x + 1) >= MIN_DIM_W && (r.y2 - r.y + 1) >= MIN_DIM_H);

  if (maskOverride) {
    tightRects = removeReferenceFragments(mergePhotoRects(tightRects, ww, wh), ww, wh);
  }

  if (expectedCount && tightRects.length > 0 && tightRects.length < expectedCount) {
    tightRects = splitToExpectedCount(mask, ww, tightRects, expectedCount);
  }

  const pad = Math.max(PADDING, Math.round(WORK_PADDING / scale));
  let scaledRects = tightRects.map(r => ({
    x:  Math.max(0,       Math.floor(r.x  / scale) - pad),
    y:  Math.max(0,       Math.floor(r.y  / scale) - pad),
    x2: Math.min(origW-1, Math.ceil(r.x2  / scale) + pad),
    y2: Math.min(origH-1, Math.ceil(r.y2  / scale) + pad),
  }));
  return scaledRects;
}

function pickBestDetection(rgbBuf, ww, wh, scale, origW, origH, expectedCount, onProgress, maskOverride = null) {
  const attempts = buildDetectionAttempts(expectedCount);
  let best = { rects: [], score: Infinity, index: 0, total: attempts.length };

  for (let i = 0; i < attempts.length; i++) {
    if (expectedCount && attempts.length > 1) {
      const percent = 18 + Math.round((i / attempts.length) * 40);
      onProgress && onProgress(percent, `Fotók keresése: próba ${i + 1}/${attempts.length}...`);
    }

    const rects = detectRects(rgbBuf, ww, wh, scale, origW, origH, expectedCount, attempts[i], maskOverride);
    if (!expectedCount && i === 0 && rects.length >= 2 && rects.length <= 10) {
      return { rects, index: 1, total: attempts.length };
    }
    const score = scoreDetection(rects, expectedCount, origW * origH);
    if (score < best.score) best = { rects, score, index: i + 1, total: attempts.length };
    if (expectedCount && rects.length === expectedCount) return { rects, index: i + 1, total: attempts.length };
  }

  return best;
}

// ── negative conversion ───────────────────────────────────────────────────────

function channelPercentile(hist, total, fraction) {
  const target = Math.max(0, Math.min(total - 1, Math.floor(total * fraction)));
  let sum = 0;
  for (let i = 0; i < hist.length; i++) {
    sum += hist[i];
    if (sum > target) return i;
  }
  return 255;
}

function negativeToPositive(raw, width, height) {
  const out = Buffer.allocUnsafe(raw.length);
  const hist = [new Int32Array(256), new Int32Array(256), new Int32Array(256)];
  const pixels = width * height;

  for (let i = 0; i < pixels; i++) {
    const o = i * 3;
    const r = 255 - raw[o];
    const g = 255 - raw[o + 1];
    const b = 255 - raw[o + 2];
    out[o] = r; out[o + 1] = g; out[o + 2] = b;
    hist[0][r]++; hist[1][g]++; hist[2][b]++;
  }

  const lo = hist.map(h => channelPercentile(h, pixels, 0.01));
  const hi = hist.map(h => channelPercentile(h, pixels, 0.995));

  for (let i = 0; i < pixels; i++) {
    const o = i * 3;
    for (let c = 0; c < 3; c++) {
      const low = lo[c];
      const high = Math.max(low + 1, hi[c]);
      const v = Math.round((out[o + c] - low) * 255 / (high - low));
      out[o + c] = Math.max(0, Math.min(255, v));
    }
  }

  return out;
}

// ── tall-rect splitting ───────────────────────────────────────────────────────

async function splitTall(origPixels, origW, origH, rects) {
  const result = [];
  for (const rect of rects) {
    const rw = rect.x2 - rect.x + 1;
    const rh = rect.y2 - rect.y + 1;
    if (rw < MIN_DIM_W || rh < MIN_DIM_H || rh / rw < 1.8) { result.push(rect); continue; }

    const sampleW = Math.min(300, Math.max(MIN_DIM_W, Math.round(rw / 5)));
    const sampleH = Math.max(MIN_DIM_H, Math.round(rh * (sampleW / rw)));
    const scaleY  = rh / sampleH;

    const regionBuf = await sharp(origPixels, { raw: { width: origW, height: origH, channels: 3 } })
      .extract({ left: rect.x, top: rect.y, width: rw, height: rh })
      .resize(sampleW, sampleH, { kernel: 'lanczos3' })
      .raw().toBuffer();

    const bgL       = borderModeLuma(regionBuf, sampleW, sampleH);
    const threshold = Math.max(60, bgL - 22);
    const rowCounts = new Int32Array(sampleH);
    for (let y = 0; y < sampleH; y++) {
      let cnt = 0;
      for (let x = 0; x < sampleW; x++) {
        const b = (y * sampleW + x) * 3;
        if (0.299*regionBuf[b]+0.587*regionBuf[b+1]+0.114*regionBuf[b+2] < threshold) cnt++;
      }
      rowCounts[y] = cnt;
    }

    const limit     = Math.max(8,  Math.round(sampleW * 0.12));
    const minRun    = Math.max(4,  Math.round(sampleH * 0.008));
    const searchTop = Math.round(sampleH * 0.20);
    const searchBot = Math.round(sampleH * 0.80);
    let bestStart = -1, bestEnd = -1, bestScore = Infinity, inside = false, runStart = 0;

    for (let y = searchTop; y <= searchBot; y++) {
      if (rowCounts[y] <= limit) {
        if (!inside) { inside = true; runStart = y; }
      } else if (inside) {
        const len = y - runStart;
        if (len >= minRun) {
          let sum = 0;
          for (let i = runStart; i < y; i++) sum += rowCounts[i];
          const score = sum / len;
          if (score < bestScore) { bestScore = score; bestStart = runStart; bestEnd = y - 1; }
        }
        inside = false;
      }
    }

    if (bestStart >= 0) {
      const splitY = rect.y + Math.round((bestStart + bestEnd) / 2 * scaleY);
      const top = { x: rect.x, y: rect.y, x2: rect.x2, y2: splitY };
      const bot = { x: rect.x, y: splitY, x2: rect.x2, y2: rect.y2 };
      if ((top.y2-top.y) >= MIN_DIM_H && (bot.y2-bot.y) >= MIN_DIM_H) { result.push(top, bot); continue; }
    }
    result.push(rect);
  }
  return result;
}

// ── shared detection pipeline ─────────────────────────────────────────────────

async function analyzePhotoDetection(imagePath, onProgress, options = {}) {
  const expectedCount = Math.max(0, parseInt(options.expectedCount, 10) || 0);
  onProgress && onProgress(5, 'Kép betöltése...');

  const meta  = await sharp(imagePath).metadata();
  const origW = meta.width;
  const origH = meta.height;

  const scale = Math.min(1.0, WORK_SIDE / Math.max(origW, origH));
  const ww    = Math.max(1, Math.round(origW * scale));
  const wh    = Math.max(1, Math.round(origH * scale));

  onProgress && onProgress(10, 'Munka-kép előkészítése...');
  const rgbBuf = await sharp(imagePath)
    .resize(ww, wh, { kernel: 'lanczos3' })
    .removeAlpha()
    .raw()
    .toBuffer();

  let referenceMask = null;
  let conservativeReferenceMask = null;
  if (options.backgroundPath && fs.existsSync(options.backgroundPath)) {
    try {
      const bgMeta = await sharp(options.backgroundPath).metadata();
      if (bgMeta.width !== origW || bgMeta.height !== origH) {
        throw new Error(`eltérő képméret (${bgMeta.width}x${bgMeta.height}, elvárt: ${origW}x${origH})`);
      }
      onProgress && onProgress(14, 'Üres háttér-referencia összehasonlítása...');
      const backgroundRgb = await sharp(options.backgroundPath)
        .resize(ww, wh, { kernel: 'lanczos3' })
        .removeAlpha()
        .raw()
        .toBuffer();
      referenceMask = buildReferenceMask(rgbBuf, backgroundRgb, ww, wh, options.referenceDetect);
      const conservativeForeground = buildPhotoMask(rgbBuf, ww, wh, {
        ...DEFAULT_DETECT,
        colorDistance: 48,
        lumaDelta: 48,
        clearBorderRatio: 0.015,
        minAreaRatio: 0.0015,
      });
      conservativeReferenceMask = new Uint8Array(referenceMask.length);
      for (let i = 0; i < referenceMask.length; i++) {
        conservativeReferenceMask[i] = referenceMask[i] && conservativeForeground[i] ? 1 : 0;
      }
    } catch (e) {
      console.warn(`background reference ignored (${options.backgroundPath}):`, e.message);
      onProgress && onProgress(16, `Háttér-referencia nem használható, hagyományos felismerés: ${e.message}`);
      referenceMask = null;
    }
  }

  onProgress && onProgress(18, referenceMask ? 'Fotók keresése a háttér alapján...' : 'Fotók keresése...');
  let selectedMask = referenceMask;
  let detection = pickBestDetection(rgbBuf, ww, wh, scale, origW, origH, expectedCount, onProgress, referenceMask);
  if (referenceMask && conservativeReferenceMask) {
    const conservative = pickBestDetection(
      rgbBuf,
      ww,
      wh,
      scale,
      origW,
      origH,
      expectedCount,
      null,
      conservativeReferenceMask,
    );
    if (shouldUseConservativeReference(detection, conservative, expectedCount, origW * origH)) {
      detection = conservative;
      selectedMask = conservativeReferenceMask;
      onProgress && onProgress(58, 'Háttérzaj miatt konzervatív fotómaszk használata...');
    }
  }
  if (expectedCount > 0 && detection.rects.length !== expectedCount) {
    onProgress && onProgress(60, `Legjobb találat: ${detection.rects.length}/${expectedCount} fotó.`);
  }

  onProgress && onProgress(65, 'Területek pontosítása...');

  onProgress && onProgress(72, 'Magas területek ellenőrzése...');

  let finalRects = detection.rects;
  if ((expectedCount && finalRects.length < expectedCount) || (!expectedCount && finalRects.length <= 1)) {
    const origBuf = await sharp(imagePath).removeAlpha().raw().toBuffer();
    finalRects = await splitTall(origBuf, origW, origH, finalRects);
  }
  finalRects.sort((a, b) => a.y !== b.y ? a.y - b.y : a.x - b.x);

  return {
    expectedCount,
    origW,
    origH,
    scale,
    ww,
    wh,
    rgbBuf,
    selectedMask,
    finalRects,
    usedBackground: Boolean(referenceMask),
    backgroundSamples: describeBackgroundSamples(rgbBuf, ww, wh, options.referenceDetect),
  };
}

async function previewPhotoDetection(imagePath, options = {}) {
  if (!options.backgroundPath || !fs.existsSync(options.backgroundPath)) {
    throw new Error('Ehhez a scanhez nincs üres háttér-referencia.');
  }

  const analysis = await analyzePhotoDetection(imagePath, null, options);
  if (!analysis.selectedMask) {
    throw new Error('A háttér-referencia nem használható ehhez a scanhez.');
  }

  const previewPng = await createMaskPreviewBuffer(
    analysis.rgbBuf,
    analysis.selectedMask,
    analysis.ww,
    analysis.wh,
  );

  return {
    previewPng,
    previewWidth: analysis.ww,
    previewHeight: analysis.wh,
    imageWidth: analysis.origW,
    imageHeight: analysis.origH,
    rects: analysis.finalRects,
    count: analysis.finalRects.length,
    usedBackground: analysis.usedBackground,
    backgroundSamples: analysis.backgroundSamples,
  };
}

// ── public API ────────────────────────────────────────────────────────────────

async function findAndCropPhotos(imagePath, cropFolder, prefix, onProgress, options = {}) {
  const processingMode = options.processingMode === MODE_NEGATIVE ? MODE_NEGATIVE : 'photo';
  const analysis = await analyzePhotoDetection(imagePath, onProgress, options);
  const {
    origW,
    origH,
    ww,
    wh,
    rgbBuf,
    selectedMask,
    finalRects,
  } = analysis;

  if (options.maskPreviewPath && selectedMask) {
    await saveMaskPreview(rgbBuf, selectedMask, ww, wh, options.maskPreviewPath);
  }

  onProgress && onProgress(80, `${finalRects.length} fotó kivágása...`);

  if (finalRects.length === 0) {
    onProgress && onProgress(100, 'Nem találtam különálló fotót.');
    return [];
  }

  const saved     = [];
  const stamp     = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
  const modelsDir = path.join(__dirname, '..', 'assets', 'models');
  const total     = finalRects.length;

  for (let i = 0; i < total; i++) {
    const r       = finalRects[i];
    const w       = r.x2 - r.x + 1;
    const h       = r.y2 - r.y + 1;
    const base    = `${prefix}_${stamp}_photo${String(i + 1).padStart(2, '0')}`;
    const outPath = uniquePath(cropFolder, base, 'png');

    if (processingMode === MODE_NEGATIVE) {
      const rawCrop = await sharp(imagePath)
        .extract({ left: r.x, top: r.y, width: w, height: h })
        .removeAlpha()
        .raw()
        .toBuffer();
      const positive = negativeToPositive(rawCrop, w, h);
      await sharp(positive, { raw: { width: w, height: h, channels: 3 } })
        .png()
        .toFile(outPath);
    } else {
      await sharp(imagePath)
        .extract({ left: r.x, top: r.y, width: w, height: h })
        .png()
        .toFile(outPath);
    }

    onProgress && onProgress(80 + Math.round((i + 0.5) / total * 18), `Forgatás: ${i + 1}/${total}...`);
    try {
      // A no-face dark-mass guess is unsafe for arbitrary family scenes.
      // Leave uncertain photos unchanged instead of applying a random turn.
      await autoRotateFile(outPath, modelsDir, { allowHeuristic: false });
    } catch (e) {
      console.warn(`autoRotate failed for ${outPath}:`, e.message);
    }

    saved.push(outPath);
    onProgress && onProgress(80 + Math.round((i + 1) / total * 19), `Mentve: ${i + 1}/${total}`);
  }

  onProgress && onProgress(100, `${saved.length} fotó kimentve.`);
  return saved;
}

function uniquePath(folder, base, ext) {
  let candidate = path.join(folder, `${base}.${ext}`);
  let n = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(folder, `${base}_${n}.${ext}`);
    n++;
  }
  return candidate;
}

module.exports = { findAndCropPhotos, previewPhotoDetection };
