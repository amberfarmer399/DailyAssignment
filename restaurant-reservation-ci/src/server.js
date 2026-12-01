'use strict';

const { createReservationApp } = require('./app');

const PORT = Number(process.env.PORT || 3008);
const { app } = createReservationApp();

app.listen(PORT, () => {
  process.stdout.write(`Restaurant Reservation API listening on http://localhost:${PORT}\n`);
});
