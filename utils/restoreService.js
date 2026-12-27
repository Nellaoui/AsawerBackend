// Reads a backup file piece by piece and puts it back, so memory stays flat
// however big the database is. The live collections are only replaced once the
// whole file has been read and saved beside them.
const fs = require('fs');
const zlib = require('zlib');
const { EJSON } = require('bson');

const BACKUP_FORMAT = 'asawer-mongodb-backup-v1';
const STAGING_PREFIX = 'restoring__';
const BATCH_DOCUMENTS = 1000;
const BATCH_BYTES = 4 * 1024 * 1024;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN = new Set([0x7b, 0x5b]); // { [
const CLOSE = new Set([0x7d, 0x5d]); // } ]

// The file is one JSON object:
//   {"format":…,"collections":[{"name":"orders","documents":[{…},{…}]},…]}
// Yields { collection } when a collection starts and { document, bytes } for
// each document. Nesting depth tells them apart: a document opens at depth 4.
async function* readBackup(input) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let held = []; // the piece being read: the header, a collection name or a document
  let headerChecked = false;
  for await (const chunk of input) {
    let start = 0; // where the held piece continues in this chunk
    for (let index = 0; index < chunk.length; index += 1) {
      const byte = chunk[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (byte === BACKSLASH) escaped = true;
        else if (byte === QUOTE) inString = false;
        continue;
      }
      if (byte === QUOTE) {
        inString = true;
      } else if (OPEN.has(byte)) {
        if (depth === 1 && byte === 0x5b) {
          const header = EJSON.parse(`${Buffer.concat([...held, chunk.subarray(start, index)]).toString('utf8')}[]}`);
          if (header.format !== BACKUP_FORMAT) throw new Error('Unsupported or invalid backup file');
          headerChecked = true;
        } else if (depth === 3 && headerChecked) {
          const { name } = JSON.parse(`${Buffer.concat([...held, chunk.subarray(start, index)]).toString('utf8')}[]}`);
          if (!name) throw new Error('Unsupported or invalid backup file');
          yield { collection: name };
        }
        if (headerChecked && (depth === 2 || depth === 4)) {
          held = [];
          start = index;
        }
        depth += 1;
      } else if (CLOSE.has(byte)) {
        depth -= 1;
        if (!headerChecked) continue;
        if (depth === 4) {
          const text = Buffer.concat([...held, chunk.subarray(start, index + 1)]);
          yield { document: EJSON.parse(text.toString('utf8'), { relaxed: false }), bytes: text.length };
        }
        if (depth <= 4) {
          held = [];
          start = index + 1;
        }
      }
    }
    held.push(chunk.subarray(start));
  }
  if (!headerChecked || depth !== 0) throw new Error('The backup file is not complete');
}

const listNames = async db => (await db.listCollections({}, { nameOnly: true }).toArray()).map(item => item.name);

// Puts every collection of the file back. Collections that are not in the file
// stay as they are. Returns the number of documents per collection.
const restoreBackupFile = async (db, filePath) => {
  const dropStaging = async () => {
    for (const name of await listNames(db)) if (name.startsWith(STAGING_PREFIX)) await db.dropCollection(name);
  };
  await dropStaging();
  const existing = new Set(await listNames(db));
  const counts = {};
  let current = null;
  let batch = [];
  let batchBytes = 0;
  const flush = async () => {
    if (batch.length) await db.collection(STAGING_PREFIX + current).insertMany(batch, { ordered: true });
    batch = [];
    batchBytes = 0;
  };
  const source = fs.createReadStream(filePath);
  const gunzip = zlib.createGunzip();
  source.on('error', error => gunzip.destroy(error));
  try {
    for await (const item of readBackup(source.pipe(gunzip))) {
      if (item.collection) {
        await flush();
        current = item.collection.startsWith('system.') ? null : item.collection;
        if (!current) continue;
        counts[current] = 0;
        await db.createCollection(STAGING_PREFIX + current);
      } else if (current) {
        batch.push(item.document);
        batchBytes += item.bytes;
        counts[current] += 1;
        if (batch.length >= BATCH_DOCUMENTS || batchBytes >= BATCH_BYTES) await flush();
      }
    }
    await flush();
    // Keep the indexes the live collections have; the API adds missing ones when it starts.
    for (const name of Object.keys(counts)) {
      if (!existing.has(name)) continue;
      const indexes = (await db.collection(name).indexes()).filter(index => index.name !== '_id_').map(({ v, ns, ...index }) => index);
      if (indexes.length) await db.collection(STAGING_PREFIX + name).createIndexes(indexes);
    }
  } catch (error) {
    source.destroy();
    await dropStaging().catch(() => {});
    throw error;
  }
  // Everything is saved, so the swap itself takes a moment.
  for (const name of Object.keys(counts)) await db.collection(STAGING_PREFIX + name).rename(name, { dropTarget: true });
  return counts;
};

module.exports = { STAGING_PREFIX, readBackup, restoreBackupFile };
