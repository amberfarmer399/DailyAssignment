const crypto = require('node:crypto');

// Ephemeral fallback secret for local development/testing only when process.env.JWT_SECRET is not provided.
// Production deployments MUST supply JWT_SECRET via environment variables (never committed to git).
const EPHEMERAL_DEV_SECRET = crypto.randomBytes(32).toString('hex');

function getJwtSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16) {
    return process.env.JWT_SECRET.trim();
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('CRITICAL: JWT_SECRET environment variable must be set in production.');
  }
  return EPHEMERAL_DEV_SECRET;
}

/**
 * Hashes a plaintext password using Node's built-in scrypt KDF with a 16-byte cryptographic salt.
 * Format: scrypt$<saltHex>$<derivedKeyHex>
 */
function hashPassword(plainPassword) {
  if (typeof plainPassword !== 'string' || plainPassword.length < 8) {
    throw new Error('Password must be a string of at least 8 characters.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(plainPassword, salt, 64).toString('hex');
  return `scrypt$${salt}$${derivedKey}`;
}

/**
 * Verifies a plaintext password against a stored scrypt hash using constant-time comparison
 * to prevent timing side-channel attacks.
 */
function verifyPassword(plainPassword, storedHash) {
  if (typeof plainPassword !== 'string' || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, originalKeyHex] = parts;
  const candidateKey = crypto.scryptSync(plainPassword, salt, 64);
  const originalKey = Buffer.from(originalKeyHex, 'hex');
  if (candidateKey.length !== originalKey.length) {
    return false;
  }
  return crypto.timingSafeEqual(candidateKey, originalKey);
}

function base64UrlEncode(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buffer
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input) {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLength), 'base64').toString('utf8');
}

/**
 * Signs a JWT payload with HMAC-SHA256 (HS256) and attaches iat and exp claims.
 */
function signJwt(payload, options = {}) {
  const secret = options.secret || getJwtSecret();
  const expiresInSeconds =
    typeof options.expiresInSeconds === 'number'
      ? options.expiresInSeconds
      : Number(process.env.JWT_EXPIRES_IN_SECONDS || 900); // Default 15 minutes (900s)
  const nowSeconds =
    typeof options.nowSeconds === 'number' ? options.nowSeconds : Math.floor(Date.now() / 1000);

  const header = { alg: 'HS256', typ: 'JWT' };
  const fullPayload = {
    ...payload,
    iat: nowSeconds,
    exp: nowSeconds + expiresInSeconds
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(fullPayload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signature = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest();
  const encodedSignature = base64UrlEncode(signature);

  return {
    token: `${signingInput}.${encodedSignature}`,
    expiresInSeconds,
    expiresAt: new Date(fullPayload.exp * 1000).toISOString()
  };
}

/**
 * Verifies a JWT's structure, HS256 cryptographic signature, and exp (expiration) timestamp.
 */
function verifyJwt(token, options = {}) {
  const secret = options.secret || getJwtSecret();
  const nowSeconds =
    typeof options.nowSeconds === 'number' ? options.nowSeconds : Math.floor(Date.now() / 1000);

  if (typeof token !== 'string' || token.trim() === '') {
    const err = new Error('Authentication token is missing.');
    err.code = 'TOKEN_MISSING';
    err.status = 401;
    throw err;
  }

  const segments = token.split('.');
  if (segments.length !== 3) {
    const err = new Error('Malformed JWT structure.');
    err.code = 'TOKEN_MALFORMED';
    err.status = 401;
    throw err;
  }

  const [encodedHeader, encodedPayload, encodedSignature] = segments;
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const expectedSignature = base64UrlEncode(
    crypto.createHmac('sha256', secret).update(signingInput).digest()
  );

  const sigBufferA = Buffer.from(encodedSignature, 'utf8');
  const sigBufferB = Buffer.from(expectedSignature, 'utf8');
  if (sigBufferA.length !== sigBufferB.length || !crypto.timingSafeEqual(sigBufferA, sigBufferB)) {
    const err = new Error('Invalid JWT signature.');
    err.code = 'TOKEN_INVALID_SIGNATURE';
    err.status = 401;
    throw err;
  }

  let header;
  let payload;
  try {
    header = JSON.parse(base64UrlDecode(encodedHeader));
    payload = JSON.parse(base64UrlDecode(encodedPayload));
  } catch (_parseErr) {
    const err = new Error('Invalid JSON encoding in JWT.');
    err.code = 'TOKEN_MALFORMED';
    err.status = 401;
    throw err;
  }

  if (header.alg !== 'HS256') {
    const err = new Error('Unsupported JWT algorithm.');
    err.code = 'TOKEN_UNSUPPORTED_ALG';
    err.status = 401;
    throw err;
  }

  if (typeof payload.exp !== 'number' || nowSeconds >= payload.exp) {
    const err = new Error('JWT has expired. Please log in again to obtain a fresh token.');
    err.code = 'TOKEN_EXPIRED';
    err.status = 401;
    throw err;
  }

  return payload;
}

/**
 * Express middleware that authenticates Bearer JWT tokens on protected routes.
 */
function authenticateJWT(req, res, next) {
  const authHeader = req.headers && (req.headers.authorization || req.headers.Authorization);
  if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      error: {
        code: 'AUTH_HEADER_MISSING',
        message: 'Missing or invalid Authorization header. Expected format: Bearer <token>.'
      }
    });
  }

  const rawToken = authHeader.slice('Bearer '.length).trim();
  try {
    const decoded = verifyJwt(rawToken);
    req.user = {
      id: decoded.sub,
      email: decoded.email,
      name: decoded.name,
      role: decoded.role
    };
    return next();
  } catch (err) {
    return res.status(err.status || 401).json({
      success: false,
      error: {
        code: err.code || 'TOKEN_INVALID',
        message: err.message
      }
    });
  }
}

/**
 * Authorization middleware factory for Travel Itinerary Planner resources.
 * Enforces Role-Based Access Control (admin vs traveler) AND Resource Ownership / Collaboration levels:
 * - 'view': allows trip owner, any collaborator ('viewer' or 'editor'), or 'admin'
 * - 'edit': allows trip owner, 'editor' collaborator, or 'admin' (rejects 'viewer' collaborators)
 * - 'owner': allows strictly the trip owner or 'admin' (rejects all collaborators)
 */
function authorizeTripAccess(requiredLevel, getTripById) {
  return (req, res, next) => {
    const tripId = req.params.tripId;
    const trip = getTripById(tripId);

    if (!trip) {
      return res.status(404).json({
        success: false,
        error: {
          code: 'TRIP_NOT_FOUND',
          message: `Saved trip '${tripId}' was not found.`
        }
      });
    }

    const user = req.user;
    const isAdmin = user.role === 'admin';
    const isOwner = trip.ownerId === user.id;
    const collaboration = (trip.collaborators || []).find((c) => c.userId === user.id);
    const collaboratorRole = collaboration ? collaboration.permission : null; // 'editor' | 'viewer' | null

    req.trip = trip;
    req.accessContext = {
      isAdmin,
      isOwner,
      collaboratorRole,
      effectivePermission: isAdmin
        ? 'admin'
        : isOwner
          ? 'owner'
          : collaboratorRole || 'none'
    };

    if (requiredLevel === 'owner') {
      if (isOwner || isAdmin) {
        return next();
      }
      return res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN_OWNER_REQUIRED',
          message: 'Only the trip owner or a platform admin can manage collaborators or delete this trip.'
        }
      });
    }

    if (requiredLevel === 'edit') {
      if (isOwner || isAdmin || collaboratorRole === 'editor') {
        return next();
      }
      return res.status(403).json({
        success: false,
        error: {
          code: 'FORBIDDEN_EDIT_ACCESS_REQUIRED',
          message:
            collaboratorRole === 'viewer'
              ? 'Your collaborator role on this trip is read-only (viewer). Editor or owner permission is required to modify the itinerary.'
              : 'You do not have permission to modify this saved trip.'
        }
      });
    }

    // Default: 'view' level
    if (isOwner || isAdmin || collaboratorRole === 'editor' || collaboratorRole === 'viewer') {
      return next();
    }

    return res.status(403).json({
      success: false,
      error: {
        code: 'FORBIDDEN_TRIP_ACCESS',
        message: 'Access denied. You are neither the owner nor an invited collaborator on this saved trip.'
      }
    });
  };
}

module.exports = {
  hashPassword,
  verifyPassword,
  signJwt,
  verifyJwt,
  authenticateJWT,
  authorizeTripAccess
};
