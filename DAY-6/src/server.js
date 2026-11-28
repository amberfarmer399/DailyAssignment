const { createApp } = require('./app');

const PORT = process.env.PORT || 3005;
const { app } = createApp();

app.listen(PORT, () => {
  console.log(`Travel Itinerary Planner Auth Server running on http://localhost:${PORT}`);
});
