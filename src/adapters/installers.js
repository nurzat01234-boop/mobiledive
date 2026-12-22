import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parse as parseToml } from 'smol-toml';
import YAML from 'yaml';

const execFileAsync = promisify(execFile);

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function backupFileIfExists(filePath) {
  if (await fileExists(filePath)) {
    const bakPath = `${filePath}.bak`;
    await fs.copyFile(filePath, bakPath);
    return bakPath;
  }
  return null;
}

async function commandExists(cmd) {
  try {
    await execFileAsync('which', [cmd], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

function escapeTomlString(str) {
  return `"${String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Constraint 5: Comment-preserving section-level TOML editor for OpenAI Codex config.toml.
 * NEVER stringifies the whole file; replaces only `[mcp_servers.<name>]` or appends cleanly,
 * then validates the full result with `smol-toml`. Rolls back from `.bak` on any syntax error.
 */
export function buildCodexSectionBlock({
  serverName = 'mobiledive',
  transport = 'stdio',
  bundlePath,
  url = 'http://127.0.0.1:8765/mcp',
}) {
  const header = `[mcp_servers.${serverName}]`;
  if (transport === 'http' || transport === 'streamable-http') {
    return `${header}\nurl = ${escapeTomlString(url)}\n`;
  }
  return [
    header,
    `command = ${escapeTomlString(process.execPath)}`,
    `args = [${escapeTomlString(bundlePath)}, "serve"]`,
    '',
  ].join('\n');
}

export async function upsertCodexTomlFile(
  filePath,
  { serverName = 'mobiledive', transport = 'stdio', bundlePath, url = 'http://127.0.0.1:8765/mcp' }
) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const bakPath = await backupFileIfExists(filePath);
  const existing = (await fileExists(filePath)) ? await fs.readFile(filePath, 'utf8') : '';
  const newBlock = buildCodexSectionBlock({ serverName, transport, bundlePath, url });

  const lines = existing ? existing.replace(/\r\n/g, '\n').split('\n') : [];
  const headerPattern = new RegExp(
    `^\\s*\\[mcp_servers\\.(?:${serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|"${serverName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}")\\]\\s*(?:#.*)?$`
  );
  const anyHeaderPattern = /^\s*\[.+\]\s*(?:#.*)?$/;

  let startIdx = -1;
  let endIdx = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (headerPattern.test(lines[i])) {
      startIdx = i;
      for (let j = i + 1; j < lines.length; j++) {
        if (anyHeaderPattern.test(lines[j])) {
          endIdx = j;
          break;
        }
      }
      break;
    }
  }

  let updated;
  if (startIdx !== -1) {
    // Preserve trailing blank lines before next header cleanly
    const before = lines.slice(0, startIdx);
    const after = lines.slice(endIdx);
    const blockLines = newBlock.trimEnd().split('\n');
    const merged = [...before, ...blockLines, ...(after.length ? ['', ...after] : [''])];
    updated = merged.join('\n');
  } else {
    const trimmed = existing.trimEnd();
    updated = trimmed ? `${trimmed}\n\n${newBlock}` : newBlock;
  }

  // Validate resulting full TOML via smol-toml; rollback if invalid
  try {
    parseToml(updated);
  } catch (err) {
    if (bakPath) {
      await fs.copyFile(bakPath, filePath);
    }
    throw new Error(`TOML validation failed after editing ${filePath}: ${err.message}`);
  }

  await fs.writeFile(filePath, updated, 'utf8');
  return { filePath, bakPath, action: startIdx !== -1 ? 'updated' : 'appended' };
}

/**
 * Safe JSON merger for Claude Code (`~/.claude.json` or `.mcp.json`).
 */
export async function upsertClaudeJsonFile(
  filePath,
  { serverName = 'mobiledive', transport = 'stdio', bundlePath, url = 'http://127.0.0.1:8765/mcp' }
) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const bakPath = await backupFileIfExists(filePath);

  let data = {};
  if (await fileExists(filePath)) {
    const raw = await fs.readFile(filePath, 'utf8');
    data = raw.trim() ? JSON.parse(raw) : {};
  }
  if (!data.mcpServers || typeof data.mcpServers !== 'object') {
    data.mcpServers = {};
  }

  const existed = Object.prototype.hasOwnProperty.call(data.mcpServers, serverName);
  if (transport === 'http' || transport === 'streamable-http') {
    data.mcpServers[serverName] = {
      type: 'http',
      url,
    };
  } else {
    data.mcpServers[serverName] = {
      command: process.execPath,
      args: [bundlePath, 'serve'],
    };
  }

  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return { filePath, bakPath, action: existed ? 'updated' : 'inserted' };
}

/**
 * Constraint 5: AST-mode comment-preserving YAML updater for DeepSeek Harness (`cordis.patch.yml`)
 * using `YAML.parseDocument()`.
 */
export async function upsertDshPatchYamlFile(
  filePath,
  { serverName = 'mobiledive', transport = 'stdio', bundlePath, url = 'http://127.0.0.1:8765/mcp' }
) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const bakPath = await backupFileIfExists(filePath);

  const pluginId = `mcp-${serverName}`;
  const pluginEntry =
    transport === 'http' || transport === 'streamable-http'
      ? {
          id: pluginId,
          name: '@deepseek-ai/dsh-mcp-client',
          config: {
            serverName,
            transport: 'streamable-http',
            url,
          },
        }
      : {
          id: pluginId,
          name: '@deepseek-ai/dsh-mcp-client',
          config: {
            serverName,
            transport: 'stdio',
            command: process.execPath,
            args: [bundlePath, 'serve'],
          },
        };

  const existingRaw = (await fileExists(filePath)) ? await fs.readFile(filePath, 'utf8') : '';
  let doc;
  let action = 'inserted';

  if (!existingRaw.trim()) {
    doc = new YAML.Document([{ insert: [pluginEntry] }]);
  } else {
    doc = YAML.parseDocument(existingRaw);
    if (doc.errors?.length) {
      throw new Error(`Existing YAML in ${filePath} has syntax errors: ${doc.errors[0].message}`);
    }

    if (!YAML.isSeq(doc.contents)) {
      throw new Error(`Expected top-level YAML sequence in ${filePath} for DeepSeek Harness cordis.patch.yml`);
    }

    // Locate an existing `- insert: [...]` block in the sequence
    let insertSeq = null;
    for (const item of doc.contents.items) {
      if (YAML.isMap(item) && item.has('insert')) {
        const candidate = item.get('insert', true);
        if (YAML.isSeq(candidate)) {
          insertSeq = candidate;
          break;
        }
      }
    }

    if (!insertSeq) {
      doc.contents.add(doc.createNode({ insert: [pluginEntry] }));
    } else {
      let replaced = false;
      for (let i = 0; i < insertSeq.items.length; i++) {
        const node = insertSeq.items[i];
        if (YAML.isMap(node) && node.get('id') === pluginId) {
          node.set('name', pluginEntry.name);
          node.set('config', doc.createNode(pluginEntry.config));
          replaced = true;
          action = 'updated';
          break;
        }
      }
      if (!replaced) {
        insertSeq.add(doc.createNode(pluginEntry));
      }
    }
  }

  const outYaml = doc.toString();
  // Verify round-trip parse cleanly
  const check = YAML.parseDocument(outYaml);
  if (check.errors?.length) {
    if (bakPath) await fs.copyFile(bakPath, filePath);
    throw new Error(`YAML verification failed for ${filePath}: ${check.errors[0].message}`);
  }

  await fs.writeFile(filePath, outYaml, 'utf8');
  return { filePath, bakPath, action, pluginId };
}

/**
 * High-level adapter installer for Claude Code, OpenAI Codex, and DeepSeek Harness.
 */
export async function installAdapter(
  target,
  {
    serverName = 'mobiledive',
    transport = 'stdio',
    scope = 'user',
    profile = 'web',
    bundlePath,
    url = 'http://127.0.0.1:8765/mcp',
    configOnly = false,
    configPath = null,
    cwd = process.cwd(),
  }
) {
  const normalizedTarget = String(target).toLowerCase();

  if (normalizedTarget === 'claude-code' || normalizedTarget === 'claude') {
    if (!configOnly && !configPath && (await commandExists('claude'))) {
      const cliArgs =
        transport === 'http' || transport === 'streamable-http'
          ? ['mcp', 'add', '-s', scope, '--transport', 'http', serverName, url]
          : ['mcp', 'add', '-s', scope, serverName, '--', process.execPath, bundlePath, 'serve'];
      try {
        await execFileAsync('claude', cliArgs, { cwd, timeout: 10000 });
        return {
          target: 'claude-code',
          method: 'claude-cli',
          command: `claude ${cliArgs.join(' ')}`,
          transport,
          scope,
        };
      } catch {
        // Fallback cleanly to config file write if CLI returns error (e.g. already exists)
      }
    }
    const targetFile =
      configPath || (scope === 'project' ? path.join(cwd, '.mcp.json') : path.join(os.homedir(), '.claude.json'));
    const res = await upsertClaudeJsonFile(targetFile, { serverName, transport, bundlePath, url });
    return { target: 'claude-code', method: 'config-file', transport, scope, ...res };
  }

  if (normalizedTarget === 'codex' || normalizedTarget === 'openai-codex') {
    if (!configOnly && !configPath && scope === 'user' && (await commandExists('codex'))) {
      const cliArgs =
        transport === 'http' || transport === 'streamable-http'
          ? ['mcp', 'add', serverName, '--url', url]
          : ['mcp', 'add', serverName, '--', process.execPath, bundlePath, 'serve'];
      try {
        await execFileAsync('codex', cliArgs, { cwd, timeout: 10000 });
        return {
          target: 'codex',
          method: 'codex-cli',
          command: `codex ${cliArgs.join(' ')}`,
          transport,
          scope,
        };
      } catch {
        // Fallback to comment-preserving TOML block edit
      }
    }
    const targetFile =
      configPath ||
      (scope === 'project'
        ? path.join(cwd, '.codex', 'config.toml')
        : path.join(os.homedir(), '.codex', 'config.toml'));
    const res = await upsertCodexTomlFile(targetFile, { serverName, transport, bundlePath, url });
    return { target: 'codex', method: 'config-file', transport, scope, ...res };
  }

  if (normalizedTarget === 'deepseek-harness' || normalizedTarget === 'dsh') {
    const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    const targetFile =
      configPath || path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');
    const standalonePatch = path.join(cwd, 'mobiledive.dsh.patch.yml');

    const res = await upsertDshPatchYamlFile(targetFile, { serverName, transport, bundlePath, url });
    await upsertDshPatchYamlFile(standalonePatch, { serverName, transport, bundlePath, url });

    return {
      target: 'deepseek-harness',
      method: 'yaml-ast',
      transport,
      profile,
      standalonePatch,
      quickRunCommand: `dsh --patch ${standalonePatch} ${profile}`,
      ...res,
    };
  }

  throw new Error(
    `Unknown adapter target "${target}". Supported targets: claude-code, codex, deepseek-harness, all.`
  );
}
