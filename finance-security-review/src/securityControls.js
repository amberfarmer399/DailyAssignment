'use strict';

const crypto = require('node:crypto');

const ALLOWED_CATEGORIES = Object.freeze([
  'groceries',
  'dining',
  'utilities',
  'transport',
  'healthcare',
  'entertainment',
  'housing',
  'uncategorized'
]);

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const EPHEMERAL_DEV_SECRETS = {
  sessionSigningSecret: crypto.randomBytes(32).toString('hex'),
  alertWebhookSecret: crypto.randomBytes(32).toString('hex')
};

function createSecurityError(code, message, status = 400) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

/**
 * Secrets Handling: Loads secrets strictly from environment variables.
 * Rejects missing, short (<24 chars), or placeholder secrets in production.
 */
function loadSecretsFromEnv(env = process.env) {
  const isProd = env.NODE_ENV === 'production';
  const sessionSecret = (env.SESSION_SIGNING_SECRET || '').trim();
  const webhookSecret = (env.ALERT_WEBHOOK_SECRET || '').trim();

  const isWeak = (val) =>
    !val ||
    val.length < 24 ||
    /replace-with|changeme|secret123|default/i.test(val);

  if (isProd && (isWeak(sessionSecret) || isWeak(webhookSecret))) {
    throw createSecurityError(
      'INSECURE_SECRET_CONFIGURATION',
      'Production requires high-entropy (>=24 char) SESSION_SIGNING_SECRET and ALERT_WEBHOOK_SECRET via environment variables.',
      500
    );
  }

  return {
    sessionSigningSecret: !isWeak(sessionSecret)
      ? sessionSecret
      : EPHEMERAL_DEV_SECRETS.sessionSigningSecret,
    alertWebhookSecret: !isWeak(webhookSecret)
      ? webhookSecret
      : EPHEMERAL_DEV_SECRETS.alertWebhookSecret
  };
}

function base64UrlEncode(value) {
  return Buffer.from(value, 'utf8')
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(value) {
  const norm = value.replace(/-/g, '+').replace(/_/g, '/');
  const pad = (4 - (norm.length % 4)) % 4;
  return Buffer.from(norm + '='.repeat(pad), 'base64').toString('utf8');
}

function signSessionToken(payload, secret, expiresInSeconds = 900) {
  const nowSec = Math.floor(Date.now() / 1000);
  const body = base64UrlEncode(JSON.stringify({ ...payload, iat: nowSec, exp: nowSec + expiresInSeconds }));
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifySessionToken(token, secret) {
  if (typeof token !== 'string' || !token.includes('.')) {
    throw createSecurityError('INVALID_TOKEN', 'Malformed authentication token.', 401);
  }
  const [body, sig] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', secret).update(body).digest('base64url');

  const bufA = Buffer.from(sig || '', 'utf8');
  const bufB = Buffer.from(expectedSig, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    throw createSecurityError('INVALID_TOKEN_SIGNATURE', 'Invalid token signature.', 401);
  }

  const decoded = JSON.parse(base64UrlDecode(body));
  if (typeof decoded.exp !== 'number' || Math.floor(Date.now() / 1000) >= decoded.exp) {
    throw createSecurityError('TOKEN_EXPIRED', 'Session token has expired.', 401);
  }
  return decoded;
}

/**
 * Injection Defense 1: Strict allowlist + prototype-pollution key guard + parameterized SQL builder.
 */
function validateCategory(category) {
  if (typeof category !== 'string') {
    throw createSecurityError('INVALID_CATEGORY', 'Category must be a string.', 400);
  }
  const normalized = category.trim().toLowerCase();
  if (FORBIDDEN_OBJECT_KEYS.has(normalized) || !ALLOWED_CATEGORIES.includes(normalized)) {
    throw createSecurityError(
      'INVALID_CATEGORY',
      `Category '${normalized}' is invalid. Allowed categories: ${ALLOWED_CATEGORIES.join(', ')}.`,
      400
    );
  }
  return normalized;
}

function buildParameterizedExpenseQuery({ ownerId, category, month }) {
  const clauses = ['owner_id = $1'];
  const params = [ownerId];

  if (category) {
    const safeCategory = validateCategory(category);
    params.push(safeCategory);
    clauses.push(`category = $${params.length}`);
  }
  if (month) {
    if (!/^\d{4}-\d{2}$/.test(month)) {
      throw createSecurityError('INVALID_MONTH', "Query parameter 'month' must be YYYY-MM.", 400);
    }
    params.push(month);
    clauses.push(`month = $${params.length}`);
  }

  return {
    sql: `SELECT expense_id, merchant, category, amount_cents, date, month, note FROM expenses WHERE ${clauses.join(' AND ')} ORDER BY date DESC`,
    params
  };
}

/**
 * Injection Defense 2: Strip CR/LF control characters to prevent log forging.
 */
function stripLogInjection(value) {
  return String(value || '').replace(/[\r\n\t]+/g, ' ').trim();
}

/**
 * Injection Defense 3: Neutralize Spreadsheet/CSV Formula Injection (=, +, -, @, \t, \r).
 */
function sanitizeCsvCell(value) {
  const text = String(value ?? '');
  const trimmedLeading = text.replace(/^[\x00-\x1f]+/, '');
  const neutralized = /^[=+\-@\t\r]/.test(trimmedLeading) ? `'${trimmedLeading}` : trimmedLeading;
  const escaped = neutralized.replace(/"/g, '""');
  return `"${escaped}"`;
}

/**
 * Sensitive-Data Exposure Defense 1: Redact accidental PAN/card numbers & SSNs in notes/logs.
 */
function redactSensitiveData(value) {
  let text = String(value || '');
  // Mask 13-19 digit credit/debit card numbers (with optional spaces or hyphens) keeping only last 4
  text = text.replace(/\b(?:\d[ -]*?){13,19}\b/g, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 13 || digits.length > 19) {
      return match;
    }
    return `[REDACTED-CARD-${digits.slice(-4)}]`;
  });
  // Mask SSN-like patterns (XXX-XX-XXXX)
  text = text.replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED-SSN]');
  return text;
}

/**
 * Sensitive-Data Exposure Defense 2: Explicit allowlist DTO serializers.
 * Ensures internal fields (passwordHash, alertWebhookSecret, rawAccountNumber) are never exposed.
 */
function toPublicExpense(expense) {
  return {
    expenseId: expense.expenseId,
    merchant: expense.merchant,
    category: expense.category,
    amountCents: expense.amountCents,
    date: expense.date,
    month: expense.month,
    note: expense.note
  };
}

function toPublicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email
  };
}

module.exports = {
  ALLOWED_CATEGORIES,
  createSecurityError,
  loadSecretsFromEnv,
  signSessionToken,
  verifySessionToken,
  validateCategory,
  buildParameterizedExpenseQuery,
  stripLogInjection,
  sanitizeCsvCell,
  redactSensitiveData,
  toPublicExpense,
  toPublicUser
};
