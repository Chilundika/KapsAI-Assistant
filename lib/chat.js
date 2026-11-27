// Shared chat handler for the local Node server and the Vercel function.
// The Gemini key and the knowledge prompt stay in this module. Never import it from client code.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';
import { SYSTEM_PROMPT, VOICE_PROMPT } from '../system-prompt.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadEnvFallback() {
  try {
    const raw = readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim().replace(/^export\s+/, '');
      if (!key || process.env[key] !== undefined) continue;
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      process.env[key] = val;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.warn('[KAPS Assistant] Could not read .env fallback:', err.message);
    }
  }
}

loadEnvFallback();

const MODEL = (process.env.KAPS_MODEL || 'gemini-3.6-flash').trim();
const FALLBACK_MODELS = (process.env.KAPS_FALLBACK_MODELS || 'gemini-3.6-flash,gemini-3.5-flash,gemini-flash-lite-latest')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);
const API_KEY = (process.env.GEMINI_API_KEY || '').trim();

const PRODUCTION_ORIGINS = [
  'https://kapssparessolution.co.zm',
  'https://www.kapssparessolution.co.zm',
];

function originList() {
  const fromEnv = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return new Set(fromEnv.length ? fromEnv : PRODUCTION_ORIGINS);
}

const MAX_MESSAGE_CHARS = 2000;
const MAX_MESSAGES = 30;
const MAX_BODY_BYTES = 128 * 1024;
const RATE_LIMIT = Number(process.env.RATE_LIMIT) || 20;
const RATE_WINDOW_MS = Number(process.env.RATE_WINDOW_MS) || 60_000;
const FIRST_TOKEN_TIMEOUT_MS = 8_000;
const MODEL_TIMEOUT_MS = 40_000;

export const FALLBACK_REPLY =
  "Sorry, I'm having trouble right now. Please call +260 969 506 046 or use the form at https://kapssparessolution.co.zm/contact.php#request";

const BLOCKED_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
]);

const ai = API_KEY ? new GoogleGenAI({ apiKey: API_KEY }) : null;

export function log(level, msg, extra) {
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${msg}`;
  if (level === 'error' || level === 'warn') console.error(line, extra ?? '');
  else console.log(line, extra ?? '');
}

const rateBuckets = new Map();

export function clientIp(req) {
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function pruneRateBuckets(now) {
  if (rateBuckets.size < 2000) return;
  for (const [ip, bucket] of rateBuckets) {
    if (bucket.resetAt <= now) rateBuckets.delete(ip);
  }
}

export function rateLimited(ip) {
  const now = Date.now();
  pruneRateBuckets(now);
  let bucket = rateBuckets.get(ip);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT ? Math.ceil((bucket.resetAt - now) / 1000) : 0;
}

function isLocalDevOrigin(origin) {
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_LOCAL_ORIGINS !== '1') return false;
  try {
    const url = new URL(origin);
    return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

export function isOriginAllowed(req, origin) {
  if (!origin) return false;
  if (originList().has(origin)) return true;
  if (isLocalDevOrigin(origin)) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export function applyCors(req, res) {
  const origin = req.headers.origin;
  if (!origin) return true;
  res.setHeader('Vary', 'Origin');
  if (!isOriginAllowed(req, origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
  return true;
}

export function sendJson(res, status, body, headers = {}) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return Promise.resolve(typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
  }
  if (typeof req.body === 'string') return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function cleanMessages(raw) {
  if (!Array.isArray(raw)) return null;

  let msgs = raw
    .filter(
      (m) =>
        m &&
        typeof m === 'object' &&
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.content === 'string',
    )
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, MAX_MESSAGE_CHARS) }))
    .filter((m) => m.content.length > 0)
    .slice(-MAX_MESSAGES);

  const firstUser = msgs.findIndex((m) => m.role === 'user');
  if (firstUser === -1) return null;
  msgs = msgs.slice(firstUser);

  const merged = [];
  for (const m of msgs) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) prev.content += '\n\n' + m.content;
    else merged.push({ ...m });
  }

  if (merged[merged.length - 1].role !== 'user') return null;

  return merged.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));
}

function sse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export async function handleChat(req, res) {
  const ip = clientIp(req);
  const retryAfter = rateLimited(ip);
  if (retryAfter) {
    return sendJson(
      res,
      429,
      { error: "You're sending messages a bit too quickly. Please wait a moment and try again." },
      { 'Retry-After': String(retryAfter) },
    );
  }

  let body;
  try {
    const raw = await readBody(req);
    if (!raw || !raw.trim()) return sendJson(res, 400, { error: 'Invalid request.' });
    body = JSON.parse(raw);
  } catch (err) {
    if (err.status === 413) return sendJson(res, 413, { error: 'Message too large.' });
    return sendJson(res, 400, { error: 'Invalid request.' });
  }

  const contents = cleanMessages(body?.messages);
  if (!contents) {
    return sendJson(res, 400, { error: 'Please type a message before sending.' });
  }
  const mode = body?.mode === 'voice' ? 'voice' : 'text';
  const systemInstruction = mode === 'voice' ? `${SYSTEM_PROMPT}\n\n${VOICE_PROMPT}` : SYSTEM_PROMPT;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  const deadline = AbortSignal.timeout(MODEL_TIMEOUT_MS);

  const started = Date.now();
  let fullText = '';
  let stopReason = 'stop';
  let failed = false;

  const candidateModels = Array.from(new Set([MODEL, ...FALLBACK_MODELS]));

  if (!ai) {
    log('error', `GEMINI_API_KEY is not set ip=${ip}`);
    failed = true;
    stopReason = 'no_api_key';
  } else {
    for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
      const activeModel = candidateModels[mIdx];
      fullText = '';
      failed = false;

      const attempt = new AbortController();
      const firstTokenTimer = setTimeout(() => attempt.abort(), FIRST_TOKEN_TIMEOUT_MS);
      const signal = AbortSignal.any([controller.signal, deadline, attempt.signal]);

      try {
        const config = {
          systemInstruction,
          maxOutputTokens: mode === 'voice' ? 1024 : 2048,
          abortSignal: signal,
        };
        if (/^gemini-3/.test(activeModel)) config.thinkingConfig = { thinkingLevel: 'LOW' };

        const stream = await ai.models.generateContentStream({ model: activeModel, contents, config });

        for await (const chunk of stream) {
          if (signal.aborted) break;

          const blockReason = chunk.promptFeedback?.blockReason;
          if (blockReason) {
            log('warn', `prompt blocked (${blockReason}) ip=${ip}`);
            stopReason = 'blocked';
            failed = true;
            break;
          }

          const candidate = chunk.candidates?.[0];
          const text = (candidate?.content?.parts || [])
            .filter((p) => typeof p.text === 'string' && !p.thought)
            .map((p) => p.text)
            .join('');

          if (candidate?.finishReason && BLOCKED_FINISH_REASONS.has(candidate.finishReason)) {
            log('warn', `reply blocked (${candidate.finishReason}) ip=${ip}`);
            stopReason = 'blocked';
            failed = true;
            break;
          }

          if (text) {
            clearTimeout(firstTokenTimer);
            fullText += text;
            sse(res, 'delta', { text });
          }
          if (candidate?.finishReason) stopReason = candidate.finishReason.toLowerCase();
        }

        if (signal.aborted) throw new Error('aborted');

        if (!failed && !fullText.trim()) {
          log('warn', `empty reply from ${activeModel} (finish=${stopReason}) ip=${ip}`);
          stopReason = 'empty';
          failed = true;
        }

        if (!failed && fullText.trim()) break;
      } catch (err) {
        if (controller.signal.aborted) {
          log('info', `client disconnected, model request aborted ip=${ip}`);
          return;
        }

        const slow = attempt.signal.aborted && !fullText;
        const retryable =
          (attempt.signal.aborted && !fullText) ||
          [404, 429, 500, 503].includes(err?.status) ||
          /overload|quota|resource_exhausted|unavailable|high demand|rate|not found|no longer available/i.test(err?.message || '');

        log(
          'warn',
          `request to ${activeModel} failed ip=${ip}: ${slow ? `no reply within ${FIRST_TOKEN_TIMEOUT_MS / 1000}s` : err?.message || err}`,
        );

        if (retryable && !deadline.aborted && mIdx < candidateModels.length - 1) {
          if (fullText) sse(res, 'replace', { text: '' });
          log('info', `trying fallback model ${candidateModels[mIdx + 1]}`);
          continue;
        }

        stopReason = deadline.aborted ? 'timeout' : 'error';
        failed = true;
        break;
      } finally {
        clearTimeout(firstTokenTimer);
      }
    }
  }

  if (controller.signal.aborted) {
    log('info', `client disconnected, model request aborted ip=${ip}`);
    return res.end();
  }

  if (failed) sse(res, 'replace', { text: FALLBACK_REPLY });
  sse(res, 'done', { stop_reason: stopReason });
  res.end();
  log('info', `chat ok mode=${mode} turns=${contents.length} ms=${Date.now() - started} stop=${stopReason}`);
}

export function hasApiKey() {
  return Boolean(API_KEY);
}

export function activeModel() {
  return MODEL;
}
