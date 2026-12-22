import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getDisplaySize, normalizeRotation } from '../coords.js';
import { normalizeCompanionElements } from '../ui-tree.js';

const execFileAsync = promisify(execFile);

/**
 * Constraint 7: Non-destructive Accessibility Service merger.
 * Reads existing `enabled_accessibility_services`, deduplicates, and appends
 * the MobileDive component without EVER overwriting the user's existing services.
 */
export function mergeAccessibilityServices(existingRaw, targetService) {
  if (!targetService || typeof targetService !== 'string') {
    throw new Error('targetService must be a non-empty component string');
  }
  const trimmedTarget = targetService.trim();
  const raw = String(existingRaw ?? '').trim();
  const list =
    !raw || raw === 'null'
      ? []
      : raw
          .split(':')
          .map((s) => s.trim())
          .filter(Boolean);

  const deduped = [];
  const seen = new Set();
  for (const item of list) {
    if (!seen.has(item)) {
      seen.add(item);
      deduped.push(item);
    }
  }
  if (!seen.has(trimmedTarget)) {
    deduped.push(trimmedTarget);
  }
  return deduped.join(':');
}

/**
 * Constraint 7: Build the ADB commands for Phase 2 Companion silent setup:
 *  - Dynamic local port forwarding (`tcp:0` -> `tcp:8765`) for multi-device safety
 *  - Non-destructive accessibility append
 *  - Overlay permission grant via `appops`
 */
export function buildCompanionPrivilegeCommands(
  serial,
  {
    existingServicesRaw = '',
    packageName = 'dev.mobiledive.companion',
    serviceComponent = 'dev.mobiledive.companion/.MobileDiveAccessibilityService',
    remotePort = 8765,
  } = {}
) {
  const merged = mergeAccessibilityServices(existingServicesRaw, serviceComponent);
  const prefix = serial ? ['-s', serial] : [];
  return {
    mergedServices: merged,
    forwardArgs: [...prefix, 'forward', 'tcp:0', `tcp:${remotePort}`],
    accessibilityPutArgs: [...prefix, 'shell', 'settings', 'put', 'secure', 'enabled_accessibility_services', merged],
    accessibilityEnableArgs: [...prefix, 'shell', 'settings', 'put', 'secure', 'accessibility_enabled', '1'],
    overlayGrantArgs: [...prefix, 'shell', 'appops', 'set', packageName, 'SYSTEM_ALERT_WINDOW', 'allow'],
  };
}

/**
 * L2 Companion WebSocket Driver (Protocol Reservation for Phase 2 APK).
 *
 * Security & Multi-device design (Constraint 7):
 *  - Default USB mode binds Companion ONLY to 127.0.0.1:8765 on-device and forwards
 *    dynamically via `adb -s <serial> forward tcp:0 tcp:8765` per device serial.
 *  - Explicit wireless URL requires a pairing Bearer token (`MOBILEDIVE_COMPANION_TOKEN`).
 *  - Tap & swipe automatically trigger on-screen highlight overlay side-effects (highlight=true).
 */
export class CompanionDriver {
  constructor({
    adbPath = process.env.ADB_PATH || 'adb',
    wirelessUrl = process.env.MOBILEDIVE_COMPANION_URL || '',
    wirelessToken = process.env.MOBILEDIVE_COMPANION_TOKEN || '',
    remotePort = 8765,
  } = {}) {
    this.adbPath = adbPath;
    this.wirelessUrl = wirelessUrl;
    this.wirelessToken = wirelessToken;
    this.remotePort = remotePort;
    this.type = 'companion';

    // Map<serial, { localPort, url, ws, pending, reqId }>
    this.sessions = new Map();
  }

  isWirelessConfigured() {
    return Boolean(this.wirelessUrl);
  }

  /**
   * Allocate an OS-chosen local loopback port for a specific device serial via `adb forward tcp:0`.
   */
  async allocateForwardPort(serial) {
    const existing = this.sessions.get(serial);
    if (existing?.localPort) return existing.localPort;

    const args = serial
      ? ['-s', serial, 'forward', 'tcp:0', `tcp:${this.remotePort}`]
      : ['forward', 'tcp:0', `tcp:${this.remotePort}`];
    const { stdout } = await execFileAsync(this.adbPath, args, { timeout: 5000 });
    const localPort = Number(String(stdout).trim());
    if (!Number.isInteger(localPort) || localPort <= 0) {
      throw new Error(`Failed to allocate dynamic adb forward port for ${serial}: "${stdout}"`);
    }
    return localPort;
  }

  async releaseForwardPort(serial) {
    const sess = this.sessions.get(serial);
    if (!sess) return;
    try {
      sess.ws?.close();
    } catch {
      // Ignore
    }
    if (sess.localPort && !sess.isWireless) {
      const args = serial
        ? ['-s', serial, 'forward', '--remove', `tcp:${sess.localPort}`]
        : ['forward', '--remove', `tcp:${sess.localPort}`];
      await execFileAsync(this.adbPath, args, { timeout: 3000 }).catch(() => {});
    }
    this.sessions.delete(serial);
  }

  async getSession(deviceKey) {
    const existing = this.sessions.get(deviceKey);
    if (existing?.ws && existing.ws.readyState === WebSocket.OPEN) {
      return existing;
    }

    let url;
    let localPort = null;
    let isWireless = false;

    if (deviceKey === 'wireless' || (this.wirelessUrl && deviceKey === this.wirelessUrl)) {
      if (!this.wirelessToken) {
        throw new Error(
          'Wireless Companion mode requires MOBILEDIVE_COMPANION_TOKEN for pairing authentication (LAN unauthenticated access is disabled).'
        );
      }
      const u = new URL(this.wirelessUrl);
      u.searchParams.set('token', this.wirelessToken);
      url = u.toString();
      isWireless = true;
    } else {
      const serial = deviceKey.replace(/^companion:/, '');
      localPort = await this.allocateForwardPort(serial);
      url = `ws://127.0.0.1:${localPort}`;
    }

    const session = {
      localPort,
      url,
      isWireless,
      ws: null,
      pending: new Map(),
      reqId: 0,
    };

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`Timed out connecting to Companion daemon at ${url}`));
      }, 4000);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        session.ws = ws;
        resolve();
      });

      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`Companion WebSocket error: ${err?.message || 'connection failed'}`));
      });

      ws.addEventListener('message', (event) => {
        try {
          const msg = JSON.parse(String(event.data));
          const entry = session.pending.get(msg.id);
          if (entry) {
            clearTimeout(entry.timer);
            session.pending.delete(msg.id);
            if (msg.error) entry.reject(new Error(msg.error));
            else entry.resolve(msg.result);
          }
        } catch {
          // Ignore malformed frame
        }
      });

      ws.addEventListener('close', () => {
        session.ws = null;
        for (const [id, entry] of session.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error('Companion WebSocket disconnected'));
          session.pending.delete(id);
        }
      });
    });

    this.sessions.set(deviceKey, session);
    return session;
  }

  async rpc(deviceKey, method, params = {}, timeoutMs = 8000) {
    const session = await this.getSession(deviceKey);
    const id = ++session.reqId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error(`Companion RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      session.pending.set(id, { resolve, reject, timer });
      session.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async listDevices() {
    if (!this.wirelessUrl || !this.wirelessToken) return [];
    try {
      const info = await this.rpc('wireless', 'device.info', {}, 2000);
      return [
        {
          id: `companion:${info.deviceId || 'wireless'}`,
          driver: 'companion',
          state: 'device',
          model: info.model || 'Android Companion (Wireless)',
          ready: true,
        },
      ];
    } catch {
      return [];
    }
  }

  async snapshot(deviceKey, { includeScreenshot = true, includeUiTree = true, maxElements = 120 } = {}) {
    const res = await this.rpc(deviceKey, 'device.snapshot', { includeScreenshot, includeUiTree });
    const physicalSize = res.physicalSize || { width: 1080, height: 2400 };
    const rotation = normalizeRotation(res.rotation || 0);
    const displaySize = getDisplaySize(physicalSize, rotation);
    const image = res.screenshotBase64
      ? {
          mimeType: res.mimeType || 'image/jpeg',
          base64: res.screenshotBase64,
          bytes: Buffer.byteLength(res.screenshotBase64, 'base64'),
          width: res.imageWidth || displaySize.width,
          height: res.imageHeight || displaySize.height,
          compressed: true,
        }
      : null;
    const imageSize = image ? { width: image.width, height: image.height } : displaySize;

    return {
      deviceId: deviceKey,
      driver: 'companion',
      coordinateSpace: 'screenshot_pixels',
      physicalSize,
      displaySize,
      imageSize,
      rotation,
      activity: res.activity || '',
      screenState: res.screenState || 'awake',
      imeVisible: Boolean(res.imeVisible),
      flagSecureBlocked: Boolean(res.flagSecureBlocked),
      uiTreeDegraded: false,
      uiTreeDegradedReason: '',
      visionFallbackRecommended: false,
      image,
      elements: normalizeCompanionElements(res.elements || [], { maxElements, displaySize, imageSize }),
      timestamp: Date.now(),
    };
  }

  async tap(deviceKey, x, y, { highlight = true, bounds = null, label = '' } = {}) {
    return this.rpc(deviceKey, 'input.tap', {
      x: Math.round(x),
      y: Math.round(y),
      highlight,
      bounds,
      label,
    });
  }

  async longPress(deviceKey, x, y, durationMs = 650, { highlight = true, bounds = null } = {}) {
    return this.rpc(deviceKey, 'input.longPress', {
      x: Math.round(x),
      y: Math.round(y),
      durationMs,
      highlight,
      bounds,
    });
  }

  async swipe(deviceKey, x1, y1, x2, y2, durationMs = 300, { highlight = true } = {}) {
    return this.rpc(deviceKey, 'input.swipe', {
      x1: Math.round(x1),
      y1: Math.round(y1),
      x2: Math.round(x2),
      y2: Math.round(y2),
      durationMs,
      highlight,
    });
  }

  async typeText(deviceKey, text, { pressEnter = false } = {}) {
    return this.rpc(deviceKey, 'input.type', { text, pressEnter });
  }

  async pressKey(deviceKey, key) {
    return this.rpc(deviceKey, 'input.key', { key: String(key).toUpperCase() });
  }

  async openApp(deviceKey, packageName) {
    return this.rpc(deviceKey, 'app.open', { packageName });
  }

  async listPackages(deviceKey, { filter = '' } = {}) {
    return this.rpc(deviceKey, 'app.list', { filter });
  }

  async getLogs(deviceKey, opts = {}) {
    return this.rpc(deviceKey, 'device.logs', opts);
  }
}
