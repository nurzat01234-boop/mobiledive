import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function isValidPngBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 24 && buf.subarray(0, 8).equals(PNG_MAGIC);
}

export function parsePngDimensions(buf) {
  if (!isValidPngBuffer(buf)) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!width || !height) return null;
  return { width, height };
}

export function parseJpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = buf[offset + 1];
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 9 <= buf.length) {
      const height = buf.readUInt16BE(offset + 5);
      const width = buf.readUInt16BE(offset + 7);
      return { width, height };
    }
    if (marker === 0xd9 || marker === 0xda) break;
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2) break;
    offset += 2 + segLen;
  }
  return null;
}

async function hasBinary(bin) {
  try {
    await execFileAsync('which', [bin], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Compress a raw Android PNG screenshot into <=720p JPEG under maxBytes (default 150KB).
 * Never crashes on empty or non-PNG buffers (e.g., FLAG_SECURE banking/payment screens).
 */
export async function compressScreenshot(
  rawBuffer,
  { maxDimension = 1280, maxBytes = 150 * 1024, quality = 70 } = {}
) {
  if (!isValidPngBuffer(rawBuffer)) {
    return {
      flagSecureBlocked: true,
      image: null,
    };
  }

  const origDims = parsePngDimensions(rawBuffer);
  if (!origDims) {
    return {
      flagSecureBlocked: true,
      image: null,
    };
  }

  // Already tiny & within target dimensions (e.g. mock or small PNG)
  const maxOrigSide = Math.max(origDims.width, origDims.height);
  if (rawBuffer.length <= maxBytes && maxOrigSide <= maxDimension && rawBuffer.length <= 16 * 1024) {
    return {
      flagSecureBlocked: false,
      image: {
        mimeType: 'image/png',
        base64: rawBuffer.toString('base64'),
        bytes: rawBuffer.length,
        width: origDims.width,
        height: origDims.height,
        compressed: false,
      },
    };
  }

  const token = crypto.randomBytes(6).toString('hex');
  const tmpIn = path.join(os.tmpdir(), `mobiledive_in_${token}.png`);
  const tmpOut = path.join(os.tmpdir(), `mobiledive_out_${token}.jpg`);

  try {
    await fs.writeFile(tmpIn, rawBuffer);

    const canSips = process.platform === 'darwin' && (await hasBinary('sips'));
    const canFfmpeg = !canSips && (await hasBinary('ffmpeg'));

    if (canSips) {
      const attempts = [
        { dim: maxDimension, q: quality },
        { dim: Math.min(maxDimension, 1024), q: 55 },
        { dim: Math.min(maxDimension, 900), q: 40 },
      ];

      let bestBuf = null;
      for (const att of attempts) {
        await execFileAsync(
          'sips',
          [
            '-Z',
            String(att.dim),
            '-s',
            'format',
            'jpeg',
            '-s',
            'formatOptions',
            String(att.q),
            tmpIn,
            '--out',
            tmpOut,
          ],
          { timeout: 10000 }
        );
        bestBuf = await fs.readFile(tmpOut);
        if (bestBuf.length <= maxBytes) break;
      }

      const dims = parseJpegDimensions(bestBuf) || origDims;
      return {
        flagSecureBlocked: false,
        image: {
          mimeType: 'image/jpeg',
          base64: bestBuf.toString('base64'),
          bytes: bestBuf.length,
          width: dims.width,
          height: dims.height,
          compressed: true,
        },
      };
    }

    if (canFfmpeg) {
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-loglevel',
          'error',
          '-i',
          tmpIn,
          '-vf',
          `scale='min(${maxDimension},iw)':'min(${maxDimension},ih)':force_original_aspect_ratio=decrease`,
          '-q:v',
          '6',
          tmpOut,
        ],
        { timeout: 10000 }
      );
      const outBuf = await fs.readFile(tmpOut);
      const dims = parseJpegDimensions(outBuf) || origDims;
      return {
        flagSecureBlocked: false,
        image: {
          mimeType: 'image/jpeg',
          base64: outBuf.toString('base64'),
          bytes: outBuf.length,
          width: dims.width,
          height: dims.height,
          compressed: true,
        },
      };
    }

    // Fallback when neither sips nor ffmpeg is present
    return {
      flagSecureBlocked: false,
      image: {
        mimeType: 'image/png',
        base64: rawBuffer.toString('base64'),
        bytes: rawBuffer.length,
        width: origDims.width,
        height: origDims.height,
        compressed: false,
      },
    };
  } finally {
    await fs.rm(tmpIn, { force: true }).catch(() => {});
    await fs.rm(tmpOut, { force: true }).catch(() => {});
  }
}
