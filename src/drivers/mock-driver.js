import { getDisplaySize, normalizeRotation } from '../coords.js';
import { parseUiAutomatorXml } from '../ui-tree.js';
import { filterLogcatOutput } from './adb-driver.js';

// Valid 1x1 PNG placeholder
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

/**
 * Rich Mock Android Device Driver for headless CI, isolated bundle checks,
 * and testing Claude Code / Codex / DeepSeek Harness without physical hardware.
 *
 * Intentionally exposes a 0.5x compressed screenshot coordinate space (540x1200)
 * against a 1080x2400 physical panel so coordinate scaling & rotation math are
 * exercised on every single call.
 */
export class MockDriver {
  constructor() {
    this.type = 'mock';
    this.reset();
  }

  reset() {
    this.currentApp = 'com.android.launcher3/.Launcher';
    this.physicalSize = { width: 1080, height: 2400 };
    this.rotation = 0;
    this.screenState = 'awake';
    this.imeVisible = false;
    this.flagSecureBlocked = false;
    this.promoPopupVisible = false;
    this.searchQuery = '';
    this.wifiEnabled = true;
    this.lastTapCoords = null;
    this.lastSwipeCoords = null;
    this.crashBuffer = [
      '12-22 10:42:01.102  4821  4821 E AndroidRuntime: FATAL EXCEPTION: main',
      '12-22 10:42:01.103  4821  4821 E AndroidRuntime: Process: com.example.demo, PID: 4821',
      '12-22 10:42:01.104  4821  4821 E AndroidRuntime: java.lang.NullPointerException: Attempt to invoke virtual method on a null object reference',
      '12-22 10:42:01.105  4821  4821 E AndroidRuntime: \tat com.example.demo.CheckoutActivity.onPayClick(CheckoutActivity.kt:84)',
    ];
    this.mainBuffer = [
      '12-22 10:41:59.010  4821  4821 I com.example.demo: CheckoutActivity resumed',
      '12-22 10:42:00.500  4821  4821 W com.example.demo: Coupon response was null, continuing',
      '12-22 10:42:01.090  1024  1024 I ActivityManager: Displayed com.example.demo/.CheckoutActivity',
    ];
  }

  async listDevices() {
    return [
      {
        id: 'mock-pixel-9',
        driver: 'mock',
        state: 'device',
        model: 'Mock Pixel 9 (Virtual Test Device)',
        ready: true,
      },
    ];
  }

  buildMockXml() {
    if (this.promoPopupVisible) {
      return `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="${this.rotation / 90}">
  <node package="com.android.systemui" class="android.widget.FrameLayout" bounds="[0,0][1080,96]" clickable="false">
    <node package="com.android.systemui" class="android.widget.TextView" text="10:48" bounds="[40,20][140,80]" clickable="false" />
  </node>
  <node package="com.android.settings" class="android.widget.FrameLayout" bounds="[120,600][960,1500]" clickable="false">
    <node package="com.android.settings" class="android.widget.TextView" text="Limited Offer Promo" bounds="[200,720][880,820]" clickable="false" />
    <node package="com.android.settings" class="android.widget.ImageButton" resource-id="com.android.settings:id/close_promo" content-desc="Close promo" bounds="[820,620][940,740]" clickable="true" />
  </node>
</hierarchy>`;
    }

    if (this.currentApp.includes('settings')) {
      return `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="${this.rotation / 90}">
  <node package="com.android.systemui" class="android.widget.TextView" text="10:48" bounds="[30,10][120,70]" clickable="false" />
  <node package="com.android.settings" class="android.widget.TextView" text="Settings" resource-id="com.android.settings:id/title" bounds="[60,120][420,200]" clickable="false" />
  <node package="com.android.settings" class="android.widget.EditText" text="${this.searchQuery || 'Search settings'}" resource-id="com.android.settings:id/search_bar" bounds="[60,230][1020,340]" clickable="true" />
  <node package="com.android.settings" class="android.widget.EditText" text="SuperSecret123!" password="true" resource-id="com.android.settings:id/pin_input" bounds="[60,360][1020,460]" clickable="true" />
  <node package="com.android.settings" class="android.widget.LinearLayout" resource-id="com.android.settings:id/wifi_row" bounds="[60,500][1020,640]" clickable="true">
    <node package="com.android.settings" class="android.widget.TextView" text="Wi-Fi" bounds="[80,520][400,570]" clickable="false" />
    <node package="com.android.settings" class="android.widget.TextView" text="${this.wifiEnabled ? 'Connected' : 'Disconnected'}" bounds="[80,580][500,620]" clickable="false" />
  </node>
  <node package="com.android.settings" class="android.widget.ImageButton" content-desc="Navigate up" resource-id="com.android.settings:id/back_btn" bounds="[20,110][120,210]" clickable="true" />
  <node package="com.android.settings" class="android.view.View" text="ZeroAreaHidden" bounds="[100,100][100,100]" clickable="true" />
  <node package="com.android.settings" class="android.view.View" text="OffscreenNode" bounds="[1200,2600][1400,2800]" clickable="true" />
</hierarchy>`;
    }

    return `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="${this.rotation / 90}">
  <node package="com.android.systemui" class="android.widget.TextView" text="5G 98%" bounds="[880,10][1060,70]" clickable="false" />
  <node package="com.android.launcher3" class="android.widget.EditText" text="Search apps" resource-id="com.android.launcher3:id/search_box" bounds="[80,180][1000,300]" clickable="true" />
  <node package="com.android.launcher3" class="android.widget.LinearLayout" resource-id="com.android.launcher3:id/icon_settings" bounds="[100,500][300,700]" clickable="true">
    <node package="com.android.launcher3" class="android.widget.TextView" text="Settings" bounds="[110,640][290,690]" clickable="false" />
  </node>
  <node package="com.android.launcher3" class="android.widget.LinearLayout" resource-id="com.android.launcher3:id/icon_wechat" bounds="[420,500][620,700]" clickable="true">
    <node package="com.android.launcher3" class="android.widget.TextView" text="WeChat" bounds="[430,640][610,690]" clickable="false" />
  </node>
</hierarchy>`;
  }

  async snapshot(_id, { includeScreenshot = true, includeUiTree = true, maxElements = 120 } = {}) {
    const rot = normalizeRotation(this.rotation);
    const displaySize = getDisplaySize(this.physicalSize, rot);
    // Simulate 0.5x compressed screenshot (540x1200 in portrait, 1200x540 in landscape)
    const imageSize = {
      width: Math.round(displaySize.width / 2),
      height: Math.round(displaySize.height / 2),
    };

    const image =
      includeScreenshot && !this.flagSecureBlocked
        ? {
            mimeType: 'image/png',
            base64: TINY_PNG_BASE64,
            bytes: 68,
            width: imageSize.width,
            height: imageSize.height,
            compressed: true,
          }
        : null;

    const parsedTree = includeUiTree
      ? parseUiAutomatorXml(this.buildMockXml(), {
          maxElements,
          displaySize,
          imageSize,
          currentActivity: this.currentApp,
        })
      : { elements: [], visionFallbackRecommended: false, prunedCounts: {} };

    return {
      deviceId: 'mock-pixel-9',
      driver: 'mock',
      coordinateSpace: 'screenshot_pixels',
      physicalSize: this.physicalSize,
      displaySize,
      imageSize,
      rotation: rot,
      activity: this.currentApp,
      screenState: this.screenState,
      imeVisible: this.imeVisible,
      flagSecureBlocked: this.flagSecureBlocked,
      uiTreeDegraded: false,
      uiTreeDegradedReason: '',
      visionFallbackRecommended: parsedTree.visionFallbackRecommended,
      image,
      elements: parsedTree.elements,
      prunedCounts: parsedTree.prunedCounts,
      timestamp: Date.now(),
    };
  }

  async tap(_id, x, y) {
    // Receives display-logical coordinates after DeviceManager conversion from screenshot space
    this.lastTapCoords = { x: Math.round(x), y: Math.round(y) };

    if (this.promoPopupVisible && x >= 820 && x <= 940 && y >= 620 && y <= 740) {
      this.promoPopupVisible = false;
    } else if (this.currentApp.includes('launcher') && x >= 100 && x <= 300 && y >= 500 && y <= 700) {
      this.currentApp = 'com.android.settings/.SettingsActivity';
    } else if (this.currentApp.includes('settings') && y >= 500 && y <= 640) {
      this.wifiEnabled = !this.wifiEnabled;
    } else if (this.currentApp.includes('settings') && x <= 120 && y <= 210) {
      this.currentApp = 'com.android.launcher3/.Launcher';
    } else if (this.currentApp.includes('settings') && y >= 230 && y <= 340) {
      this.imeVisible = true;
    }

    return { ok: true, x: Math.round(x), y: Math.round(y), activity: this.currentApp };
  }

  async longPress(_id, x, y, durationMs = 650) {
    this.lastTapCoords = { x: Math.round(x), y: Math.round(y), longPress: true };
    return { ok: true, x: Math.round(x), y: Math.round(y), durationMs };
  }

  async swipe(_id, x1, y1, x2, y2, durationMs = 300) {
    this.lastSwipeCoords = { x1: Math.round(x1), y1: Math.round(y1), x2: Math.round(x2), y2: Math.round(y2) };
    return { ok: true, ...this.lastSwipeCoords, durationMs };
  }

  async typeText(_id, text, { pressEnter = false } = {}) {
    this.searchQuery = text;
    if (pressEnter) this.imeVisible = false;
    return { ok: true, text, pressEnter };
  }

  async pressKey(_id, key) {
    const k = String(key).toUpperCase();
    if (k === 'HOME' || k === 'BACK') {
      this.promoPopupVisible = false;
      this.imeVisible = false;
      this.currentApp = 'com.android.launcher3/.Launcher';
    }
    return { ok: true, key: k, activity: this.currentApp };
  }

  async openApp(_id, packageName) {
    this.currentApp = `${packageName}/.MainActivity`;
    return { ok: true, packageName, activity: this.currentApp };
  }

  async listPackages(_id, { filter = '' } = {}) {
    const all = [
      'com.android.settings',
      'com.example.demo',
      'com.tencent.mm',
      'com.xingin.xhs',
      'com.android.chrome',
    ];
    return filter ? all.filter((p) => p.includes(filter)) : all;
  }

  async getLogs(_id, { packageName = '', level = 'W', keyword = '', lines = 120, clear = false } = {}) {
    if (clear) {
      this.crashBuffer = [];
      this.mainBuffer = [];
      return { cleared: true, crashCount: 0, mainCount: 0, crashLogs: [], mainLogs: [] };
    }
    const crashLogs = keyword
      ? this.crashBuffer.filter((l) => l.toLowerCase().includes(keyword.toLowerCase())).slice(-lines)
      : this.crashBuffer.slice(-lines);
    const mainLogs = filterLogcatOutput(this.mainBuffer.join('\n'), {
      packageName,
      level,
      keyword,
      lines,
    });
    return {
      cleared: false,
      packageName: packageName || null,
      pid: null,
      level,
      crashCount: crashLogs.length,
      mainCount: mainLogs.length,
      crashLogs,
      mainLogs,
    };
  }
}
