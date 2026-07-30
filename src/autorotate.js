'use strict';

/**
 * Auto-rotate cropped photos to the correct upright orientation.
 *
 * Strategy:
 *  1. Detect faces in all 4 rotations at high detector resolution.
 *  2. If the full-image result is ambiguous, retry on four overlapping tiles.
 *     This makes small faces in old group photos large enough for TinyFace.
 *  3. Rotate only when the winning orientation has a clear confidence margin.
 *  4. An optional legacy dark-mass heuristic is available to explicit callers.
 */

const sharp  = require('sharp');
const path   = require('path');
const fs     = require('fs');

// ── face-api lazy init ────────────────────────────────────────────────────────

let faceapi = null;
let tf      = null;
let modelLoaded = false;

async function initFaceApi(modelsDir) {
  if (modelLoaded) return true;
  try {
    tf      = require('@tensorflow/tfjs');
    // Load WASM backend explicitly
    require('@tensorflow/tfjs-backend-wasm');
    await tf.setBackend('wasm');
    await tf.ready();

    faceapi = require('@vladmandic/face-api/dist/face-api.node-wasm.js');
    await faceapi.nets.tinyFaceDetector.loadFromDisk(modelsDir);
    modelLoaded = true;
    return true;
  } catch (e) {
    console.warn('face-api init failed, using heuristic only:', e.message);
    faceapi = null;
    return false;
  }
}

// ── helpers ───────────────────────────────────────────────────────────────────

const ROTATIONS = [0, 90, 180, 270];

/**
 * Rotate image buffer by `deg` degrees (0/90/180/270) using sharp.
 * Returns a JPEG buffer at reduced size for fast inference.
 */
async function rotatedJpeg(inputPath, deg, maxSide = 900) {
  let pipeline = sharp(inputPath).rotate(deg);
  const meta   = await sharp(inputPath).metadata();

  // Determine dimensions after rotation
  const origW = deg === 90 || deg === 270 ? meta.height : meta.width;
  const origH = deg === 90 || deg === 270 ? meta.width  : meta.height;
  const scale = Math.min(1.0, maxSide / Math.max(origW, origH));
  const w = Math.max(1, Math.round(origW * scale));
  const h = Math.max(1, Math.round(origH * scale));

  return pipeline
    .resize(w, h, { kernel: 'lanczos3' })
    .jpeg({ quality: 85 })
    .toBuffer();
}

// ── face detection ────────────────────────────────────────────────────────────

/**
 * Detect faces in a JPEG buffer.
 * Returns array of detections (may be empty).
 */
async function detectFaces(jpegBuf, options = {}) {
  // face-api needs an HTMLImageElement-like input; in Node we use a tensor
  const pixels = await sharp(jpegBuf).raw().toBuffer({ resolveWithObject: true });
  const tensor = tf.tensor3d(
    new Uint8Array(pixels.data),
    [pixels.info.height, pixels.info.width, pixels.info.channels === 4 ? 4 : 3],
    'int32'
  );
  const detectorOptions = new faceapi.TinyFaceDetectorOptions({
    inputSize: options.inputSize || 608,
    scoreThreshold: options.scoreThreshold ?? 0.22,
  });
  try {
    return await faceapi.detectAllFaces(tensor, detectorOptions);
  } finally {
    tensor.dispose();
  }
}

/**
 * Sum detector confidence. TinyFace itself is strongly orientation-sensitive;
 * a clear set of confident detections is more useful than assuming that faces
 * must be in the upper half (which is false for many family group photos).
 */
function faceEvidenceScore(detections) {
  return (detections || []).reduce((sum, detection) => {
    const confidence = detection.score ?? detection._score ?? detection.detection?.score ?? 0;
    return sum + Math.max(0, confidence);
  }, 0);
}

async function tiledFaceEvidence(inputPath, deg) {
  const full = await rotatedJpeg(inputPath, deg, 1400);
  const meta = await sharp(full).metadata();
  const tileW = Math.max(1, Math.round(meta.width * 0.60));
  const tileH = Math.max(1, Math.round(meta.height * 0.60));
  const positions = [
    { left: 0, top: 0 },
    { left: meta.width - tileW, top: 0 },
    { left: 0, top: meta.height - tileH },
    { left: meta.width - tileW, top: meta.height - tileH },
  ];

  let score = 0;
  let count = 0;
  for (const position of positions) {
    const tile = await sharp(full)
      .extract({ ...position, width: tileW, height: tileH })
      .jpeg({ quality: 88 })
      .toBuffer();
    const detections = await detectFaces(tile);
    score += faceEvidenceScore(detections);
    count += detections.length;
  }
  return { score, count };
}

function rankOrientationEvidence(results) {
  return results.slice().sort((a, b) => b.score - a.score);
}

function hasClearWinner(results, minScore, minMargin) {
  const ranked = rankOrientationEvidence(results);
  if (!ranked[0] || ranked[0].count === 0 || ranked[0].score < minScore) return false;
  const runnerUp = ranked[1]?.score || 0;
  return ranked[0].score - runnerUp >= minMargin;
}

// ── heuristic fallback ────────────────────────────────────────────────────────

/**
 * For each rotation, count "dark" (subject) pixels in the upper vs lower half.
 * The rotation where more mass is in the top is likely upright.
 */
async function heuristicScore(inputPath, deg) {
  const buf = await sharp(inputPath)
    .rotate(deg)
    .resize(160, 160, { fit: 'fill', kernel: 'nearest' })
    .greyscale()
    .raw()
    .toBuffer();

  let topDark = 0, botDark = 0;
  const half = 80 * 160;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] < 180) {            // "dark" = likely subject, not background
      if (i < half) topDark++;
      else           botDark++;
    }
  }
  // Return ratio: > 1 means more subject on top
  return topDark / (botDark + 1);
}

// ── public API ────────────────────────────────────────────────────────────────

/**
 * Determine the best upright rotation for an image file.
 * Returns 0, 90, 180 or 270.
 */
async function bestRotation(inputPath, modelsDir, options = {}) {
  const allowHeuristic = options.allowHeuristic !== false;
  const hasFaceApi = await initFaceApi(modelsDir);

  let bestDeg   = 0;
  let usedFaces = false;

  if (hasFaceApi) {
    const fullResults = [];
    for (const deg of ROTATIONS) {
      try {
        const jpeg = await rotatedJpeg(inputPath, deg);
        const detections = await detectFaces(jpeg);
        fullResults.push({ deg, score: faceEvidenceScore(detections), count: detections.length });
      } catch (e) {
        fullResults.push({ deg, score: 0, count: 0 });
      }
    }

    if (hasClearWinner(fullResults, 0.75, 0.35)) {
      bestDeg = rankOrientationEvidence(fullResults)[0].deg;
      usedFaces = true;
    } else {
      const tiledResults = [];
      for (const deg of ROTATIONS) {
        try {
          const tiled = await tiledFaceEvidence(inputPath, deg);
          const full = fullResults.find(result => result.deg === deg);
          tiledResults.push({
            deg,
            count: tiled.count + (full?.count || 0),
            score: tiled.score + (full?.score || 0) * 0.35,
          });
        } catch (e) {
          tiledResults.push({ deg, score: 0, count: 0 });
        }
      }
      if (hasClearWinner(tiledResults, 0.55, 0.20)) {
        bestDeg = rankOrientationEvidence(tiledResults)[0].deg;
        usedFaces = true;
      }
    }
  }

  // Fall back to heuristic if no faces found or face-api unavailable.
  // Batch finalization can disable this because the heuristic is too risky for
  // family photos with arbitrary scenes and strong scanner borders.
  if (!usedFaces && allowHeuristic) {
    let bestScore = -Infinity;
    for (const deg of ROTATIONS) {
      try {
        const score = await heuristicScore(inputPath, deg);
        if (score > bestScore) {
          bestScore = score;
          bestDeg   = deg;
        }
      } catch (e) {
        // ignore
      }
    }
  }

  return usedFaces || allowHeuristic ? bestDeg : 0;
}

/**
 * Auto-rotate an image file in-place (overwrites the file).
 * Returns the rotation applied (0/90/180/270).
 */
async function autoRotateFile(filePath, modelsDir, options = {}) {
  const deg = await bestRotation(filePath, modelsDir, options);
  if (deg === 0) return 0;          // already upright

  const tmp = filePath + '.rot.png';
  await sharp(filePath).rotate(deg).png().toFile(tmp);
  fs.renameSync(tmp, filePath);
  return deg;
}

module.exports = { autoRotateFile, bestRotation };
