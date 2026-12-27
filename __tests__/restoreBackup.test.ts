export {};

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EJSON, ObjectId } = require('bson');
const { readBackup } = require('../utils/restoreService');
const { backupsToKeep } = require('../utils/backupRetention');
const { removeOldFiles } = require('../utils/backupService');

const read = async (text: string, size: number) => {
  const bytes = Buffer.from(text);
  async function* chunks() { for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size); }
  const items: any[] = [];
  for await (const item of readBackup(chunks())) items.push(item.collection || item.document);
  return items;
};

describe('reading a backup', () => {
  const order = { _id: new ObjectId(), note: 'He said "}]" \\ {[ é 金', at: new Date(5), items: [{ sizes: [{ a: null }] }, {}], none: [] };
  const header = { format: 'asawer-mongodb-backup-v1', createdAt: new Date(1), database: 'te"[st', reason: 'manual' };
  const file = (extra = {}) => EJSON.stringify({ ...header, ...extra, collections: [
    { name: 'empty', documents: [] }, { name: 'orders', documents: [order, { _id: 2 }] }
  ] }, { relaxed: false });

  // Small pieces cut every bracket, quote and accent in half somewhere.
  test.each([1, 2, 3, 7, 100000])('gives the same documents in pieces of %i bytes', async size => {
    const items = await read(file(), size);
    expect(items.map((item: any) => (typeof item === 'string' ? item : EJSON.stringify(item))))
      .toEqual(['empty', 'orders', EJSON.stringify(order), EJSON.stringify({ _id: 2 })]);
  });

  test('refuses another format and a file that was cut', async () => {
    await expect(read(file({ format: 'other' }), 50)).rejects.toThrow(/Unsupported/);
    await expect(read(file().slice(0, -2), 50)).rejects.toThrow(/not complete/);
    await expect(read('', 50)).rejects.toThrow(/not complete/);
  });
});

test('keeps the last 24 backups and one a day for 14 days', () => {
  const names = Array.from({ length: 20 * 24 }, (_, hour) => `asawer-${new Date(Date.UTC(2026, 0, 1, hour)).toISOString().slice(0, 13)}`);
  const keep = [...backupsToKeep(names)].sort();
  expect(keep.length).toBe(24 + 13);
  expect(keep[0]).toBe('asawer-2026-01-07T23');
});

test('old backup files go, other files and a running backup stay', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-'));
  const name = (day: number) => `asawer-2026-01-${String(day).padStart(2, '0')}T00.json.gz`;
  for (let day = 1; day <= 26; day += 1) fs.writeFileSync(path.join(directory, name(day)), '');
  for (const other of ['notes.txt', 'asawer-a.json.gz.tmp', 'asawer-b.json.gz.tmp']) fs.writeFileSync(path.join(directory, other), '');
  fs.utimesSync(path.join(directory, 'asawer-b.json.gz.tmp'), new Date(0), new Date(0));
  await removeOldFiles(directory, path.join(directory, name(1)));
  const left = fs.readdirSync(directory);
  expect(left).toHaveLength(27);
  expect(left).toEqual(expect.arrayContaining(['notes.txt', 'asawer-a.json.gz.tmp', name(1), name(3), name(26)]));
  fs.rmSync(directory, { recursive: true, force: true });
});
