import http from 'node:http';
import crypto from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export const SERVER_INFO = {
  name: 'mobiledive',
  version: '0.1.0',
};

/**
 * 10 orthogonal developer-first MCP tools.
 * Every device-acting tool uniformly accepts optional `device_id`.
 * All coordinates are strictly in the returned screenshot pixel coordinate space.
 */
export const TOOL_DEFINITIONS = [
  {
    name: 'phone_list_devices',
    description:
      'List all available Android devices (ADB USB/Wi-Fi, L2 Companion, or Mock virtual test device).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'phone_snapshot',
    description:
      'Capture current screen state in parallel: compressed screenshot (<150KB), semantically aggregated & password-redacted UI tree in screenshot pixel coordinates, snapshot_id, rotation, screen_state, ime_visible, and degradation flags.',
    inputSchema: {
      type: 'object',
      properties: {
        device_id: { type: 'string', description: 'Optional target device ID (defaults to first ready device).' },
        include_screenshot: { type: 'boolean', default: true, description: 'Include compressed JPEG/PNG screenshot.' },
        include_ui_tree: { type: 'boolean', default: true, description: 'Include compact indexed UI accessibility tree.' },
        max_elements: { type: 'integer', default: 120, minimum: 1, maximum: 300 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'phone_tap',
    description:
      'Tap or long-press a UI element by element_id, text, resource_id, or screenshot pixel coordinates (x, y). Supports snapshot_id staleness check. L2 Companion automatically flashes a visual highlight.',
    inputSchema: {
      type: 'object',
      properties: {
        device_id: { type: 'string', description: 'Optional target device ID.' },
        snapshot_id: { type: 'integer', description: 'Optional snapshot_id from phone_snapshot for staleness validation.' },
        element_id: { type: 'integer', description: 'Element index [id] from latest phone_snapshot.' },
        text: { type: 'string', description: 'Match element by visible text or content-desc.' },
        resource_id: { type: 'string', description: 'Match element by Android resource-id.' },
        x: { type: 'number', description: 'X coordinate in returned screenshot pixel space.' },
        y: { type: 'number', description: 'Y coordinate in returned screenshot pixel space.' },
        long_press: { type: 'boolean', default: false },
        duration_ms: { type: 'integer', default: 650, minimum: 50, maximum: 5000 },
        highlight: { type: 'boolean', default: true, description: 'L2 Companion automatic highlight flash.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'phone_swipe',
    description:
      'Swipe or scroll on the screen by direction (up/down/left/right) or explicit screenshot pixel coordinates (x1, y1, x2, y2).',
    inputSchema: {
      type: 'object',
      properties: {
        device_id: { type: 'string', description: 'Optional target device ID.' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        x1: { type: 'number' },
        y1: { type: 'number' },
        x2: { type: 'number' },
        y2: { type: 'number' },
        duration_ms: { type: 'integer', default: 300, minimum: 50, maximum: 3000 },
        highlight: { type: 'boolean', default: true },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'phone_type',
    description:
      'Type text into the focused input field (safe shell-escaped ASCII via ADB; Unicode via ADBKeyboard or L2 Companion).',
    inputSchema: {
      type: 'object',
      properties: {
        device_id: { type: 'string', description: 'Optional target device ID.' },
        text: { type: 'string', description: 'Text to type.' },
        press_enter: { type: 'boolean', default: false },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'phone_press_key',
    description: 'Press an Android system key (BACK, HOME, RECENTS, ENTER, DELETE, VOLUME_UP, VOLUME_DOWN, POWER, ESCAPE).',
    inputSchema: {
      type: 'object',
      properties: {
        device_id: { type: 'string', description: 'Optional target device ID.' },
        key: { type: 'string', description: 'Key name or numeric Android keycode.' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'phone_open_app',
    description: 'Launch an app by package_name, or search/list installed third-party packages using search_filter.',
    inputSchema: {
      type: 'object',
      properties: {
        device_id: { type: 'string', description: 'Optional target device ID.' },
        package_name: { type: 'string', description: 'Exact Android package name to launch.' },
        search_filter: { type: 'string', description: 'Substring filter to search installed packages.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'phone_logs',
    description:
      'Developer debug loop tool: reads dual logcat buffers (crash buffer first to capture exited crashed processes + main buffer filtered by package_name/level/keyword).',
    inputSchema: {
      type: 'object',
      properties: {
        device_id: { type: 'string', description: 'Optional target device ID.' },
        package_name: { type: 'string', description: 'Filter main buffer by app package or PID.' },
        level: { type: 'string', enum: ['V', 'D', 'I', 'W', 'E', 'F'], default: 'W' },
        keyword: { type: 'string', description: 'Case-insensitive substring filter.' },
        lines: { type: 'integer', default: 120, minimum: 1, maximum: 500 },
        clear: { type: 'boolean', default: false, description: 'Clear crash and main logcat buffers instead of reading.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'phone_record',
    description:
      'Start or stop recording Agent MCP tool trajectory (Phase 1 scope: Agent actions only). Exports .jsonl dataset and distilled .skill.json with wait_for conditions.',
    inputSchema: {
      type: 'object',
      properties: {
        device_id: { type: 'string', description: 'Optional target device ID.' },
        action: { type: 'string', enum: ['start', 'stop'] },
        name: { type: 'string', description: 'Skill/recording name (required when action=start).' },
        description: { type: 'string' },
        save_as_skill: { type: 'boolean', default: true },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'phone_run_skill',
    description:
      'List saved zero-token skills or replay a distilled .skill.json using wait_for conditions. On failure/timeout, pauses and returns paused_for_healing with failed_step, remaining_steps, and latest_snapshot for Agent self-healing.',
    inputSchema: {
      type: 'object',
      properties: {
        device_id: { type: 'string', description: 'Optional target device ID.' },
        action: { type: 'string', enum: ['list', 'run'] },
        name: { type: 'string', description: 'Skill name to run (required when action=run).' },
        from_step: { type: 'integer', default: 1, minimum: 1, description: 'Resume skill replay starting at this 1-based step index.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
];

function jsonContent(obj) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
  };
}

export function createMcpServer(deviceManager) {
  const server = new Server(SERVER_INFO, {
    capabilities: { tools: {} },
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFINITIONS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;

    try {
      switch (name) {
        case 'phone_list_devices': {
          const devices = await deviceManager.listDevices();
          return jsonContent({ devices, count: devices.length });
        }

        case 'phone_snapshot': {
          const snap = await deviceManager.snapshot({
            deviceId: args.device_id,
            includeScreenshot: args.include_screenshot ?? true,
            includeUiTree: args.include_ui_tree ?? true,
            maxElements: args.max_elements ?? 120,
          });

          const meta = {
            snapshot_id: snap.snapshotId,
            device_id: snap.deviceId,
            driver: snap.driver,
            coordinate_space: snap.coordinateSpace,
            image_width: snap.imageSize.width,
            image_height: snap.imageSize.height,
            display_size: snap.displaySize,
            physical_size: snap.physicalSize,
            rotation: snap.rotation,
            activity: snap.activity,
            screen_state: snap.screenState,
            ime_visible: snap.imeVisible,
            flag_secure_blocked: snap.flagSecureBlocked,
            ui_tree_degraded: snap.uiTreeDegraded,
            ui_tree_degraded_reason: snap.uiTreeDegradedReason || undefined,
            vision_fallback_recommended: snap.visionFallbackRecommended,
            element_count: snap.elements.length,
            image_bytes: snap.image?.bytes || 0,
          };

          const textBody = [
            `# Snapshot #${snap.snapshotId} (${snap.deviceId}, ${snap.imageSize.width}x${snap.imageSize.height} screenshot_pixels, rot=${snap.rotation}°)`,
            JSON.stringify(meta, null, 2),
            '',
            '## UI Elements (screenshot pixel coordinates)',
            snap.compactTree,
          ].join('\n');

          const content = [{ type: 'text', text: textBody }];
          if (snap.image?.base64) {
            content.push({
              type: 'image',
              data: snap.image.base64,
              mimeType: snap.image.mimeType,
            });
          }
          return { content };
        }

        case 'phone_tap': {
          const res = await deviceManager.tap({
            deviceId: args.device_id,
            snapshotId: args.snapshot_id,
            elementId: args.element_id,
            text: args.text,
            resourceId: args.resource_id,
            x: args.x,
            y: args.y,
            longPress: args.long_press ?? false,
            durationMs: args.duration_ms ?? 650,
            highlight: args.highlight ?? true,
          });
          return jsonContent(res);
        }

        case 'phone_swipe': {
          const res = await deviceManager.swipe({
            deviceId: args.device_id,
            direction: args.direction,
            x1: args.x1,
            y1: args.y1,
            x2: args.x2,
            y2: args.y2,
            durationMs: args.duration_ms ?? 300,
            highlight: args.highlight ?? true,
          });
          return jsonContent(res);
        }

        case 'phone_type': {
          const res = await deviceManager.typeText({
            deviceId: args.device_id,
            text: args.text,
            pressEnter: args.press_enter ?? false,
          });
          return jsonContent(res);
        }

        case 'phone_press_key': {
          const res = await deviceManager.pressKey({
            deviceId: args.device_id,
            key: args.key,
          });
          return jsonContent(res);
        }

        case 'phone_open_app': {
          const res = await deviceManager.openApp({
            deviceId: args.device_id,
            packageName: args.package_name,
            searchFilter: args.search_filter,
          });
          return jsonContent(res);
        }

        case 'phone_logs': {
          const res = await deviceManager.getLogs({
            deviceId: args.device_id,
            packageName: args.package_name,
            level: args.level ?? 'W',
            keyword: args.keyword ?? '',
            lines: args.lines ?? 120,
            clear: args.clear ?? false,
          });
          return jsonContent(res);
        }

        case 'phone_record': {
          if (args.action === 'start') {
            return jsonContent(
              deviceManager.startRecording({
                name: args.name,
                description: args.description || '',
              })
            );
          }
          const res = await deviceManager.stopRecording({
            saveAsSkill: args.save_as_skill ?? true,
          });
          return jsonContent(res);
        }

        case 'phone_run_skill': {
          if (args.action === 'list') {
            const skills = await deviceManager.listSkills();
            return jsonContent({ skills, count: skills.length });
          }
          const res = await deviceManager.runSkill({
            deviceId: args.device_id,
            name: args.name,
            fromStep: args.from_step ?? 1,
          });

          const content = [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ...res,
                  latest_snapshot: res.latest_snapshot
                    ? { ...res.latest_snapshot, image: undefined }
                    : undefined,
                },
                null,
                2
              ),
            },
          ];
          if (res.latest_snapshot?.image?.base64) {
            content.push({
              type: 'image',
              data: res.latest_snapshot.image.base64,
              mimeType: res.latest_snapshot.image.mimeType,
            });
          }
          return { content };
        }

        default:
          return {
            isError: true,
            content: [{ type: 'text', text: `Unknown tool: ${name}` }],
          };
      }
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                error: err.message || String(err),
                code: err.code || 'TOOL_ERROR',
              },
              null,
              2
            ),
          },
        ],
      };
    }
  });

  return server;
}

/**
 * Start MCP server over stdio.
 * CRITICAL: Never write logs to stdout; stderr only.
 */
export async function startStdioServer(deviceManager) {
  const server = createMcpServer(deviceManager);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`[mobiledive] MCP stdio server ready (v${SERVER_INFO.version})\n`);
  return { server, transport };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Start MCP Streamable-HTTP server directly on native `node:http` (no Express).
 * Supports stateful session IDs as well as stateless single-request calls on `/mcp`.
 */
export async function startHttpServer(
  deviceManager,
  { host = '127.0.0.1', port = 8765, endpointPath = '/mcp' } = {}
) {
  const sessions = new Map();

  const httpServer = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    // Basic health endpoint
    if (req.method === 'GET' && urlObj.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...SERVER_INFO, transport: 'streamable-http', endpoint: endpointPath }));
      return;
    }

    if (urlObj.pathname !== endpointPath) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `Not found. Use ${endpointPath} or /health.` }));
      return;
    }

    try {
      const sessionId = req.headers['mcp-session-id'];
      let body;
      if (req.method === 'POST') {
        body = await readJsonBody(req);
      }

      // Reuse existing session transport if header matches
      if (sessionId && sessions.has(sessionId)) {
        const entry = sessions.get(sessionId);
        await entry.transport.handleRequest(req, res, body);
        if (req.method === 'DELETE') {
          sessions.delete(sessionId);
        }
        return;
      }

      // New initialize request -> allocate stateful session
      const isInitialize =
        req.method === 'POST' &&
        (body?.method === 'initialize' ||
          (Array.isArray(body) && body.some((m) => m?.method === 'initialize')));

      if (isInitialize) {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.set(sid, { server, transport });
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) sessions.delete(transport.sessionId);
        };
        const server = createMcpServer(deviceManager);
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      // Stateless fallback for direct JSON-RPC POST without session header
      if (req.method === 'POST' && !sessionId) {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        const server = createMcpServer(deviceManager);
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
        res.on('close', () => {
          transport.close().catch(() => {});
          server.close().catch(() => {});
        });
        return;
      }

      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid or expired mcp-session-id.' }));
    } catch (err) {
      process.stderr.write(`[mobiledive] HTTP error: ${err.message}\n`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, resolve);
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}${endpointPath}`;
  process.stderr.write(`[mobiledive] MCP streamable-http server listening at ${url}\n`);

  return {
    httpServer,
    port: actualPort,
    url,
    close: async () => {
      for (const { transport, server } of sessions.values()) {
        await transport.close().catch(() => {});
        await server.close().catch(() => {});
      }
      sessions.clear();
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}
