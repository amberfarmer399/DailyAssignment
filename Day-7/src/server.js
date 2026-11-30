const { createWalletApp } = require('./app');

const PORT = Number(process.env.PORT || 3007);
const { app, store } = createWalletApp();

app.listen(PORT, () => {
  const health = store.getHealthStatus();
  console.log(
    JSON.stringify({
      event: 'WALLET_SIMULATOR_STARTED',
      port: PORT,
      dbHost: health.dependencies.ledgerDatabase.host,
      dbName: health.dependencies.ledgerDatabase.database,
      storagePath: health.dependencies.persistentVolume.storagePath,
      walletCount: health.metrics.walletCount,
      ledgerEntryCount: health.metrics.ledgerEntryCount
    })
  );
});
