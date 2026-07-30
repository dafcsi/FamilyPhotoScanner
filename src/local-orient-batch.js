'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { bestRotation } = require('./autorotate');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff']);
const ROTATIONS = [0, 90, 180, 270];

function parseArgs(argv) {
  const args = {
    folder: null,
    apply: false,
    limit: 80,
    start: 1,
    sampleEvery: 1,
    force: null,
  };

  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') args.apply = true;
    else if (arg === '--limit') args.limit = Math.max(1, parseInt(argv[++i], 10) || args.limit);
    else if (arg === '--start') args.start = Math.max(1, parseInt(argv[++i], 10) || args.start);
    else if (arg === '--sample-every') args.sampleEvery = Math.max(1, parseInt(argv[++i], 10) || args.sampleEvery);
    else if (arg === '--force') {
      const deg = parseInt(argv[++i], 10);
      if (!ROTATIONS.includes(deg)) throw new Error('--force csak 0, 90, 180 vagy 270 lehet');
      args.force = deg;
    } else {
      positional.push(arg);
    }
  }

  args.folder = positional[0] ? path.resolve(positional[0]) : null;
  return args;
}

function usage() {
  console.log([
    'Hasznalat:',
    '  node src/local-orient-batch.js <mappa> [opciok]',
    '',
    'Opciok:',
    '  --apply              tenylegesen forgat, kulonben csak javaslatot ir',
    '  --start <n>          hanyadik keptol kezdje, alap: 1',
    '  --limit <n>          ennyi kepet mintazzon AI-val, alap: 80',
    '  --sample-every <n>   minden n-edik kepet mintazza, alap: 1',
    '  --force <deg>        AI nelkul azonnal ezt a forgatast hasznalja',
    '',
    'Pelda:',
    '  node src/local-orient-batch.js C:\\kepek --start 14 --force 90 --apply',
  ].join('\n'));
}

function listImages(folder) {
  return fs.readdirSync(folder)
    .filter(name => IMAGE_EXTS.has(path.extname(name).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map(name => path.join(folder, name));
}

function chooseDominant(votes) {
  const total = Object.values(votes).reduce((a, b) => a + b, 0);
  const sorted = ROTATIONS
    .map(deg => ({ deg, count: votes[deg] || 0 }))
    .sort((a, b) => b.count - a.count);
  const best = sorted[0];
  const second = sorted[1];
  const ratio = total ? best.count / total : 0;
  return {
    deg: best.deg,
    total,
    ratio,
    confident: total >= 8 && best.deg !== 0 && ratio >= 0.58 && best.count >= second.count + 3,
  };
}

async function rotateFile(filePath, deg) {
  if (deg === 0) return;
  const tmp = filePath + '.orient.png';
  await sharp(filePath).rotate(deg).png({ compressionLevel: 6 }).toFile(tmp);
  await fs.promises.rename(tmp, filePath);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.folder || !fs.existsSync(args.folder) || !fs.statSync(args.folder).isDirectory()) {
    usage();
    process.exit(args.folder ? 1 : 0);
  }

  const files = listImages(args.folder);
  const startIndex = Math.min(files.length, args.start - 1);
  const targets = files.slice(startIndex);
  if (targets.length === 0) {
    console.log('Nincs feldolgozando kep.');
    return;
  }

  let deg = args.force;
  if (deg === null) {
    const modelsDir = path.join(__dirname, '..', 'assets', 'models');
    const samples = targets
      .filter((_, i) => i % args.sampleEvery === 0)
      .slice(0, args.limit);
    const votes = { 0: 0, 90: 0, 180: 0, 270: 0 };

    console.log(`AI mintavetelezes: ${samples.length} kep`);
    for (let i = 0; i < samples.length; i++) {
      const file = samples[i];
      const vote = await bestRotation(file, modelsDir, { allowHeuristic: false });
      votes[vote] = (votes[vote] || 0) + 1;
      console.log(`[${i + 1}/${samples.length}] ${path.basename(file)} -> ${vote}`);
    }

    const dominant = chooseDominant(votes);
    console.log('\nSzavazatok:', votes);
    console.log(`Javasolt dominans forgatas: ${dominant.deg} fok (${Math.round(dominant.ratio * 100)}%)`);
    if (!dominant.confident) {
      console.log('Nem eleg magabiztos. Nem forgatok automatikusan. Hasznalhatsz --force 90/180/270 opciot, ha tudod az iranyt.');
      return;
    }
    deg = dominant.deg;
  }

  console.log(`\nCelmappa: ${args.folder}`);
  console.log(`Kezdes: ${args.start}. kep`);
  console.log(`Forgatas: ${deg} fok`);
  console.log(`Kepek: ${targets.length}`);

  if (!args.apply) {
    console.log('\nDry-run. Ha jo, futtasd ujra --apply opcioval.');
    return;
  }

  for (let i = 0; i < targets.length; i++) {
    await rotateFile(targets[i], deg);
    if ((i + 1) % 25 === 0 || i === targets.length - 1) {
      console.log(`[${i + 1}/${targets.length}] forgatva`);
    }
  }

  console.log('Kesz.');
}

main().catch(e => {
  console.error('HIBA:', e.message);
  process.exit(1);
});
