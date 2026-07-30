'use strict';

/**
 * WIA scanner integration via PowerShell COM bridge.
 * Requires the Windows WIA driver to be installed.
 */

const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const os = require('os');
const fs = require('fs');

// ── BMP reader ────────────────────────────────────────────────────────────────
// sharp cannot handle top-down BMPs (negative height) produced by WIA.
// We parse the BMP header manually and feed raw pixels to sharp.

function readBmpPixels(bmpPath) {
  const buf = fs.readFileSync(bmpPath);
  if (buf[0] !== 0x42 || buf[1] !== 0x4D) throw new Error('Nem BMP fájl');

  const dataOffset = buf.readUInt32LE(10);
  const width      = buf.readInt32LE(18);
  const rawHeight  = buf.readInt32LE(22);
  const bpp        = buf.readUInt16LE(28);
  const compress   = buf.readUInt32LE(30);

  if (compress !== 0) throw new Error(`Tömörített BMP nem támogatott (${compress})`);
  if (bpp !== 24 && bpp !== 32) throw new Error(`Nem támogatott BMP mélység: ${bpp}`);

  const height   = Math.abs(rawHeight);
  const topDown  = rawHeight < 0;
  const channels = bpp === 24 ? 3 : 4;
  const rowBytes = Math.ceil(width * channels / 4) * 4; // BMP row padding

  // Output: plain RGB (no padding, top-to-bottom)
  const rgb = Buffer.allocUnsafe(width * height * 3);

  for (let row = 0; row < height; row++) {
    const srcRow  = topDown ? row : (height - 1 - row);
    const srcOff  = dataOffset + srcRow * rowBytes;
    const dstOff  = row * width * 3;

    for (let col = 0; col < width; col++) {
      const s = srcOff + col * channels;
      const d = dstOff + col * 3;
      // BMP stores BGR; convert to RGB
      rgb[d]     = buf[s + 2]; // R
      rgb[d + 1] = buf[s + 1]; // G
      rgb[d + 2] = buf[s];     // B
    }
  }

  return { pixels: rgb, width, height };
}

module.exports.readBmpPixels = readBmpPixels;

// ── PowerShell snippets ───────────────────────────────────────────────────────

const PS_LIST_SCANNERS = `
$manager = New-Object -ComObject WIA.DeviceManager
$out = @()
for ($i = 1; $i -le $manager.DeviceInfos.Count; $i++) {
  $info = $manager.DeviceInfos.Item($i)
  if ($info.Type -eq 1) {
    $name = "Scanner $i"
    foreach ($p in $info.Properties) {
      if ($p.Name -eq "Name") { $name = [string]$p.Value; break }
    }
    $dpis = @(75,100,200,300,600,1200)
    try {
      $dev = $info.Connect()
      if ($dev.Items.Count -ge 1) {
        $item = $dev.Items.Item(1)
        foreach ($p in $item.Properties) {
          if ($p.PropertyID -eq 6147) {
            $vals = @()
            try {
              for ($j = 1; $j -le $p.SubTypeValues.Count; $j++) {
                $v = [int]$p.SubTypeValues.Item($j)
                if ($v -gt 0 -and $vals -notcontains $v) { $vals += $v }
              }
            } catch {}
            if ($vals.Count -gt 0) { $dpis = $vals | Sort-Object }
            break
          }
        }
      }
    } catch {}
    $out += [pscustomobject]@{ index = $i; name = $name; dpis = $dpis }
  }
}
$out | ConvertTo-Json -Compress
`;

function makeScanScript(scannerIndex, dpi, outputPath) {
  // We save as BMP (universally supported by all WIA drivers).
  // main.js will convert the BMP to PNG via sharp afterwards.
  const bmpPath = outputPath.replace(/\.png$/i, '.bmp');
  const psBmp = bmpPath.replace(/\\/g, '\\\\');
  return `
$ErrorActionPreference = "Continue"
$idx = ${scannerIndex}
$dpi = ${dpi}
$bmpPath = "${psBmp}"
try {
  $manager = New-Object -ComObject WIA.DeviceManager
  $info = $manager.DeviceInfos.Item($idx)
  $device = $info.Connect()
  if ($device.Items.Count -lt 1) { throw "Scanner nem adott vissza scannelheto elemet." }
  $item = $device.Items.Item(1)
  function Set-Prop($props, $id, $val) {
    foreach ($p in $props) {
      if ($p.PropertyID -eq $id) { try { $p.Value = $val } catch {} ; return }
    }
  }
  Set-Prop $item.Properties 6146 1
  Set-Prop $item.Properties 6147 $dpi
  Set-Prop $item.Properties 6148 $dpi
  Set-Prop $item.Properties 6149 0
  Set-Prop $item.Properties 6150 0
  $bmpFmt = "{B96B3CAB-0728-11D3-9D7B-0000F81EF32E}"
  $img = $item.Transfer($bmpFmt)
  if (Test-Path -LiteralPath $bmpPath) { Remove-Item -LiteralPath $bmpPath -Force }
  $img.SaveFile($bmpPath)
  if (-not (Test-Path -LiteralPath $bmpPath)) { throw "A fajl nem keletkezett: $bmpPath" }
  Write-Output "BMP:$bmpPath"
} catch {
  Write-Output "ERROR:$_"
  exit 1
}
`;
}

// ── helpers ───────────────────────────────────────────────────────────────────

function runPS(script, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const tmp = path.join(os.tmpdir(), `fps_${Date.now()}.ps1`);
    fs.writeFileSync(tmp, '\uFEFF' + script, 'utf8'); // BOM so PS reads UTF-8
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmp],
      { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        fs.unlink(tmp, () => {});
        if (err) {
          const detail = [stderr, stdout].filter(Boolean).join('\n').trim() || err.message;
          reject(new Error(detail));
        } else {
          resolve(stdout.trim());
        }
      }
    );
  });
}

// ── Banded WIA live transfer helper ─────────────────────────────────────────

let liveHelperPromise = null;

function ensureLiveHelper() {
  if (liveHelperPromise) return liveHelperPromise;

  liveHelperPromise = new Promise((resolve, reject) => {
    try {
      const sourcePath = path.join(__dirname, 'native', 'WiaLiveScan.cs');
      const source = fs.readFileSync(sourcePath, 'utf8');
      const hash = crypto.createHash('sha256').update(source).digest('hex').slice(0, 16);
      const cacheFolder = path.join(os.tmpdir(), 'family-photo-scanner-wia');
      const cachedSource = path.join(cacheFolder, `WiaLiveScan_${hash}.cs`);
      const exePath = path.join(cacheFolder, `WiaLiveScan_${hash}.exe`);
      fs.mkdirSync(cacheFolder, { recursive: true });

      if (fs.existsSync(exePath)) {
        resolve(exePath);
        return;
      }

      fs.writeFileSync(cachedSource, source, 'utf8');
      const windowsFolder = process.env.WINDIR || 'C:\\Windows';
      const compilerCandidates = [
        path.join(windowsFolder, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
        path.join(windowsFolder, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
      ];
      const compiler = compilerCandidates.find(candidate => fs.existsSync(candidate));
      if (!compiler) throw new Error('A Windows .NET C# fordítója nem található.');

      execFile(compiler, [
        '/nologo',
        '/target:exe',
        '/platform:x64',
        '/optimize+',
        '/reference:System.Drawing.dll',
        `/out:${exePath}`,
        cachedSource,
      ], { encoding: 'utf8', timeout: 60000 }, (error, stdout, stderr) => {
        if (error || !fs.existsSync(exePath)) {
          liveHelperPromise = null;
          reject(new Error([stderr, stdout, error && error.message].filter(Boolean).join('\n').trim()));
          return;
        }
        resolve(exePath);
      });
    } catch (error) {
      liveHelperPromise = null;
      reject(error);
    }
  });

  return liveHelperPromise;
}

function scanWithBandedWia(exePath, scannerIndex, dpi, bmpPath, onEvent, timeoutMs) {
  return new Promise((resolve, reject) => {
    const previewFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'fps_wia_preview_'));
    const child = spawn(exePath, [String(scannerIndex), String(dpi), bmpPath, previewFolder], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdoutBuffer = '';
    let stderr = '';
    let reportedBmp = null;
    let settled = false;

    const emitEvent = event => {
      if (!onEvent) return;
      try { onEvent(event); } catch (_) {}
    };

    const cleanup = () => {
      try {
        const resolved = path.resolve(previewFolder);
        const tempRoot = path.resolve(os.tmpdir()) + path.sep;
        if (resolved.startsWith(tempRoot) && path.basename(resolved).startsWith('fps_wia_preview_')) {
          fs.rmSync(resolved, { recursive: true, force: true });
        }
      } catch (_) {}
    };

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };

    const handleLine = line => {
      if (!line) return;
      const parts = line.split('|');
      if (parts[0] === 'EVENT' && parts[1] === 'PROGRESS') {
        emitEvent({ type: 'progress', percent: Number(parts[2]) || 0 });
      } else if (parts[0] === 'EVENT' && parts[1] === 'PREVIEW') {
        emitEvent({ type: 'preview', percent: Number(parts[2]) || 0, path: parts.slice(3).join('|') });
      } else if (parts[0] === 'EVENT' && parts[1] === 'WARNING') {
        emitEvent({ type: 'warning', message: parts.slice(2).join('|') });
      } else if (parts[0] === 'BMP') {
        reportedBmp = parts.slice(1).join('|');
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop();
      lines.forEach(handleLine);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => finish(error));
    child.on('close', code => {
      handleLine(stdoutBuffer.trim());
      if (code !== 0) {
        finish(new Error(stderr.trim() || `A WIA élőkép-segédprogram ${code} hibakóddal leállt.`));
      } else if (!reportedBmp || !fs.existsSync(reportedBmp)) {
        finish(new Error('A WIA élőkép-segédprogram nem készítette el a BMP fájlt.'));
      } else {
        finish(null, reportedBmp);
      }
    });

    const timer = setTimeout(() => {
      child.kill();
      finish(new Error('A scanner túllépte a megengedett beolvasási időt.'));
    }, timeoutMs);
  });
}

// ── public API ────────────────────────────────────────────────────────────────

async function listScanners() {
  try {
    const raw = await runPS(PS_LIST_SCANNERS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    // ConvertTo-Json wraps single object without array
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch (e) {
    console.error('listScanners error:', e.message);
    return [];
  }
}

async function scanWithWia(scannerIndex, dpi, outputPath, onEvent = null) {
  // 1200 DPI scans can take 4-5 minutes; allow up to 10 minutes
  const timeoutMs = dpi >= 1200 ? 600000 : dpi >= 600 ? 300000 : 180000;
  const bmpPath = outputPath.replace(/\.png$/i, '.bmp');

  let helper = null;
  try {
    helper = await ensureLiveHelper();
  } catch (liveError) {
    if (onEvent) {
      onEvent({
        type: 'warning',
        message: `Az élőkép nem indult el, hagyományos WIA scan következik: ${liveError.message}`,
      });
    }
  }

  // Once a banded acquisition starts, never silently start a second physical
  // scan after an error. That could surprise the user and move/heat the device.
  if (helper) {
    try {
      return await scanWithBandedWia(helper, scannerIndex, dpi, bmpPath, onEvent, timeoutMs);
    } catch (error) {
      throw new Error(`WIA élőkép-scan hiba: ${error.message}`);
    }
  }

  const script = makeScanScript(scannerIndex, dpi, outputPath);
  let result;
  try {
    result = await runPS(script, timeoutMs);
  } catch (e) {
    throw new Error(`Scanner PS hiba: ${e.message}`);
  }
  const errLine = result.split(/\r?\n/).find(l => l.startsWith('ERROR:'));
  if (errLine) throw new Error(`Scanner hiba: ${errLine.slice(6).trim()}`);

  const bmpLine = result.split(/\r?\n/).find(l => l.startsWith('BMP:'));
  if (!bmpLine) {
    throw new Error(`Scanner hiba (nincs BMP kimenet):\n${result}`);
  }
  return bmpLine.slice(4).trim();
}

module.exports = { listScanners, scanWithWia, readBmpPixels };
