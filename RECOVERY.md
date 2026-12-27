# Database recovery procedure

The API creates a verified, compressed full-database backup every 24 hours. Run `npm run backup` from the `backend` directory whenever an immediate recovery point is needed. Backup files are stored in `backend/backups` unless `BACKUP_DIR` is configured. The last 24 backups are kept, plus the newest of each of the last 14 days, on the server and in Cloudinary.

## Second copy outside the server

With `BACKUP_ENCRYPTION_KEY` set (20 characters or more), every backup is also encrypted and saved to Cloudinary (`asawer-backups`). Keep that key somewhere other than the server too: without it the copies cannot be opened. From `backend`:

```powershell
node scripts/fetchBackup.js                     # list the copies
node scripts/fetchBackup.js <name> copy.json.gz  # download and decrypt one
```

The boss sees under System safety whether the last backup has its second copy.

## Restore after data loss or corruption

1. Stop the API so no orders, stock changes, or task actions arrive during recovery.
2. Copy the selected `.json.gz` backup to a safe local path and keep the original untouched.
3. From `backend`, run:

   ```powershell
   npm run restore -- "C:\path\to\asawer-backup.json.gz" --confirm-restore
   ```

   The restore tool creates a fresh safety backup first (an empty database needs none). It then reads the whole file into separate collections and swaps them in only when everything was saved, so a damaged file changes nothing. It needs free database space for a second copy of the data. If it stops during the swap itself, run it again. Collections that are not in the file stay as they are.
4. Restart the API and verify the latest orders, inventory quantities, workflow tasks, and boss audit trail.
5. Record the incident, the restored backup filename, and any work entered after that backup that must be replayed.

## Production requirements

- Set `BACKUP_DIR` to persistent storage that survives a server replacement. Also copy backups to storage outside the application host.
- Protect access to backup files because they contain customer and operational data.
- Test a restore into a separate test database at least monthly.
- Default recovery point objective: 24 hours. Create more frequent backups by setting `BACKUP_INTERVAL_HOURS` to a smaller value.
