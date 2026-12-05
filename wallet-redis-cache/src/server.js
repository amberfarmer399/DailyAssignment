'use strict';

const { createCachedWalletApp } = require('./app');
const { RespRedisClient, InMemoryRedisClient } = require('./redisCache');

const PORT = Number(process.env.PORT || 4110);
const redis =
  process.env.USE_LIVE_REDIS === 'true'
    ? new RespRedisClient()
    : new InMemoryRedisClient();

const { app } = createCachedWalletApp({ redis });

app.listen(PORT, () => {
  process.stdout.write(
    `Digital Wallet Redis Cache API listening on http://localhost:${PORT} (liveRedis=${process.env.USE_LIVE_REDIS === 'true'})\n`
  );
});
