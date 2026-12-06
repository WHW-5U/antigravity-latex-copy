/**
 * Antigravity 2.38.0 Sidecar Web UI Server for LaTeX Formula Copy.
 *
 * - Zero external dependencies (Node.js >= 20 built-ins only)
 * - Serves the Auxiliary Pane UI (/ui.html, /app.js, /styles.css, /preload.js)
 * - Watches the active conversation's transcript_full.jsonl / transcript.jsonl
 *   and markdown artifacts, streaming live updates over SSE (/api/events)
 * - Follows Antigravity sidecar auth & token propagation conventions
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { extractFormulas, parseTranscript, cleanUserInput } from './latex_parser.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_PORT = 8765;
const HOST = '127.0.0.1';
const TOKEN_HEADER = 'x-sidecar-token';
const MAX_CONVERSATIONS = 25;
const POLL_INTERVAL_MS = 1200;

const RESERVED_IDS = new Set(['.', '..', 'null', 'undefined']);

export function isSafeId(id) {
  if (typeof id !== 'string') return false;
  const trimmed = id.trim();
  if (!trimmed || trimmed !== id) return false;
  if (RESERVED_IDS.has(trimmed.toLowerCase())) return false;
  if (trimmed.startsWith('-') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return false;
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return false;
  return true;
}

function isDir(dirPath) {
  try {
    return fs.statSync(dirPath, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

export function resolveAppDataDir(customAppDir) {
  if (customAppDir) return customAppDir;
  const envDir = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (envDir) return envDir;

  const geminiDir = path.join(os.homedir(), '.gemini');
  for (const name of ['antigravity', 'antigravity-insiders']) {
    const candidate = path.join(geminiDir, name);
    if (isDir(path.join(candidate, 'brain'))) return candidate;
  }
  return path.join(geminiDir, 'antigravity');
}

function resolveTranscriptPath(brainDir, convId) {
  if (!isSafeId(convId)) return null;
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  if (isFile(fullPath)) return fullPath;
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  if (isFile(compactPath)) return compactPath;
  return null;
}

function listMarkdownArtifacts(brainDir, convId) {
  if (!isSafeId(convId)) return [];
  const convDir = path.join(brainDir, convId);
  if (!isDir(convDir)) return [];

  const artifacts = [];
  let entries = [];
  try {
    entries = fs.readdirSync(convDir, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.toLowerCase().endsWith('.md')) continue;
    if (entry.name.startsWith('.')) continue;

    const fullPath = path.join(convDir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.size > 5 * 1024 * 1024) continue; // skip huge files > 5MB
      const content = fs.readFileSync(fullPath, 'utf-8');
      const formulas = extractFormulas(content).map((f, idx) => ({
        id: `art-${entry.name}-${idx + 1}`,
        index: idx + 1,
        role: 'artifact',
        sourceFile: entry.name,
        ...f,
      }));
      if (formulas.length > 0) {
        artifacts.push({
          filename: entry.name,
          updatedAt: stat.mtime.toISOString(),
          formulaCount: formulas.length,
          formulas,
        });
      }
    } catch {
      // ignore unreadable files
    }
  }

  artifacts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return artifacts;
}

function readConversationSummary(brainDir, convId) {
  const transcriptPath = resolveTranscriptPath(brainDir, convId);
  if (!transcriptPath) return null;
  try {
    const stat = fs.statSync(transcriptPath);
    // Read just the first chunk for quick title extraction
    const fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(Math.min(stat.size, 8192));
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const snippet = buf.toString('utf-8', 0, bytesRead);

    let title = convId.slice(0, 8);
    for (const line of snippet.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const step = JSON.parse(line);
        if (String(step.type || '').toUpperCase() === 'USER_INPUT') {
          const clean = cleanUserInput(step.content || step.text || '');
          if (clean) {
            title = clean.length > 48 ? clean.slice(0, 48) + '…' : clean;
            break;
          }
        }
      } catch {
        // partial line
      }
    }

    return {
      id: convId,
      title,
      updatedAt: stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    };
  } catch {
    return null;
  }
}

export function listRecentConversations(brainDir, limit = MAX_CONVERSATIONS) {
  if (!isDir(brainDir)) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const summaries = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (!isSafeId(entry.name)) continue;
    const summary = readConversationSummary(brainDir, entry.name);
    if (summary) summaries.push(summary);
  }

  summaries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return summaries.slice(0, limit);
}

export function buildConversationPayload(brainDir, requestedConvId) {
  let convId = typeof requestedConvId === 'string' ? requestedConvId.trim() : '';
  const recent = listRecentConversations(brainDir, MAX_CONVERSATIONS);

  if (!convId || convId === 'auto' || !isSafeId(convId)) {
    convId = recent[0]?.id || '';
  }

  if (!convId) {
    return {
      conversationId: '',
      title: '暂无对话',
      updatedAt: new Date().toISOString(),
      turns: [],
      formulas: [],
      artifacts: [],
      stats: { total: 0, assistant: 0, user: 0, display: 0, inline: 0, artifacts: 0 },
      conversations: recent,
    };
  }

  const transcriptPath = resolveTranscriptPath(brainDir, convId);
  let parsed = {
    title: convId.slice(0, 8),
    turns: [],
    formulas: [],
    stats: { total: 0, assistant: 0, user: 0, display: 0, inline: 0 },
  };
  let updatedAt = new Date().toISOString();
  let signature = 'empty';

  if (transcriptPath) {
    try {
      const stat = fs.statSync(transcriptPath);
      updatedAt = stat.mtime.toISOString();
      const raw = fs.readFileSync(transcriptPath, 'utf-8');
      parsed = parseTranscript(raw);
      signature = `${convId}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
    } catch {
      // keep empty parsed state
    }
  }

  const artifacts = listMarkdownArtifacts(brainDir, convId);
  const artifactFormulaCount = artifacts.reduce((sum, a) => sum + a.formulaCount, 0);
  const artSig = artifacts.map((a) => `${a.filename}:${a.updatedAt}:${a.formulaCount}`).join('|');

  return {
    conversationId: convId,
    title: parsed.title,
    updatedAt,
    signature: `${signature}|${artSig}`,
    turns: parsed.turns,
    formulas: parsed.formulas,
    artifacts,
    stats: {
      ...parsed.stats,
      artifacts: artifactFormulaCount,
    },
    conversations: recent,
  };
}

/**
 * Inject ?token=...&conversationId=... onto local src="/..." and href="/..."
 * attributes in HTML, matching Antigravity's official sidecar SDK behavior.
 */
function rewriteHtmlAssetUrls(html, token, conversationId) {
  if (!token && !conversationId) return html;
  const params = [];
  if (token) params.push(`token=${encodeURIComponent(token)}`);
  if (conversationId) params.push(`conversationId=${encodeURIComponent(conversationId)}`);
  const query = params.join('&');

  return html.replace(/\b(href|src)=(["'])(\/[^"'\s>]*)\2/g, (match, attr, quote, urlPath) => {
    if (urlPath.startsWith('//')) return match;
    const [base, ...hashParts] = urlPath.split('#');
    const hash = hashParts.length > 0 ? `#${hashParts.join('#')}` : '';
    const sep = base.includes('?') ? '&' : '?';
    return `${attr}=${quote}${base}${sep}${query}${hash}${quote}`;
  });
}

function readPreloadJs(appDataDir) {
  const preloadPath = path.join(appDataDir, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js');
  try {
    const content = fs.readFileSync(preloadPath, 'utf-8');
    if (content) return content;
  } catch {
    // Fallback stub when running outside Antigravity host
  }
  return `// Antigravity sidecar preload stub\nwindow.sidecar = window.sidecar || {};\n`;
}

export function createFormulaSidecarServer(options = {}) {
  const appDataDir = resolveAppDataDir(options.appDataDir);
  const brainDir = options.brainDir || path.join(appDataDir, 'brain');
  const token = options.token ?? process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? '';
  const staticDir = options.staticDir || __dirname;
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;

  const preloadContent = readPreloadJs(appDataDir);
  const sseClients = new Set();

  const validateToken = (req, urlObj) => {
    if (!token) return true;
    const headerVal = typeof req.headers[TOKEN_HEADER] === 'string' ? req.headers[TOKEN_HEADER].trim() : '';
    const queryVal = urlObj.searchParams.get('token')?.trim() || '';
    return headerVal === token || queryVal === token;
  };

  // Single gentle watcher interval for all active SSE clients (Windows-safe & low overhead)
  const pollTimer = setInterval(() => {
    if (sseClients.size === 0) return;
    for (const client of sseClients) {
      if (client.res.writableEnded || client.res.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        const payload = buildConversationPayload(brainDir, client.convId);
        if (payload.signature !== client.lastSignature) {
          client.lastSignature = payload.signature;
          client.res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
      } catch {
        // ignore transient read errors while file is being written
      }
    }
  }, pollIntervalMs);
  pollTimer.unref?.();

  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', `Content-Type, ${TOKEN_HEADER}`);

    const method = (req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${HOST}`);
    const pathname = urlObj.pathname;

    // Static pages & assets
    if (method === 'GET' && (pathname === '/' || pathname === '/ui.html')) {
      try {
        let html = fs.readFileSync(path.join(staticDir, 'ui.html'), 'utf-8');
        const reqToken = urlObj.searchParams.get('token')?.trim() || (typeof req.headers[TOKEN_HEADER] === 'string' ? req.headers[TOKEN_HEADER].trim() : '');
        const reqConvId = urlObj.searchParams.get('conversationId')?.trim() || '';
        html = rewriteHtmlAssetUrls(html, reqToken, reqConvId);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(html);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Failed to load ui.html: ${err.message}`);
      }
      return;
    }

    if (method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(preloadContent);
      return;
    }

    if (method === 'GET' && (pathname === '/app.js' || pathname === '/styles.css')) {
      const filename = pathname.slice(1);
      const contentType = filename.endsWith('.js')
        ? 'application/javascript; charset=utf-8'
        : 'text/css; charset=utf-8';
      try {
        const body = fs.readFileSync(path.join(staticDir, filename), 'utf-8');
        res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
        res.end(body);
      } catch (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Not Found: ${err.message}`);
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, name: 'latex-copy', version: '1.0.0' }));
      return;
    }

    // Auth check for mutating APIs (matches Antigravity official sidecar SDK:
    // GET endpoints & EventSource streams are bound to 127.0.0.1 ephemeral port)
    if (method !== 'GET' && !validateToken(req, urlObj)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (method === 'GET' && pathname === '/api/conversations') {
      const conversations = listRecentConversations(brainDir, MAX_CONVERSATIONS);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify({ conversations }));
      return;
    }

    if (method === 'GET' && pathname === '/api/formulas') {
      const convId = urlObj.searchParams.get('conversationId') || urlObj.searchParams.get('conversation_id') || 'auto';
      const payload = buildConversationPayload(brainDir, convId);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify(payload));
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      const convId = urlObj.searchParams.get('conversationId') || urlObj.searchParams.get('conversation_id') || 'auto';
      res.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const initial = buildConversationPayload(brainDir, convId);
      res.write(`data: ${JSON.stringify(initial)}\n\n`);

      const client = { res, convId, lastSignature: initial.signature };
      sseClients.add(client);

      const heartbeat = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(heartbeat);
          sseClients.delete(client);
          return;
        }
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(heartbeat);
          sseClients.delete(client);
        }
      }, 20000);
      heartbeat.unref?.();

      const cleanup = () => {
        clearInterval(heartbeat);
        sseClients.delete(client);
      };
      req.once('close', cleanup);
      res.once('close', cleanup);
      res.once('error', cleanup);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  const closeAll = () => {
    clearInterval(pollTimer);
    for (const client of sseClients) {
      try {
        if (!client.res.writableEnded) client.res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  };

  server.on('close', closeAll);

  return { server, closeAll };
}

async function main() {
  const envPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  const parsedPort = envPort ? parseInt(envPort, 10) : NaN;
  const port = Number.isNaN(parsedPort) ? DEFAULT_PORT : parsedPort;

  const { server, closeAll } = createFormulaSidecarServer();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      const actualPort = server.address()?.port ?? port;
      console.log(`[latex-copy] Sidecar server listening on http://${HOST}:${actualPort}`);
      resolve();
    });
  });

  const shutdown = () => {
    closeAll();
    server.closeAllConnections?.();
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isEntrypoint) {
  main().catch((err) => {
    console.error('[latex-copy] Fatal startup error:', err);
    process.exitCode = 1;
  });
}
