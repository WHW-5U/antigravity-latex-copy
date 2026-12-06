/**
 * Antigravity 2.38.0 Sidecar Web UI Server for LaTeX Formula Copy.
 *
 * - Uses Antigravity's official `sidecar_sdk` (`SidecarApp`, `Response`) when
 *   launched by Antigravity 2.38.0, with a zero-dependency `node:http` fallback
 *   for standalone execution and automated tests.
 * - Reads the active conversation's `transcript_full.jsonl` / `transcript.jsonl`
 *   and markdown artifacts, returning structured LaTeX formulas with signature
 *   short-circuiting for fast, low-overhead live polling.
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
const RECENT_CACHE_TTL_MS = 10000;

const recentCache = new Map(); // brainDir -> { at, list }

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

  const sidecarOverride = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR?.trim();
  if (sidecarOverride && isDir(path.join(sidecarOverride, 'brain'))) {
    return sidecarOverride;
  }

  const execDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR?.trim();
  if (execDataDir) {
    for (let d = execDataDir; d !== path.dirname(d); d = path.dirname(d)) {
      if (path.basename(d) === 'sidecar_data') {
        const candidate = path.dirname(d);
        if (isDir(path.join(candidate, 'brain'))) return candidate;
      }
    }
  }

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
      if (stat.size > 5 * 1024 * 1024) continue;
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

export function listRecentConversations(brainDir, limit = MAX_CONVERSATIONS, bypassCache = false) {
  const now = Date.now();
  const cached = recentCache.get(brainDir);
  if (!bypassCache && cached && now - cached.at < RECENT_CACHE_TTL_MS) {
    return cached.list.slice(0, limit);
  }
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
  recentCache.set(brainDir, { at: now, list: summaries });
  return summaries.slice(0, limit);
}

function computeFastSignature(brainDir, convId) {
  const transcriptPath = resolveTranscriptPath(brainDir, convId);
  let tSig = 'none';
  if (transcriptPath) {
    try {
      const s = fs.statSync(transcriptPath);
      tSig = `${s.size}:${Math.floor(s.mtimeMs)}`;
    } catch {
      tSig = 'err';
    }
  }
  const convDir = path.join(brainDir, convId);
  let mdParts = [];
  try {
    for (const entry of fs.readdirSync(convDir, { withFileTypes: true })) {
      if (entry.isFile() && !entry.name.startsWith('.') && entry.name.toLowerCase().endsWith('.md')) {
        const s = fs.statSync(path.join(convDir, entry.name));
        mdParts.push(`${entry.name}:${s.size}:${Math.floor(s.mtimeMs)}`);
      }
    }
  } catch {
    // ignore
  }
  mdParts.sort();
  return `${convId}|${tSig}|${mdParts.join(',')}`;
}

export function buildConversationPayload(brainDir, requestedConvId, sinceSig = '') {
  let convId = typeof requestedConvId === 'string' ? requestedConvId.trim() : '';

  // Fast path: when caller already knows convId and passed sinceSig, avoid scanning brain/
  if (convId && convId !== 'auto' && isSafeId(convId) && sinceSig) {
    const fastSig = computeFastSignature(brainDir, convId);
    if (fastSig === sinceSig) {
      return {
        conversationId: convId,
        signature: fastSig,
        unchanged: true,
      };
    }
  }

  const recent = listRecentConversations(brainDir, MAX_CONVERSATIONS);

  if (!convId || convId === 'auto' || !isSafeId(convId)) {
    convId = recent[0]?.id || '';
  }

  if (!convId) {
    return {
      conversationId: '',
      title: '暂无对话',
      updatedAt: new Date().toISOString(),
      signature: 'empty',
      turns: [],
      formulas: [],
      artifacts: [],
      stats: { total: 0, assistant: 0, user: 0, display: 0, inline: 0, artifacts: 0 },
      conversations: recent,
    };
  }

  const signature = computeFastSignature(brainDir, convId);
  if (sinceSig && sinceSig === signature) {
    return {
      conversationId: convId,
      signature,
      unchanged: true,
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

  if (transcriptPath) {
    try {
      const stat = fs.statSync(transcriptPath);
      updatedAt = stat.mtime.toISOString();
      const raw = fs.readFileSync(transcriptPath, 'utf-8');
      parsed = parseTranscript(raw);
    } catch {
      // keep empty parsed state
    }
  }

  const artifacts = listMarkdownArtifacts(brainDir, convId);
  const artifactFormulaCount = artifacts.reduce((sum, a) => sum + a.formulaCount, 0);

  return {
    conversationId: convId,
    title: parsed.title,
    updatedAt,
    signature,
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

/**
 * Fallback zero-dependency HTTP server (used in tests and standalone runs
 * when Antigravity's `sidecar_sdk` is not on NODE_PATH).
 */
export function createFormulaSidecarServer(options = {}) {
  const appDataDir = resolveAppDataDir(options.appDataDir);
  const brainDir = options.brainDir || path.join(appDataDir, 'brain');
  const token = options.token ?? process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? '';
  const staticDir = options.staticDir || __dirname;

  const preloadContent = readPreloadJs(appDataDir);

  const validateToken = (req, urlObj) => {
    if (!token) return true;
    const headerVal = typeof req.headers[TOKEN_HEADER] === 'string' ? req.headers[TOKEN_HEADER].trim() : '';
    const queryVal = urlObj.searchParams.get('token')?.trim() || '';
    return headerVal === token || queryVal === token;
  };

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
      const sinceSig = urlObj.searchParams.get('sinceSig') || '';
      const payload = buildConversationPayload(brainDir, convId, sinceSig);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify(payload));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  const closeAll = () => {};
  return { server, closeAll };
}

/**
 * Start using Antigravity's official `sidecar_sdk` when available (matches
 * built-in sidecars like `swarm_board`), falling back to `http.createServer`.
 */
async function main() {
  const appDataDir = resolveAppDataDir();
  const brainDir = path.join(appDataDir, 'brain');
  console.log(`[latex-copy] appDataDir=${appDataDir}`);

  let sdk = null;
  try {
    sdk = await import('sidecar_sdk');
  } catch {
    sdk = null;
  }

  if (sdk && typeof sdk.SidecarApp === 'function') {
    const { SidecarApp, Response } = sdk;
    const app = new SidecarApp();

    const serveHtml = () => fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf-8');
    app.page('/', serveHtml);
    app.page('/ui.html', serveHtml);

    app.api(
      '/styles.css',
      () => new Response(fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf-8'), { contentType: 'text/css; charset=utf-8' }),
      'GET',
    );
    app.api(
      '/app.js',
      () => new Response(fs.readFileSync(path.join(__dirname, 'app.js'), 'utf-8'), { contentType: 'application/javascript; charset=utf-8' }),
      'GET',
    );
    app.api('/api/health', () => ({ ok: true, name: 'latex-copy', version: '1.0.0', mode: 'sidecar_sdk' }), 'GET');
    app.api('/api/conversations', () => ({ conversations: listRecentConversations(brainDir, MAX_CONVERSATIONS) }), 'GET');
    app.api('/api/formulas', (data) => {
      const convId = data?.conversationId || data?.conversation_id || app.config?.conversationId || 'auto';
      const sinceSig = typeof data?.sinceSig === 'string' ? data.sinceSig : '';
      return buildConversationPayload(brainDir, convId, sinceSig);
    }, 'GET');

    await app.run();
    console.log(`[latex-copy] SidecarApp listening on http://${HOST}:${app.getPort?.() ?? process.env.ANTIGRAVITY_SIDECAR_WEB_PORT}`);
    return;
  }

  // Fallback standalone HTTP server
  const envPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  const parsedPort = envPort ? parseInt(envPort, 10) : NaN;
  const port = Number.isNaN(parsedPort) ? DEFAULT_PORT : parsedPort;

  const { server, closeAll } = createFormulaSidecarServer({ appDataDir, brainDir });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      const actualPort = server.address()?.port ?? port;
      console.log(`[latex-copy] Standalone server listening on http://${HOST}:${actualPort}`);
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
