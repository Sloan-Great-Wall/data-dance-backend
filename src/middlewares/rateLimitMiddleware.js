const crypto = require('crypto');
const { createLogger } = require('../utils/logger');
const logger = createLogger('rateLimitMiddleware');

// In-process store: one Map for the single container we run today.
// A second replica needs a shared store (Redis via rate-limiter-flexible,
// already a dependency) before any per-IP limit here means anything —
// each process would otherwise grant the full budget on its own.
// See README "运行加固" / plan §8 D10.
const rateLimitStore = new Map();

let limiterCounter = 0;

function isOAuthStylePath(req) {
  const url = req.originalUrl || req.url || '';
  return url.startsWith('/oauth') || url.startsWith('/partner/');
}

/**
 * Send a 429 in the shape the caller expects.
 * - `/oauth/*` and `/partner/*`: RFC 6749-style `{ error: 'slow_down', error_description }`
 * - everything else: existing `{ status: 'error', message, retryAfter }`
 * `Retry-After` (seconds) is always set.
 */
function sendRateLimited(req, res, { message, retryAfter, errorFormat, code }) {
  const seconds = Math.max(1, Math.ceil(retryAfter));
  res.setHeader('Retry-After', String(seconds));
  const oauthStyle = errorFormat === 'oauth' || (errorFormat === 'auto' && isOAuthStylePath(req));
  if (oauthStyle) {
    return res.status(429).json({ error: 'slow_down', error_description: message });
  }
  // `code` lets an endpoint whose contract names a machine code (RATE_LIMITED for /api/sso/*)
  // return it without introducing a second error shape.
  return res.status(429).json({ status: 'error', ...(code ? { code } : {}), message, retryAfter: seconds });
}

/**
 * Custom rate limiter middleware
 * @param {Object} options - Configuration options
 * @param {number} options.windowMs - Time window in milliseconds
 * @param {number|Function} options.max - Maximum number of requests per window (or `(req) => number`)
 * @param {string} options.message - Error message when limit exceeded
 * @param {boolean} options.skipSuccessfulRequests - Skip counting successful requests (count only status >= 400)
 * @param {Function} options.keyGenerator - Function to generate unique key for each client
 * @param {string} options.name - Bucket namespace; each limiter gets its own buckets even for the same client key
 * @param {'auto'|'oauth'|'default'} options.errorFormat - 429 body shape (auto: by path)
 * @param {string} options.code - Machine code added to the default 429 body (contract codes)
 * @param {Function} options.now - Clock (tests)
 */
function createRateLimiter(options = {}) {
  const {
    windowMs = 60 * 1000, // 1 minute default
    max = 100, // 100 requests per window default
    message = 'Too many requests, please try again later',
    skipSuccessfulRequests = false,
    keyGenerator = keyGenerators.userOrIp,
    name = `limiter${++limiterCounter}`,
    errorFormat = 'auto',
    code = '',
    now = Date.now,
  } = options;

  return async (req, res, next) => {
    // `max` may be a function read per request, so an env-configured ceiling can be sized (and
    // tested) without rebuilding the limiter.
    const limit = typeof max === 'function' ? max(req) : max;
    const key = `${name}:${keyGenerator(req) || 'anonymous'}`;
    const current = now();
    const windowStart = current - windowMs;

    // Get or create client's request history
    let clientData = rateLimitStore.get(key);
    if (!clientData) {
      clientData = {
        requests: [],
        blocked: false,
        blockUntil: 0
      };
      rateLimitStore.set(key, clientData);
    }

    // Check if client is currently blocked
    if (clientData.blocked && current < clientData.blockUntil) {
      const retryAfter = (clientData.blockUntil - current) / 1000;
      logger.warn('Rate limit exceeded', {
        key,
        requests: clientData.requests.length,
        limit,
        retryAfter: Math.ceil(retryAfter)
      });
      return sendRateLimited(req, res, { message, retryAfter, errorFormat, code });
    }

    // Clean up old requests outside the current window
    clientData.requests = clientData.requests.filter(timestamp => timestamp > windowStart);
    clientData.blocked = false;

    // Check if limit would be exceeded
    if (clientData.requests.length >= limit) {
      // Block for the remainder of the window
      clientData.blocked = true;
      clientData.blockUntil = clientData.requests[0] + windowMs;

      const retryAfter = (clientData.blockUntil - current) / 1000;
      logger.warn('Rate limit exceeded', {
        key,
        requests: clientData.requests.length,
        limit,
        retryAfter: Math.ceil(retryAfter)
      });
      return sendRateLimited(req, res, { message, retryAfter, errorFormat, code });
    }

    // Count on ENTRY, always. Counting in res.end let N concurrent requests all pass the check
    // above before any of them counted, which nullified the brute-force limiters (plan §7.2 row
    // 7): an attacker just had to send the attempts in parallel.
    clientData.requests.push(current);

    // `skipSuccessfulRequests`: give the slot back once the response turns out to be a success,
    // so only failures accumulate — but only after it is known, never before.
    if (skipSuccessfulRequests) {
      const originalEnd = res.end;
      let settled = false;
      res.end = function(...args) {
        if (!settled) {
          settled = true;
          if (res.statusCode < 400) {
            // `clientData.requests` is re-assigned by the window filter, so read it now.
            const index = clientData.requests.indexOf(current);
            if (index !== -1) clientData.requests.splice(index, 1);
          }
        }
        return originalEnd.apply(res, args);
      };
    }

    // Add rate limit headers
    res.setHeader('X-RateLimit-Limit', limit);
    res.setHeader('X-RateLimit-Remaining', Math.max(0, limit - clientData.requests.length));
    res.setHeader('X-RateLimit-Reset', new Date(current + windowMs).toISOString());

    next();
  };
}

/**
 * Key generators. Never key on anything the caller chooses freely (email,
 * client_id, username): the attacker would pick a fresh key per request.
 */
const keyGenerators = {
  // Real client IP; correct behind the proxy only with `trust proxy` set (app.js).
  ip: (req) => req.ip || 'anonymous',
  userOrIp: (req) => req.user?.id || req.ip || 'anonymous',
  // Per bearer token, stored as a hash so the token never enters the store or the logs.
  bearerTokenHash: (req) => {
    const header = req.get?.('authorization') || req.headers?.authorization || '';
    const match = header.match(/^Bearer\s+(\S+)/i);
    if (!match) return `ip:${req.ip || 'anonymous'}`;
    return `tok:${crypto.createHash('sha256').update(match[1]).digest('hex')}`;
  },
  // Per submitted e-mail, hashed (the address never enters the store or the "Rate limit exceeded"
  // log). The caller chooses this key, so it is ONLY ever stacked behind an IP limiter: a fresh
  // address per request gains nothing there. Falls back to the IP when no e-mail was sent.
  bodyEmailHash: (req) => {
    const email = req.body && typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!email) return `ip:${req.ip || 'anonymous'}`;
    return `email:${crypto.createHash('sha256').update(email).digest('hex')}`;
  },
};

/** Per-client ceiling for authenticated confidential token requests; env, read per request. */
const DEFAULT_TOKEN_CLIENT_MAX_PER_MIN = 3000;
function tokenClientMaxPerMinute(env = process.env) {
  const parsed = Number.parseInt(String(env.OAUTH_TOKEN_CLIENT_MAX_PER_MIN ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TOKEN_CLIENT_MAX_PER_MIN;
}

/**
 * Pre-configured rate limiters for different endpoints
 */
const rateLimiters = {
  // Strict limit for upload endpoints
  upload: createRateLimiter({
    name: 'upload',
    code: 'upload_rate_limited',
    windowMs: 60 * 1000, // 1 minute
    max: 10, // 10 requests per minute
    message: 'Upload rate limit exceeded. Please wait before uploading more data.',
    keyGenerator: keyGenerators.userOrIp
  }),

  // General API limit
  general: createRateLimiter({
    name: 'general',
    windowMs: 60 * 1000, // 1 minute
    max: 100, // 100 requests per minute
    message: 'Too many requests, please try again later.'
  }),

  // Password login / register: 5 failures per 15 minutes per IP.
  // Keyed by IP, not by the submitted email — that key was attacker-chosen.
  auth: createRateLimiter({
    name: 'auth',
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 5, // 5 attempts per 15 minutes
    message: 'Too many authentication attempts, please try again later.',
    skipSuccessfulRequests: true, // Only count failed attempts
    keyGenerator: keyGenerators.ip
  }),

  // POST /api/auth/register — EVERY attempt counts, successes included (decision 43 A). `auth`
  // only counts failures, so a successful sign-up was free: anyone could create unverified
  // accounts for any address without limit. Ten an hour per IP is plenty for a person (or an
  // office behind one NAT) and nothing for a script. Stacked with `auth`, which stays as it is.
  registerIp: createRateLimiter({
    name: 'registerIp',
    windowMs: 60 * 60 * 1000,
    max: 10,
    message: 'Too many sign-ups from this network. Please try again later.',
    keyGenerator: keyGenerators.ip
  }),

  // POST /api/auth/register — per submitted e-mail (hashed), behind registerIp. Stops the same
  // address being hammered (the endpoint tells an existing address apart) from many IPs.
  registerEmail: createRateLimiter({
    name: 'registerEmail',
    windowMs: 60 * 60 * 1000,
    max: 5,
    message: 'Too many sign-up attempts for this e-mail address. Please try again later.',
    keyGenerator: keyGenerators.bodyEmailHash
  }),

  // Public endpoints (more lenient)
  public: createRateLimiter({
    name: 'public',
    windowMs: 60 * 1000, // 1 minute
    max: 200, // 200 requests per minute
    message: 'Too many requests, please try again later.'
  }),

  // Membership check — enough for a known email, not a scrape of the list
  verify: createRateLimiter({
    name: 'verify',
    windowMs: 60 * 1000,
    max: 10,
    message: 'Too many membership checks. Please wait a minute.',
    keyGenerator: keyGenerators.userOrIp
  }),

  // POST /api/auth/web3auth-login — every attempt counts (an id token is verified per call)
  web3authLogin: createRateLimiter({
    name: 'web3authLogin',
    windowMs: 60 * 1000,
    max: 10,
    message: 'Too many login attempts. Please wait a minute.',
    keyGenerator: keyGenerators.ip
  }),

  // POST /oauth/register (dynamic client registration)
  oauthRegister: createRateLimiter({
    name: 'oauthRegister',
    windowMs: 60 * 1000,
    max: 5,
    message: 'Too many client registrations. Please wait a minute.',
    keyGenerator: keyGenerators.ip
  }),

  // GET /oauth/authorize
  oauthAuthorize: createRateLimiter({
    name: 'oauthAuthorize',
    windowMs: 60 * 1000,
    max: 30,
    message: 'Too many authorization requests. Please wait a minute.',
    keyGenerator: keyGenerators.ip
  }),

  // POST /oauth/token — per IP, for every request that does NOT present valid confidential-client
  // credentials: unauthenticated / public-client exchanges and failed client authentication (the
  // brute-force surface). Counted on entry. The partner's authenticated exchanges never touch this
  // bucket: they all come from ONE server IP, and 20/min per IP capped a whole campaign at ~20
  // logins a minute. See oauthRoutes.tokenRateLimit.
  oauthToken: createRateLimiter({
    name: 'oauthToken',
    windowMs: 60 * 1000,
    max: 20,
    message: 'Too many token requests. Please wait a minute.',
    keyGenerator: keyGenerators.ip
  }),

  // POST /oauth/token — per confidential client_id, only for requests whose client credentials
  // VERIFIED (so nobody without the secret can spend a partner's budget). A runaway-loop catcher,
  // NOT a security control. Sized from the assumption that a campaign peaks at ~50 logins/s:
  // OAUTH_TOKEN_CLIENT_MAX_PER_MIN, default 3000.
  oauthTokenClient: createRateLimiter({
    name: 'oauthTokenClient',
    windowMs: 60 * 1000,
    max: () => tokenClientMaxPerMinute(),
    message: 'Too many token requests for this client. Please wait a minute.',
    keyGenerator: (req) => `client:${req.oauthTokenClientId || 'unknown'}`
  }),

  // POST /oauth/revoke — per IP for every request WITHOUT verified confidential-client credentials
  // (the brute-force surface). A partner revoking on each user logout does it from one server IP,
  // so its verified requests use oauthRevokeClient instead. See oauthRoutes.clientAwareLimit.
  oauthRevoke: createRateLimiter({
    name: 'oauthRevoke',
    windowMs: 60 * 1000,
    max: 20,
    message: 'Too many revocation requests. Please wait a minute.',
    keyGenerator: keyGenerators.ip
  }),

  // POST /oauth/revoke — per verified confidential client_id. Same ceiling value as the token
  // endpoint (OAUTH_TOKEN_CLIENT_MAX_PER_MIN, default 3000) but its OWN bucket, so logouts never
  // spend the login budget. A runaway-loop catcher, not a security control.
  oauthRevokeClient: createRateLimiter({
    name: 'oauthRevokeClient',
    windowMs: 60 * 1000,
    max: () => tokenClientMaxPerMinute(),
    message: 'Too many revocation requests for this client. Please wait a minute.',
    keyGenerator: (req) => `client:${req.oauthTokenClientId || 'unknown'}`
  }),

  // POST /api/oauth/consent — per signed-in user, IP before the principal is known
  consent: createRateLimiter({
    name: 'consent',
    windowMs: 60 * 1000,
    max: 10,
    message: 'Too many consent decisions. Please wait a minute.',
    keyGenerator: keyGenerators.userOrIp
  }),

  // /partner/tge/* — per partner access token (hashed), RFC-style 429 body
  partner: createRateLimiter({
    name: 'partner',
    windowMs: 60 * 1000,
    max: 120,
    message: 'Rate limit exceeded for this access token. Retry after the indicated delay.',
    keyGenerator: keyGenerators.bearerTokenHash,
    errorFormat: 'oauth'
  }),

  // POST /partner/tge/referral/bind — per partner access token, ON TOP of `partner`. A user binds
  // an inviter once; ten tries a minute covers typos and retries, not a walk through the code space.
  partnerReferralBind: createRateLimiter({
    name: 'partnerReferralBind',
    windowMs: 60 * 1000,
    max: 10,
    message: 'Too many referral bind attempts for this access token. Retry after the indicated delay.',
    keyGenerator: keyGenerators.bearerTokenHash,
    errorFormat: 'oauth'
  }),

  // POST /api/ops/auth/login — 5 failures per 15 minutes per IP; successes are free
  opsLogin: createRateLimiter({
    name: 'opsLogin',
    windowMs: 15 * 60 * 1000,
    max: 5,
    message: 'Too many failed ops login attempts, please try again later.',
    skipSuccessfulRequests: true,
    keyGenerator: keyGenerators.ip
  }),

  // POST /api/life-context/refined — saving a portrait extract, per signed-in user (after protect).
  // The App saves after a distillation or when it reopens the page; ten a minute covers that.
  lifeContextSave: createRateLimiter({
    name: 'lifeContextSave',
    windowMs: 60 * 1000,
    max: 10,
    message: 'Too many saves. Please wait a minute.',
    keyGenerator: keyGenerators.userOrIp
  }),

  // POST /api/life-context/refine — a distillation, per signed-in user (after protect). One call
  // reviews up to 400 records and writes the portrait with the AI model; a person distils a few
  // times in a sitting, so six in ten minutes is enough.
  lifeContextRefine: createRateLimiter({
    name: 'lifeContextRefine',
    windowMs: 10 * 60 * 1000,
    max: 6,
    message: 'Too many distillations. Please wait a few minutes.',
    keyGenerator: keyGenerators.userOrIp
  }),

  // POST /api/life-context/clean — one batch of records reviewed by the AI model, per signed-in
  // user (after protect). The App sends a 400-record distillation in seven batches and a Connect
  // pass in up to four; sixty in ten minutes covers several of those in a row.
  lifeContextClean: createRateLimiter({
    name: 'lifeContextClean',
    windowMs: 10 * 60 * 1000,
    max: 60,
    message: 'Too many clean requests. Please wait a few minutes.',
    keyGenerator: keyGenerators.userOrIp
  }),

  // POST /api/sso/app-ticket — per user (Phase 3)
  ssoTicket: createRateLimiter({
    name: 'ssoTicket',
    windowMs: 60 * 1000,
    max: 5,
    message: 'Too many hand-off tickets requested. Please wait a minute.',
    keyGenerator: keyGenerators.userOrIp,
    code: 'RATE_LIMITED'
  }),

  // POST /api/developer/sso/clients — public self-serve partner registration, per IP
  developerClientCreate: createRateLimiter({
    name: 'developerClientCreate',
    windowMs: 60 * 60 * 1000,
    max: 5,
    message: 'Too many client registrations from this address. Please wait an hour.',
    keyGenerator: keyGenerators.ip,
    errorFormat: 'oauth'
  }),

  // GET /api/developer/sso/clients — the account console's list, per signed-in account (after protect)
  developerConsoleRead: createRateLimiter({
    name: 'developerConsoleRead',
    windowMs: 60 * 1000,
    max: 30,
    message: 'Too many requests. Please wait a minute.',
    keyGenerator: keyGenerators.userOrIp,
    errorFormat: 'oauth'
  }),

  // POST /api/developer/sso/clients/update — per signed-in account (after protect)
  developerConsoleUpdate: createRateLimiter({
    name: 'developerConsoleUpdate',
    windowMs: 10 * 60 * 1000,
    max: 20,
    message: 'Too many changes. Please wait a few minutes.',
    keyGenerator: keyGenerators.userOrIp,
    errorFormat: 'oauth'
  }),

  // POST /api/developer/sso/clients/secret — per signed-in account (after protect)
  developerClientRotate: createRateLimiter({
    name: 'developerClientRotate',
    windowMs: 60 * 60 * 1000,
    max: 5,
    message: 'Too many secret rotations. Please wait an hour.',
    keyGenerator: keyGenerators.userOrIp,
    errorFormat: 'oauth'
  }),

  // POST /api/auth/email-code/send — per IP. The per-address gap lives in emailOtpLogin.
  emailOtpSend: createRateLimiter({
    name: 'emailOtpSend',
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: 'Too many login codes were requested. Please try again later.',
    keyGenerator: keyGenerators.ip
  }),

  // POST /api/auth/email-code/verify — per IP. Five wrong codes retire that code.
  emailOtpVerify: createRateLimiter({
    name: 'emailOtpVerify',
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: 'Too many login attempts. Please try again later.',
    keyGenerator: keyGenerators.ip
  }),

  // POST /api/auth/email-bind/send — per signed-in account. The per-address gap is in emailBind.
  emailBindSend: createRateLimiter({
    name: 'emailBindSend',
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: 'Too many codes were requested. Please try again later.',
    keyGenerator: keyGenerators.userOrIp
  }),

  // POST /api/auth/email-bind/verify — per signed-in account.
  emailBindVerify: createRateLimiter({
    name: 'emailBindVerify',
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: 'Too many attempts. Please try again later.',
    keyGenerator: keyGenerators.userOrIp
  }),

  // POST /api/sso/ticket/exchange — public, per IP (Phase 3)
  ssoExchange: createRateLimiter({
    name: 'ssoExchange',
    windowMs: 60 * 1000,
    max: 10,
    message: 'Too many ticket exchanges. Please wait a minute.',
    keyGenerator: keyGenerators.ip,
    code: 'RATE_LIMITED'
  })
};

/**
 * Clean up expired entries periodically
 */
function cleanupExpiredEntries() {
  const now = Date.now();
  let cleaned = 0;

  for (const [key, data] of rateLimitStore.entries()) {
    // Remove entries with no recent requests
    if (data.requests.length === 0 || 
        (data.requests[data.requests.length - 1] < now - 60 * 60 * 1000)) {
      rateLimitStore.delete(key);
      cleaned++;
    }
  }

  if (cleaned > 0) {
    logger.info(`Cleaned up ${cleaned} expired rate limit entries`);
  }
}

/** Tests only: forget every bucket. */
function clearRateLimitStore() {
  rateLimitStore.clear();
}

// Run cleanup every 30 minutes; unref so the timer never keeps a process alive on its own
setInterval(cleanupExpiredEntries, 30 * 60 * 1000).unref();

module.exports = {
  createRateLimiter,
  rateLimiters,
  keyGenerators,
  clearRateLimitStore,
  tokenClientMaxPerMinute,
  DEFAULT_TOKEN_CLIENT_MAX_PER_MIN
};
