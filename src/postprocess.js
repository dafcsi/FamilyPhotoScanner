'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.tif', '.tiff', '.webp']);

function parseArgs(argv) {
  const args = {
    input: null,
    output: null,
    colorize: true,
    trim: true,
    deskew: true,
    overwrite: false,
  };

  const positional = [];
  for (const arg of argv) {
    if (arg === '--no-colorize') args.colorize = false;
    else if (arg === '--no-trim') args.trim = false;
    else if (arg === '--no-deskew') args.deskew = false;
    else if (arg === '--overwrite') args.overwrite = true;
    else positional.push(arg);
  }

  args.input = positional[0] ? path.resolve(positional[0]) : null;
  args.output = positional[1] ? path.resolve(positional[1]) : null;
  return args;
}

function usage() {
  console.log([
    'Használat:',
    '  node src/postprocess.js <bemeneti_mappa> [kimeneti_mappa] [opciók]',
    '',
    'Opciók:',
    '  --no-colorize   szürke képeket ne színezzen',
    '  --no-trim       fehér/krém szegélyt ne vágjon',
    '  --no-deskew     ferdeséget ne javítson',
    '  --overwrite     meglévő kimeneti fájl felülírása',
    '',
    'Ha nincs kimeneti mappa, a bemeneti mellett jön létre egy "javitott_kepek" mappa.',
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

function listImages(folder) {
  return fs.readdirSync(folder)
    .filter(name => IMAGE_EXTS.has(path.extname(name).toLowerCase()))
    .map(name => path.join(folder, name));
}

async function estimateDeskewAngle(input) {
  const thumb = await sharp(input)
    .resize({ width: 700, height: 700, fit: 'inside', withoutEnlargement: true })
    .png()
    .toBuffer();

  let best = { angle: 0, score: Infinity };
  for (let angle = -5; angle <= 5.001; angle += 0.25) {
    const meta = await sharp(thumb)
      .rotate(angle, { background: { r: 255, g: 255, b: 255, alpha: 1 } })
      .trim({ background: { r: 255, g: 255, b: 255, alpha: 1 }, threshold: 24 })
      .metadata();

    if (!meta.width || !meta.height) continue;
    const area = meta.width * meta.height;
    const score = area + Math.abs(angle) * 20;
    if (score < best.score) best = { angle, score };
  }

  return Math.abs(best.angle) >= 0.35 ? best.angle : 0;
}

async function trimBorder(input) {
  return await sharp(input)
    .trim({ background: { r: 255, g: 255, b: 255, alpha: 1 }, threshold: 34 })
    .png()
    .toBuffer();
}

function clamp(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function isProbablyGray(raw, pixels) {
  let lowChroma = 0;
  let chromaSum = 0;
  const step = Math.max(1, Math.floor(pixels / 120000));

  for (let i = 0; i < pixels; i += step) {
    const o = i * 3;
    const r = raw[o], g = raw[o + 1], b = raw[o + 2];
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    chromaSum += chroma;
    if (chroma <= 16) lowChroma++;
  }

  const samples = Math.ceil(pixels / step);
  return chromaSum / samples < 7.5 || lowChroma / samples > 0.94;
}

function colorizeGray(raw, width, height) {
  const pixels = width * height;
  const out = Buffer.allocUnsafe(raw.length);

  for (let i = 0; i < pixels; i++) {
    const o = i * 3;
    const l = 0.299 * raw[o] + 0.587 * raw[o + 1] + 0.114 * raw[o + 2];
    const shadow = Math.max(0, 1 - l / 120);
    const highlight = Math.max(0, (l - 170) / 85);

    out[o]     = clamp(l * 1.08 + 8 + highlight * 8);
    out[o + 1] = clamp(l * 1.01 + 3 - shadow * 2);
    out[o + 2] = clamp(l * 0.88 + shadow * 10 - highlight * 8);
  }

  return out;
}

async function maybeColorize(input) {
  const image = sharp(input).removeAlpha();
  const meta = await image.metadata();
  const raw = await image.raw().toBuffer();
  const pixels = meta.width * meta.height;
  const gray = isProbablyGray(raw, pixels);

  if (!gray) return { buffer: input, colorized: false };

  const colorized = colorizeGray(raw, meta.width, meta.height);
  const buffer = await sharp(colorized, { raw: { width: meta.width, height: meta.height, channels: 3 } })
    .png()
    .toBuffer();

  return { buffer, colorized: true };
}

async function processFile(inputPath, outputPath, options) {
  let buffer = await fs.promises.readFile(inputPath);
  let angle = 0;
  let colorized = false;

  if (options.deskew) {
    angle = await estimateDeskewAngle(buffer);
    if (angle !== 0) {
      buffer = await sharp(buffer)
        .rotate(angle, { background: { r: 255, g: 255, b: 255, alpha: 1 } })
        .png()
        .toBuffer();
    }
  }

  if (options.trim) {
    buffer = await trimBorder(buffer);
  }

  if (options.colorize) {
    const result = await maybeColorize(buffer);
    buffer = result.buffer;
    colorized = result.colorized;
  }

  await sharp(buffer)
    .png({ compressionLevel: 6 })
    .toFile(outputPath);

  return { angle, colorized };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.input || !fs.existsSync(args.input) || !fs.statSync(args.input).isDirectory()) {
    usage();
    process.exit(args.input ? 1 : 0);
  }

  const outputFolder = args.output || path.join(path.dirname(args.input), 'javitott_kepek');
  fs.mkdirSync(outputFolder, { recursive: true });

  const files = listImages(args.input);
  if (files.length === 0) {
    console.log('Nem találtam képfájlokat a bemeneti mappában.');
    return;
  }

  console.log(`Bemenet: ${args.input}`);
  console.log(`Kimenet: ${outputFolder}`);
  console.log(`Képek: ${files.length}\n`);

  let ok = 0;
  for (let i = 0; i < files.length; i++) {
    const inputPath = files[i];
    const base = path.basename(inputPath, path.extname(inputPath));
    const target = path.join(outputFolder, `${base}_javitott.png`);
    const outputPath = args.overwrite ? target : uniquePath(target);

    process.stdout.write(`[${i + 1}/${files.length}] ${path.basename(inputPath)} ... `);
    try {
      const result = await processFile(inputPath, outputPath, args);
      const tags = [];
      if (result.angle) tags.push(`forgatás ${result.angle.toFixed(2)}°`);
      if (result.colorized) tags.push('színezve');
      console.log(`OK -> ${path.basename(outputPath)}${tags.length ? ' (' + tags.join(', ') + ')' : ''}`);
      ok++;
    } catch (e) {
      console.log(`HIBA: ${e.message}`);
    }
  }

  console.log(`\nKész: ${ok}/${files.length} kép feldolgozva.`);
}

main().catch((e) => {
  console.error('HIBA:', e.message);
  process.exit(1);
});
