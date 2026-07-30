'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const sharp = require('sharp');
const { scanWithWia, listScanners, readBmpPixels } = require('./scanner');
const { findAndCropPhotos, previewPhotoDetection } = require('./cropper');

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 620,
    title: 'Family Photo Scanner',
    backgroundColor: '#1e1e2e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());

// ── IPC handlers ──────────────────────────────────────────────────────────────

ipcMain.handle('list-scanners', async () => {
  return await listScanners();
});

async function scanToPng(scannerIndex, dpi, outputPath, onScanEvent = null, onTransferComplete = null) {
  const bmpPath = await scanWithWia(scannerIndex, dpi, outputPath, onScanEvent);
  if (onTransferComplete) onTransferComplete();
  try {
    const { pixels, width, height } = readBmpPixels(bmpPath);
    try {
      await sharp(pixels, { raw: { width, height, channels: 3 } })
        .png({ compressionLevel: 6 })
        .toFile(outputPath);
    } finally {
      pixels.fill(0);
    }
  } finally {
    if (fs.existsSync(bmpPath)) fs.unlinkSync(bmpPath);
  }
  return outputPath;
}

function forwardScanEvent(event, label = 'Scannelés') {
  if (!mainWindow || mainWindow.isDestroyed() || !event) return;
  if (event.type === 'progress') {
    const scanPercent = Math.max(0, Math.min(100, Number(event.percent) || 0));
    mainWindow.webContents.send('progress', {
      percent: 5 + Math.round(scanPercent * 0.25),
      message: `${label} folyamatban… ${scanPercent}%`,
    });
  } else if (event.type === 'preview' && event.path && fs.existsSync(event.path)) {
    const dataUrl = `data:image/jpeg;base64,${fs.readFileSync(event.path).toString('base64')}`;
    mainWindow.webContents.send('scan-live-preview', {
      percent: Math.max(0, Math.min(100, Number(event.percent) || 0)),
      dataUrl,
    });
  } else if (event.type === 'warning') {
    mainWindow.webContents.send('progress', {
      percent: 5,
      message: event.message || 'A scanner élőkép-figyelmeztetést adott.',
    });
  }
}

ipcMain.handle('scan', async (_event, { scannerIndex, dpi, outputFolder, prefix }) => {
  const fullFolder = path.join(outputFolder, 'teljes_scanek');
  fs.mkdirSync(fullFolder, { recursive: true });

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
  const safePrefix = (prefix || 'csaladi').replace(/[\\/:*?"<>|]/g, '_').trim() || 'scan';
  const scanPath = uniquePath(fullFolder, `${safePrefix}_${stamp}_teljes_scan`, 'png');

  mainWindow.webContents.send('progress', { percent: 5, message: dpi >= 1200 ? 'Scannelés folyamatban (1200 DPI – kb. 4-5 perc)...' : 'Scannelés folyamatban...' });

  // scanWithWia streams real scanner bands to the UI and returns the final BMP.
  // Convert BMP -> PNG. sharp cannot handle top-down WIA BMPs directly,
  // so we parse the BMP header manually and feed raw RGB pixels to sharp.
  // For large scans (1200 DPI) the BMP can be 400+ MB — we convert in-place
  // by reading the file once and piping raw pixels directly to sharp.
  await scanToPng(
    scannerIndex,
    dpi,
    scanPath,
    event => forwardScanEvent(event, 'Scannelés'),
    () => mainWindow.webContents.send('progress', { percent: 30, message: 'Kép konvertálása PNG-be...' })
  );

  mainWindow.webContents.send('progress', { percent: 35, message: 'Scan elmentve. Képek keresése...' });

  return scanPath;
});

ipcMain.handle('capture-background', async (_event, { scannerIndex, scannerName, dpi, outputFolder }) => {
  const referencePath = backgroundReferencePath(outputFolder, scannerName, scannerIndex, dpi);
  fs.mkdirSync(path.dirname(referencePath), { recursive: true });

  mainWindow.webContents.send('progress', {
    percent: 5,
    message: 'Üres háttér scannelése – a fedél legyen csukva, az üveg maradjon üres...',
  });
  await scanToPng(
    scannerIndex,
    dpi,
    referencePath,
    event => forwardScanEvent(event, 'Üres háttér scannelése'),
    () => mainWindow.webContents.send('progress', { percent: 30, message: 'Háttérkép konvertálása PNG-be...' })
  );
  mainWindow.webContents.send('progress', { percent: 100, message: 'Üres háttér-referencia elmentve.' });
  return referencePath;
});

ipcMain.handle('get-background-reference', async (_event, { scannerIndex, scannerName, dpi, outputFolder }) => {
  const referencePath = backgroundReferencePath(outputFolder, scannerName, scannerIndex, dpi);
  return fs.existsSync(referencePath) ? referencePath : null;
});

ipcMain.handle('preview-detection', async (_event, {
  scanPath,
  outputFolder,
  expectedCount,
  scannerIndex,
  scannerName,
  dpi,
  referenceDetect,
}) => {
  if (!scanPath || !fs.existsSync(scanPath)) {
    throw new Error('Az aktuális scan fájl nem található.');
  }

  const backgroundPath = backgroundReferencePath(outputFolder, scannerName, scannerIndex, dpi);
  const result = await previewPhotoDetection(scanPath, {
    expectedCount,
    backgroundPath,
    referenceDetect,
  });

  const { previewPng, ...metadata } = result;
  return {
    ...metadata,
    previewDataUrl: `data:image/png;base64,${previewPng.toString('base64')}`,
  };
});

ipcMain.handle('crop', async (_event, {
  scanPath,
  outputFolder,
  prefix,
  expectedCount,
  processingMode,
  scannerIndex,
  scannerName,
  dpi,
  referenceDetect,
}) => {
  const cropFolder = path.join(outputFolder, 'kivagott_kepek');
  fs.mkdirSync(cropFolder, { recursive: true });

  const safePrefix = (prefix || 'csaladi').replace(/[\\/:*?"<>|]/g, '_').trim() || 'scan';

  const onProgress = (percent, message) => {
    mainWindow.webContents.send('progress', { percent, message });
  };

  const backgroundPath = backgroundReferencePath(outputFolder, scannerName, scannerIndex, dpi);
  const hasBackground = fs.existsSync(backgroundPath);
  const maskFolder = path.join(outputFolder, 'hatter_ellenorzes');
  const scanBase = path.parse(scanPath).name;
  const maskPreviewPath = hasBackground
    ? uniquePath(maskFolder, `${scanBase}_zold_hatter`, 'png')
    : null;

  const saved = await findAndCropPhotos(scanPath, cropFolder, safePrefix, onProgress, {
    expectedCount,
    processingMode,
    backgroundPath: hasBackground ? backgroundPath : null,
    maskPreviewPath,
    referenceDetect,
  });
  const albumPreviews = await createAlbumThumbnails(saved, outputFolder);
  return {
    saved,
    albumPreviews,
    maskPreview: maskPreviewPath && fs.existsSync(maskPreviewPath) ? maskPreviewPath : null,
    usedBackground: Boolean(maskPreviewPath && fs.existsSync(maskPreviewPath)),
  };
});

ipcMain.handle('create-document-pdf', async (_event, { pages, outputFolder, prefix }) => {
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Error('Nincs oldal a dokumentumban.');
  }

  const validPages = pages.map(String).filter(p => fs.existsSync(p));
  if (validPages.length !== pages.length) {
    throw new Error('Egy vagy tobb dokumentum oldal nem talalhato.');
  }

  const safePrefix = (prefix || 'dokumentum').replace(/[\\/:*?"<>|]/g, '_').trim() || 'dokumentum';
  const docFolder = path.join(outputFolder, 'dokumentumok');
  fs.mkdirSync(docFolder, { recursive: true });

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
  const defaultPath = uniquePath(docFolder, `${safePrefix}_${stamp}`, 'pdf');
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'PDF mentese',
    defaultPath,
    filters: [{ name: 'PDF dokumentum', extensions: ['pdf'] }],
  });
  if (result.canceled || !result.filePath) return null;

  mainWindow.webContents.send('progress', { percent: 90, message: 'PDF keszitese...' });
  await createPdfFromImages(validPages, result.filePath);
  mainWindow.webContents.send('progress', { percent: 100, message: 'PDF elmentve.' });
  return result.filePath;
});

ipcMain.handle('open-folder', async (_event, folderPath) => {
  fs.mkdirSync(folderPath, { recursive: true });
  shell.openPath(folderPath);
});

ipcMain.handle('browse-folder', async (_event, currentPath) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    defaultPath: currentPath || path.join(os.homedir(), 'Pictures', 'FamilyPhotoScans'),
  });
  if (result.canceled) return null;
  return result.filePaths[0];
});

ipcMain.handle('default-output', () => {
  return path.join(os.homedir(), 'Pictures', 'FamilyPhotoScans');
});

// ── helpers ───────────────────────────────────────────────────────────────────

function uniquePath(folder, base, ext) {
  let candidate = path.join(folder, `${base}.${ext}`);
  let n = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(folder, `${base}_${n}.${ext}`);
    n++;
  }
  return candidate;
}

function safeFilePart(value, fallback) {
  const safe = String(value || '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/[^\p{L}\p{N}._-]/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^[_\.]+|[_\.]+$/g, '');
  return safe || fallback;
}

function backgroundReferencePath(outputFolder, scannerName, scannerIndex, dpi) {
  const root = String(outputFolder || '').trim();
  if (!root) return path.join('__missing_output_folder__', 'reference.png');
  const scannerKey = safeFilePart(scannerName, `scanner_${scannerIndex || 1}`);
  const dpiKey = Math.max(1, parseInt(dpi, 10) || 300);
  return path.join(root, 'hatter_referenciak', `${scannerKey}_${dpiKey}dpi.png`);
}

async function createAlbumThumbnails(imagePaths, outputFolder) {
  const thumbnailFolder = path.join(outputFolder, 'album_elonezetek');
  fs.mkdirSync(thumbnailFolder, { recursive: true });
  const thumbnails = [];

  for (const imagePath of imagePaths) {
    const base = `${path.parse(imagePath).name}_album`;
    const thumbnailPath = uniquePath(thumbnailFolder, base, 'jpg');
    try {
      await sharp(imagePath)
        .resize(180, 140, { fit: 'cover', position: 'attention' })
        .jpeg({ quality: 82, chromaSubsampling: '4:4:4' })
        .toFile(thumbnailPath);
      thumbnails.push(thumbnailPath);
    } catch (e) {
      console.warn(`album thumbnail failed for ${imagePath}:`, e.message);
      thumbnails.push(null);
    }
  }
  return thumbnails;
}

async function createPdfFromImages(imagePaths, outputPath) {
  const win = new BrowserWindow({
    show: false,
    width: 794,
    height: 1123,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const pagesHtml = imagePaths.map((imagePath) => {
    const src = pathToFileURL(imagePath).href;
    return `<section class="page"><img src="${escapeHtml(src)}" /></section>`;
  }).join('');

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  @page { size: A4; margin: 0; }
  html, body { margin: 0; padding: 0; background: white; }
  .page {
    width: 210mm;
    height: 297mm;
    page-break-after: always;
    break-after: page;
    display: flex;
    align-items: center;
    justify-content: center;
    background: white;
    overflow: hidden;
  }
  .page:last-child { page-break-after: auto; break-after: auto; }
  img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    display: block;
  }
</style>
</head>
<body>${pagesHtml}</body>
</html>`;

  const tempHtml = path.join(os.tmpdir(), `family-photo-document-${Date.now()}-${Math.random().toString(16).slice(2)}.html`);

  try {
    fs.writeFileSync(tempHtml, html, 'utf8');
    await win.loadFile(tempHtml);
    await win.webContents.executeJavaScript(`
      Promise.all(Array.from(document.images).map((img) => {
        if (img.complete && img.naturalWidth > 0) return true;
        return new Promise((resolve, reject) => {
          img.onload = () => resolve(true);
          img.onerror = () => reject(new Error('Nem sikerult betolteni egy dokumentum oldalt.'));
        });
      }))
    `);
    const pdf = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { marginType: 'none' },
      preferCSSPageSize: true,
    });
    fs.writeFileSync(outputPath, pdf);
  } finally {
    try {
      if (fs.existsSync(tempHtml)) fs.unlinkSync(tempHtml);
    } catch (_e) {
      // Best effort cleanup only.
    }
    win.destroy();
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
