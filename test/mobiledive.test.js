import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { parse as parseToml } from 'smol-toml';
import YAML from 'yaml';

import {
  displayToPhysicalCoords,
  getDisplaySize,
  resolveInputCoordinates,
  scaleBoundsToImage,
} from '../src/coords.js';
import { parseUiAutomatorXml } from '../src/ui-tree.js';
import { compressScreenshot, isValidPngBuffer } from '../src/image-compress.js';
import { escapeAdbInputText } from '../src/shell-escape.js';
import {
  filterLogcatOutput,
  parseDeviceMetadataOutput,
  runSpawnWithSigkill,
} from '../src/drivers/adb-driver.js';
import {
  buildCompanionPrivilegeCommands,
  mergeAccessibilityServices,
} from '../src/drivers/companion-driver.js';
import { DeviceManager } from '../src/drivers/device-manager.js';
import {
  upsertClaudeJsonFile,
  upsertCodexTomlFile,
  upsertDshPatchYamlFile,
} from '../src/adapters/installers.js';

/** Build a valid uncompressed PNG of arbitrary width x height (pure Node zlib, zero deps). */
function makeSyntheticPng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB

  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 3;
      raw[p] = (x * 7 + y * 3) & 0xff;
      raw[p + 1] = (x * 13 + y * 5) & 0xff;
      raw[p + 2] = (x * 17 + y * 11) & 0xff;
    }
  }
  const idat = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

// =========================================================================
// Constraint 1: Unified Screenshot Coordinate Space & Rotation Transforms
// =========================================================================
test('Constraint 1: screenshot pixel coords scale & rotate cleanly across 0/90/180/270 deg', () => {
  const phys = { width: 1080, height: 2400 };

  assert.deepEqual(getDisplaySize(phys, 0), { width: 1080, height: 2400 });
  assert.deepEqual(getDisplaySize(phys, 90), { width: 2400, height: 1080 });
  assert.deepEqual(getDisplaySize(phys, 180), { width: 1080, height: 2400 });
  assert.deepEqual(getDisplaySize(phys, 270), { width: 2400, height: 1080 });

  // Portrait 0.5x compressed screenshot (540x1200) -> display (1080x2400) -> physical
  const p0 = resolveInputCoordinates(270, 600, {
    imageSize: { width: 540, height: 1200 },
    physicalSize: phys,
    rotation: 0,
  });
  assert.deepEqual(p0.display, { x: 540, y: 1200 });
  assert.deepEqual(p0.physical, { x: 540, y: 1200 });

  // Landscape 90°: display is 2400x1080, screenshot is 1200x540
  // Display point (dx=600, dy=200) -> physical (px=1080-200=880, py=600)
  const p90 = resolveInputCoordinates(300, 100, {
    imageSize: { width: 1200, height: 540 },
    physicalSize: phys,
    rotation: 90,
  });
  assert.deepEqual(p90.display, { x: 600, y: 200 });
  assert.deepEqual(p90.physical, { x: 880, y: 600 });

  // 180° rotation
  assert.deepEqual(displayToPhysicalCoords(100, 200, phys, 180), { x: 980, y: 2200 });

  // 270° rotation: display (dx=600, dy=200) -> physical (px=200, py=2400-600=1800)
  assert.deepEqual(displayToPhysicalCoords(600, 200, phys, 270), { x: 200, y: 1800 });

  // Bounds scaling to screenshot pixels
  const scaled = scaleBoundsToImage({ x1: 100, y1: 500, x2: 300, y2: 700 }, phys, { width: 540, height: 1200 });
  assert.deepEqual(scaled, { x1: 50, y1: 250, x2: 150, y2: 350, cx: 100, cy: 300, w: 100, h: 100 });
});

// =========================================================================
// Constraint 2: Dual-buffer crash + main phone_logs
// =========================================================================
test('Constraint 2: phone_logs prioritizes crash buffer and filters main buffer cleanly', async () => {
  const dm = new DeviceManager({ driverMode: 'mock' });
  const res = await dm.getLogs({ packageName: 'com.example.demo', level: 'W' });

  assert.ok(res.crashCount >= 4, 'crash buffer must preserve full crash stack trace');
  assert.ok(res.crashLogs.some((l) => l.includes('NullPointerException')));
  assert.ok(res.crashLogs.some((l) => l.includes('CheckoutActivity.kt:84')));
  assert.equal(res.mainCount, 1, 'main buffer level=W should filter out INFO and other packages');
  assert.ok(res.mainLogs[0].includes('Coupon response was null'));

  // Direct unit check on filterLogcatOutput
  const sample = [
    '12-22 10:00:00.001 100 100 D com.a: debug line',
    '12-22 10:00:00.002 100 100 E com.a: error boom',
    '12-22 10:00:00.003 200 200 E com.b: other error',
  ].join('\n');
  const filtered = filterLogcatOutput(sample, { packageName: 'com.a', level: 'E' });
  assert.deepEqual(filtered, ['12-22 10:00:00.002 100 100 E com.a: error boom']);
});

// =========================================================================
// Constraint 3: UI Tree Aggregation, Pruning, Priority Truncation & Password Redaction
// =========================================================================
test('Constraint 3: UI tree aggregates non-clickable children, prunes clutter, prioritizes interactive, redacts passwords', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy>
  <node package="com.android.systemui" class="android.widget.TextView" text="10:48" bounds="[10,10][120,60]" clickable="false" />
  <node package="com.demo" class="android.widget.TextView" text="Passive Header 1" bounds="[20,100][400,150]" clickable="false" />
  <node package="com.demo" class="android.widget.TextView" text="Passive Header 2" bounds="[20,160][400,210]" clickable="false" />
  <node package="com.demo" class="android.widget.EditText" text="my-real-secret-pw" password="true" resource-id="com.demo:id/pwd" bounds="[40,300][1000,420]" clickable="true" />
  <node package="com.demo" class="android.widget.LinearLayout" resource-id="com.demo:id/pay_card" bounds="[40,500][1000,660]" clickable="true">
    <node package="com.demo" class="android.widget.TextView" text="Confirm Pay" bounds="[60,520][500,580]" clickable="false" />
    <node package="com.demo" class="android.widget.TextView" text="$19.99" bounds="[60,590][300,640]" clickable="false" />
  </node>
  <node package="com.demo" class="android.view.View" text="ZeroArea" bounds="[10,10][10,10]" clickable="true" />
  <node package="com.demo" class="android.view.View" text="OffScreen" bounds="[1200,2600][1400,2800]" clickable="true" />
</hierarchy>`;

  const res = parseUiAutomatorXml(xml, {
    maxElements: 2,
    displaySize: { width: 1080, height: 2400 },
    imageSize: { width: 540, height: 1200 },
    currentActivity: 'com.demo/.PayActivity',
  });

  // Only 2 kept due to maxElements=2 -> MUST keep editable password + clickable pay_card (dropping passive headers)
  assert.equal(res.elements.length, 2);
  const pwd = res.elements.find((e) => e.resourceId === 'pwd');
  assert.ok(pwd, 'editable password field must be retained by priority');
  assert.equal(pwd.text, '[REDACTED_PASSWORD]');
  assert.equal(pwd.password, true);

  const card = res.elements.find((e) => e.resourceId === 'pay_card');
  assert.ok(card, 'clickable parent card must be retained');
  assert.equal(card.text, 'Confirm Pay $19.99');
  // Scaled to 540x1200 screenshot pixel space
  assert.equal(card.bounds.x1, 20);
  assert.equal(card.bounds.y1, 250);
  assert.equal(card.bounds.x2, 500);
  assert.equal(card.bounds.y2, 330);

  // Verify raw secret never appears anywhere
  assert.equal(JSON.stringify(res.elements).includes('my-real-secret-pw'), false);
  // Verify systemui + zero-area + offscreen + aggregated leaves were pruned
  assert.ok(res.prunedCounts.systemUi >= 1);
  assert.ok(res.prunedCounts.zeroOrOffscreen >= 2);
  assert.ok(res.prunedCounts.aggregatedChildren >= 2);
});

test('Constraint 3b: WebView/Flutter blind-spot detection recommends vision fallback', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy>
  <node package="com.game" class="android.webkit.WebView" bounds="[0,100][1080,2300]" clickable="false" />
</hierarchy>`;
  const res = parseUiAutomatorXml(xml, { displaySize: { width: 1080, height: 2400 } });
  assert.equal(res.visionFallbackRecommended, true);
});

// =========================================================================
// Constraint 4: SIGKILL Timeout Guard, FLAG_SECURE Compression Safety & Edge Metadata
// =========================================================================
test('Constraint 4: runSpawnWithSigkill terminates hung process with SIGKILL and runs cleanup', async () => {
  let cleanupCalled = false;
  const start = Date.now();
  const res = await runSpawnWithSigkill(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    timeoutMs: 250,
    onTimeoutCleanup: () => {
      cleanupCalled = true;
    },
  });
  const elapsed = Date.now() - start;

  assert.equal(res.timedOut, true);
  assert.equal(res.killedWithSigkill, true);
  assert.equal(cleanupCalled, true);
  assert.ok(elapsed < 2000, `Expected fast SIGKILL, took ${elapsed}ms`);
});

test('Constraint 4b: FLAG_SECURE empty/invalid buffers never crash compressor; real large PNG compresses <150KB', async () => {
  const emptyRes = await compressScreenshot(Buffer.alloc(0));
  assert.equal(emptyRes.flagSecureBlocked, true);
  assert.equal(emptyRes.image, null);

  const garbageRes = await compressScreenshot(Buffer.from('not a png'));
  assert.equal(garbageRes.flagSecureBlocked, true);
  assert.equal(garbageRes.image, null);

  // Synthesize a high-res PNG (1440x2560) and verify macOS sips compresses it <=1280px and <150KB
  const bigPng = makeSyntheticPng(1440, 2560);
  assert.equal(isValidPngBuffer(bigPng), true);
  const comp = await compressScreenshot(bigPng, { maxDimension: 1280, maxBytes: 150 * 1024 });
  assert.equal(comp.flagSecureBlocked, false);
  assert.ok(comp.image);
  if (process.platform === 'darwin') {
    assert.equal(comp.image.mimeType, 'image/jpeg');
    assert.ok(Math.max(comp.image.width, comp.image.height) <= 1280);
    assert.ok(comp.image.bytes <= 150 * 1024, `Expected <=150KB, got ${comp.image.bytes} bytes`);
  }
});

test('Constraint 4c: metadata parser detects locked/off screen_state, ime_visible, rotation', () => {
  const lockedRaw = `
Physical size: 1080x2400
SurfaceOrientation: 1
mCurrentFocus=Window{abc u0 com.android.systemui/NotificationShade}
mWakefulness=Awake
mShowingLockscreen=true
mInputShown=true
`;
  const m1 = parseDeviceMetadataOutput(lockedRaw);
  assert.equal(m1.rotation, 90);
  assert.deepEqual(m1.displaySize, { width: 2400, height: 1080 });
  assert.equal(m1.screenState, 'locked');
  assert.equal(m1.imeVisible, true);

  const offRaw = `Physical size: 1080x2400\nmWakefulness=Asleep\nmInputShown=false`;
  const m2 = parseDeviceMetadataOutput(offRaw);
  assert.equal(m2.screenState, 'off');
  assert.equal(m2.imeVisible, false);
});

// =========================================================================
// Constraint 5: Comment-Preserving Config Writers (Claude JSON, Codex TOML, DSH YAML AST)
// =========================================================================
test('Constraint 5: Codex TOML, DeepSeek Harness YAML AST, and Claude JSON preserve comments & create .bak', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mobiledive-cfg-'));
  try {
    // 1. Codex TOML section-level replace/append
    const codexFile = path.join(tmpDir, 'config.toml');
    const initialToml = `# User top comment - MUST SURVIVE
model = "gpt-5.4"

# Existing server comment
[mcp_servers.other]
command = "echo"
args = ["hello"]
`;
    await fs.writeFile(codexFile, initialToml, 'utf8');
    await upsertCodexTomlFile(codexFile, {
      bundlePath: '/opt/mobiledive.mjs',
      transport: 'stdio',
    });
    // Idempotent second update switching to http
    await upsertCodexTomlFile(codexFile, {
      bundlePath: '/opt/mobiledive.mjs',
      transport: 'http',
      url: 'http://127.0.0.1:9999/mcp',
    });
    const finalToml = await fs.readFile(codexFile, 'utf8');
    assert.ok(finalToml.includes('# User top comment - MUST SURVIVE'));
    assert.ok(finalToml.includes('# Existing server comment'));
    assert.equal((finalToml.match(/\[mcp_servers\.mobiledive\]/g) || []).length, 1);
    const parsedToml = parseToml(finalToml);
    assert.equal(parsedToml.mcp_servers.mobiledive.url, 'http://127.0.0.1:9999/mcp');
    assert.equal(parsedToml.mcp_servers.other.command, 'echo');
    await fs.access(`${codexFile}.bak`);

    // 2. DeepSeek Harness YAML AST mode
    const dshFile = path.join(tmpDir, 'cordis.patch.yml');
    const initialYaml = `# Keep this DSH header comment!
- insert:
    # Keep existing github plugin comment
    - id: mcp-github
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: github
        transport: stdio
        command: npx
        args: ['-y', '@modelcontextprotocol/server-github']
`;
    await fs.writeFile(dshFile, initialYaml, 'utf8');
    await upsertDshPatchYamlFile(dshFile, {
      bundlePath: '/opt/mobiledive.mjs',
      transport: 'stdio',
    });
    // Idempotent second update
    await upsertDshPatchYamlFile(dshFile, {
      bundlePath: '/opt/mobiledive.mjs',
      transport: 'streamable-http',
      url: 'http://127.0.0.1:8765/mcp',
    });
    const finalYaml = await fs.readFile(dshFile, 'utf8');
    assert.ok(finalYaml.includes('# Keep this DSH header comment!'));
    assert.ok(finalYaml.includes('# Keep existing github plugin comment'));
    const parsedYaml = YAML.parse(finalYaml);
    const plugins = parsedYaml[0].insert;
    assert.equal(plugins.length, 2);
    const mdPlugin = plugins.find((p) => p.id === 'mcp-mobiledive');
    assert.equal(mdPlugin.name, '@deepseek-ai/dsh-mcp-client');
    assert.equal(mdPlugin.config.transport, 'streamable-http');
    assert.equal(mdPlugin.config.url, 'http://127.0.0.1:8765/mcp');
    await fs.access(`${dshFile}.bak`);

    // 3. Claude Code JSON merge
    const claudeFile = path.join(tmpDir, '.claude.json');
    await fs.writeFile(claudeFile, JSON.stringify({ theme: 'dark', mcpServers: { existing: { command: 'foo' } } }), 'utf8');
    await upsertClaudeJsonFile(claudeFile, { bundlePath: '/opt/mobiledive.mjs', transport: 'stdio' });
    const parsedClaude = JSON.parse(await fs.readFile(claudeFile, 'utf8'));
    assert.equal(parsedClaude.theme, 'dark');
    assert.equal(parsedClaude.mcpServers.existing.command, 'foo');
    assert.deepEqual(parsedClaude.mcpServers.mobiledive.args, ['/opt/mobiledive.mjs', 'serve']);
    await fs.access(`${claudeFile}.bak`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// =========================================================================
// Constraint 6: L1 Shell Escaping (Zero Injection) & Agent Trajectory Recording
// =========================================================================
test('Constraint 6: escapeAdbInputText prevents shell injection and round-trips safely via /bin/sh', () => {
  const nasty = `hello world; $(echo PWNED) \`id\` $HOME 'single' "double" a&b|c<d>e*f?g[0]#~!={}\\`;
  const escaped = escapeAdbInputText(nasty);

  assert.equal(escaped.includes(' '), false, 'Spaces must be encoded as %s');
  // Simulate Android remote `/bin/sh -c "printf '%s' <escaped>"`
  const shOut = execFileSync('/bin/sh', ['-c', `printf '%s' ${escaped}`], { encoding: 'utf8' });
  const restored = shOut.replace(/%s/g, ' ');
  assert.equal(restored, nasty);
  assert.equal(shOut.includes('PWNED'), true); // literal string only, NOT executed!

  // Specifically verify command substitution did NOT execute
  const marker = path.join(os.tmpdir(), `mobiledive_inj_${Date.now()}`);
  const injPayload = `$(touch ${marker}); touch ${marker}`;
  const escInj = escapeAdbInputText(injPayload);
  execFileSync('/bin/sh', ['-c', `printf '%s' ${escInj}`], { encoding: 'utf8' });
  let markerCreated = false;
  try {
    execFileSync('test', ['-e', marker]);
    markerCreated = true;
  } catch {
    markerCreated = false;
  }
  assert.equal(markerCreated, false, 'Shell metacharacters must never execute commands');
});

// =========================================================================
// Constraint 7: L2 Dynamic Port & Non-Destructive Accessibility Append
// =========================================================================
test('Constraint 7: mergeAccessibilityServices appends without overwriting and buildCompanionPrivilegeCommands uses tcp:0', () => {
  const svc = 'dev.mobiledive.companion/.MobileDiveAccessibilityService';
  assert.equal(mergeAccessibilityServices('null', svc), svc);
  assert.equal(mergeAccessibilityServices('', svc), svc);
  assert.equal(
    mergeAccessibilityServices('com.bitwarden/.Autofill:com.google.talkback/.TalkBack', svc),
    `com.bitwarden/.Autofill:com.google.talkback/.TalkBack:${svc}`
  );
  // Deduplication idempotency
  assert.equal(
    mergeAccessibilityServices(`com.bitwarden/.Autofill:${svc}`, svc),
    `com.bitwarden/.Autofill:${svc}`
  );

  const cmds = buildCompanionPrivilegeCommands('R5CT12345', {
    existingServicesRaw: 'com.bitwarden/.Autofill',
  });
  assert.deepEqual(cmds.forwardArgs, ['-s', 'R5CT12345', 'forward', 'tcp:0', 'tcp:8765']);
  assert.ok(cmds.accessibilityPutArgs.at(-1).includes('com.bitwarden/.Autofill'));
  assert.ok(cmds.accessibilityPutArgs.at(-1).includes(svc));
  assert.deepEqual(cmds.overlayGrantArgs, [
    '-s',
    'R5CT12345',
    'shell',
    'appops',
    'set',
    'dev.mobiledive.companion',
    'SYSTEM_ALERT_WINDOW',
    'allow',
  ]);
});

// =========================================================================
// End-to-End Skill Distillation, wait_for Healing Breakpoint & Stale Snapshot Check
// =========================================================================
test('End-to-end: snapshot_id check, trajectory recording, paused_for_healing breakpoint, and from_step resume', async () => {
  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), 'mobiledive-data-'));
  try {
    const dm = new DeviceManager({ driverMode: 'mock', dataDir: tmpData });

    // 1. Start Agent trajectory recording
    dm.startRecording({ name: 'toggle_wifi' });
    const s1 = await dm.snapshot();
    assert.equal(s1.imageSize.width, 540);
    assert.equal(s1.imageSize.height, 1200);

    // Tap Settings by text (in screenshot pixel space -> scaled back to 1080x2400 display!)
    const t1 = await dm.tap({ text: 'Settings', snapshotId: s1.snapshotId });
    assert.equal(t1.activity, 'com.android.settings/.SettingsActivity');
    assert.deepEqual(t1.screenshotCoords, { x: 100, y: 300 });
    assert.deepEqual(t1.displayCoords, { x: 200, y: 600 });

    const s2 = await dm.snapshot();
    // Stale snapshot_id must be rejected cleanly
    await assert.rejects(
      () => dm.tap({ elementId: 1, snapshotId: s1.snapshotId }),
      (err) => err.code === 'stale_snapshot'
    );

    // Tap Wi-Fi row
    await dm.tap({ resourceId: 'wifi_row', snapshotId: s2.snapshotId });
    assert.equal(dm.mock.wifiEnabled, false);

    const recInfo = await dm.stopRecording({ saveAsSkill: true });
    assert.equal(recInfo.stepCount, 2);
    assert.ok(recInfo.skillPath);

    // 2. Reset phone & inject an unexpected promo dialog mid-flow to trigger paused_for_healing
    dm.mock.reset();
    dm.mock.promoPopupVisible = true;
    // Lower timeout in skill for fast unit test
    const skillObj = JSON.parse(await fs.readFile(recInfo.skillPath, 'utf8'));
    skillObj.steps.forEach((st) => {
      if (st.wait_for) st.wait_for.timeout_ms = 350;
    });
    await fs.writeFile(recInfo.skillPath, JSON.stringify(skillObj, null, 2), 'utf8');

    const paused = await dm.runSkill({ name: 'toggle_wifi', pollIntervalMs: 80 });
    assert.equal(paused.status, 'paused_for_healing');
    assert.equal(paused.failed_step, 1);
    assert.deepEqual(paused.remaining_steps, [1, 2]);
    assert.ok(paused.latest_snapshot.compact_tree.includes('Close promo'));

    // 3. Agent heals by dismissing promo, then resumes from_step=1
    await dm.tap({ resourceId: 'close_promo' });
    const resumed = await dm.runSkill({ name: 'toggle_wifi', fromStep: 1, pollIntervalMs: 80 });
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.executed_steps, 2);
    assert.equal(dm.mock.wifiEnabled, false);
  } finally {
    await fs.rm(tmpData, { recursive: true, force: true });
  }
});
