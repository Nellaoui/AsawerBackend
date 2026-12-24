const mongoose = require('mongoose');
const Notification = require('../models/Notification');

// The app shows the last 50 notifications, yet every one was kept for ever and
// they filled most of the database. Older ones are now removed for good.
const NOTIFICATION_KEEP_DAYS = 30;
const BATCH = 2000;
const PAUSE_MS = 500;

// An _id starts with its creation time, so the built-in _id index finds the
// old records and no extra index takes up space.
const oldestIdToKeep = (now = new Date()) =>
  mongoose.Types.ObjectId.createFromTime(Math.floor(now.getTime() / 1000) - NOTIFICATION_KEEP_DAYS * 24 * 60 * 60);

// Small batches with a pause, so the shop's own requests always get their turn.
const removeOldNotifications = async ({ now = new Date(), pauseMs = PAUSE_MS } = {}) => {
  const limit = oldestIdToKeep(now);
  let removed = 0;
  for (;;) {
    const batch = await Notification.find({ _id: { $lt: limit } }).sort({ _id: 1 }).limit(BATCH).select('_id').lean();
    if (!batch.length) break;
    const result = await Notification.deleteMany({ _id: { $gte: batch[0]._id, $lte: batch[batch.length - 1]._id } });
    removed += result.deletedCount;
    if (batch.length < BATCH) break;
    await new Promise(resolve => setTimeout(resolve, pauseMs));
  }
  if (removed) console.log(`🗑️ Removed ${removed} notification(s) older than ${NOTIFICATION_KEEP_DAYS} days`);
  return removed;
};

let interval = null;
const startNotificationCleanup = () => {
  if (interval) return;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await removeOldNotifications();
    } catch (error) {
      console.error('❌ Notification clean-up failed:', error);
    } finally {
      running = false;
    }
  };
  setTimeout(run, 5 * 60 * 1000).unref?.();
  interval = setInterval(run, 6 * 60 * 60 * 1000);
  interval.unref?.();
};

module.exports = { NOTIFICATION_KEEP_DAYS, oldestIdToKeep, removeOldNotifications, startNotificationCleanup };
