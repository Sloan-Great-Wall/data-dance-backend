'use strict';
// Never mount this worker on the general API, the operator login service or the public Web app.
const express = require('express');
const signedRecovery = require('./routes/consentedRecovery');
const app = express();
app.disable('x-powered-by');
app.disable('etag');
app.use(
  '/api/recovery',
  (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (process.env.DDC_RECOVERY_WORKER !== 'true') return res.sendStatus(404);
    if (req.originalUrl.includes('?')) return res.sendStatus(400);
    next();
  },
  express.json({ limit: '1kb', inflate: false }),
  (req, res, next) => {
    const mode = process.env.DDC_RECOVERY_MODE;
    if (!mode) return signedRecovery(req, res, next);
    if (mode === 'company') return require('./routes/companyRecovery')(req, res, next);
    return res.sendStatus(404);
  }
);
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  return res.sendStatus(err.type === 'entity.too.large' ? 413 : 400);
});
if (require.main === module) {
  const port = Number(process.env.PORT);
  if (
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535 ||
    process.env.DDC_RECOVERY_WORKER !== 'true'
  ) {
    throw new Error('Dedicated worker is not configured');
  }
  app.listen(port, '127.0.0.1');
}
module.exports = app;
