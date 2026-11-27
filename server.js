// KAPS Assistant local server — plain node:http.
// Chat logic lives in lib/chat.js (also used by the Vercel function).
// Static files come from ./public. The knowledge prompt is never served.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { activeModel, applyCors, handleChat, hasApiKey, log, sendJson } from './lib/chat.js';
import { OPENING_MESSAGE } from './system-prompt.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8787;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

async function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return sendJson(res, 400, { error: 'Bad path.' });
  }
  if (rel.includes('\0')) return sendJson(res, 400, { error: 'Bad path.' });
  if (rel.endsWith('/')) rel += 'index.html';

  const filePath = path.resolve(PUBLIC_DIR, '.' + path.posix.normalize('/' + rel));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return sendJson(res, 403, { error: 'Forbidden.' });
  }

  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });

    let data = await readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();

    if (path.basename(filePath) === 'widget.js') {
      data = Buffer.from(
        data.toString('utf8').replace('"__KAPS_OPENING_MESSAGE__"', JSON.stringify(OPENING_MESSAGE)),
      );
    }

    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      ...(ext === '.html' ? { 'Content-Security-Policy': "frame-ancestors 'self' https://kapssparessolution.co.zm https://www.kapssparessolution.co.zm http://localhost:8080 http://127.0.0.1:8080" } : {}),
      ...(ext === '.js' ? { 'Cross-Origin-Resource-Policy': 'cross-origin' } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    log('error', 'static file error:', err.message);
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Server error');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://localhost');

    if (pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(req.method === 'HEAD' ? undefined : 'ok');
    }

    if (pathname === '/api/chat') {
      const corsOk = applyCors(req, res);
      if (req.method === 'OPTIONS') {
        res.writeHead(corsOk ? 204 : 403);
        return res.end();
      }
      if (!corsOk) return sendJson(res, 403, { error: 'Origin not allowed.' });
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST, OPTIONS' });
      return await handleChat(req, res);
    }

    if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found.' });

    if (req.method === 'GET' || req.method === 'HEAD') return await serveStatic(req, res, pathname);

    return sendJson(res, 405, { error: 'Method not allowed.' });
  } catch (err) {
    log('error', 'unhandled request error:', err?.stack || err);
    if (!res.headersSent) sendJson(res, 500, { error: 'Server error.' });
    else res.end();
  }
});

server.listen(PORT, () => {
  log('info', `KAPS Assistant listening on http://localhost:${PORT} (model: ${activeModel()})`);
  if (!hasApiKey()) log('warn', 'GEMINI_API_KEY is not set — chat replies will fall back to the contact message.');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log('info', `${sig} received, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
