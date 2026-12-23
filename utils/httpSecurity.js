const crypto = require('crypto');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');

const CORS_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];
const CORS_HEADERS = ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'X-Test-Mode', 'Idempotency-Key', 'X-Device-Id', 'X-Device-Name', 'X-Device-Platform'];

// Extra websites can be added on the server without a code change:
// CORS_ALLOWED_ORIGINS=https://shop.example.com,https://other.example.com
const extraOrigins = () => String(process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',').map(value => value.trim().replace(/\/$/, '')).filter(Boolean);

// The web app (and its Expo preview addresses), the API's own address (the
// portal, and the Android app's live connection) and a developer's computer.
const isAllowedOrigin = (origin, host) => {
  if (!origin) return true; // phones and server tools send no Origin
  let url;
  try { url = new URL(origin); } catch { return false; }
  if (host && url.host === host) return true;
  if (['localhost', '127.0.0.1'].includes(url.hostname)) return true;
  if (url.protocol === 'https:' && /^asawer(--[a-z0-9-]+)?\.expo\.app$/.test(url.host)) return true;
  return extraOrigins().includes(url.origin);
};

// Works for both the REST API and Socket.IO. A refused website simply gets no
// CORS permission, so its browser blocks the answer.
const corsDelegate = (req, callback) => callback(null, {
  origin: isAllowedOrigin(req.headers.origin, req.headers.host) ? (req.headers.origin || '*') : false,
  methods: CORS_METHODS,
  allowedHeaders: CORS_HEADERS,
  credentials: true
});

// The portal uses inline scripts and shows its product page in a frame of the
// same site, so no content policy here, and frames are same-site only.
const safetyHeaders = helmet({
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  crossOriginOpenerPolicy: false
});

const FIFTEEN_MINUTES = 15 * 60 * 1000;
const tooMany = message => (req, res) => res.status(429).json({ code: 'TOO_MANY_ATTEMPTS', message });

// Everyone in the shop shares one internet address, and the proxies in front
// of the server do not report addresses reliably. So wrong passwords are
// counted per account; the address limit only applies when Cloudflare names
// the visitor, and is high enough for a whole shop.
const visitorAddress = req => req.headers['cf-connecting-ip'] || '';

const wrongPasswordLimit = () => rateLimit({
  windowMs: FIFTEEN_MINUTES,
  limit: 15,
  standardHeaders: false,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  // Only a refused password counts, not a refused phone or a server problem.
  requestWasSuccessful: (req, res) => res.statusCode !== 400,
  keyGenerator: req => crypto.createHash('sha256').update(String(req.body?.email || '').toLowerCase()).digest('hex'),
  handler: tooMany('Too many wrong passwords. Please wait 15 minutes and try again.')
});

const wrongPasswordAddressLimit = () => rateLimit({
  windowMs: FIFTEEN_MINUTES,
  limit: 100,
  standardHeaders: false,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.statusCode !== 400,
  skip: req => !visitorAddress(req),
  keyGenerator: visitorAddress,
  handler: tooMany('Too many wrong passwords from this connection. Please wait 15 minutes and try again.')
});

const newAccountLimit = () => rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 30,
  standardHeaders: false,
  legacyHeaders: false,
  skip: req => !visitorAddress(req),
  keyGenerator: visitorAddress,
  handler: tooMany('Too many new accounts from this connection. Please try again in an hour.')
});

module.exports = { corsDelegate, isAllowedOrigin, newAccountLimit, safetyHeaders, wrongPasswordAddressLimit, wrongPasswordLimit };
