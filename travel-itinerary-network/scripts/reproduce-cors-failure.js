'use strict';

const dns = require('node:dns').promises;
const http = require('node:http');
const { performance } = require('node:perf_hooks');
const { createItineraryServer } = require('../src/server');

function sendHttpRequest({ port, method, path, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now();
    const payload = body ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers: reqHeaders
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          const durationMs = Number((performance.now() - startedAt).toFixed(2));
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: raw ? JSON.parse(raw) : null,
            durationMs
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

async function runReproduction() {
  console.log('=== Travel Itinerary Planner: Request Path & CORS Failure Reproduction ===\n');

  // Step 1: DNS Resolution Check (local loopback lookup demonstrating stub resolver step)
  const dnsStart = performance.now();
  const resolved = await dns.lookup('localhost');
  const dnsMs = Number((performance.now() - dnsStart).toFixed(2));
  console.log(`[1] DNS Lookup: localhost -> ${resolved.address} (IPv${resolved.family}) in ${dnsMs}ms\n`);

  // Step 2: Reproduce CORS Preflight Failure (misconfigured server missing 'x-collaborator-role')
  const broken = createItineraryServer({ allowCollaboratorHeader: false });
  await new Promise((resolve) => broken.server.listen(0, '127.0.0.1', resolve));
  const brokenPort = broken.server.address().port;

  console.log(`[2] Reproducing CORS Preflight Failure against misconfigured API (port ${brokenPort}):`);
  const failedPreflight = await sendHttpRequest({
    port: brokenPort,
    method: 'OPTIONS',
    path: '/api/trips/trip-kyoto-2026/stops',
    headers: {
      Origin: 'https://app.wanderplan.io',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization, content-type, x-collaborator-role'
    }
  });
  console.log(`    HTTP Status: ${failedPreflight.statusCode} (${failedPreflight.durationMs}ms)`);
  console.log(`    Server Access-Control-Allow-Headers: ${failedPreflight.headers['access-control-allow-headers']}`);
  console.log(`    Error Code: ${failedPreflight.body.error.code}`);
  console.log(`    Diagnosis: ${failedPreflight.body.error.message}`);
  console.log(`    Recommended Fix: ${failedPreflight.body.error.diagnosis.fix}\n`);

  await new Promise((resolve) => broken.server.close(resolve));

  // Step 3: Verify Fix (server adds 'x-collaborator-role' to Access-Control-Allow-Headers)
  const fixed = createItineraryServer({ allowCollaboratorHeader: true });
  await new Promise((resolve) => fixed.server.listen(0, '127.0.0.1', resolve));
  const fixedPort = fixed.server.address().port;

  console.log(`[3] Verifying Fixed CORS Policy on API (port ${fixedPort}):`);
  const passedPreflight = await sendHttpRequest({
    port: fixedPort,
    method: 'OPTIONS',
    path: '/api/trips/trip-kyoto-2026/stops',
    headers: {
      Origin: 'https://app.wanderplan.io',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization, content-type, x-collaborator-role'
    }
  });
  console.log(`    Preflight OPTIONS Status: ${passedPreflight.statusCode} No Content (${passedPreflight.durationMs}ms)`);
  console.log(`    Access-Control-Allow-Origin: ${passedPreflight.headers['access-control-allow-origin']}`);
  console.log(`    Access-Control-Allow-Headers: ${passedPreflight.headers['access-control-allow-headers']}`);
  console.log(`    Vary: ${passedPreflight.headers.vary}`);

  // Step 4: Execute actual collaborative POST request now that browser preflight succeeded
  const saveStop = await sendHttpRequest({
    port: fixedPort,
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
      addedBy: 'bob@wanderplan.io',
      expectedVersion: 2
    }
  });
  console.log(`\n[4] Actual POST /api/trips/trip-kyoto-2026/stops after preflight success:`);
  console.log(`    HTTP Status: ${saveStop.statusCode} Created (${saveStop.durationMs}ms)`);
  console.log(`    X-Itinerary-Version: ${saveStop.headers['x-itinerary-version']}`);
  console.log(`    Saved Stop: ${JSON.stringify(saveStop.body.data.stop)}`);

  await new Promise((resolve) => fixed.server.close(resolve));
}

runReproduction().catch((err) => {
  console.error('Reproduction script failed:', err);
  process.exit(1);
});
