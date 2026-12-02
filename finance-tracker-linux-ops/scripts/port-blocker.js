'use strict';

/**
 * Simulates a stale/rogue background process (e.g., an orphaned finance sync worker)
 * occupying port 4090 so we can reproduce and troubleshoot EADDRINUSE.
 */
const net = require('node:net');

const PORT = Number(process.env.PORT || 4090);
const HOST = process.env.HOST || '127.0.0.1';

const rogueServer = net.createServer((socket) => {
  socket.end('Rogue legacy expense sync process occupying port.\n');
});

rogueServer.listen(PORT, HOST, () => {
  process.stdout.write(
    JSON.stringify({
      event: 'ROGUE_PORT_BLOCKER_ACTIVE',
      pid: process.pid,
      host: HOST,
      port: PORT
    }) + '\n'
  );
});

process.on('SIGTERM', () => {
  rogueServer.close(() => process.exit(0));
});
