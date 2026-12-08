'use strict';

const crypto = require('node:crypto');

const EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');

function getSigningSecret() {
  if (process.env.WS_JWT_SECRET && process.env.WS_JWT_SECRET.trim().length >= 24) {
    return process.env.WS_JWT_SECRET.trim();
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('WS_JWT_SECRET (>= 24 chars) is required in production.');
  }
  return EPHEMERAL_SECRET;
}

function signToken(claims, options = {}) {
  const secret = options.secret || getSigningSecret();
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = options.expiresInSeconds || 900;
  const payloadB64 = Buffer.from(
    JSON.stringify({ ...claims, iat: nowSec, exp: nowSec + ttlSec }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifyToken(token, options = {}) {
  const secret = options.secret || getSigningSecret();
  if (typeof token !== 'string' || !token.includes('.')) {
    const err = new Error('Missing or malformed WebSocket auth token.');
    err.code = 'UNAUTHORIZED';
    throw err;
  }

  const [payloadB64, sig] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  const bufA = Buffer.from(sig || '', 'utf8');
  const bufB = Buffer.from(expectedSig, 'utf8');

  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    const err = new Error('Invalid WebSocket token signature.');
    err.code = 'UNAUTHORIZED';
    throw err;
  }

  const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  if (typeof decoded.exp !== 'number' || Math.floor(Date.now() / 1000) >= decoded.exp) {
    const err = new Error('WebSocket token has expired.');
    err.code = 'TOKEN_EXPIRED';
    throw err;
  }
  return decoded;
}

module.exports = { signToken, verifyToken };
