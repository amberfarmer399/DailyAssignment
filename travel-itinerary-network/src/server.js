'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { buildCorsConfig, evaluateCors } = require('./corsPolicy');

function createSeedTrips() {
  return new Map([
    [
      'trip-kyoto-2026',
      {
        tripId: 'trip-kyoto-2026',
        title: 'Kyoto Autumn Cultural Expedition',
        owner: 'alice@wanderplan.io',
        version: 2,
        collaborators: [
          { email: 'bob@wanderplan.io', role: 'editor' },
          { email: 'charlie@wanderplan.io', role: 'viewer' }
        ],
        stops: [
          {
            stopId: 'stop-1',
            day: 1,
            time: '08:30',
            title: 'Fushimi Inari Taisha Shrine',
            addedBy: 'alice@wanderplan.io'
          },
          {
            stopId: 'stop-2',
            day: 2,
            time: '13:30',
            title: 'Arashiyama Bamboo Grove',
            addedBy: 'bob@wanderplan.io'
          }
        ]
      }
    ]
  ]);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw) {
        return resolve({});
      }
      try {
        return resolve(JSON.parse(raw));
      } catch (_err) {
        const err = new Error('Request body must be valid JSON.');
        err.code = 'INVALID_JSON';
        err.status = 400;
        return reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, headers, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function createItineraryServer(options = {}) {
  const corsConfig = buildCorsConfig(options);
  const trips = createSeedTrips();

  const server = http.createServer(async (req, res) => {
    const requestId = req.headers['x-request-id'] || crypto.randomUUID();
    const corsResult = evaluateCors(req, corsConfig);
    const baseHeaders = {
      ...corsResult.headers,
      'X-Request-Id': requestId
    };

    if (!corsResult.allowed) {
      return sendJson(res, corsResult.statusCode, baseHeaders, {
        success: false,
        requestId,
        error: corsResult.error
      });
    }

    if (corsResult.isPreflight) {
      res.writeHead(204, baseHeaders);
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    try {
      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, baseHeaders, {
          success: true,
          requestId,
          service: 'wanderplan-itinerary-api',
          corsAllowedHeaders: corsConfig.allowedHeaders,
          corsAllowedOrigins: corsConfig.allowedOrigins
        });
      }

      const tripMatch = pathname.match(/^\/api\/trips\/([a-zA-Z0-9-]+)$/);
      if (req.method === 'GET' && tripMatch) {
        const trip = trips.get(tripMatch[1]);
        if (!trip) {
          return sendJson(res, 404, baseHeaders, {
            success: false,
            requestId,
            error: { code: 'TRIP_NOT_FOUND', message: `Trip '${tripMatch[1]}' was not found.` }
          });
        }
        return sendJson(
          res,
          200,
          { ...baseHeaders, 'X-Itinerary-Version': String(trip.version) },
          { success: true, requestId, data: trip }
        );
      }

      const stopsMatch = pathname.match(/^\/api\/trips\/([a-zA-Z0-9-]+)\/stops$/);
      if (req.method === 'POST' && stopsMatch) {
        const trip = trips.get(stopsMatch[1]);
        if (!trip) {
          return sendJson(res, 404, baseHeaders, {
            success: false,
            requestId,
            error: { code: 'TRIP_NOT_FOUND', message: `Trip '${stopsMatch[1]}' was not found.` }
          });
        }

        const authHeader = req.headers.authorization || '';
        if (!authHeader.startsWith('Bearer ')) {
          return sendJson(res, 401, baseHeaders, {
            success: false,
            requestId,
            error: {
              code: 'UNAUTHORIZED',
              message: 'Missing Bearer token in Authorization header.'
            }
          });
        }

        const collaboratorRole = String(req.headers['x-collaborator-role'] || '').toLowerCase();
        if (!['owner', 'editor'].includes(collaboratorRole)) {
          return sendJson(res, 403, baseHeaders, {
            success: false,
            requestId,
            error: {
              code: 'FORBIDDEN_COLLABORATOR_ROLE',
              message: "Header 'X-Collaborator-Role' must be 'owner' or 'editor' to add itinerary stops."
            }
          });
        }

        const body = await readJsonBody(req);
        if (!Number.isInteger(body.day) || body.day < 1 || !body.title || typeof body.title !== 'string') {
          return sendJson(res, 400, baseHeaders, {
            success: false,
            requestId,
            error: {
              code: 'INVALID_STOP_PAYLOAD',
              message: "Body requires integer 'day' (>= 1) and non-empty string 'title'."
            }
          });
        }

        if (body.expectedVersion !== undefined && body.expectedVersion !== trip.version) {
          return sendJson(res, 409, baseHeaders, {
            success: false,
            requestId,
            error: {
              code: 'ITINERARY_VERSION_CONFLICT',
              message: `Trip version mismatch (expected ${body.expectedVersion}, current ${trip.version}). Refresh before saving.`
            }
          });
        }

        const newStop = {
          stopId: `stop-${trip.stops.length + 1}`,
          day: body.day,
          time: body.time || '10:00',
          title: body.title.trim(),
          addedBy: body.addedBy || 'bob@wanderplan.io'
        };
        trip.stops.push(newStop);
        trip.version += 1;

        return sendJson(
          res,
          201,
          { ...baseHeaders, 'X-Itinerary-Version': String(trip.version) },
          {
            success: true,
            requestId,
            message: 'Collaborative itinerary stop saved.',
            data: {
              tripId: trip.tripId,
              version: trip.version,
              stop: newStop
            }
          }
        );
      }

      return sendJson(res, 404, baseHeaders, {
        success: false,
        requestId,
        error: { code: 'ROUTE_NOT_FOUND', message: `No route matches ${req.method} ${pathname}.` }
      });
    } catch (err) {
      return sendJson(res, err.status || 500, baseHeaders, {
        success: false,
        requestId,
        error: { code: err.code || 'INTERNAL_SERVER_ERROR', message: err.message }
      });
    }
  });

  return { server, corsConfig, trips };
}

if (require.main === module) {
  const PORT = Number(process.env.PORT || 4095);
  const HOST = process.env.HOST || '127.0.0.1';
  const { server, corsConfig } = createItineraryServer();

  server.listen(PORT, HOST, () => {
    process.stdout.write(
      JSON.stringify({
        event: 'ITINERARY_API_LISTENING',
        host: HOST,
        port: PORT,
        allowedOrigins: corsConfig.allowedOrigins,
        allowedHeaders: corsConfig.allowedHeaders
      }) + '\n'
    );
  });
}

module.exports = { createItineraryServer };
