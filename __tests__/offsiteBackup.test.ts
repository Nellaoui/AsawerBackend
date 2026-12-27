export {};

jest.mock('../models/BackupRun', () => ({ exists: jest.fn() }));
jest.mock('../models/AuditLog', () => ({}));

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const BackupRun = require('../models/BackupRun');
const { downloadBackup, listOffsiteBackups, offsiteConfigured, uploadBackup } = require('../utils/offsiteBackup');
const { scheduledBackupIsDue } = require('../utils/backupService');

// A small stand-in for Cloudinary's raw storage.
const fakeCloudinary = () => {
  const files = new Map<string, any>();
  return {
    files,
    uploader: {
      upload_stream: (options: any, done: any) => ({
        end: (buffer: any) => { files.set(options.public_id, buffer); done(null, { bytes: buffer.length }); }
      })
    },
    utils: { private_download_url: (id: string) => id },
    api: {
      resources: async ({ prefix }: any) => ({ resources: [...files.keys()].filter(id => id.startsWith(prefix)).map(public_id => ({ public_id })) }),
      delete_resources_by_prefix: async (prefix: string) => { [...files.keys()].filter(id => id.startsWith(prefix)).forEach(id => files.delete(id)); }
    }
  };
};

describe('the second backup copy', () => {
  let directory: string;
  let cloudinary: any;
  const realFetch = global.fetch;

  beforeEach(() => {
    process.env.BACKUP_ENCRYPTION_KEY = 'a long enough secret phrase';
    process.env.CLOUDINARY_API_SECRET = 'x';
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'offsite-'));
    cloudinary = fakeCloudinary();
    global.fetch = (async (id: string) => ({ ok: cloudinary.files.has(id), status: 404, arrayBuffer: async () => cloudinary.files.get(id) })) as any;
  });
  afterEach(() => {
    global.fetch = realFetch;
    fs.rmSync(directory, { recursive: true, force: true });
    delete process.env.BACKUP_ENCRYPTION_KEY;
    delete process.env.CLOUDINARY_API_SECRET;
  });

  test('comes back exactly as it was, in several unreadable parts', async () => {
    const source = path.join(directory, 'a.json.gz');
    const content = Buffer.concat(<any[]>[Buffer.from('customer names'), crypto.randomBytes(20 * 1024 * 1024)]);
    fs.writeFileSync(source, content);
    expect((await uploadBackup(source, 'asawer-1', cloudinary)).parts).toBe(3);
    expect([...cloudinary.files.values()].some((part: any) => part.includes('customer names'))).toBe(false);

    const target = path.join(directory, 'back.json.gz');
    await downloadBackup('asawer-1', target, cloudinary);
    expect(fs.readFileSync(target).equals(content)).toBe(true);
  });

  test.each([0, 1, 40])('works for a tiny file of %i bytes', async size => {
    const source = path.join(directory, 'a');
    fs.writeFileSync(source, Buffer.alloc(size, 7));
    await uploadBackup(source, 'tiny', cloudinary);
    await downloadBackup('tiny', path.join(directory, 'b'), cloudinary);
    expect(fs.readFileSync(path.join(directory, 'b')).length).toBe(size);
  });

  test('refuses a wrong key and leaves no file behind', async () => {
    const source = path.join(directory, 'a');
    fs.writeFileSync(source, 'secret');
    await uploadBackup(source, 'one', cloudinary);
    process.env.BACKUP_ENCRYPTION_KEY = 'another secret phrase here';
    await expect(downloadBackup('one', path.join(directory, 'b'), cloudinary)).rejects.toThrow(/Wrong BACKUP_ENCRYPTION_KEY/);
    expect(fs.readdirSync(directory)).toEqual(['a']);
  });

  test('keeps the last 24 and clears an interrupted one only when it is old', async () => {
    const source = path.join(directory, 'a');
    fs.writeFileSync(source, 'x');
    cloudinary.files.set('asawer-backups/asawer-0/part-0000', Buffer.from('x'));
    cloudinary.files.set('unrelated/manifest', Buffer.from('x'));
    const copy = (hour: number) => `asawer-2026-12-0${1 + Math.floor(hour / 24)}T${String(hour % 24).padStart(2, '0')}-00`;
    for (let hour = 0; hour < 30; hour += 1) await uploadBackup(source, copy(hour), cloudinary);
    // The last 24 hours. The first day keeps its newest copy, which is among them.
    expect(await listOffsiteBackups(cloudinary)).toEqual(Array.from({ length: 24 }, (_, i) => copy(29 - i)));
    expect(cloudinary.files.has('unrelated/manifest')).toBe(true);
    expect(cloudinary.files.has('asawer-backups/asawer-0/part-0000')).toBe(false);

    cloudinary.files.set('asawer-backups/asawer-2026-12-03T01/part-0000', Buffer.from('x'));
    await uploadBackup(source, 'asawer-2026-12-03T02', cloudinary);
    expect(cloudinary.files.has('asawer-backups/asawer-2026-12-03T01/part-0000')).toBe(true);
  });

  test('is off without a key', () => {
    delete process.env.BACKUP_ENCRYPTION_KEY;
    expect(offsiteConfigured()).toBe(false);
  });
});

test('a scheduled backup is due only when none started within the interval', async () => {
  BackupRun.exists.mockResolvedValueOnce(null);
  expect(await scheduledBackupIsDue(1000, 5000)).toBe(true);
  expect(BackupRun.exists).toHaveBeenCalledWith({ reason: 'scheduled', startedAt: { $gt: new Date(4000) } });
  BackupRun.exists.mockResolvedValueOnce({ _id: 'x' });
  expect(await scheduledBackupIsDue(1000, 5000)).toBe(false);
});
