const express = require('express');
const {
  hashPassword,
  verifyPassword,
  signJwt,
  authenticateJWT,
  authorizeTripAccess
} = require('./auth');

function createSeedStore() {
  const users = [
    {
      id: 'usr-alice',
      name: 'Alice Vance',
      email: 'alice@wanderplan.io',
      passwordHash: hashPassword('AliceTravel#2026'),
      role: 'traveler'
    },
    {
      id: 'usr-bob',
      name: 'Bob Rivera',
      email: 'bob@wanderplan.io',
      passwordHash: hashPassword('BobExplorer#2026'),
      role: 'traveler'
    },
    {
      id: 'usr-charlie',
      name: 'Charlie Patel',
      email: 'charlie@wanderplan.io',
      passwordHash: hashPassword('CharlieNomad#2026'),
      role: 'traveler'
    },
    {
      id: 'usr-dave',
      name: 'Dave Kim',
      email: 'dave@wanderplan.io',
      passwordHash: hashPassword('DaveBackpacker#2026'),
      role: 'traveler'
    },
    {
      id: 'usr-admin',
      name: 'Platform Trust & Safety Admin',
      email: 'admin@wanderplan.io',
      passwordHash: hashPassword('AdminSecure#2026'),
      role: 'admin'
    }
  ];

  const trips = [
    {
      id: 'trip-kyoto-2026',
      title: 'Kyoto Autumn Cultural Expedition',
      destination: 'Kyoto, Japan',
      startDate: '2026-11-15',
      endDate: '2026-11-22',
      ownerId: 'usr-alice',
      collaborators: [
        { userId: 'usr-bob', permission: 'editor', addedAt: '2026-10-01T09:00:00.000Z' },
        { userId: 'usr-charlie', permission: 'viewer', addedAt: '2026-10-02T11:30:00.000Z' }
      ],
      itinerary: [
        {
          itemId: 'itin-1',
          day: 1,
          time: '08:30',
          title: 'Fushimi Inari Taisha Shrine Hike',
          notes: 'Start early to beat crowd at Senbon Torii gates.',
          addedBy: 'usr-alice'
        },
        {
          itemId: 'itin-2',
          day: 2,
          time: '14:00',
          title: 'Arashiyama Bamboo Grove & Tenryu-ji',
          notes: 'Reserved kaiseki lunch nearby.',
          addedBy: 'usr-bob'
        }
      ]
    },
    {
      id: 'trip-amalfi-2026',
      title: 'Amalfi Coast Coastal Drive',
      destination: 'Positano & Ravello, Italy',
      startDate: '2026-12-05',
      endDate: '2026-12-10',
      ownerId: 'usr-bob',
      collaborators: [],
      itinerary: [
        {
          itemId: 'itin-3',
          day: 1,
          time: '10:00',
          title: 'Villa Cimbrone Terrace of Infinity',
          notes: 'Confirm ferry schedule from Salerno.',
          addedBy: 'usr-bob'
        }
      ]
    }
  ];

  return { users, trips };
}

function createApp(customStore) {
  const app = express();
  app.use(express.json());

  const store = customStore || createSeedStore();
  const findTripById = (tripId) => store.trips.find((t) => t.id === tripId);

  // ---------------------------------------------------------------------------
  // 1. PUBLIC AUTHENTICATION ROUTES (/auth/register, /auth/login)
  // ---------------------------------------------------------------------------

  app.post('/auth/register', (req, res) => {
    const { name, email, password } = req.body || {};

    if (!name || !email || typeof email !== 'string' || !email.includes('@')) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_REGISTRATION_INPUT',
          message: 'Valid name and email are required.'
        }
      });
    }

    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'WEAK_PASSWORD',
          message: 'Password must be at least 8 characters long.'
        }
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const existing = store.users.find((u) => u.email.toLowerCase() === normalizedEmail);
    if (existing) {
      return res.status(409).json({
        success: false,
        error: {
          code: 'EMAIL_ALREADY_REGISTERED',
          message: `An account with email '${normalizedEmail}' already exists.`
        }
      });
    }

    const newUser = {
      id: `usr-${Date.now()}`,
      name: name.trim(),
      email: normalizedEmail,
      passwordHash: hashPassword(password),
      role: 'traveler'
    };
    store.users.push(newUser);

    return res.status(201).json({
      success: true,
      message: 'Traveler registered successfully.',
      data: {
        id: newUser.id,
        name: newUser.name,
        email: newUser.email,
        role: newUser.role
      }
    });
  });

  app.post('/auth/login', (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'CREDENTIALS_REQUIRED',
          message: 'Both email and password are required.'
        }
      });
    }

    const user = store.users.find(
      (u) => u.email.toLowerCase() === String(email).trim().toLowerCase()
    );

    if (!user || !verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({
        success: false,
        error: {
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email or password.'
        }
      });
    }

    const { token, expiresInSeconds, expiresAt } = signJwt({
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role
    });

    return res.status(200).json({
      success: true,
      message: 'Login successful.',
      data: {
        tokenType: 'Bearer',
        accessToken: token,
        expiresInSeconds,
        expiresAt,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role
        }
      }
    });
  });

  // ---------------------------------------------------------------------------
  // 2. PROTECTED SAVED TRIPS & ITINERARY COLLABORATION ROUTES
  // ---------------------------------------------------------------------------

  // GET /trips - Lists all trips owned by or shared with the authenticated traveler
  app.get('/trips', authenticateJWT, (req, res) => {
    const { id: userId, role } = req.user;
    const accessibleTrips =
      role === 'admin'
        ? store.trips
        : store.trips.filter(
            (trip) =>
              trip.ownerId === userId ||
              trip.collaborators.some((c) => c.userId === userId)
          );

    return res.status(200).json({
      success: true,
      data: {
        authenticatedUser: req.user,
        count: accessibleTrips.length,
        trips: accessibleTrips
      }
    });
  });

  // GET /trips/:tripId - View a specific saved trip (Owner, Editor/Viewer Collaborator, or Admin)
  app.get(
    '/trips/:tripId',
    authenticateJWT,
    authorizeTripAccess('view', findTripById),
    (req, res) => {
      return res.status(200).json({
        success: true,
        data: {
          accessPermission: req.accessContext.effectivePermission,
          trip: req.trip
        }
      });
    }
  );

  // POST /trips/:tripId/itinerary - Add an itinerary stop (Owner, Editor Collaborator, or Admin)
  app.post(
    '/trips/:tripId/itinerary',
    authenticateJWT,
    authorizeTripAccess('edit', findTripById),
    (req, res) => {
      const { day, time, title, notes } = req.body || {};
      if (!Number.isInteger(day) || day < 1 || !title || typeof title !== 'string') {
        return res.status(400).json({
          success: false,
          error: {
            code: 'INVALID_ITINERARY_ITEM',
            message: 'Itinerary item requires a positive integer day and a non-empty title.'
          }
        });
      }

      const newItem = {
        itemId: `itin-${req.trip.itinerary.length + 1}`,
        day,
        time: time || '09:00',
        title: title.trim(),
        notes: notes ? String(notes).trim() : '',
        addedBy: req.user.id
      };

      req.trip.itinerary.push(newItem);

      return res.status(201).json({
        success: true,
        message: 'Itinerary activity added to saved trip.',
        data: {
          addedByRole: req.accessContext.effectivePermission,
          item: newItem
        }
      });
    }
  );

  // POST /trips/:tripId/collaborators - Share trip with a collaborator (Strictly Trip Owner or Admin)
  app.post(
    '/trips/:tripId/collaborators',
    authenticateJWT,
    authorizeTripAccess('owner', findTripById),
    (req, res) => {
      const { userId, permission } = req.body || {};
      if (!userId || !['viewer', 'editor'].includes(permission)) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'INVALID_COLLABORATOR_PAYLOAD',
            message: "Collaborator requires a valid 'userId' and permission of 'viewer' or 'editor'."
          }
        });
      }

      const targetUser = store.users.find((u) => u.id === userId);
      if (!targetUser) {
        return res.status(404).json({
          success: false,
          error: {
            code: 'USER_NOT_FOUND',
            message: `Traveler '${userId}' does not exist.`
          }
        });
      }

      const existing = req.trip.collaborators.find((c) => c.userId === userId);
      if (existing) {
        existing.permission = permission;
      } else {
        req.trip.collaborators.push({
          userId,
          permission,
          addedAt: new Date().toISOString()
        });
      }

      return res.status(200).json({
        success: true,
        message: `Collaborator '${userId}' granted '${permission}' access to trip '${req.trip.id}'.`,
        data: {
          tripId: req.trip.id,
          collaborators: req.trip.collaborators
        }
      });
    }
  );

  // DELETE /trips/:tripId - Delete a saved trip (Strictly Trip Owner or Admin)
  app.delete(
    '/trips/:tripId',
    authenticateJWT,
    authorizeTripAccess('owner', findTripById),
    (req, res) => {
      const index = store.trips.findIndex((t) => t.id === req.trip.id);
      const [deleted] = store.trips.splice(index, 1);

      return res.status(200).json({
        success: true,
        message: `Saved trip '${deleted.id}' deleted permanently.`,
        data: {
          deletedTripId: deleted.id,
          deletedBy: req.user.id
        }
      });
    }
  );

  return { app, store };
}

module.exports = { createApp, createSeedStore };
