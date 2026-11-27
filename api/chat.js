// Vercel serverless entry for POST /api/chat.
// The Gemini key is read from the function environment. It is not bundled into widget.js.

import { applyCors, handleChat, sendJson } from '../lib/chat.js';

export const maxDuration = 60;
export const config = {
  api: { bodyParser: false },
  maxDuration: 60,
};

export default async function handler(req, res) {
  const corsOk = applyCors(req, res);
  if (req.method === 'OPTIONS') {
    res.statusCode = corsOk ? 204 : 403;
    return res.end();
  }
  if (!corsOk) return sendJson(res, 403, { error: 'Origin not allowed.' });
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST, OPTIONS' });
  }
  return handleChat(req, res);
}
