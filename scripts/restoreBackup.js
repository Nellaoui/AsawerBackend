require('dotenv').config();
const path = require('path');
const mongoose = require('mongoose');
const { createDatabaseBackup } = require('../utils/backupService');
const { restoreBackupFile } = require('../utils/restoreService');

async function main() {
  const backupPath = process.argv[2] ? path.resolve(process.argv[2]) : '';
  const confirmed = process.argv.includes('--confirm-restore');
  if (!backupPath || !confirmed) {
    throw new Error('Usage: node scripts/restoreBackup.js <backup.json.gz> --confirm-restore');
  }
  // No automatic indexes here: they would compete with the restore for the same collections.
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
  const { db } = mongoose.connection;
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map(item => item.name);
  let hasData = false;
  for (const name of names) hasData = hasData || Boolean(await db.collection(name).findOne({}, { projection: { _id: 1 } }));
  // A new, empty database has nothing to save first.
  if (hasData) {
    const safetyBackup = await createDatabaseBackup({ reason: 'before_restore', protectedFile: backupPath });
    console.log(`Safety backup created: ${safetyBackup.fileName}`);
  }
  const counts = await restoreBackupFile(db, backupPath);
  for (const [name, count] of Object.entries(counts)) console.log(`${name}: ${count}`);
  console.log(`Restore completed from ${path.basename(backupPath)}`);
  await mongoose.disconnect();
}

main().catch(async error => {
  console.error(error);
  await mongoose.disconnect().catch(() => {});
  process.exitCode = 1;
});
