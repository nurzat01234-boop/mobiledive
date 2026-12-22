import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { AdbDriver } from './adb-driver.js';
import { CompanionDriver } from './companion-driver.js';
import { MockDriver } from './mock-driver.js';
import { resolveInputCoordinates } from '../coords.js';
import { findElement, formatCompactTree } from '../ui-tree.js';

export class DeviceManager {
  constructor({
    driverMode = process.env.MOBILEDIVE_DRIVER || 'auto',
    dataDir = process.env.MOBILEDIVE_DATA_DIR || path.join(os.homedir(), '.mobiledive'),
  } = {}) {
    this.driverMode = driverMode;
    this.dataDir = dataDir;
    this.skillsDir = path.join(this.dataDir, 'skills');
    this.recordingsDir = path.join(this.dataDir, 'recordings');

    this.adb = new AdbDriver();
    this.companion = new CompanionDriver();
    this.mock = new MockDriver();

    this.lastSnapshots = new Map();
    this.snapshotCounter = 0;
    this.activeRecording = null;
  }

  async listDevices() {
    if (this.driverMode === 'mock') {
      return this.mock.listDevices();
    }
    const [companionDevices, adbDevices] = await Promise.all([
      this.companion.isWirelessConfigured() ? this.companion.listDevices() : Promise.resolve([]),
      this.adb.listDevices(),
    ]);
    const all = [...companionDevices, ...adbDevices];
    if (all.length === 0 && this.driverMode === 'auto-mock') {
      return this.mock.listDevices();
    }
    return all;
  }

  getDriverByName(name) {
    if (name === 'companion') return this.companion;
    if (name === 'mock') return this.mock;
    return this.adb;
  }

  async resolveDevice(deviceId) {
    const devices = await this.listDevices();
    if (deviceId) {
      const found = devices.find((d) => d.id === deviceId);
      if (found) {
        return { device: found, driver: this.getDriverByName(found.driver) };
      }
      if (deviceId.startsWith('mock')) {
        return {
          device: { id: deviceId, driver: 'mock', ready: true },
          driver: this.mock,
        };
      }
      if (deviceId.startsWith('companion:')) {
        return {
          device: { id: deviceId, driver: 'companion', ready: true },
          driver: this.companion,
        };
      }
      throw new Error(
        `Device "${deviceId}" not found. Connected devices: ${devices.map((d) => d.id).join(', ') || 'none'}`
      );
    }

    const ready = devices.find((d) => d.ready);
    if (!ready) {
      throw new Error(
        'No ready Android device found. Connect a phone via USB (USB Debugging enabled), configure Companion, or set MOBILEDIVE_DRIVER=mock for virtual testing.'
      );
    }
    return { device: ready, driver: this.getDriverByName(ready.driver) };
  }

  async snapshot({ deviceId, includeScreenshot = true, includeUiTree = true, maxElements = 120 } = {}) {
    const { device, driver } = await this.resolveDevice(deviceId);
    const snap = await driver.snapshot(device.id, {
      includeScreenshot,
      includeUiTree,
      maxElements,
    });
    const snapshotId = ++this.snapshotCounter;
    const enriched = {
      ...snap,
      snapshotId,
      compactTree: formatCompactTree(snap.elements),
    };
    this.lastSnapshots.set(device.id, enriched);
    return enriched;
  }

  /**
   * Resolve tap target in screenshot pixel coordinates, validate snapshot freshness
   * if snapshotId was provided, and convert to device display/physical coordinates.
   */
  async resolveTapTarget(device, driver, { snapshotId, x, y, elementId, text, resourceId }) {
    let snap = this.lastSnapshots.get(device.id);

    if (typeof x === 'number' && typeof y === 'number') {
      if (!snap) {
        snap = await this.snapshot({ deviceId: device.id, includeScreenshot: false, includeUiTree: false });
      }
      const mapped = resolveInputCoordinates(x, y, {
        imageSize: snap.imageSize,
        physicalSize: snap.physicalSize,
        rotation: snap.rotation,
      });
      return { mapped, matchedElement: null, snap };
    }

    // Check snapshot freshness when tapping by elementId
    if (typeof snapshotId === 'number' && snap && snap.snapshotId !== snapshotId) {
      const err = new Error(
        `stale_snapshot: requested snapshot_id=${snapshotId}, but latest snapshot_id=${snap.snapshotId}. Call phone_snapshot to refresh before tapping by element_id.`
      );
      err.code = 'stale_snapshot';
      throw err;
    }

    if (!snap || !snap.elements || snap.elements.length === 0) {
      snap = await this.snapshot({ deviceId: device.id, includeScreenshot: false, includeUiTree: true });
    }

    // Lightweight activity freshness verification for elementId taps on live ADB
    if (typeof elementId === 'number' && typeof driver.getDeviceMetadata === 'function' && snap.activity) {
      const liveMeta = await driver.getDeviceMetadata(device.id).catch(() => null);
      if (liveMeta?.activity && liveMeta.activity !== snap.activity) {
        const err = new Error(
          `stale_snapshot: foreground activity changed from "${snap.activity}" to "${liveMeta.activity}". Call phone_snapshot before tapping element #${elementId}.`
        );
        err.code = 'stale_snapshot';
        throw err;
      }
    }

    const el = findElement(snap.elements, { elementId, text, resourceId });
    if (!el) {
      throw new Error(
        `Could not find UI element matching ${JSON.stringify({ elementId, text, resourceId })}. Call phone_snapshot to refresh the UI tree.`
      );
    }

    const mapped = resolveInputCoordinates(el.bounds.cx, el.bounds.cy, {
      imageSize: snap.imageSize,
      physicalSize: snap.physicalSize,
      rotation: snap.rotation,
    });
    return { mapped, matchedElement: el, snap };
  }

  /**
   * Phase 1 recording boundary (Constraint 6):
   * Records Agent-issued MCP actions with semantic selectors & auto wait_for rules.
   */
  recordAgentStep(action, payload, matchedElement = null) {
    if (!this.activeRecording) return;
    const selector = matchedElement
      ? {
          text: matchedElement.password ? undefined : matchedElement.text || undefined,
          desc: matchedElement.password ? undefined : matchedElement.desc || undefined,
          resourceId: matchedElement.resourceId || undefined,
          fallbackScreenshotCoords: [matchedElement.bounds.cx, matchedElement.bounds.cy],
        }
      : undefined;

    const waitFor =
      selector && (selector.resourceId || selector.text)
        ? {
            resourceId: selector.resourceId,
            text: selector.text,
            timeout_ms: 5000,
          }
        : undefined;

    this.activeRecording.steps.push({
      index: this.activeRecording.steps.length + 1,
      timestamp: Date.now(),
      action,
      wait_for: waitFor,
      selector,
      payload,
    });
  }

  async tap({
    deviceId,
    snapshotId,
    x,
    y,
    elementId,
    text,
    resourceId,
    longPress = false,
    durationMs = 650,
    highlight = true,
  } = {}) {
    const { device, driver } = await this.resolveDevice(deviceId);
    const { mapped, matchedElement } = await this.resolveTapTarget(device, driver, {
      snapshotId,
      x,
      y,
      elementId,
      text,
      resourceId,
    });

    const driverOpts = {
      highlight,
      bounds: matchedElement?.bounds || null,
      label: matchedElement?.text || matchedElement?.resourceId || '',
    };

    const res = longPress
      ? await driver.longPress(device.id, mapped.target.x, mapped.target.y, durationMs, driverOpts)
      : await driver.tap(device.id, mapped.target.x, mapped.target.y, driverOpts);

    this.recordAgentStep(
      longPress ? 'long_press' : 'tap',
      { x: mapped.screenshot.x, y: mapped.screenshot.y, durationMs: longPress ? durationMs : undefined },
      matchedElement
    );

    return {
      ...res,
      deviceId: device.id,
      screenshotCoords: mapped.screenshot,
      displayCoords: mapped.display,
      physicalCoords: mapped.physical,
      rotation: mapped.rotation,
      matchedElement,
    };
  }

  async swipe({ deviceId, direction, x1, y1, x2, y2, durationMs = 300, highlight = true } = {}) {
    const { device, driver } = await this.resolveDevice(deviceId);
    let snap = this.lastSnapshots.get(device.id);
    if (!snap) {
      snap = await this.snapshot({ deviceId: device.id, includeScreenshot: false, includeUiTree: false });
    }

    let sCoords = { x1, y1, x2, y2 };
    if (direction) {
      const w = snap.imageSize.width;
      const h = snap.imageSize.height;
      const map = {
        up: { x1: Math.round(w * 0.5), y1: Math.round(h * 0.78), x2: Math.round(w * 0.5), y2: Math.round(h * 0.25) },
        down: { x1: Math.round(w * 0.5), y1: Math.round(h * 0.25), x2: Math.round(w * 0.5), y2: Math.round(h * 0.78) },
        left: { x1: Math.round(w * 0.85), y1: Math.round(h * 0.5), x2: Math.round(w * 0.15), y2: Math.round(h * 0.5) },
        right: { x1: Math.round(w * 0.15), y1: Math.round(h * 0.5), x2: Math.round(w * 0.85), y2: Math.round(h * 0.5) },
      };
      sCoords = map[String(direction).toLowerCase()];
      if (!sCoords) throw new Error(`Invalid swipe direction: "${direction}". Use up/down/left/right.`);
    }

    const startMapped = resolveInputCoordinates(sCoords.x1, sCoords.y1, {
      imageSize: snap.imageSize,
      physicalSize: snap.physicalSize,
      rotation: snap.rotation,
    });
    const endMapped = resolveInputCoordinates(sCoords.x2, sCoords.y2, {
      imageSize: snap.imageSize,
      physicalSize: snap.physicalSize,
      rotation: snap.rotation,
    });

    const res = await driver.swipe(
      device.id,
      startMapped.target.x,
      startMapped.target.y,
      endMapped.target.x,
      endMapped.target.y,
      durationMs,
      { highlight }
    );

    this.recordAgentStep('swipe', { direction, ...sCoords, durationMs });
    return {
      ...res,
      deviceId: device.id,
      screenshotCoords: sCoords,
      displayCoords: {
        x1: startMapped.display.x,
        y1: startMapped.display.y,
        x2: endMapped.display.x,
        y2: endMapped.display.y,
      },
      rotation: snap.rotation,
    };
  }

  async typeText({ deviceId, text, pressEnter = false } = {}) {
    const { device, driver } = await this.resolveDevice(deviceId);
    const res = await driver.typeText(device.id, text, { pressEnter });
    this.recordAgentStep('type', { text, pressEnter });
    return { ...res, deviceId: device.id };
  }

  async pressKey({ deviceId, key } = {}) {
    const { device, driver } = await this.resolveDevice(deviceId);
    const res = await driver.pressKey(device.id, key);
    this.recordAgentStep('key', { key });
    return { ...res, deviceId: device.id };
  }

  async openApp({ deviceId, packageName, searchFilter = '' } = {}) {
    const { device, driver } = await this.resolveDevice(deviceId);
    if (searchFilter && !packageName) {
      const packages = await driver.listPackages(device.id, { filter: searchFilter });
      return { deviceId: device.id, action: 'search', filter: searchFilter, packages };
    }
    if (!packageName) {
      const packages = await driver.listPackages(device.id, { filter: '' });
      return { deviceId: device.id, action: 'list', packages };
    }
    const res = await driver.openApp(device.id, packageName);
    this.recordAgentStep('open_app', { packageName });
    return { ...res, deviceId: device.id };
  }

  async getLogs({ deviceId, packageName = '', level = 'W', keyword = '', lines = 120, clear = false } = {}) {
    const { device, driver } = await this.resolveDevice(deviceId);
    const res = await driver.getLogs(device.id, { packageName, level, keyword, lines, clear });
    return { ...res, deviceId: device.id };
  }

  // --- Trajectory Recording & Zero-Token Skill Distillation with Healing Breakpoints ---

  startRecording({ name, description = '' }) {
    if (!name) throw new Error('Recording name is required.');
    const safeName = name.replace(/[^a-zA-Z0-9_-]/g, '_');
    this.activeRecording = {
      name: safeName,
      version: 1,
      scope: 'agent_mcp_trajectory',
      description,
      startedAt: new Date().toISOString(),
      steps: [],
    };
    return { recording: true, name: safeName, scope: 'agent_mcp_trajectory' };
  }

  async stopRecording({ saveAsSkill = true } = {}) {
    if (!this.activeRecording) {
      throw new Error('No active trajectory recording.');
    }
    const rec = {
      ...this.activeRecording,
      endedAt: new Date().toISOString(),
    };
    this.activeRecording = null;

    await fs.mkdir(this.recordingsDir, { recursive: true });
    const recPath = path.join(this.recordingsDir, `${rec.name}_${Date.now()}.jsonl`);
    const jsonl = rec.steps.map((s) => JSON.stringify(s)).join('\n');
    await fs.writeFile(recPath, jsonl, 'utf8');

    let skillPath = null;
    if (saveAsSkill) {
      await fs.mkdir(this.skillsDir, { recursive: true });
      skillPath = path.join(this.skillsDir, `${rec.name}.skill.json`);
      await fs.writeFile(skillPath, JSON.stringify(rec, null, 2), 'utf8');
    }

    return {
      name: rec.name,
      stepCount: rec.steps.length,
      recordingPath: recPath,
      skillPath,
    };
  }

  async listSkills() {
    try {
      const files = await fs.readdir(this.skillsDir);
      return files.filter((f) => f.endsWith('.skill.json')).map((f) => f.replace(/\.skill\.json$/, ''));
    } catch {
      return [];
    }
  }

  async saveSkill(skillObj) {
    const safeName = String(skillObj.name).replace(/[^a-zA-Z0-9_-]/g, '_');
    await fs.mkdir(this.skillsDir, { recursive: true });
    const skillPath = path.join(this.skillsDir, `${safeName}.skill.json`);
    await fs.writeFile(skillPath, JSON.stringify({ ...skillObj, name: safeName }, null, 2), 'utf8');
    return skillPath;
  }

  async waitForCondition(deviceId, waitFor, { pollIntervalMs = 250 } = {}) {
    if (!waitFor) return { matched: true, snap: null, element: null };
    const timeoutMs = Math.max(100, Number(waitFor.timeout_ms) || 5000);
    const deadline = Date.now() + timeoutMs;

    while (true) {
      const snap = await this.snapshot({ deviceId, includeScreenshot: false, includeUiTree: true });
      const activityOk = !waitFor.activity || snap.activity.includes(waitFor.activity);
      const element =
        waitFor.resourceId || waitFor.text
          ? findElement(snap.elements, { resourceId: waitFor.resourceId, text: waitFor.text })
          : null;
      const elementOk = !(waitFor.resourceId || waitFor.text) || Boolean(element);

      if (activityOk && elementOk) {
        return { matched: true, snap, element };
      }

      if (Date.now() >= deadline) {
        return {
          matched: false,
          reason: `wait_for timeout (${timeoutMs}ms): condition ${JSON.stringify(waitFor)} not satisfied (activity="${snap.activity}")`,
        };
      }

      await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, Math.max(20, deadline - Date.now()))));
    }
  }

  async runSkill({ name, deviceId, fromStep = 1, pollIntervalMs = 250 } = {}) {
    if (!name) throw new Error('Skill name is required.');
    const safeName = name.replace(/[^a-zA-Z0-9_-]/g, '_');
    const skillPath = path.join(this.skillsDir, `${safeName}.skill.json`);
    const raw = await fs.readFile(skillPath, 'utf8');
    const skill = JSON.parse(raw);

    const startIndex = Math.max(1, Number(fromStep) || 1);
    const results = [];

    for (const step of skill.steps) {
      if (step.index < startIndex) continue;

      try {
        // 1. Evaluate explicit wait_for precondition before acting
        let matchedWaitEl = null;
        if (step.wait_for) {
          const waitRes = await this.waitForCondition(deviceId, step.wait_for, { pollIntervalMs });
          if (!waitRes.matched) {
            const latestSnap = await this.snapshot({
              deviceId,
              includeScreenshot: true,
              includeUiTree: true,
            });
            const remainingSteps = skill.steps.filter((s) => s.index >= step.index).map((s) => s.index);
            return {
              status: 'paused_for_healing',
              skill: safeName,
              failed_step: step.index,
              reason: waitRes.reason,
              remaining_steps: remainingSteps,
              completed_steps: results,
              latest_snapshot: {
                snapshot_id: latestSnap.snapshotId,
                activity: latestSnap.activity,
                screen_state: latestSnap.screenState,
                ime_visible: latestSnap.imeVisible,
                image_width: latestSnap.imageSize.width,
                image_height: latestSnap.imageSize.height,
                compact_tree: latestSnap.compactTree,
                image: latestSnap.image,
              },
            };
          }
          matchedWaitEl = waitRes.element;
        }

        // 2. Execute the deterministic step
        let res;
        if (step.action === 'tap' || step.action === 'long_press') {
          if (matchedWaitEl) {
            res = await this.tap({
              deviceId,
              elementId: matchedWaitEl.id,
              longPress: step.action === 'long_press',
            });
          } else if (step.selector && (step.selector.resourceId || step.selector.text)) {
            await this.snapshot({ deviceId, includeScreenshot: false, includeUiTree: true });
            res = await this.tap({
              deviceId,
              resourceId: step.selector.resourceId,
              text: step.selector.text,
              longPress: step.action === 'long_press',
            });
          } else {
            res = await this.tap({
              deviceId,
              x: step.payload?.x,
              y: step.payload?.y,
              longPress: step.action === 'long_press',
            });
          }
        } else if (step.action === 'swipe') {
          res = await this.swipe({ deviceId, ...step.payload });
        } else if (step.action === 'type') {
          res = await this.typeText({ deviceId, ...step.payload });
        } else if (step.action === 'key') {
          res = await this.pressKey({ deviceId, ...step.payload });
        } else if (step.action === 'open_app') {
          res = await this.openApp({ deviceId, ...step.payload });
        } else {
          throw new Error(`Unsupported skill action: ${step.action}`);
        }

        results.push({ step: step.index, action: step.action, ok: true, res });
      } catch (err) {
        const latestSnap = await this.snapshot({
          deviceId,
          includeScreenshot: true,
          includeUiTree: true,
        }).catch(() => null);
        const remainingSteps = skill.steps.filter((s) => s.index >= step.index).map((s) => s.index);
        return {
          status: 'paused_for_healing',
          skill: safeName,
          failed_step: step.index,
          reason: err.message,
          remaining_steps: remainingSteps,
          completed_steps: results,
          latest_snapshot: latestSnap
            ? {
                snapshot_id: latestSnap.snapshotId,
                activity: latestSnap.activity,
                screen_state: latestSnap.screenState,
                ime_visible: latestSnap.imeVisible,
                image_width: latestSnap.imageSize.width,
                image_height: latestSnap.imageSize.height,
                compact_tree: latestSnap.compactTree,
                image: latestSnap.image,
              }
            : null,
        };
      }
    }

    return {
      status: 'completed',
      skill: safeName,
      executed_steps: results.length,
      results,
    };
  }
}
