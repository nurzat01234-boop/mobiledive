import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { getDisplaySize, normalizeRotation } from '../coords.js';
import { compressScreenshot } from '../image-compress.js';
import { escapeAdbInputText, isAsciiPrintable } from '../shell-escape.js';
import { parseUiAutomatorXml } from '../ui-tree.js';

const execFileAsync = promisify(execFile);

const KEY_CODES = {
  HOME: 3,
  BACK: 4,
  CALL: 5,
  ENDCALL: 6,
  UP: 19,
  DOWN: 20,
  LEFT: 21,
  RIGHT: 22,
  CENTER: 23,
  VOLUME_UP: 24,
  VOLUME_DOWN: 25,
  POWER: 26,
  CAMERA: 27,
  CLEAR: 28,
  TAB: 61,
  SPACE: 62,
  ENTER: 66,
  DELETE: 67,
  BACKSPACE: 67,
  MENU: 82,
  SEARCH: 84,
  ESCAPE: 111,
  RECENTS: 187,
  APP_SWITCH: 187,
};

const LEVEL_RANK = { V: 0, D: 1, I: 2, W: 3, E: 4, F: 5, A: 6 };

/**
 * Pure parser for batched Android metadata probe output.
 */
export function parseDeviceMetadataOutput(raw = '') {
  const sizeMatch =
    raw.match(/Override size:\s*(\d+)x(\d+)/) || raw.match(/Physical size:\s*(\d+)x(\d+)/);
  const physicalSize = sizeMatch
    ? { width: Number(sizeMatch[1]), height: Number(sizeMatch[2]) }
    : { width: 1080, height: 2400 };

  const rotMatch =
    raw.match(/SurfaceOrientation:\s*(\d+)/) ||
    raw.match(/mCurrentRotation=ROTATION_(\d+)/) ||
    raw.match(/mCurrentRotation=(\d+)/) ||
    raw.match(/rotation=(\d+)/i);
  const rotation = rotMatch ? normalizeRotation(Number(rotMatch[1])) : 0;

  const focusMatch =
    raw.match(/mCurrentFocus=Window\{[^\s]+\s+[^\s]+\s+([^\s}]+)\}/) ||
    raw.match(/mFocusedApp=ActivityRecord\{[^\s]+\s+[^\s]+\s+([^\s}]+)\}/);
  const activity = focusMatch ? focusMatch[1] : '';

  // Screen power / lock state detection
  let screenState = 'awake';
  if (/mWakefulness=(Asleep|Dozing)/i.test(raw) || /Display Power:\s*state=OFF/i.test(raw)) {
    screenState = 'off';
  } else if (
    /mShowingLockscreen=true/i.test(raw) ||
    /isStatusBarKeyguard=true/i.test(raw) ||
    /mDreamingLockscreen=true/i.test(raw) ||
    /Keyguard/i.test(activity)
  ) {
    screenState = 'locked';
  }

  // Soft keyboard visibility
  const imeVisible = /mInputShown=true/i.test(raw);

  return {
    physicalSize,
    rotation,
    displaySize: getDisplaySize(physicalSize, rotation),
    activity,
    screenState,
    imeVisible,
  };
}

/**
 * Pure helper to filter Android logcat output by PID/package, severity level, keyword, and line limit.
 */
export function filterLogcatOutput(
  raw = '',
  { pid = null, packageName = '', level = '', keyword = '', lines = 120 } = {}
) {
  const minRank = level ? (LEVEL_RANK[String(level).toUpperCase()[0]] ?? 0) : 0;
  const kwLower = keyword ? keyword.toLowerCase() : '';
  const pkgLower = packageName ? packageName.toLowerCase() : '';

  const allLines = String(raw)
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l && !l.startsWith('--------- beginning of'));

  const filtered = allLines.filter((line) => {
    // Match level from standard threadtime/brief/time logcat lines
    if (minRank > 0) {
      const m =
        line.match(/^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+\d+\s+([VDIWEFA])\s+/) ||
        line.match(/^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+([VDIWEFA])\//) ||
        line.match(/^([VDIWEFA])\//);
      if (m) {
        const lineRank = LEVEL_RANK[m[1]] ?? 0;
        if (lineRank < minRank) return false;
      }
    }

    if (pkgLower) {
      const lineLower = line.toLowerCase();
      const pidMatched = pid && new RegExp(`\\b${pid}\\b`).test(line);
      const pkgMatched = lineLower.includes(pkgLower);
      if (!pidMatched && !pkgMatched) return false;
    }

    if (kwLower && !line.toLowerCase().includes(kwLower)) {
      return false;
    }

    return true;
  });

  const maxLines = Math.max(1, Number(lines) || 120);
  return filtered.slice(-maxLines);
}

/**
 * Run a child command with a strict timeout that sends SIGKILL to the local child
 * and invokes an optional cleanup callback (e.g., killing remote uiautomator).
 */
export function runSpawnWithSigkill(command, args, { timeoutMs = 3000, onTimeoutCleanup = null } = {}) {
  return new Promise((resolve) => {
    let stdoutChunks = [];
    let stderrChunks = [];
    let settled = false;
    let timedOut = false;

    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore if already exited
      }
      if (typeof onTimeoutCleanup === 'function') {
        Promise.resolve(onTimeoutCleanup()).catch(() => {});
      }
      finish({
        ok: false,
        timedOut: true,
        killedWithSigkill: true,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        reason: `Command timed out after ${timeoutMs}ms (terminated with SIGKILL)`,
      });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    child.on('error', (err) => {
      finish({
        ok: false,
        timedOut: false,
        killedWithSigkill: false,
        stdout: '',
        stderr: err.message,
        reason: err.message,
      });
    });

    child.on('close', (code) => {
      if (timedOut) return;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      finish({
        ok: code === 0,
        timedOut: false,
        killedWithSigkill: false,
        exitCode: code,
        stdout,
        stderr,
        reason: code === 0 ? '' : stderr || `Exited with code ${code}`,
      });
    });
  });
}

export class AdbDriver {
  constructor({ adbPath = process.env.ADB_PATH || 'adb', dumpTimeoutMs = 3000 } = {}) {
    this.adbPath = adbPath;
    this.dumpTimeoutMs = dumpTimeoutMs;
    this.type = 'adb';
  }

  async execAdb(args, { serial, encoding = 'utf8', maxBuffer = 30 * 1024 * 1024, timeout = 15000 } = {}) {
    const fullArgs = serial ? ['-s', serial, ...args] : args;
    const { stdout } = await execFileAsync(this.adbPath, fullArgs, {
      encoding,
      maxBuffer,
      timeout,
    });
    return stdout;
  }

  async isAvailable() {
    try {
      await execFileAsync(this.adbPath, ['version'], { timeout: 3000 });
      return true;
    } catch {
      return false;
    }
  }

  async listDevices() {
    try {
      const out = await this.execAdb(['devices', '-l']);
      const lines = out
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('List of devices'));

      return lines
        .map((line) => {
          const parts = line.split(/\s+/);
          const serial = parts[0];
          const state = parts[1];
          const modelMatch = line.match(/model:([^\s]+)/);
          return {
            id: serial,
            driver: 'adb',
            state,
            model: modelMatch ? modelMatch[1] : 'Android Device',
            ready: state === 'device',
          };
        })
        .filter((d) => d.id);
    } catch {
      return [];
    }
  }

  async getDeviceMetadata(serial) {
    try {
      const probeCmd =
        'wm size; dumpsys input | grep -m 1 SurfaceOrientation; dumpsys window displays | grep -E "mCurrentFocus|mFocusedApp|mCurrentRotation|mShowingLockscreen|isStatusBarKeyguard" | head -n 12; dumpsys power | grep -E "mWakefulness|Display Power" | head -n 4; dumpsys input_method | grep -m 1 mInputShown';
      const out = await this.execAdb(['shell', probeCmd], { serial, timeout: 5000 });
      return parseDeviceMetadataOutput(out);
    } catch {
      return parseDeviceMetadataOutput('');
    }
  }

  async captureRawScreenshot(serial) {
    try {
      const buf = await this.execAdb(['exec-out', 'screencap', '-p'], {
        serial,
        encoding: 'buffer',
        timeout: 12000,
      });
      return buf;
    } catch {
      return Buffer.alloc(0);
    }
  }

  async cleanupRemoteUiAutomator(serial) {
    try {
      await this.execAdb(['shell', 'pkill -9 uiautomator 2>/dev/null || killall -9 uiautomator 2>/dev/null || true'], {
        serial,
        timeout: 2000,
      });
    } catch {
      // Best-effort remote cleanup
    }
  }

  async dumpUiXml(serial) {
    const args = serial
      ? ['-s', serial, 'exec-out', 'uiautomator', 'dump', '/dev/tty']
      : ['exec-out', 'uiautomator', 'dump', '/dev/tty'];

    const res = await runSpawnWithSigkill(this.adbPath, args, {
      timeoutMs: this.dumpTimeoutMs,
      onTimeoutCleanup: () => this.cleanupRemoteUiAutomator(serial),
    });

    const combined = `${res.stdout}\n${res.stderr}`;
    const idleErr = /ERROR:\s*could not get idle state/i.test(combined);
    if (res.timedOut || idleErr) {
      return {
        xml: '',
        degraded: true,
        degradedReason: res.timedOut
          ? `uiautomator dump timed out after ${this.dumpTimeoutMs}ms (SIGKILL applied); degraded to screenshot-only. Consider upgrading to L2 Companion.`
          : 'uiautomator dump failed with "could not get idle state" (active animation/video); degraded to screenshot-only.',
      };
    }

    const xmlStart = res.stdout.indexOf('<?xml');
    const xmlEnd = res.stdout.lastIndexOf('</hierarchy>');
    if (xmlStart !== -1 && xmlEnd !== -1) {
      return {
        xml: res.stdout.slice(xmlStart, xmlEnd + '</hierarchy>'.length),
        degraded: false,
        degradedReason: '',
      };
    }

    return {
      xml: '',
      degraded: true,
      degradedReason: res.reason || 'uiautomator dump returned empty XML',
    };
  }

  /**
   * Parallel L1 snapshot capture (Constraint 4):
   * Runs metadata probe + screencap + uiautomator dump in parallel,
   * compresses screenshot to <150KB, handles FLAG_SECURE without crashing,
   * and maps all UI bounds into the returned screenshot's pixel coordinate space.
   */
  async snapshot(serial, { includeScreenshot = true, includeUiTree = true, maxElements = 120 } = {}) {
    const [meta, rawPng, dumpRes] = await Promise.all([
      this.getDeviceMetadata(serial),
      includeScreenshot ? this.captureRawScreenshot(serial) : Promise.resolve(null),
      includeUiTree ? this.dumpUiXml(serial) : Promise.resolve({ xml: '', degraded: false, degradedReason: '' }),
    ]);

    let image = null;
    let flagSecureBlocked = false;
    if (includeScreenshot) {
      const compressed = await compressScreenshot(rawPng);
      flagSecureBlocked = compressed.flagSecureBlocked;
      image = compressed.image;
    }

    const imageSize = image
      ? { width: image.width, height: image.height }
      : meta.displaySize;

    const parsedTree = includeUiTree
      ? parseUiAutomatorXml(dumpRes.xml, {
          maxElements,
          displaySize: meta.displaySize,
          imageSize,
          currentActivity: meta.activity,
        })
      : { elements: [], visionFallbackRecommended: false, prunedCounts: {} };

    return {
      deviceId: serial,
      driver: 'adb',
      coordinateSpace: 'screenshot_pixels',
      physicalSize: meta.physicalSize,
      displaySize: meta.displaySize,
      imageSize,
      rotation: meta.rotation,
      activity: meta.activity,
      screenState: meta.screenState,
      imeVisible: meta.imeVisible,
      flagSecureBlocked,
      uiTreeDegraded: dumpRes.degraded,
      uiTreeDegradedReason: dumpRes.degradedReason,
      visionFallbackRecommended: dumpRes.degraded || parsedTree.visionFallbackRecommended,
      image,
      elements: parsedTree.elements,
      prunedCounts: parsedTree.prunedCounts,
      timestamp: Date.now(),
    };
  }

  async tap(serial, x, y) {
    await this.execAdb(['shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))], { serial });
    return { ok: true, x: Math.round(x), y: Math.round(y) };
  }

  async longPress(serial, x, y, durationMs = 650) {
    const rx = String(Math.round(x));
    const ry = String(Math.round(y));
    await this.execAdb(['shell', 'input', 'swipe', rx, ry, rx, ry, String(durationMs)], { serial });
    return { ok: true, x: Math.round(x), y: Math.round(y), durationMs };
  }

  async swipe(serial, x1, y1, x2, y2, durationMs = 300) {
    await this.execAdb(
      [
        'shell',
        'input',
        'swipe',
        String(Math.round(x1)),
        String(Math.round(y1)),
        String(Math.round(x2)),
        String(Math.round(y2)),
        String(durationMs),
      ],
      { serial }
    );
    return { ok: true, x1: Math.round(x1), y1: Math.round(y1), x2: Math.round(x2), y2: Math.round(y2), durationMs };
  }

  async typeText(serial, text, { pressEnter = false } = {}) {
    if (isAsciiPrintable(text)) {
      const escaped = escapeAdbInputText(text);
      await this.execAdb(['shell', 'input', 'text', escaped], { serial });
    } else {
      try {
        const b64 = Buffer.from(text, 'utf8').toString('base64');
        await this.execAdb(
          ['shell', 'am', 'broadcast', '-a', 'ADB_INPUT_B64', '--es', 'msg', b64],
          { serial }
        );
      } catch {
        throw new Error(
          'Non-ASCII/Unicode text via raw L1 ADB requires ADBKeyboard or upgrading to L2 MobileDive Companion.'
        );
      }
    }
    if (pressEnter) {
      await this.pressKey(serial, 'ENTER');
    }
    return { ok: true, text, pressEnter };
  }

  async pressKey(serial, key) {
    const normalized = String(key).toUpperCase().replace(/^KEYCODE_/, '');
    const code = KEY_CODES[normalized] ?? Number(key);
    if (!code || Number.isNaN(code)) {
      throw new Error(`Unknown Android key: "${key}". Supported: ${Object.keys(KEY_CODES).join(', ')}`);
    }
    await this.execAdb(['shell', 'input', 'keyevent', String(code)], { serial });
    return { ok: true, key: normalized, keyCode: code };
  }

  async openApp(serial, packageName) {
    await this.execAdb(
      ['shell', 'monkey', '-p', packageName, '-c', 'android.intent.category.LAUNCHER', '1'],
      { serial }
    );
    return { ok: true, packageName };
  }

  async listPackages(serial, { filter = '' } = {}) {
    const out = await this.execAdb(['shell', 'pm', 'list', 'packages', '-3'], { serial });
    const pkgs = out
      .split('\n')
      .map((l) => l.replace(/^package:/, '').trim())
      .filter(Boolean);
    if (!filter) return pkgs;
    const f = filter.toLowerCase();
    return pkgs.filter((p) => p.toLowerCase().includes(f));
  }

  /**
   * Dual-buffer crash + main logcat reader (Constraint 2).
   * Prioritizes `adb logcat -d -b crash` so crashed processes that have already exited
   * still yield complete Java/Kotlin/Native crash stack traces.
   */
  async getLogs(serial, { packageName = '', level = 'W', keyword = '', lines = 120, clear = false } = {}) {
    if (clear) {
      await this.execAdb(['logcat', '-c', '-b', 'main', '-b', 'crash'], { serial, timeout: 5000 });
      return { cleared: true, crashLogs: [], mainLogs: [] };
    }

    let pid = null;
    if (packageName) {
      try {
        const pidOut = await this.execAdb(['shell', 'pidof', '-s', packageName], { serial, timeout: 2500 });
        const trimmed = pidOut.trim();
        if (/^\d+$/.test(trimmed)) pid = trimmed;
      } catch {
        // Process likely crashed/exited — crash buffer & package substring matching will catch it
      }
    }

    const [rawCrash, rawMain] = await Promise.all([
      this.execAdb(['logcat', '-d', '-b', 'crash', '-v', 'threadtime'], { serial, timeout: 6000 }).catch(() => ''),
      this.execAdb(['logcat', '-d', '-b', 'main', '-v', 'threadtime', '-t', String(Math.max(300, lines * 4))], {
        serial,
        timeout: 6000,
      }).catch(() => ''),
    ]);

    // Crash buffer keeps full stack traces even without repeating packageName on every "at ..." frame
    const crashLinesAll = String(rawCrash)
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l && !l.startsWith('--------- beginning of'));
    const crashLogs = keyword
      ? crashLinesAll.filter((l) => l.toLowerCase().includes(keyword.toLowerCase())).slice(-lines)
      : crashLinesAll.slice(-lines);

    const mainLogs = filterLogcatOutput(rawMain, {
      pid,
      packageName,
      level,
      keyword,
      lines,
    });

    return {
      cleared: false,
      packageName: packageName || null,
      pid,
      level,
      crashCount: crashLogs.length,
      mainCount: mainLogs.length,
      crashLogs,
      mainLogs,
    };
  }
}
