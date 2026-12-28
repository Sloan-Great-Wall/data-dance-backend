'use strict';

const router = require('express').Router();
const { protectOps } = require('../middlewares/opsAuthMiddleware');
const { protect } = require('../middlewares/authMiddleware');
const { operator, validReview, processCase } = require('../services/companyRecovery');
const { Refusal } = require('../../scripts/account-transfer/policy');
const db = require('../utils/prisma');

function enabled() {
  const env = process.env;
  return (
    env.DDC_RECOVERY_WORKER === 'true' &&
    env.DDC_RECOVERY_MODE === 'company' &&
    env.OPS_ADMIN_USERNAME === operator &&
    env.OPS_DEMO_USERNAME !== operator &&
    !env.DDC_RECOVERY_CASE &&
    !env.DDC_RECOVERY_REVIEW_PUBLIC_KEY &&
    (!env.DDC_RECOVERY_OPERATOR || env.DDC_RECOVERY_OPERATOR === operator) &&
    ['production', 'test'].includes(env.NODE_ENV) &&
    env.DDC_TRANSFER_WRITE === env.NODE_ENV &&
    env.DDC_TRANSFER_DATABASE &&
    env.DATABASE_URL &&
    env.JWT_SECRET &&
    !env.DEBUG
  );
}

router.use((req, res, next) => (enabled() ? next() : res.sendStatus(404)));

// Serve only these fixed files. Admin routes must stay behind the private ops ingress.
for (const file of ['admin.html', 'confirm.html', 'recovery.css', 'recovery.js']) {
  router.get('/' + file, (req, res) => {
    if (file === 'confirm.html' && !res.locals.confirmationPin) return res.sendStatus(404);
    res.set({
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    res.sendFile(file, {
      root: require('node:path').join(__dirname, '../recovery'),
      cacheControl: false,
    });
  });
}

function recent(iat, exp) {
  const now = Date.now();
  return (
    Number.isSafeInteger(iat) &&
    Number.isSafeInteger(exp) &&
    iat * 1000 <= now &&
    now - iat * 1000 < 300000 &&
    exp * 1000 > now
  );
}

function handle(action) {
  const owner = action === 'ownerPreview' || action === 'ownerConsent';
  const admin = !owner && action !== 'pending' && action !== 'confirm';
  return async (req, res) => {
    if (!admin && !res.locals.confirmationPin) return res.sendStatus(404);
    const claims = admin ? req.opsRecoveryClaims : req.authClaims;
    if (
      admin
        ? claims?.role !== 'admin' ||
          claims.subject !== operator ||
          !recent(claims.issued, claims.expires)
        : claims?.ver !== 2 ||
          claims.id !== req.user?.id ||
          (owner
            ? !Number.isSafeInteger(claims.iat) ||
              !Number.isSafeInteger(claims.exp) ||
              claims.exp * 1000 <= Date.now() ||
              claims.type !== undefined ||
              (claims.amr !== undefined && claims.amr !== 'email_otp')
            : claims.amr !== 'email_otp' || !recent(claims.iat, claims.exp))
    )
      return res.sendStatus(403);
    const body = req.body;
    const write = req.method === 'POST';
    if (
      write &&
      (!req.is('application/json') ||
        !body ||
        (action === 'prepare'
          ? !validReview(body)
          : Object.keys(body).sort().join(',') !== 'accept,batch,digest' ||
            body.accept !== true ||
            typeof body.batch !== 'string' ||
            typeof body.digest !== 'string'))
    )
      return res.sendStatus(400);

    try {
      const result = await db.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe("SET LOCAL lock_timeout='2s'");
          return processCase(tx, action, body, claims, res.locals.confirmationPin);
        },
        { isolationLevel: 'Serializable', timeout: 30000 }
      );
      if (action === 'confirm' && result.state === 'applied')
        res.locals.closeConfirmationWindow?.();
      return res.json(result);
    } catch (e) {
      const conflict =
        e instanceof Refusal ||
        e.code === 'P2034' ||
        (e.code === 'P2010' && ['23505', '40001', '40P01'].includes(e.meta?.code));
      return res
        .status(conflict ? (write ? 409 : 404) : 503)
        .json({ code: 'RECOVERY_UNAVAILABLE' });
    }
  };
}

router.post('/review', protectOps, handle('prepare'));
router.get('/review', protectOps, handle('review'));
router.post('/initiate', protectOps, handle('initiate'));
router.post('/cancel', protectOps, handle('cancel'));
router.get('/owner', protect, handle('ownerPreview'));
router.post('/owner', protect, handle('ownerConsent'));
router.get('/pending', protect, handle('pending'));
router.post('/confirm', protect, handle('confirm'));
module.exports = router;
