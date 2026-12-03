'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns').promises;
const http = require('node:http');
const { createItineraryServer } = require('../src/server');

function request({ port, method, path, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      { hostname: '127.0.0.1', port, method, path, headers: reqHeaders },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: raw ? JSON.parse(raw) : null
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

test('DNS lookup resolves local host cleanly before TCP socket connection', async () => {
  const result = await dns.lookup('localhost');
  assert.ok(result.address === '127.0.0.1' || result.address === '::1');
});

test('Reproduces CORS preflight failure (403) when X-Collaborator-Role header is missing from allowlist', async () => {
  const { server } = createItineraryServer({ allowCollaboratorHeader: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const res = await request({
      port,
      method: 'OPTIONS',
      path: '/api/trips/trip-kyoto-2026/stops',
      headers: {
        Origin: 'https://app.wanderplan.io',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization, content-type, x-collaborator-role'
      }
    });

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.error.code, 'CORS_HEADER_NOT_ALLOWED');
    assert.deepEqual(res.body.error.diagnosis.disallowedHeaders, ['x-collaborator-role']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Rejects unauthorized browser origin with 403 CORS_ORIGIN_NOT_ALLOWED and Vary: Origin', async () => {
  const { server } = createItineraryServer({ allowCollaboratorHeader: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const res = await request({
      port,
      method: 'GET',
      path: '/api/trips/trip-kyoto-2026',
      headers: {
        Origin: 'https://evil-phishing-travel.example'
      }
    });

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.error.code, 'CORS_ORIGIN_NOT_ALLOWED');
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.ok(res.headers.vary.includes('Origin'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Fixed CORS preflight (204) allows collaborative POST (201) and enforces HTTP status semantics (401/403/409)', async () => {
  const { server } = createItineraryServer({ allowCollaboratorHeader: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 1. Preflight succeeds with 204 No Content
    const preflight = await request({
      port,
      method: 'OPTIONS',
      path: '/api/trips/trip-kyoto-2026/stops',
      headers: {
        Origin: 'https://app.wanderplan.io',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization, content-type, x-collaborator-role'
      }
    });
    assert.equal(preflight.statusCode, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'https://app.wanderplan.io');
    assert.ok(preflight.headers['access-control-allow-headers'].includes('x-collaborator-role'));

    // 2. Missing Bearer token -> 401 Unauthorized
    const unauth = await request({
      port,
      method: 'POST',
      path: '/api/trips/trip-kyoto-2026/stops',
      headers: {
        Origin: 'https://app.wanderplan.io',
        'Content-Type': 'application/json',
        'X-Collaborator-Role': 'editor'
      },
      body: { day: 3, title: 'Nijo Castle' }
    });
    assert.equal(unauth.statusCode, 401);

    // 3. Valid collaborative POST -> 201 Created and increments itinerary version
    const created = await request({
      port,
      method: 'POST',
      path: '/api/trips/trip-kyoto-2026/stops',
      headers: {
        Origin: 'https://app.wanderplan.io',
        Authorization: 'Bearer demo-jwt-token-bob',
        'Content-Type': 'application/json',
        'X-Collaborator-Role': 'editor'
      },
      body: {
        day: 3,
        time: '17:30',
        title: 'Kiyomizu-dera Sunset Walk',
        expectedVersion: 2
      }
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.headers['x-itinerary-version'], '3');
    assert.equal(created.body.data.stop.title, 'Kiyomizu-dera Sunset Walk');

    // 4. Stale concurrent edit with expectedVersion: 2 -> 409 Conflict
    const conflict = await request({
      port,
      method: 'POST',
      path: '/api/trips/trip-kyoto-2026/stops',
      headers: {
        Origin: 'https://app.wanderplan.io',
        Authorization: 'Bearer demo-jwt-token-alice',
        'Content-Type': 'application/json',
        'X-Collaborator-Role': 'owner'
      },
      body: {
        day: 3,
        title: 'Nishiki Market Tasting',
        expectedVersion: 2
      }
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.body.error.code, 'ITINERARY_VERSION_CONFLICT');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
