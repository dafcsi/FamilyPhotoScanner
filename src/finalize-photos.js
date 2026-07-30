'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { autoRotateFile } = require('./autorotate');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.tif', '.tiff', '.webp']);

function parseArgs(argv) {
  const args = {
    input: null,
    output: null,
    trim: true,
    deskew: true,
    autorotate: true,
    overwrite: false,
    maxBorderRatio: 0.14,
    maxDeskewAngle: 15,
    workers: 1,
    prefix: null,
  };

  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-trim') args.trim = false;
    else if (arg === '--no-deskew') args.deskew = false;
    else if (arg === '--no-autorotate') args.autorotate = false;
    else if (arg === '--overwrite') args.overwrite = true;
    else if (arg === '--max-border') args.maxBorderRatio = Math.max(0.01, Math.min(0.35, Number(argv[++i]) || args.maxBorderRatio));
    else if (arg === '--max-deskew') args.maxDeskewAngle = Math.max(1, Math.min(30, Number(argv[++i]) || args.maxDeskewAngle));
    else if (arg === '--workers') args.workers = Math.max(1, Math.min(8, Math.floor(Number(argv[++i]) || args.workers)));
    else if (arg === '--prefix') args.prefix = String(argv[++i] || '').trim() || null;
    else positional.push(arg);
  }

  args.input = positional[0] ? path.resolve(positional[0]) : null;
  args.output = positional[1] ? path.resolve(positional[1]) : null;
  return args;
}

function usage() {
  console.log([
    'Hasznalat:',
    '  node src/finalize-photos.js <bemeneti_mappa> [kimeneti_mappa] [opciok]',
    '',
    'Opciok:',
    '  --no-trim          feher/kremszinu szelsavot ne vagjon',
    '  --no-deskew        kis ferdeseg javitas kikapcsolasa',
    '  --no-autorotate    90/180/270 fokos arc-alapu tajolas kikapcsolasa',
    '  --max-border <r>   oldalankent max vagas aranya, alap: 0.14',
    '  --max-deskew <deg> keresett ferdeseg +/- fokban, alap: 15',
    '  --workers <n>      parhuzamos feldolgozok szama, alap: 1',
    '  --prefix <szoveg>  csak az ezzel kezdodo fajlneveket dolgozza fel',
    '  --overwrite        meglevo kimenet felulirasa',
    '',
    'Ha nincs kimeneti mappa, a bemeneti mellett jon letre egy "vegleges_kepek" mappa.',
  ].join('\n'));
}

function uniquePath(filePath) {
  if (!fs.existsSync(filePath)) return filePath;
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  let n = 2;
  while (true) {
    const candidate = path.join(dir, `${base}_${n}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
    n++;
  }
}

function listImages(folder, prefix = null) {
  return fs.readdirSync(folder)
    .filter(name => IMAGE_EXTS.has(path.extname(name).toLowerCase()))
    .filter(name => !prefix || name.startsWith(prefix))
    .map(name => path.join(folder, name));
}

async function estimateDeskewAngle(input, maxAngle) {
  const { data, info } = await sharp(input)
    .resize({ width: 760, height: 760, fit: 'inside', withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  if (w < 40 || h < 40) return 0;

  function horizontalGradient(x, y) {
    if (y < 2 || y >= h - 2) return 0;
    let best = 0;
    for (let d = -1; d <= 1; d++) {
      const yy = y + d;
      best = Math.max(best, Math.abs(data[(yy + 1) * w + x] - data[(yy - 1) * w + x]));
    }
    return best;
  }

  function verticalGradient(x, y) {
    if (x < 2 || x >= w - 2) return 0;
    let best = 0;
    for (let d = -1; d <= 1; d++) {
      const xx = x + d;
      best = Math.max(best, Math.abs(data[y * w + xx + 1] - data[y * w + xx - 1]));
    }
    return best;
  }

  function bestHorizontal(slope, from, to) {
    let best = 0;
    const cx = (w - 1) / 2;
    for (let base = from; base <= to; base += 2) {
      let sum = 0;
      let count = 0;
      for (let x = 2; x < w - 2; x += 2) {
        const y = Math.round(base + slope * (x - cx));
        if (y < 2 || y >= h - 2) continue;
        sum += horizontalGradient(x, y);
        count++;
      }
      if (count) best = Math.max(best, sum / count);
    }
    return best;
  }

  function bestVertical(slope, from, to) {
    let best = 0;
    const cy = (h - 1) / 2;
    for (let base = from; base <= to; base += 2) {
      let sum = 0;
      let count = 0;
      for (let y = 2; y < h - 2; y += 2) {
        const x = Math.round(base - slope * (y - cy));
        if (x < 2 || x >= w - 2) continue;
        sum += verticalGradient(x, y);
        count++;
      }
      if (count) best = Math.max(best, sum / count);
    }
    return best;
  }

  function scoreAngle(lineAngle) {
    const slope = Math.tan(lineAngle * Math.PI / 180);
    const xBand = Math.max(4, Math.floor(w * 0.20));
    const yBand = Math.max(4, Math.floor(h * 0.20));
    const sides = [
      bestHorizontal(slope, 2, yBand),
      bestHorizontal(slope, h - 1 - yBand, h - 3),
      bestVertical(slope, 2, xBand),
      bestVertical(slope, w - 1 - xBand, w - 3),
    ].sort((a, b) => b - a);
    // Three agreeing sides are sufficient; the fourth can be low-contrast or
    // merge into a bright area of the actual photograph.
    return sides[0] + sides[1] + sides[2] + sides[3] * 0.35;
  }

  // Coarse-to-fine Hough-like edge search. It follows the long rectangular
  // photo edges instead of trying to infer the orientation from image content.
  let best = { angle: 0, score: -Infinity };
  for (let angle = -maxAngle; angle <= maxAngle + 0.001; angle += 0.5) {
    const score = scoreAngle(angle);
    if (score > best.score) best = { angle, score };
  }

  const coarseAngle = best.angle;
  const fineStart = Math.max(-maxAngle, coarseAngle - 0.6);
  const fineEnd = Math.min(maxAngle, coarseAngle + 0.6);
  for (let angle = fineStart; angle <= fineEnd + 0.001; angle += 0.1) {
    const rounded = Math.round(angle * 10) / 10;
    const score = scoreAngle(rounded);
    if (score > best.score) best = { angle: rounded, score };
  }

  // The detected edge angle and Sharp's clockwise rotation use opposite signs.
  const correction = -best.angle;
  return Math.abs(correction) >= 0.25 ? correction : 0;
}

function largestInscribedRect(width, height, angleDeg) {
  const angle = Math.abs(angleDeg) * Math.PI / 180;
  const sinA = Math.abs(Math.sin(angle));
  const cosA = Math.abs(Math.cos(angle));
  const widthIsLonger = width >= height;
  const sideLong = widthIsLonger ? width : height;
  const sideShort = widthIsLonger ? height : width;
  let rectWidth;
  let rectHeight;

  if (sideShort <= 2 * sinA * cosA * sideLong || Math.abs(sinA - cosA) < 1e-10) {
    const x = 0.5 * sideShort;
    rectWidth = widthIsLonger ? x / sinA : x / cosA;
    rectHeight = widthIsLonger ? x / cosA : x / sinA;
  } else {
    const cos2A = cosA * cosA - sinA * sinA;
    rectWidth = (width * cosA - height * sinA) / cos2A;
    rectHeight = (height * cosA - width * sinA) / cos2A;
  }

  return {
    width: Math.max(1, Math.floor(rectWidth) - 2),
    height: Math.max(1, Math.floor(rectHeight) - 2),
  };
}

async function rotateAndRemoveFill(input, angle) {
  const before = await sharp(input).metadata();
  const rotated = await sharp(input)
    .rotate(angle, { background: { r: 255, g: 255, b: 255, alpha: 1 } })
    .png()
    .toBuffer();
  const after = await sharp(rotated).metadata();
  const inner = largestInscribedRect(before.width, before.height, angle);
  const width = Math.min(after.width, inner.width);
  const height = Math.min(after.height, inner.height);
  const left = Math.max(0, Math.floor((after.width - width) / 2));
  const top = Math.max(0, Math.floor((after.height - height) / 2));
  return sharp(rotated).extract({ left, top, width, height }).png().toBuffer();
}

function isWhiteBorderPixel(r, g, b) {
  const hi = Math.max(r, g, b);
  const lo = Math.min(r, g, b);
  const chroma = hi - lo;
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  return luma >= 235 || (luma >= 220 && chroma <= 30);
}

function rowStats(raw, w, y) {
  let border = 0;
  let dark = 0;
  for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 3;
    const r = raw[o], g = raw[o + 1], b = raw[o + 2];
    if (isWhiteBorderPixel(r, g, b)) border++;
    if ((0.299 * r + 0.587 * g + 0.114 * b) < 205) dark++;
  }
  return { borderRatio: border / w, darkRatio: dark / w };
}

function colStats(raw, w, h, x) {
  let border = 0;
  let dark = 0;
  for (let y = 0; y < h; y++) {
    const o = (y * w + x) * 3;
    const r = raw[o], g = raw[o + 1], b = raw[o + 2];
    if (isWhiteBorderPixel(r, g, b)) border++;
    if ((0.299 * r + 0.587 * g + 0.114 * b) < 205) dark++;
  }
  return { borderRatio: border / h, darkRatio: dark / h };
}

function looksLikeBorder(stats) {
  return stats.borderRatio >= 0.90 && stats.darkRatio <= 0.08;
}

function firstContentLine(readStats, start, end, step) {
  let pos = start;
  let consecutiveBorder = 0;
  let consecutiveContent = 0;
  let foundFrame = false;
  while ((step > 0 && pos <= end) || (step < 0 && pos >= end)) {
    const border = looksLikeBorder(readStats(pos));
    if (border) {
      consecutiveBorder++;
      consecutiveContent = 0;
      if (consecutiveBorder >= 3) foundFrame = true;
    } else {
      consecutiveBorder = 0;
      if (foundFrame) consecutiveContent++;
      if (consecutiveContent >= 5) return pos - step * 4;
    }
    pos += step;
  }
  return start;
}

async function smartTrim(input, maxBorderRatio) {
  const image = sharp(input).removeAlpha();
  const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  const maxX = Math.max(2, Math.floor(w * maxBorderRatio));
  const maxY = Math.max(2, Math.floor(h * maxBorderRatio));

  let left = firstContentLine(x => colStats(data, w, h, x), 0, maxX, 1);
  let right = firstContentLine(x => colStats(data, w, h, x), w - 1, Math.max(0, w - 1 - maxX), -1);
  let top = firstContentLine(y => rowStats(data, w, y), 0, maxY, 1);
  let bottom = firstContentLine(y => rowStats(data, w, y), h - 1, Math.max(0, h - 1 - maxY), -1);

  left = Math.max(0, left);
  top = Math.max(0, top);
  right = Math.min(w - 1, right);
  bottom = Math.min(h - 1, bottom);

  const width = right - left + 1;
  const height = bottom - top + 1;
  if (width < Math.floor(w * 0.72) || height < Math.floor(h * 0.72)) {
    return { buffer: input, crop: { left: 0, top: 0, right: 0, bottom: 0 } };
  }

  const crop = { left, top, right: w - 1 - right, bottom: h - 1 - bottom };
  const totalCrop = crop.left + crop.top + crop.right + crop.bottom;
  if (totalCrop < 3) return { buffer: input, crop };

  const buffer = await sharp(input)
    .extract({ left, top, width, height })
    .png()
    .toBuffer();
  return { buffer, crop };
}

async function trimBorder(input, maxBorderRatio) {
  const sharpTrimmed = await sharp(input)
    .trim({ background: { r: 255, g: 255, b: 255, alpha: 1 }, threshold: 38 })
    .png()
    .toBuffer();

  return smartTrim(sharpTrimmed, maxBorderRatio);
}

async function shaveEdges(input, pixels = 4) {
  const meta = await sharp(input).metadata();
  if (meta.width <= pixels * 2 + 2 || meta.height <= pixels * 2 + 2) return input;
  return sharp(input)
    .extract({
      left: pixels,
      top: pixels,
      width: meta.width - pixels * 2,
      height: meta.height - pixels * 2,
    })
    .png()
    .toBuffer();
}

async function processFile(inputPath, outputPath, options) {
  let buffer = await fs.promises.readFile(inputPath);
  let angle = 0;
  let rotation = 0;
  const crops = [];

  if (options.deskew) {
    angle = await estimateDeskewAngle(buffer, options.maxDeskewAngle);
    if (angle !== 0) {
      buffer = await rotateAndRemoveFill(buffer, angle);
    }
  }

  if (options.trim) {
    const result = await trimBorder(buffer, options.maxBorderRatio);
    buffer = result.buffer;
    crops.push(result.crop);
  }

  await sharp(buffer).png({ compressionLevel: 6 }).toFile(outputPath);

  if (options.autorotate) {
    const modelsDir = path.join(__dirname, '..', 'assets', 'models');
    rotation = await autoRotateFile(outputPath, modelsDir, { allowHeuristic: false });
  }

  if (options.trim) {
    const afterRotate = await fs.promises.readFile(outputPath);
    const result = await trimBorder(afterRotate, options.maxBorderRatio);
    const clean = await shaveEdges(result.buffer);
    await sharp(clean).png({ compressionLevel: 6 }).toFile(outputPath);
    crops.push(result.crop);
  }

  return { angle, rotation, crop: crops };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.input || !fs.existsSync(options.input) || !fs.statSync(options.input).isDirectory()) {
    usage();
    process.exit(options.input ? 1 : 0);
  }

  const outputFolder = options.output || path.join(path.dirname(options.input), 'vegleges_kepek');
  fs.mkdirSync(outputFolder, { recursive: true });

  const files = listImages(options.input, options.prefix);
  if (files.length === 0) {
    console.log('Nem talaltam kepfajlokat a bemeneti mappaban.');
    return;
  }

  console.log(`Bemenet: ${options.input}`);
  console.log(`Kimenet: ${outputFolder}`);
  console.log(`Kepek: ${files.length}\n`);

  let ok = 0;
  let nextIndex = 0;
  async function worker() {
    while (true) {
      const i = nextIndex++;
      if (i >= files.length) return;
      const inputPath = files[i];
      const base = path.basename(inputPath, path.extname(inputPath));
      const target = path.join(outputFolder, `${base}_final.png`);
      const outputPath = options.overwrite ? target : uniquePath(target);

      process.stdout.write(`[${i + 1}/${files.length}] ${path.basename(inputPath)} ... `);
      try {
        const result = await processFile(inputPath, outputPath, options);
        const tags = [];
        if (result.angle) tags.push(`deskew ${result.angle.toFixed(2)}deg`);
        if (result.rotation) tags.push(`rotate ${result.rotation}`);
        const cropPx = result.crop.reduce((sum, c) => sum + c.left + c.top + c.right + c.bottom, 0);
        if (cropPx) tags.push(`trim ${cropPx}px`);
        console.log(`OK -> ${path.basename(outputPath)}${tags.length ? ' (' + tags.join(', ') + ')' : ''}`);
        ok++;
      } catch (e) {
        console.log(`HIBA: ${e.message}`);
      }
    }
  }

  const workerCount = Math.min(options.workers, files.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  console.log(`\nKesz: ${ok}/${files.length} kep feldolgozva.`);
}

main().catch((e) => {
  console.error('HIBA:', e.message);
  process.exit(1);
});
