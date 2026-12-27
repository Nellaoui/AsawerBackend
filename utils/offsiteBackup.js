// Second copy of each database backup, kept in Cloudinary, away from the
// server. The file holds customer data, so it is encrypted before it leaves:
// without BACKUP_ENCRYPTION_KEY nothing is sent, and nobody can read the copy.
const crypto = require('crypto');
const fs = require('fs');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { backupsToKeep } = require('./backupRetention');

const FOLDER = 'asawer-backups';
const PART_BYTES = 8 * 1024 * 1024; // stays under Cloudinary's raw file limits
const MAGIC = Buffer.from('ASWB1');
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + SALT_BYTES + IV_BYTES;

const encryptionKey = () => String(process.env.BACKUP_ENCRYPTION_KEY || '').trim();
const offsiteConfigured = () => encryptionKey().length >= 20 && Boolean(process.env.CLOUDINARY_API_SECRET);
const deriveKey = salt => crypto.scryptSync(encryptionKey(), salt, 32);
const partId = (name, index) => `${FOLDER}/${name}/part-${String(index).padStart(4, '0')}`;
const manifestId = name => `${FOLDER}/${name}/manifest`;
const rawOptions = { resource_type: 'raw', type: 'authenticated' };

const uploadBuffer = (cloudinary, publicId, buffer) => new Promise((resolve, reject) => {
  cloudinary.uploader.upload_stream({ ...rawOptions, public_id: publicId, overwrite: true }, (error, result) => {
    if (error) return reject(new Error(error.message || 'Cloudinary upload failed'));
    if (result.bytes !== buffer.length) return reject(new Error('Cloudinary stored an incomplete backup part'));
    resolve(result);
  }).end(buffer);
});

const downloadBuffer = async (cloudinary, publicId) => {
  const url = cloudinary.utils.private_download_url(publicId, '', rawOptions);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not download ${publicId} (${response.status})`);
  return Buffer.from(await response.arrayBuffer());
};

// Every copy, newest first. The manifest is uploaded last, so a copy without
// one is still being sent or was interrupted.
const listAllCopies = async cloudinary => {
  const copies = new Map();
  let next_cursor;
  do {
    const page = await cloudinary.api.resources({ ...rawOptions, prefix: `${FOLDER}/`, max_results: 500, next_cursor });
    for (const { public_id: id } of page.resources) {
      const [folder, name, file] = id.split('/');
      if (folder !== FOLDER || !name || !file) continue;
      copies.set(name, copies.get(name) || file === 'manifest');
    }
    next_cursor = page.next_cursor;
  } while (next_cursor);
  return [...copies].map(([name, complete]) => ({ name, complete })).sort((a, b) => b.name.localeCompare(a.name));
};

const listOffsiteBackups = async cloudinary =>
  (await listAllCopies(cloudinary)).filter(copy => copy.complete).map(copy => copy.name);

// Keeps the complete copies chosen in backupRetention.js. An interrupted one goes once two complete
// copies are newer, so an upload still in progress is never touched.
const removeOldCopies = async cloudinary => {
  const copies = await listAllCopies(cloudinary);
  const keep = backupsToKeep(copies.filter(copy => copy.complete).map(copy => copy.name));
  let newerComplete = 0;
  for (const { name, complete } of copies) {
    if (complete ? !keep.has(name) : newerComplete >= 2) {
      await cloudinary.api.delete_resources_by_prefix(`${FOLDER}/${name}/`, rawOptions);
    }
    if (complete) newerComplete += 1;
  }
};

// Encrypts and uploads one part at a time, so memory stays flat.
const uploadBackup = async (filePath, name, cloudinary = require('../cloudinaryConfig')) => {
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(salt), iv);
  let waiting = [MAGIC, salt, iv];
  let waitingBytes = HEADER_BYTES;
  let parts = 0;
  const send = async () => {
    const buffer = Buffer.concat(waiting);
    waiting = [];
    waitingBytes = 0;
    await uploadBuffer(cloudinary, partId(name, parts), buffer);
    parts += 1;
  };
  const add = async chunk => {
    waiting.push(chunk);
    waitingBytes += chunk.length;
    if (waitingBytes >= PART_BYTES) await send();
  };
  for await (const chunk of fs.createReadStream(filePath)) await add(cipher.update(chunk));
  await add(cipher.final());
  await add(cipher.getAuthTag());
  if (waitingBytes) await send();
  await uploadBuffer(cloudinary, manifestId(name), Buffer.from(JSON.stringify({ parts })));
  await removeOldCopies(cloudinary).catch(error => console.error('Could not remove old backup copies:', error));
  return { parts };
};

// Brings a copy back as a normal .json.gz file for scripts/restoreBackup.js.
// GCM refuses a wrong key or a damaged file, and then no file is left behind.
const downloadBackup = async (name, targetPath, cloudinary = require('../cloudinaryConfig')) => {
  const { parts } = JSON.parse((await downloadBuffer(cloudinary, manifestId(name))).toString('utf8'));
  let decipher = null;
  let held = Buffer.alloc(0);
  const decrypt = new Transform({
    transform(chunk, _encoding, done) {
      try {
        held = Buffer.concat([held, chunk]);
        if (!decipher) {
          if (!held.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Not an Asawer backup copy');
          const salt = held.subarray(MAGIC.length, MAGIC.length + SALT_BYTES);
          decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(salt), held.subarray(MAGIC.length + SALT_BYTES, HEADER_BYTES), { authTagLength: TAG_BYTES });
          held = held.subarray(HEADER_BYTES);
        }
        const ready = Math.max(held.length - TAG_BYTES, 0); // the last bytes are the seal
        const plain = decipher.update(held.subarray(0, ready));
        held = held.subarray(ready);
        done(null, plain);
      } catch (error) { done(error); }
    },
    flush(done) {
      try {
        decipher.setAuthTag(held);
        done(null, decipher.final());
      } catch { done(new Error('Wrong BACKUP_ENCRYPTION_KEY or damaged backup copy')); }
    }
  });
  async function* chunks() {
    for (let index = 0; index < parts; index += 1) yield downloadBuffer(cloudinary, partId(name, index));
  }
  const temporaryPath = `${targetPath}.tmp`;
  try {
    await pipeline(chunks(), decrypt, fs.createWriteStream(temporaryPath));
    await fs.promises.rename(temporaryPath, targetPath);
  } catch (error) {
    await fs.promises.rm(temporaryPath, { force: true });
    throw error;
  }
};

module.exports = { downloadBackup, listOffsiteBackups, offsiteConfigured, uploadBackup };
