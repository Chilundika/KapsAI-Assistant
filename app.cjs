'use strict';

// CommonJS bootstrap for cPanel Phusion Passenger ("Setup Node.js App").
// Passenger loads the startup file via require(); dynamic import() bridges to the ESM server.
import('./server.js').catch((err) => {
  console.error('[KAPS Assistant] Failed to start server.js:', err);
  process.exit(1);
});
