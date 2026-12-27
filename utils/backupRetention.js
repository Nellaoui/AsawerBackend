// Which backups to keep, newest first: the last 24, plus the newest one of each
// of the last 14 days that has any. So hourly backups never fill the disk.
const KEEP_LATEST = 24;
const KEEP_DAYS = 14;

const dayOf = name => (name.match(/\d{4}-\d{2}-\d{2}/) || [name])[0];

const backupsToKeep = names => {
  const sorted = [...names].sort((a, b) => b.localeCompare(a));
  const keep = new Set(sorted.slice(0, KEEP_LATEST));
  const days = new Set();
  for (const name of sorted) {
    if (days.has(dayOf(name))) continue;
    if (days.size >= KEEP_DAYS) break;
    days.add(dayOf(name));
    keep.add(name);
  }
  return keep;
};

module.exports = { backupsToKeep };
