import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DeviceManager } from './drivers/device-manager.js';
import { SERVER_INFO, startHttpServer, startStdioServer } from './mcp-server.js';
import { installAdapter } from './adapters/installers.js';

const execFileAsync = promisify(execFile);

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

async function checkBinary(bin) {
  try {
    const { stdout } = await execFileAsync('which', [bin], { timeout: 2000 });
    return { installed: true, path: stdout.trim() };
  } catch {
    return { installed: false, path: null };
  }
}

function getSelfBundlePath() {
  return path.resolve(fileURLToPath(import.meta.url));
}

function printHelp() {
  console.log(`MobileDive v${SERVER_INFO.version} — Android GUI Control, Crash Log & Skill Distillation MCP Server

Usage:
  mobiledive serve [--transport stdio|http] [--port 8765] [--host 127.0.0.1] [--driver auto|mock]
  mobiledive install <claude-code|codex|deepseek-harness|all> [options]
  mobiledive doctor

Install options:
  --transport <stdio|http>   MCP transport mode (default: stdio)
  --scope <user|project>     Config scope for Claude Code / Codex (default: user)
  --profile <name>           DeepSeek Harness profile name (default: web)
  --url <http-url>           Streamable HTTP URL (default: http://127.0.0.1:8765/mcp)
  --config-only              Skip host CLI and write config files directly (with .bak backup)
  --config-path <path>       Custom config file path override
`);
}

async function runDoctor() {
  const [adb, claude, codex, dsh, sips, ffmpeg] = await Promise.all([
    checkBinary('adb'),
    checkBinary('claude'),
    checkBinary('codex'),
    checkBinary('dsh'),
    checkBinary('sips'),
    checkBinary('ffmpeg'),
  ]);

  const dm = new DeviceManager({ driverMode: process.env.MOBILEDIVE_DRIVER || 'auto' });
  const devices = await dm.listDevices();

  const report = {
    mobiledive: SERVER_INFO.version,
    node: process.version,
    bundlePath: getSelfBundlePath(),
    tools: {
      adb,
      imageCompressor: sips.installed ? sips : ffmpeg,
    },
    priorityAgents: {
      claudeCode: claude,
      codex,
      deepseekHarness: dsh,
    },
    connectedDevices: devices,
  };

  console.log(JSON.stringify(report, null, 2));
}

async function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const command = positional[0];

  if (!command || command === 'help' || flags.help) {
    printHelp();
    return;
  }

  if (flags.version || command === 'version') {
    console.log(SERVER_INFO.version);
    return;
  }

  if (command === 'doctor') {
    await runDoctor();
    return;
  }

  if (command === 'serve') {
    const driverMode = flags.driver || process.env.MOBILEDIVE_DRIVER || 'auto';
    const transport = String(flags.transport || 'stdio').toLowerCase();
    const dm = new DeviceManager({ driverMode });

    if (transport === 'http' || transport === 'streamable-http') {
      const host = String(flags.host || '127.0.0.1');
      const port = Number(flags.port || 8765);
      await startHttpServer(dm, { host, port });
    } else if (transport === 'stdio') {
      await startStdioServer(dm);
    } else {
      throw new Error(`Unsupported transport "${transport}". Use stdio or http.`);
    }
    return;
  }

  if (command === 'install') {
    const target = positional[1];
    if (!target) {
      throw new Error('Specify a target: claude-code, codex, deepseek-harness, or all.');
    }

    const targets = target === 'all' ? ['claude-code', 'codex', 'deepseek-harness'] : [target];
    const bundlePath = getSelfBundlePath();
    const results = [];

    for (const t of targets) {
      const res = await installAdapter(t, {
        transport: flags.transport || 'stdio',
        scope: flags.scope || 'user',
        profile: flags.profile || 'web',
        url: flags.url || 'http://127.0.0.1:8765/mcp',
        configOnly: Boolean(flags['config-only']),
        configPath: flags['config-path'] || null,
        bundlePath,
      });
      results.push(res);
    }

    console.log(JSON.stringify({ installed: results }, null, 2));
    return;
  }

  throw new Error(`Unknown command "${command}". Run "mobiledive --help" for usage.`);
}

main().catch((err) => {
  process.stderr.write(`[mobiledive] Error: ${err.message}\n`);
  process.exit(1);
});
