'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const sharp = require('sharp');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff']);

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(status, { 'content-type': type, 'content-length': data.length });
  res.end(data);
}

function json(res, status, value) {
  send(res, status, JSON.stringify(value), 'application/json; charset=utf-8');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function safeName(name) {
  return path.basename(String(name || ''));
}

function listImages(folder) {
  return fs.readdirSync(folder)
    .filter(name => IMAGE_EXTS.has(path.extname(name).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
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

function statePath(folder) {
  return path.join(folder, '.orientation-review.json');
}

function readState(folder) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(folder), 'utf8'));
    return { bad: Array.isArray(parsed.bad) ? parsed.bad.map(safeName).filter(Boolean) : [] };
  } catch {
    return { bad: [] };
  }
}

function writeState(folder, state) {
  fs.writeFileSync(statePath(folder), JSON.stringify({ bad: state.bad || [] }, null, 2));
}

function lanUrls(port) {
  const urls = [`http://127.0.0.1:${port}/`];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const iface of entries || []) {
      if (iface.family === 'IPv4' && !iface.internal) urls.push(`http://${iface.address}:${port}/`);
    }
  }
  return urls;
}

function page() {
  return `<!doctype html>
<html lang="hu">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Photo review</title>
<style>
* { box-sizing: border-box; }
html, body { height: 100%; overscroll-behavior: none; }
body { margin: 0; background: #20212b; color: #f4f4f7; font: 14px system-ui, sans-serif; overflow: hidden; }
header { min-height: 52px; display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: #292a36; border-bottom: 1px solid #3b3d4c; }
button { height: 34px; padding: 0 10px; border: 1px solid #55586a; background: #343645; color: #fff; border-radius: 5px; cursor: pointer; white-space: nowrap; }
button:hover { background: #424557; }
button.primary { background: #6f5cf5; border-color: #6f5cf5; }
button.active { background: #168a64; border-color: #20a67b; }
input { width: 74px; height: 32px; border: 1px solid #55586a; background: #1b1c24; color: #fff; border-radius: 5px; padding: 0 8px; }
#name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #cfd2df; }
#status { color: #9fa4b8; min-width: 92px; text-align: right; }
main { height: calc(100vh - 52px); display: grid; grid-template-rows: 1fr auto; overflow: hidden; touch-action: none; }
#stage { position: relative; align-self: center; justify-self: center; max-width: 100vw; max-height: calc(100vh - 122px); touch-action: none; }
#card { position: relative; transition: transform .16s ease, opacity .16s ease; }
#img { display: block; max-width: calc(100vw - 18px); max-height: calc(100vh - 136px); box-shadow: 0 12px 40px rgba(0,0,0,.45); background: #111; user-select: none; }
#sel { position: absolute; border: 2px solid #ffe45c; background: rgba(255,228,92,.16); display: none; pointer-events: none; }
#badge { position: absolute; top: 14px; left: 14px; padding: 8px 12px; border: 2px solid #fff; border-radius: 6px; font-weight: 800; font-size: 22px; letter-spacing: .08em; opacity: 0; pointer-events: none; transform: rotate(-8deg); text-transform: uppercase; }
#badge.good { color: #4df0ad; border-color: #4df0ad; }
#badge.bad { color: #ff647c; border-color: #ff647c; }
#badge.rotate { color: #ffe45c; border-color: #ffe45c; }
#hint { min-height: 70px; display: grid; place-items: center; color: #c9ccda; text-align: center; padding: 8px 16px; background: #242633; border-top: 1px solid #3b3d4c; }
.desktop { display: inline-flex; }
@media (max-width: 760px) {
  header { flex-wrap: wrap; align-content: flex-start; min-height: 92px; padding-top: max(8px, env(safe-area-inset-top)); }
  main { height: calc(100vh - 92px); }
  #stage { max-height: calc(100vh - 164px); }
  #img { max-width: calc(100vw - 10px); max-height: calc(100vh - 176px); }
  #name, #jump, #go, #clear, #rightRest { display: none; }
  #status { min-width: 70px; margin-left: auto; }
  button { height: 38px; }
  .desktop { display: none; }
}
</style>
</head>
<body>
<header>
  <button id="triageMode" class="active">Valogatas</button>
  <button id="fixMode">Forgatas</button>
  <button id="editMode">Crop</button>
  <button id="prev">&lt;</button>
  <button id="next">&gt;</button>
  <button id="left">Balra</button>
  <button id="right">Jobbra</button>
  <button id="turn">180</button>
  <button id="rightRest" class="desktop">Innentol jobbra</button>
  <button id="save" class="primary">Mentes</button>
  <button id="cropNew" class="desktop">Crop ujkent</button>
  <button id="clear" class="desktop">Kijeloles torol</button>
  <span id="name"></span>
  <input id="jump" type="number" min="1">
  <button id="go">Ugras</button>
  <span id="status"></span>
</header>
<main>
  <div id="stage"><div id="card"><img id="img" draggable="false"><div id="sel"></div><div id="badge"></div></div></div>
  <div id="hint"></div>
</main>
<script>
let files = [];
let bad = [];
let mode = 'triage';
let index = 0;
let start = null;
let rect = null;
let pointer = null;
let animating = false;
const preloadCache = new Map();
const img = document.getElementById('img');
const card = document.getElementById('card');
const sel = document.getElementById('sel');
const badge = document.getElementById('badge');
const hint = document.getElementById('hint');
const nameEl = document.getElementById('name');
const statusEl = document.getElementById('status');
const jump = document.getElementById('jump');
const triageMode = document.getElementById('triageMode');
const fixMode = document.getElementById('fixMode');
const editMode = document.getElementById('editMode');

async function api(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

function activeFiles() { return mode === 'fix' ? bad : files; }
function current() { return activeFiles()[index]; }
function imageUrl(file) {
  return '/image/' + encodeURIComponent(file) + '?t=' + Date.now();
}
function preloadAround() {
  const active = activeFiles();
  for (let i = index + 1; i <= Math.min(active.length - 1, index + 5); i++) {
    const file = active[i];
    if (preloadCache.has(file)) continue;
    const pre = new Image();
    pre.src = imageUrl(file);
    preloadCache.set(file, pre);
  }
  for (const key of [...preloadCache.keys()]) {
    const pos = active.indexOf(key);
    if (pos < index - 1 || pos > index + 8) preloadCache.delete(key);
  }
}
function setMode(next) {
  mode = next;
  index = 0;
  rect = null;
  for (const el of [triageMode, fixMode, editMode]) el.classList.remove('active');
  if (mode === 'triage') triageMode.classList.add('active');
  if (mode === 'fix') fixMode.classList.add('active');
  if (mode === 'edit') editMode.classList.add('active');
  load();
}
function load() {
  const active = activeFiles();
  if (active.length === 0) {
    img.removeAttribute('src');
    nameEl.textContent = '';
    statusEl.textContent = '0 / 0';
    hint.textContent = mode === 'fix' ? 'Nincs hibasnak jelolt kep. Valogatas modban balra huzassal tudsz hozzaadni.' : 'Nincs kep a mappaban.';
    return;
  }
  index = Math.max(0, Math.min(index, active.length - 1));
  rect = null;
  sel.style.display = 'none';
  card.style.transform = '';
  card.style.opacity = '1';
  badge.style.opacity = '0';
  img.src = imageUrl(current());
  nameEl.textContent = current();
  statusEl.textContent = (index + 1) + ' / ' + active.length;
  jump.value = index + 1;
  if (mode === 'triage') hint.textContent = 'Jobbra huzas: jo. Balra huzas: rossz tajolas. Hibasak: ' + bad.length;
  else if (mode === 'fix') hint.textContent = 'Csak a hibasak. Jobbra huzas: 90 fok jobbra es kovetkezo. Balra: 90 fok balra. Fel: 180 fok.';
  else hint.textContent = 'Crop mod: huzz kijelolest. Mentes = felulir. Crop ujkent = uj fajl.';
  preloadAround();
}
function imgPoint(ev) {
  const b = img.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(b.width, ev.clientX - b.left)),
    y: Math.max(0, Math.min(b.height, ev.clientY - b.top)),
    w: b.width,
    h: b.height
  };
}
function draw(a, b) {
  const left = Math.min(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const width = Math.abs(a.x - b.x);
  const height = Math.abs(a.y - b.y);
  Object.assign(sel.style, { display: 'block', left: left + 'px', top: top + 'px', width: width + 'px', height: height + 'px' });
  rect = {
    x: Math.round(left * img.naturalWidth / a.w),
    y: Math.round(top * img.naturalHeight / a.h),
    width: Math.round(width * img.naturalWidth / a.w),
    height: Math.round(height * img.naturalHeight / a.h)
  };
}
img.addEventListener('mousedown', ev => { if (mode !== 'edit') return; start = imgPoint(ev); draw(start, start); });
window.addEventListener('mousemove', ev => { if (start && mode === 'edit') draw(start, imgPoint(ev)); });
window.addEventListener('mouseup', () => { start = null; });
document.getElementById('prev').onclick = () => { index = Math.max(0, index - 1); load(); };
document.getElementById('next').onclick = () => { index = Math.min(activeFiles().length - 1, index + 1); load(); };
document.getElementById('go').onclick = () => { index = Math.max(0, Math.min(activeFiles().length - 1, Number(jump.value) - 1)); load(); };
document.getElementById('clear').onclick = () => { rect = null; sel.style.display = 'none'; };
async function rotate(deg, advance) {
  await api('/rotate', { file: current(), deg });
  if (advance && index < activeFiles().length - 1) index++;
  load();
}
document.getElementById('left').onclick = () => rotate(270);
document.getElementById('right').onclick = () => rotate(90);
document.getElementById('turn').onclick = () => rotate(180);
triageMode.onclick = () => setMode('triage');
fixMode.onclick = () => setMode('fix');
editMode.onclick = () => setMode('edit');
document.getElementById('rightRest').onclick = async () => {
  if (!confirm('Az aktualis keptol a lista vegeig minden kepet 90 fokkal jobbra forgassak?')) return;
  await api('/rotate-rest', { file: current(), deg: 90 });
  load();
  flash('Maradek forgatva');
};
function flash(text) {
  statusEl.textContent = text;
  setTimeout(() => { statusEl.textContent = (index + 1) + ' / ' + activeFiles().length; }, 900);
}
function showBadge(text, cls, dx, dy) {
  badge.textContent = text;
  badge.className = cls;
  badge.style.opacity = Math.min(1, Math.abs(dx || dy) / 110);
}
async function markCurrent(isBad) {
  const file = current();
  await api('/mark', { file, bad: isBad });
  if (isBad && !bad.includes(file)) bad.push(file);
  if (!isBad) bad = bad.filter(x => x !== file);
  if (index < activeFiles().length - 1) index++;
  load();
}
async function swipeMarkCurrent(isBad) {
  const file = current();
  await api('/mark', { file, bad: isBad });
  if (isBad && !bad.includes(file)) bad.push(file);
  if (!isBad) bad = bad.filter(x => x !== file);
  if (index < activeFiles().length - 1) index++;
}
async function swipeRotate(deg) {
  await api('/rotate', { file: current(), deg });
  if (index < activeFiles().length - 1) index++;
}
function flyOut(dx, dy, action) {
  if (animating) return;
  animating = true;
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  const dirX = absX >= absY ? Math.sign(dx || 1) : 0;
  const dirY = absY > absX ? Math.sign(dy || -1) : 0;
  const outX = dirX * (window.innerWidth + 260);
  const outY = dirY * (window.innerHeight + 220);
  card.style.transition = 'transform .22s ease, opacity .22s ease';
  card.style.transform = 'translate(' + outX + 'px,' + outY + 'px) rotate(' + ((dx || outX) / 14) + 'deg)';
  card.style.opacity = '0';
  setTimeout(async () => {
    try {
      await action();
      load();
    } finally {
      card.style.transition = 'none';
      card.style.transform = 'translate(' + (-outX * 0.18) + 'px,' + (-outY * 0.18) + 'px)';
      card.style.opacity = '0';
      requestAnimationFrame(() => {
        card.style.transition = 'transform .12s ease, opacity .12s ease';
        card.style.transform = '';
        card.style.opacity = '1';
        animating = false;
      });
    }
  }, 180);
}
function onSwipe(dx, dy) {
  if (mode === 'edit' || animating) return;
  if (mode === 'triage') {
    if (dx > 70) return flyOut(dx, dy, () => swipeMarkCurrent(false));
    if (dx < -70) return flyOut(dx, dy, () => swipeMarkCurrent(true));
  }
  if (mode === 'fix') {
    if (dx > 70) return flyOut(dx, dy, () => swipeRotate(90));
    if (dx < -70) return flyOut(dx, dy, () => swipeRotate(270));
    if (dy < -70) return flyOut(dx, dy, () => swipeRotate(180));
  }
}
async function crop(modeArg) {
  if (!rect || rect.width < 10 || rect.height < 10) return;
  const result = await api('/crop', { file: current(), rect, mode: modeArg });
  if (modeArg === 'new') {
    files.splice(index + 1, 0, result.file);
    index++;
  }
  load();
}
async function save() {
  if (rect && rect.width >= 10 && rect.height >= 10) {
    await crop('overwrite');
  } else {
    await api('/save', { file: current() });
    if (index < activeFiles().length - 1) index++;
    load();
  }
  flash('Mentve');
}
document.getElementById('save').onclick = save;
document.getElementById('cropNew').onclick = () => crop('new');
window.addEventListener('pointerdown', ev => {
  if (animating) return;
  if (ev.target.closest('button,input')) return;
  pointer = { id: ev.pointerId, x: ev.clientX, y: ev.clientY };
});
window.addEventListener('pointermove', ev => {
  if (!pointer || pointer.id !== ev.pointerId || mode === 'edit' || animating) return;
  const dx = ev.clientX - pointer.x;
  const dy = ev.clientY - pointer.y;
  card.style.transform = 'translate(' + dx + 'px,' + dy + 'px) rotate(' + (dx / 18) + 'deg)';
  if (mode === 'triage') showBadge(dx > 0 ? 'JO' : 'ROSSZ', dx > 0 ? 'good' : 'bad', dx, dy);
  if (mode === 'fix') showBadge(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'JOBBRA' : 'BALRA') : '180', 'rotate', dx, dy);
});
window.addEventListener('pointerup', ev => {
  if (!pointer || pointer.id !== ev.pointerId) return;
  const dx = ev.clientX - pointer.x;
  const dy = ev.clientY - pointer.y;
  pointer = null;
  const accepted = mode === 'triage'
    ? Math.abs(dx) > 70
    : (Math.abs(dx) > 70 || dy < -70);
  badge.style.opacity = '0';
  if (accepted) onSwipe(dx, dy);
  else card.style.transform = '';
});
fetch('/list').then(r => r.json()).then(data => { files = data.files; bad = data.bad || []; load(); });
</script>
</body>
</html>`;
}

async function rotateFile(filePath, deg) {
  const tmp = filePath + '.tmp.png';
  await sharp(filePath).rotate(deg).png({ compressionLevel: 6 }).toFile(tmp);
  await fs.promises.rename(tmp, filePath);
}

async function main() {
  const folder = process.argv[2] ? path.resolve(process.argv[2]) : null;
  const port = Number(process.argv[3]) || 4589;
  if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
    console.error('Usage: node src/review-server.js <image_folder> [port]');
    process.exit(1);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (req.method === 'GET' && url.pathname === '/') return send(res, 200, page(), 'text/html; charset=utf-8');
      if (req.method === 'GET' && url.pathname === '/list') {
        const existing = new Set(listImages(folder));
        const state = readState(folder);
        const bad = state.bad.filter(file => existing.has(file));
        if (bad.length !== state.bad.length) writeState(folder, { bad });
        return json(res, 200, { files: [...existing], bad });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/image/')) {
        const file = safeName(decodeURIComponent(url.pathname.slice('/image/'.length)));
        const filePath = path.join(folder, file);
        if (!fs.existsSync(filePath)) return send(res, 404, 'missing');
        return send(res, 200, await fs.promises.readFile(filePath), 'image/png');
      }
      if (req.method === 'POST' && url.pathname === '/mark') {
        const body = await readBody(req);
        const file = safeName(body.file);
        const filePath = path.join(folder, file);
        if (!fs.existsSync(filePath)) return send(res, 404, 'missing');
        const state = readState(folder);
        const set = new Set(state.bad);
        if (body.bad) set.add(file);
        else set.delete(file);
        writeState(folder, { bad: [...set] });
        return json(res, 200, { ok: true, bad: [...set] });
      }
      if (req.method === 'POST' && url.pathname === '/rotate') {
        const body = await readBody(req);
        const file = safeName(body.file);
        const deg = Number(body.deg) || 0;
        const filePath = path.join(folder, file);
        if (!fs.existsSync(filePath)) return send(res, 404, 'missing');
        await rotateFile(filePath, deg);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/rotate-rest') {
        const body = await readBody(req);
        const files = listImages(folder);
        const start = files.indexOf(safeName(body.file));
        const deg = Number(body.deg) || 0;
        if (start < 0) return send(res, 404, 'missing');
        for (const file of files.slice(start)) await rotateFile(path.join(folder, file), deg);
        return json(res, 200, { ok: true, count: files.length - start });
      }
      if (req.method === 'POST' && url.pathname === '/save') {
        const body = await readBody(req);
        const file = safeName(body.file);
        const filePath = path.join(folder, file);
        if (!fs.existsSync(filePath)) return send(res, 404, 'missing');
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/crop') {
        const body = await readBody(req);
        const file = safeName(body.file);
        const filePath = path.join(folder, file);
        if (!fs.existsSync(filePath)) return send(res, 404, 'missing');
        const meta = await sharp(filePath).metadata();
        const r = body.rect || {};
        const left = Math.max(0, Math.min(meta.width - 1, Math.round(r.x || 0)));
        const top = Math.max(0, Math.min(meta.height - 1, Math.round(r.y || 0)));
        const width = Math.max(1, Math.min(meta.width - left, Math.round(r.width || 1)));
        const height = Math.max(1, Math.min(meta.height - top, Math.round(r.height || 1)));
        const outPath = body.mode === 'new'
          ? uniquePath(path.join(folder, `${path.basename(file, path.extname(file))}_crop.png`))
          : filePath;
        const tmp = outPath + '.tmp.png';
        await sharp(filePath).extract({ left, top, width, height }).png({ compressionLevel: 6 }).toFile(tmp);
        await fs.promises.rename(tmp, outPath);
        return json(res, 200, { ok: true, file: path.basename(outPath) });
      }
      return send(res, 404, 'not found');
    } catch (e) {
      return send(res, 500, e.message);
    }
  });

  server.listen(port, '0.0.0.0', () => {
    console.log('Review URLs:');
    for (const url of lanUrls(port)) console.log(`  ${url}`);
    console.log(`Folder: ${folder}`);
  });
}

main();
