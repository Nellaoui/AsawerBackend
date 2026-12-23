// Lists the backup copies kept in Cloudinary, or downloads one:
//   node scripts/fetchBackup.js
//   node scripts/fetchBackup.js <name> <target.json.gz>
require('dotenv').config();
const path = require('path');
const cloudinary = require('../cloudinaryConfig');
const { downloadBackup, listOffsiteBackups } = require('../utils/offsiteBackup');

async function main() {
  const [name, target] = process.argv.slice(2);
  if (!name) {
    const names = await listOffsiteBackups(cloudinary);
    console.log(names.length ? names.join('\n') : 'No backup copy found');
    return;
  }
  const targetPath = path.resolve(target || `${name}.json.gz`);
  await downloadBackup(name, targetPath, cloudinary);
  console.log(`Saved ${targetPath}`);
}

main().catch(error => {
  console.error(error.message || error);
  process.exitCode = 1;
});
