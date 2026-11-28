const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  hashPassword,
  verifyPassword,
  signJwt,
  verifyJwt
} = require('../src/auth');
const { createApp } = require('../src/app');

/**
 * Dispatches an HTTP request directly through the Express application pipeline
 * in-memory (no network socket required), returning { status, body }.
 */
function invokeExpress(app, { method, url, headers = {}, body = undefined }) {
  return new Promise((resolve, reject) => {
    const normalizedHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }

    const req = new EventEmitter();
    req.method = method.toUpperCase();
    req.url = url;
    req.originalUrl = url;
    req.headers = normalizedHeaders;
    req.body = body;
    req.connection = {};
    req.socket = {};
    req.get = (name) => normalizedHeaders[name.toLowerCase()];
    req.header = req.get;

    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.locals = {};
    res.setHeader = (name, val) => {
      res.headers[name.toLowerCase()] = val;
    };
    res.getHeader = (name) => res.headers[name.toLowerCase()];
    res.removeHeader = (name) => {
      delete res.headers[name.toLowerCase()];
    };
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (payload) => {
      res.setHeader('content-type', 'application/json');
      resolve({ status: res.statusCode, body: payload });
      return res;
    };
    res.send = (payload) => {
      const parsed =
        typeof payload === 'string' && payload.startsWith('{')
          ? JSON.parse(payload)
          : payload;
      resolve({ status: res.statusCode, body: parsed });
      return res;
    };
    res.end = (payload) => {
      resolve({ status: res.statusCode, body: payload });
      return res;
    };

    try {
      app.handle(req, res, (err) => {
        if (err) return reject(err);
        resolve({ status: res.statusCode || 404, body: null });
      });
    } catch (err) {
      reject(err);
    }
  });
}

async function runTests() {
  console.log('=== DAY 5 Verification Suite: Travel Itinerary Planner Auth & RBAC ===\n');
  let passed = 0;

  function recordPass(label) {
    passed += 1;
    console.log(`✔ [PASS ${passed}] ${label}`);
  }

  // 1. Password Hashing & Constant-Time Verification
  const hashA = hashPassword('KyotoAutumn#2026');
  const hashB = hashPassword('KyotoAutumn#2026');
  assert.notEqual(hashA, hashB, 'Salted hashes for identical passwords must differ');
  assert.equal(verifyPassword('KyotoAutumn#2026', hashA), true);
  assert.equal(verifyPassword('WrongPassword#2026', hashA), false);
  recordPass('Password hashing uses unique cryptographic salt (scrypt) and verifies accurately');

  // 2. JWT Token Expiry Enforcement
  const now = Math.floor(Date.now() / 1000);
  const { token: expiredToken } = signJwt(
    { sub: 'usr-alice', role: 'traveler' },
    { nowSeconds: now - 1800, expiresInSeconds: 900 } // Issued 30m ago, TTL 15m -> expired 15m ago
  );
  assert.throws(
    () => verifyJwt(expiredToken, { nowSeconds: now }),
    (err) => err.code === 'TOKEN_EXPIRED' && err.status === 401
  );
  recordPass('JWT verification rejects expired tokens with 401 TOKEN_EXPIRED');

  const { app } = createApp();

  // 3. Login Flow (Valid & Invalid Credentials)
  const badLogin = await invokeExpress(app, {
    method: 'POST',
    url: '/auth/login',
    body: { email: 'alice@wanderplan.io', password: 'WrongPassword123!' }
  });
  assert.equal(badLogin.status, 401);
  assert.equal(badLogin.body.error.code, 'INVALID_CREDENTIALS');

  const aliceLogin = await invokeExpress(app, {
    method: 'POST',
    url: '/auth/login',
    body: { email: 'alice@wanderplan.io', password: 'AliceTravel#2026' }
  });
  assert.equal(aliceLogin.status, 200);
  assert.ok(aliceLogin.body.data.accessToken);
  assert.equal(aliceLogin.body.data.expiresInSeconds, 900);
  const aliceToken = aliceLogin.body.data.accessToken;
  recordPass('POST /auth/login verifies password hash and returns signed JWT with 15m expiry');

  // Login for Bob (Editor on Kyoto trip), Charlie (Viewer on Kyoto trip), Dave (Unrelated user), Admin
  const bobToken = (
    await invokeExpress(app, {
      method: 'POST',
      url: '/auth/login',
      body: { email: 'bob@wanderplan.io', password: 'BobExplorer#2026' }
    })
  ).body.data.accessToken;

  const charlieToken = (
    await invokeExpress(app, {
      method: 'POST',
      url: '/auth/login',
      body: { email: 'charlie@wanderplan.io', password: 'CharlieNomad#2026' }
    })
  ).body.data.accessToken;

  const daveToken = (
    await invokeExpress(app, {
      method: 'POST',
      url: '/auth/login',
      body: { email: 'dave@wanderplan.io', password: 'DaveBackpacker#2026' }
    })
  ).body.data.accessToken;

  const adminToken = (
    await invokeExpress(app, {
      method: 'POST',
      url: '/auth/login',
      body: { email: 'admin@wanderplan.io', password: 'AdminSecure#2026' }
    })
  ).body.data.accessToken;

  // 4. Protected Route Rejection without / with expired / with tampered token
  const unauthRes = await invokeExpress(app, {
    method: 'GET',
    url: '/trips/trip-kyoto-2026'
  });
  assert.equal(unauthRes.status, 401);
  assert.equal(unauthRes.body.error.code, 'AUTH_HEADER_MISSING');

  const expiredRes = await invokeExpress(app, {
    method: 'GET',
    url: '/trips/trip-kyoto-2026',
    headers: { Authorization: `Bearer ${expiredToken}` }
  });
  assert.equal(expiredRes.status, 401);
  assert.equal(expiredRes.body.error.code, 'TOKEN_EXPIRED');

  const tamperedToken = aliceToken.slice(0, -4) + 'XXXX';
  const tamperedRes = await invokeExpress(app, {
    method: 'GET',
    url: '/trips/trip-kyoto-2026',
    headers: { Authorization: `Bearer ${tamperedToken}` }
  });
  assert.equal(tamperedRes.status, 401);
  assert.equal(tamperedRes.body.error.code, 'TOKEN_INVALID_SIGNATURE');
  recordPass('Protected route blocks missing, expired, and signature-tampered JWTs with 401');

  // 5. Role & Ownership Check: Unrelated User (Dave) blocked from Alice's Kyoto Trip (IDOR protection)
  const daveViewRes = await invokeExpress(app, {
    method: 'GET',
    url: '/trips/trip-kyoto-2026',
    headers: { Authorization: `Bearer ${daveToken}` }
  });
  assert.equal(daveViewRes.status, 403);
  assert.equal(daveViewRes.body.error.code, 'FORBIDDEN_TRIP_ACCESS');
  recordPass('Ownership check prevents unrelated traveler (Dave) from viewing private saved trip (403)');

  // 6. Collaborator Role Check: Viewer (Charlie) can view trip but CANNOT add itinerary items
  const charlieViewRes = await invokeExpress(app, {
    method: 'GET',
    url: '/trips/trip-kyoto-2026',
    headers: { Authorization: `Bearer ${charlieToken}` }
  });
  assert.equal(charlieViewRes.status, 200);
  assert.equal(charlieViewRes.body.data.accessPermission, 'viewer');

  const charlieEditRes = await invokeExpress(app, {
    method: 'POST',
    url: '/trips/trip-kyoto-2026/itinerary',
    headers: { Authorization: `Bearer ${charlieToken}` },
    body: { day: 3, time: '10:00', title: 'Kinkaku-ji Golden Pavilion' }
  });
  assert.equal(charlieEditRes.status, 403);
  assert.equal(charlieEditRes.body.error.code, 'FORBIDDEN_EDIT_ACCESS_REQUIRED');
  recordPass('Collaborator with viewer permission can read itinerary (200) but is blocked from editing (403)');

  // 7. Collaborator Role Check: Editor (Bob) CAN add itinerary items, but CANNOT invite collaborators
  const bobEditRes = await invokeExpress(app, {
    method: 'POST',
    url: '/trips/trip-kyoto-2026/itinerary',
    headers: { Authorization: `Bearer ${bobToken}` },
    body: {
      day: 3,
      time: '18:00',
      title: 'Gion District Evening Walk',
      notes: 'Meet near Yasaka Shrine.'
    }
  });
  assert.equal(bobEditRes.status, 201);
  assert.equal(bobEditRes.body.data.addedByRole, 'editor');

  const bobShareRes = await invokeExpress(app, {
    method: 'POST',
    url: '/trips/trip-kyoto-2026/collaborators',
    headers: { Authorization: `Bearer ${bobToken}` },
    body: { userId: 'usr-dave', permission: 'viewer' }
  });
  assert.equal(bobShareRes.status, 403);
  assert.equal(bobShareRes.body.error.code, 'FORBIDDEN_OWNER_REQUIRED');
  recordPass('Collaborator with editor permission can add itinerary stops (201) but cannot manage collaborators (403)');

  // 8. Strict Ownership Check: Trip Owner (Alice) can invite Dave as a viewer, and Dave can then view
  const aliceShareRes = await invokeExpress(app, {
    method: 'POST',
    url: '/trips/trip-kyoto-2026/collaborators',
    headers: { Authorization: `Bearer ${aliceToken}` },
    body: { userId: 'usr-dave', permission: 'viewer' }
  });
  assert.equal(aliceShareRes.status, 200);

  const daveViewAfterInvite = await invokeExpress(app, {
    method: 'GET',
    url: '/trips/trip-kyoto-2026',
    headers: { Authorization: `Bearer ${daveToken}` }
  });
  assert.equal(daveViewAfterInvite.status, 200);
  assert.equal(daveViewAfterInvite.body.data.accessPermission, 'viewer');
  recordPass('Trip owner (Alice) can grant collaborator permission (200), enabling shared trip access');

  // 9. Platform Admin Role Check: Admin can inspect any trip for Trust & Safety
  const adminViewRes = await invokeExpress(app, {
    method: 'GET',
    url: '/trips/trip-amalfi-2026',
    headers: { Authorization: `Bearer ${adminToken}` }
  });
  assert.equal(adminViewRes.status, 200);
  assert.equal(adminViewRes.body.data.accessPermission, 'admin');
  recordPass('Admin role overrides trip ownership for platform moderation and support (200)');

  console.log(`\nAll ${passed}/9 verification checks passed successfully!`);
}

runTests().catch((err) => {
  console.error('Verification suite failed:', err);
  process.exit(1);
});
