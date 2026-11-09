# Operations

## Health

`ops/health` checks SQLite integrity and foreign keys, scope/memory/document counts, retrieval metrics, vector errors and the last backup time. It does not expose database credentials or memory contents.

## Backup

`ops/backup { name? }` performs a WAL checkpoint, copies the database into the managed backup directory and runs integrity and foreign-key checks on the new file. Names are restricted to safe `.db` filenames; existing files are never overwritten. In-memory stores report backup as disabled.

Backups are not automatically restored. Use the reviewed import flow for recovery so existing memory is not silently overwritten.

SDK:

```js
const health = await memory.health()
const backup = await memory.backup({ name: 'nightly.db' })
```
