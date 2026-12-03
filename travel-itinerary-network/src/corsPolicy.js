'use strict';

const DEFAULT_ALLOWED_ORIGINS = [
  'https://app.wanderplan.io',
  'http://localhost:5173'
];

const DEFAULT_ALLOWED_METHODS = ['GET', 'POST', 'PATCH', 'OPTIONS'];

function buildCorsConfig(options = {}) {
  const allowedOrigins = options.allowedOrigins || DEFAULT_ALLOWED_ORIGINS;
  const allowedMethods = options.allowedMethods || DEFAULT_ALLOWED_METHODS;
  const allowCollaboratorHeader =
    options.allowCollaboratorHeader !== undefined
      ? Boolean(options.allowCollaboratorHeader)
      : process.env.CORS_ALLOW_COLLAB_HEADER !== 'false';

  const allowedHeaders = ['authorization', 'content-type'];
  if (allowCollaboratorHeader) {
    allowedHeaders.push('x-collaborator-role');
  }

  return {
    allowedOrigins,
    allowedMethods,
    allowedHeaders,
    allowCollaboratorHeader,
    maxAgeSeconds: 600
  };
}

/**
 * Evaluates CORS rules for both preflight (OPTIONS) and actual requests.
 * Returns { allowed, statusCode, headers, error } so responses always include
 * explicit Vary headers and structured diagnostics on failure.
 */
function evaluateCors(req, corsConfig) {
  const origin = req.headers.origin;
  const baseHeaders = {
    Vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers'
  };

  // Non-browser / same-origin requests without an Origin header bypass CORS checks
  if (!origin) {
    return { allowed: true, isPreflight: false, headers: baseHeaders };
  }

  if (!corsConfig.allowedOrigins.includes(origin)) {
    return {
      allowed: false,
      isPreflight: req.method === 'OPTIONS',
      statusCode: 403,
      headers: baseHeaders,
      error: {
        code: 'CORS_ORIGIN_NOT_ALLOWED',
        message: `Origin '${origin}' is not permitted to access the WanderPlan Itinerary API.`,
        diagnosis: {
          receivedOrigin: origin,
          allowedOrigins: corsConfig.allowedOrigins
        }
      }
    };
  }

  const responseHeaders = {
    ...baseHeaders,
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Expose-Headers': 'X-Request-Id, X-Itinerary-Version'
  };

  // Handle CORS preflight (OPTIONS with Access-Control-Request-Method)
  const requestedMethod = req.headers['access-control-request-method'];
  if (req.method === 'OPTIONS' && requestedMethod) {
    const normalizedMethod = String(requestedMethod).toUpperCase();
    if (!corsConfig.allowedMethods.includes(normalizedMethod)) {
      return {
        allowed: false,
        isPreflight: true,
        statusCode: 403,
        headers: baseHeaders,
        error: {
          code: 'CORS_METHOD_NOT_ALLOWED',
          message: `Preflight rejected: HTTP method '${normalizedMethod}' is not allowed.`,
          diagnosis: {
            requestedMethod: normalizedMethod,
            allowedMethods: corsConfig.allowedMethods
          }
        }
      };
    }

    const requestedHeadersRaw = req.headers['access-control-request-headers'] || '';
    const requestedHeaders = requestedHeadersRaw
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);

    const disallowedHeaders = requestedHeaders.filter(
      (header) => !corsConfig.allowedHeaders.includes(header)
    );

    if (disallowedHeaders.length > 0) {
      return {
        allowed: false,
        isPreflight: true,
        statusCode: 403,
        headers: {
          ...baseHeaders,
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': corsConfig.allowedMethods.join(', '),
          'Access-Control-Allow-Headers': corsConfig.allowedHeaders.join(', ')
        },
        error: {
          code: 'CORS_HEADER_NOT_ALLOWED',
          message: `Preflight rejected: header(s) [${disallowedHeaders.join(', ')}] not in Access-Control-Allow-Headers.`,
          diagnosis: {
            requestedHeaders,
            disallowedHeaders,
            serverAllowedHeaders: corsConfig.allowedHeaders,
            fix: `Add '${disallowedHeaders.join(', ')}' to Access-Control-Allow-Headers on the API gateway/server.`
          }
        }
      };
    }

    return {
      allowed: true,
      isPreflight: true,
      statusCode: 204,
      headers: {
        ...responseHeaders,
        'Access-Control-Allow-Methods': corsConfig.allowedMethods.join(', '),
        'Access-Control-Allow-Headers': corsConfig.allowedHeaders.join(', '),
        'Access-Control-Max-Age': String(corsConfig.maxAgeSeconds)
      }
    };
  }

  return {
    allowed: true,
    isPreflight: false,
    headers: responseHeaders
  };
}

module.exports = {
  buildCorsConfig,
  evaluateCors,
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_ALLOWED_METHODS
};
