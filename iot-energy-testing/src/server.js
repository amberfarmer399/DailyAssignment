'use strict';

const { createEnergyApp } = require('./app');

const PORT = Number(process.env.PORT || 4100);
const { app } = createEnergyApp();

app.listen(PORT, () => {
  process.stdout.write(`IoT Energy Dashboard API running on http://localhost:${PORT}\n`);
});
