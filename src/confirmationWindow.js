'use strict';

// A short-lived, user-only view of one already initiated recovery.
// Never accept a case selector from the browser or expose operator routes here.
const express = require('express');
const db = require('./utils/prisma');
const recovery = require('./recoveryServer');

const allowed = new Set([
  'GET /api/recovery/confirm.html',
  'GET /api/recovery/recovery.css',
  'GET /api/recovery/recovery.js',
  'GET /api/recovery/owner',
  'POST /api/recovery/owner',
  'GET /api/recovery/pending',
  'POST /api/recovery/confirm',
]);

async function createWindow(batch, digest, onClose) {
  if (
    process.env.DDC_RECOVERY_WORKER !== 'true' ||
    process.env.DDC_RECOVERY_MODE !== 'company' ||
    typeof batch !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(batch) ||
    typeof digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(digest)
  ) {
    throw new Error('Invalid confirmation window');
  }
  const [active] = await db.$queryRaw`SELECT expires_at FROM ddc_account_ops.company_cases
    WHERE current_database()=${process.env.DDC_TRANSFER_DATABASE}
      AND batch=${batch}::uuid AND initiated_digest=${digest}
      AND approved_by='datadance-ops' AND admin_login_at IS NOT NULL
      AND initiated_at IS NOT NULL AND revoked_at IS NULL AND executed_at IS NULL
      AND expires_at > clock_timestamp() AND expires_at <= initiated_at + interval '15 minutes'`;
  const deadline = active?.expires_at.getTime();
  const remaining = deadline - Date.now();
  if (!(remaining > 0 && remaining <= 900000)) throw new Error('No current reviewed request');

  const pin = Object.freeze({ batch, digest });
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    onClose();
  }
  const timer = setTimeout(close, remaining);
  timer.unref();
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (Date.now() >= deadline) close();
    if (closed || !allowed.has(req.method + ' ' + req.originalUrl)) return res.sendStatus(404);
    res.locals.confirmationPin = pin;
    // Close on commit even if the user disconnects before the response is sent.
    res.locals.closeConfirmationWindow = close;
    next();
  });
  app.use(recovery);
  return { app, close };
}

async function main() {
  const port = Number(process.env.PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid port');
  let server;
  const window = await createWindow(
    process.env.DDC_CONFIRM_BATCH,
    process.env.DDC_CONFIRM_DIGEST,
    () => server.close(() => db.$disconnect())
  );
  server = window.app.listen(port, '127.0.0.1');
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
}

if (require.main === module)
  main().catch(async () => {
    console.error('Confirmation window unavailable');
    process.exitCode = 1;
    await db.$disconnect();
  });
module.exports = { createWindow };
