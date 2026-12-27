const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Readable, Transform, Writable } = require('stream');
const { pipeline } = require('stream/promises');
const mongoose = require('mongoose');
const { EJSON } = require('bson');
const BackupRun = require('../models/BackupRun');
const AuditLog = require('../models/AuditLog');
const { backupsToKeep } = require('./backupRetention');
const { offsiteConfigured, uploadBackup } = require('./offsiteBackup');

const BACKUP_FORMAT = 'asawer-mongodb-backup-v1';
const backupDirectory = () => path.resolve(process.env.BACKUP_DIR || path.join(__dirname, '..', 'backups'));
const safeTimestamp = date => date.toISOString().replaceAll(':', '-').replaceAll('.', '-');

// Yields the backup JSON piece by piece: the header, then each collection's
// documents read through a cursor instead of loading the whole collection.
async function* snapshotChunks({ header, collections, counts }) {
  const headerJson = EJSON.stringify(header, { relaxed: false });
  yield Buffer.from(`${headerJson.slice(0, -1)},"collections":[`);
  for (const [index, name] of collections.entries()) {
    yield Buffer.from(`${index ? ',' : ''}{"name":${JSON.stringify(name)},"documents":[`);
    let first = true;
    for await (const document of mongoose.connection.db.collection(name).find({}).batchSize(200)) {
      yield Buffer.from(`${first ? '' : ','}${EJSON.stringify(document, { relaxed: false })}`);
      first = false;
      counts.documents += 1;
    }
    yield Buffer.from(']}');
    counts.collections += 1;
  }
  yield Buffer.from(']}');
}

// Reads the file back as a stream: gunzip checks the whole file is intact,
// and the start must be our header. Nothing is held in memory.
const verifyBackupFile = async filePath => {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  let head = '';
  await pipeline(
    fs.createReadStream(filePath),
    new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); bytes += chunk.length; done(null, chunk); } }),
    zlib.createGunzip(),
    new Writable({ write(chunk, _encoding, done) { if (head.length < 64) head += chunk.toString('utf8'); done(); } })
  );
  if (!head.startsWith(`{"format":"${BACKUP_FORMAT}"`)) throw new Error('Backup verification failed');
  return { checksum: hash.digest('hex'), bytes };
};

// A failed second copy never spoils the backup itself; it is written on the
// run, and the boss sees it under System safety.
const saveOffsite = async run => {
  if (!offsiteConfigured()) return;
  try {
    await uploadBackup(run.filePath, run.fileName.replace(/\.json\.gz$/, ''));
    run.offsiteStatus = 'completed';
  } catch (error) {
    console.error('Second backup copy failed:', error);
    run.offsiteStatus = 'failed';
    run.offsiteError = String(error.message || error).slice(0, 2000);
  }
  await run.save();
};

// Clears old files, and unfinished ones a crash left behind more than a day ago.
// `protectedFile` is never cleared: it is the backup being restored.
const removeOldFiles = async (directory, protectedFile = '') => {
  const names = (await fs.promises.readdir(directory)).filter(name => /^asawer-.+\.json\.gz(\.tmp)?$/.test(name));
  const keep = backupsToKeep(names.filter(name => name.endsWith('.gz')));
  for (const name of names) {
    const file = path.join(directory, name);
    if (protectedFile && path.resolve(file) === path.resolve(protectedFile)) continue;
    const old = name.endsWith('.tmp')
      ? Date.now() - (await fs.promises.stat(file)).mtimeMs > 24 * 60 * 60 * 1000
      : !keep.has(name);
    if (old) await fs.promises.rm(file, { force: true });
  }
};

const createDatabaseBackup = async ({ reason = 'scheduled', actorId = null, protectedFile = '' } = {}) => {
  if (mongoose.connection.readyState !== 1) throw new Error('Database is not connected');
  const startedAt = new Date();
  const run = await BackupRun.create({ status: 'running', startedAt, reason });
  try {
    const collections = (await mongoose.connection.db.listCollections({}, { nameOnly: true }).toArray())
      .map(item => item.name)
      .filter(name => !name.startsWith('system.'))
      .sort((a, b) => a.localeCompare(b));
    const header = { format: BACKUP_FORMAT, createdAt: startedAt, database: mongoose.connection.name, reason };
    const counts = { collections: 0, documents: 0 };
    const directory = backupDirectory();
    await fs.promises.mkdir(directory, { recursive: true });
    const fileName = `asawer-${safeTimestamp(startedAt)}.json.gz`;
    const finalPath = path.join(directory, fileName);
    const temporaryPath = `${finalPath}.tmp`;
    // Stream one document at a time into the gzip file, so memory stays flat
    // however big the database grows. The file is the same JSON as before.
    await pipeline(
      Readable.from(snapshotChunks({ header, collections, counts })),
      zlib.createGzip({ level: 9 }),
      fs.createWriteStream(temporaryPath, { flags: 'wx' })
    );
    await fs.promises.rename(temporaryPath, finalPath);
    const { checksum, bytes } = await verifyBackupFile(finalPath);
    const completedAt = new Date();
    run.status = 'completed';
    run.fileName = fileName;
    run.filePath = finalPath;
    run.bytes = bytes;
    run.collectionCount = counts.collections;
    run.documentCount = counts.documents;
    run.checksum = checksum;
    run.completedAt = completedAt;
    await run.save();
    await saveOffsite(run);
    await removeOldFiles(directory, protectedFile).catch(error => console.error('Could not remove old backup files:', error));
    await AuditLog.create({
      category: 'backup', action: 'database_backup_completed', actorId,
      entityType: 'backup', entityId: String(run._id),
      details: { reason, fileName, checksum, bytes, collectionCount: run.collectionCount, documentCount: run.documentCount }
    });
    return run;
  } catch (error) {
    run.status = 'failed';
    run.error = String(error.message || error).slice(0, 2000);
    run.completedAt = new Date();
    await run.save().catch(() => {});
    throw error;
  }
};

// Due when no scheduled backup was started within the interval. The database
// remembers the last one, so a restart or deploy neither skips a day nor, if a
// backup ever crashes the server, starts it again straight away.
const scheduledBackupIsDue = async (intervalMs, now = Date.now()) =>
  !(await BackupRun.exists({ reason: 'scheduled', startedAt: { $gt: new Date(now - intervalMs) } }));

const CHECK_EVERY_MS = 10 * 60 * 1000;
let backupTimer = null;
const startBackupScheduler = () => {
  if (backupTimer || process.env.DISABLE_AUTOMATIC_BACKUPS === 'true') return;
  const hours = Math.max(Number(process.env.BACKUP_INTERVAL_HOURS || 24), 1);
  const intervalMs = hours * 60 * 60 * 1000;
  let running = false;
  const check = async () => {
    if (running) return;
    running = true;
    try {
      if (await scheduledBackupIsDue(intervalMs)) await createDatabaseBackup({ reason: 'scheduled' });
    } catch (error) {
      console.error('Automatic database backup failed:', error);
    } finally {
      running = false;
    }
  };
  backupTimer = setInterval(check, CHECK_EVERY_MS);
  backupTimer.unref?.();
};

module.exports = { backupDirectory, createDatabaseBackup, removeOldFiles, scheduledBackupIsDue, startBackupScheduler };
