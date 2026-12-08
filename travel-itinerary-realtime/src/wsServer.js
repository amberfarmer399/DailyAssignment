'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { verifyToken } = require('./authToken');
const { computeAcceptKey, encodeTextFrame, decodeFrame } = require('./wsFraming');
const { ItineraryRealtimeHub } = require('./realtimeHub');

function extractHandshakeToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    return auth.slice('Bearer '.length).trim();
  }
  const parsed = new URL(req.url, 'http://127.0.0.1');
  return parsed.searchParams.get('token') || '';
}

function createRealtimeServer(options = {}) {
  const hub = options.hub || new ItineraryRealtimeHub(options);
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      const payload = JSON.stringify({
        success: true,
        service: 'travel-itinerary-realtime-ws',
        activeConnections: hub.connections.size
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(payload);
      return;
    }
    res.writeHead(426, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Upgrade Required: connect via WebSocket on /ws' }));
  });

  server.on('upgrade', (req, socket) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    if (parsedUrl.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    let claims;
    try {
      const token = extractHandshakeToken(req);
      claims = verifyToken(token, options);
    } catch (err) {
      const body = JSON.stringify({ code: err.code || 'UNAUTHORIZED', message: err.message });
      socket.write(
        `HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
      );
      socket.destroy();
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    if (!wsKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const acceptKey = computeAcceptKey(wsKey);
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey}`,
        '\r\n'
      ].join('\r\n')
    );

    const connId = `ws-${crypto.randomUUID()}`;
    hub.registerConnection({
      connId,
      userId: claims.sub,
      send: (payload) => {
        if (!socket.destroyed) {
          socket.write(encodeTextFrame(JSON.stringify(payload)));
        }
      }
    });

    let rxBuffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      rxBuffer = Buffer.concat([rxBuffer, chunk]);
      while (rxBuffer.length >= 2) {
        const frame = decodeFrame(rxBuffer);
        if (!frame) break;
        rxBuffer = rxBuffer.subarray(frame.bytesConsumed);
        if (frame.opcode === 0x8) {
          socket.end();
          return;
        }
        if (frame.opcode === 0x1) {
          try {
            hub.handleClientMessage(connId, JSON.parse(frame.payload));
          } catch (_parseErr) {
            socket.write(
              encodeTextFrame(
                JSON.stringify({
                  type: 'event.error',
                  code: 'INVALID_JSON',
                  message: 'WebSocket frame must contain valid JSON.'
                })
              )
            );
          }
        }
      }
    });

    socket.on('close', () => hub.disconnect(connId));
    socket.on('error', () => hub.disconnect(connId));
  });

  return { server, hub };
}

if (require.main === module) {
  const PORT = Number(process.env.PORT || 4130);
  const { server } = createRealtimeServer();
  server.listen(PORT, '127.0.0.1', () => {
    process.stdout.write(`Travel Itinerary Realtime WebSocket server listening on ws://127.0.0.1:${PORT}/ws\n`);
  });
}

module.exports = { createRealtimeServer, extractHandshakeToken };
