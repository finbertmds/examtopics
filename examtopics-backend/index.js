require('dotenv').config();
const mongoose = require('mongoose');

const connectDB = require('./config/database');
const createApp = require('./app');

const app = createApp();
const PORT = process.env.PORT || 3001;

if (require.main === module) {
  // The long-running server keeps its previous behaviour: it exits when MongoDB
  // is unreachable at startup so the platform restarts it.
  connectDB().catch(() => process.exit(1));
  process.on('SIGINT', async () => {
    await mongoose.connection.close();
    console.log('MongoDB connection closed through app termination');
    process.exit(0);
  });
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`Health check: http://localhost:${PORT}/health`);
    console.log(`Report endpoint: POST http://localhost:${PORT}/report`);
  });
}

module.exports = app;
