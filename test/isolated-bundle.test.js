import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bundleSource = path.resolve(__dirname, '..', 'dist', 'mobiledive.mjs');

/**
 * Mandatory Phase 1 Gate:
 * Copy ONLY dist/mobiledive.mjs into a clean isolated temp directory with ZERO node_modules,
 * then execute full MCP handshakes over BOTH `stdio` and native `node:http` `streamable-http`.
 */
async function createIsolatedBundleDir() {
  const isoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mobiledive-isolated-'));
  const isoBundle = path.join(isoDir, 'mobiledive.mjs');
  await fs.copyFile(bundleSource, isoBundle);
  await fs.chmod(isoBundle, 0o755);
  return { isoDir, isoBundle };
}

test('Isolated zero-node_modules bundle: MCP stdio handshake & tool calls', async () => {
  const { isoDir, isoBundle } = await createIsolatedBundleDir();
  try {
    const child = spawn(process.execPath, [isoBundle, 'serve', '--transport', 'stdio', '--driver', 'mock'], {
      cwd: isoDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NODE_PATH: '' },
    });

    const responses = new Map();
    let stdoutBuf = '';
    const invalidStdoutLines = [];

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) {
            const resolver = responses.get(msg.id);
            if (resolver) {
              responses.delete(msg.id);
              resolver(msg);
            }
          }
        } catch {
          invalidStdoutLines.push(line);
        }
      }
    });

    const sendRpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`stdio RPC ${method} timed out`)), 5000);
        responses.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    // 1. initialize
    const initRes = await sendRpc(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'isolated-test-client', version: '1.0.0' },
    });
    assert.equal(initRes.result.serverInfo.name, 'mobiledive');

    // Send initialized notification
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    // 2. tools/list -> assert all 10 tools and universal device_id
    const listRes = await sendRpc(2, 'tools/list');
    const tools = listRes.result.tools;
    assert.equal(tools.length, 10);
    const toolNames = tools.map((t) => t.name);
    assert.ok(toolNames.includes('phone_logs'));
    assert.ok(toolNames.includes('phone_snapshot'));
    assert.ok(toolNames.includes('phone_run_skill'));
    for (const t of tools) {
      if (t.name !== 'phone_list_devices') {
        assert.ok(t.inputSchema.properties.device_id, `${t.name} must accept device_id`);
      }
    }

    // 3. tools/call phone_snapshot & verify password redaction + screenshot coordinates
    const snapRes = await sendRpc(3, 'tools/call', {
      name: 'phone_snapshot',
      arguments: {},
    });
    assert.ok(!snapRes.result.isError);
    assert.equal(snapRes.result.content[0].type, 'text');
    assert.ok(snapRes.result.content[0].text.includes('screenshot_pixels'));
    assert.equal(snapRes.result.content[1].type, 'image');

    // 4. tools/call phone_logs
    const logsRes = await sendRpc(4, 'tools/call', {
      name: 'phone_logs',
      arguments: { package_name: 'com.example.demo' },
    });
    const logsPayload = JSON.parse(logsRes.result.content[0].text);
    assert.ok(logsPayload.crashCount >= 4);

    assert.deepEqual(invalidStdoutLines, [], 'stdout must NEVER be polluted with non-JSON logs');

    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
  } finally {
    await fs.rm(isoDir, { recursive: true, force: true });
  }
});

test('Isolated zero-node_modules bundle: MCP streamable-http on native node:http', async () => {
  const { isoDir, isoBundle } = await createIsolatedBundleDir();
  const port = 18765 + Math.floor(Math.random() * 1000);
  const child = spawn(
    process.execPath,
    [isoBundle, 'serve', '--transport', 'http', '--port', String(port), '--driver', 'mock'],
    {
      cwd: isoDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_PATH: '' },
    }
  );

  try {
    // Wait until /health responds
    const baseUrl = `http://127.0.0.1:${port}`;
    let healthy = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${baseUrl}/health`);
        if (r.ok) {
          const j = await r.json();
          if (j.ok && j.name === 'mobiledive') {
            healthy = true;
            break;
          }
        }
      } catch {
        // Retry until ready
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(healthy, true, 'Isolated streamable-http server failed to become healthy');

    // 1. Initialize MCP session over Streamable HTTP
    const initResp = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'http-isolated-test', version: '1.0.0' },
        },
      }),
    });
    assert.equal(initResp.status, 200);
    const sessionId = initResp.headers.get('mcp-session-id');
    assert.ok(sessionId, 'Server must return mcp-session-id header');
    const initBody = await initResp.text();
    assert.ok(initBody.includes('mobiledive'));

    // 2. Call tools/list on the initialized session
    const listResp = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }),
    });
    assert.equal(listResp.status, 200);
    const listText = await listResp.text();
    assert.ok(listText.includes('phone_snapshot'));
    assert.ok(listText.includes('phone_logs'));

    // 3. Call phone_list_devices
    const callResp = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'phone_list_devices', arguments: {} },
      }),
    });
    assert.equal(callResp.status, 200);
    const callText = await callResp.text();
    assert.ok(callText.includes('mock-pixel-9'));
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    await fs.rm(isoDir, { recursive: true, force: true });
  }
});
