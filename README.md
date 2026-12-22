# MobileDive

**Turn any Android device or emulator into a zero-dependency MCP peripheral, crash-log debugger, and self-healing skill engine for Claude Code, OpenAI Codex, and DeepSeek Harness.**

> 将任意 Android 真机或模拟器变成 **Claude Code、OpenAI Codex、DeepSeek Harness** 可直接插拔的「真机操控 + 崩溃堆栈调试 + 零 Token 技能自愈引擎」。

---

## Why MobileDive?

- **First-Priority Adapters for Claude Code, Codex & DeepSeek Harness**: One-click `mobiledive install` with `.bak` backup and comment-preserving edits (`claude mcp add` / JSON, section-level Codex TOML + `smol-toml` validation, DeepSeek Harness `YAML.parseDocument()` AST mode).
- **Single-File Zero-Dependency Distribution**: Built with `esbuild` into a standalone `dist/mobiledive.mjs` that runs cleanly with **zero `node_modules`** over both `stdio` and native `node:http` `streamable-http`.
- **Full Developer Debug Loop (`phone_logs`)**: Dual-buffer `crash` + `main` `logcat` capture (`adb logcat -d -b crash` first), ensuring complete stack traces even after the crashed app process has already exited.
- **Unified Screenshot Coordinate Space & Token-Efficient UI Tree**:
  - Aggregates non-clickable child text into clickable parent nodes, prunes zero-area/off-screen/non-expanded `systemui` noise, truncates by interaction priority (`editable > clickable > scrollable > labeled`), and unconditionally redacts `password="true"` fields as `[REDACTED_PASSWORD]`.
  - Automatically compresses screenshots to `<=720p` / `<150KB`, tolerates `FLAG_SECURE` black screens without crashing, guards `uiautomator dump` with a 3s `SIGKILL` timeout, and converts screenshot coordinates cleanly across `0°/90°/180°/270°` rotations.
- **Zero-Token Skill Distillation & Self-Healing**: Record Agent MCP trajectories (`phone_record`) into `.jsonl` + `wait_for`-driven `.skill.json`. On unexpected popups or UI changes, `phone_run_skill` returns a structured `paused_for_healing` breakpoint + latest snapshot so your Agent can fix the obstacle and resume with `from_step`.

---

## Quick Start

### 1. Build the standalone bundle
```bash
npm install
npm run build
# Produces standalone single-file bundle: ./dist/mobiledive.mjs
```

### 2. Verify environment & connected Android devices
```bash
node ./dist/mobiledive.mjs doctor
```

### 3. Connect to Claude Code, OpenAI Codex, or DeepSeek Harness
```bash
# Claude Code (stdio)
node ./dist/mobiledive.mjs install claude-code

# OpenAI Codex (stdio, preserves existing comments in config.toml)
node ./dist/mobiledive.mjs install codex

# DeepSeek Harness (AST-edits cordis.patch.yml + writes mobiledive.dsh.patch.yml)
node ./dist/mobiledive.mjs install deepseek-harness --profile web

# Or install all three at once (add --transport http --url http://127.0.0.1:8765/mcp for HTTP)
node ./dist/mobiledive.mjs install all
```

### 4. Run standalone MCP server
```bash
# Stdio transport (default)
node ./dist/mobiledive.mjs serve

# Native node:http Streamable-HTTP transport
node ./dist/mobiledive.mjs serve --transport http --port 8765

# Virtual Mock device (test without a physical Android phone)
node ./dist/mobiledive.mjs serve --driver mock
```

---

## 10 Core MCP Tools

All device-acting tools uniformly accept optional `device_id`. All coordinates use the **returned screenshot pixel coordinate space**.

| Tool | Description |
| :--- | :--- |
| `phone_list_devices` | List ready ADB USB/Wi-Fi, L2 Companion, or Mock devices |
| `phone_snapshot` | Parallel capture: `<150KB` screenshot, aggregated & password-redacted UI tree, `snapshot_id`, `rotation`, `screen_state`, `ime_visible`, `flag_secure_blocked` |
| `phone_tap` | Tap/long-press by `element_id`, `text`, `resource_id`, or screenshot `(x, y)` with `snapshot_id` staleness guard |
| `phone_swipe` | Swipe by direction (`up`/`down`/`left`/`right`) or screenshot pixel coordinates |
| `phone_type` | Shell-injection-safe ASCII text input (Unicode fallback via ADBKeyboard / L2 Companion) |
| `phone_press_key` | System keys (`BACK`, `HOME`, `RECENTS`, `ENTER`, `VOLUME_UP`, `POWER`, etc.) |
| `phone_open_app` | Launch app by package name or search installed third-party packages |
| `phone_logs` | Dual-buffer `crash` + `main` logcat capture for debugging crashes & exceptions |
| `phone_record` | Start/stop recording Agent MCP actions into `.jsonl` + `.skill.json` (`wait_for`) |
| `phone_run_skill` | Zero-token deterministic replay with structured `paused_for_healing` + `from_step` resume |

---

## Testing

```bash
npm run build && npm test
```

The test suite verifies all 8 core engineering constraints **plus** an isolated zero-`node_modules` temp-directory boot & MCP handshake check for both `stdio` and `streamable-http`.

---

## License

[MIT](./LICENSE)
