const mongoose = require('mongoose');

// Fixed-window counters shared by every API instance. The window is part of the
// key, so a decision never depends on when MongoDB's TTL monitor removes a
// document: `expiresAt` only cleans up finished windows.
const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  count: { type: Number, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
}, { versionKey: false });

module.exports = mongoose.model('RateLimitCounter', schema);
