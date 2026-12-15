import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

export function isMissingSqliteDriverError(error) {
  return ['ERR_UNKNOWN_BUILTIN_MODULE', 'MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED'].includes(error?.code)
    || String(error?.message ?? '').includes('No such binding: sqlite')
}

export function normalizeElectronExtensionPath(filename) {
  return String(filename).replace(/\.asar([\\/])/u, '.asar.unpacked$1').replace(/\.(?:dylib|so|dll)$/u, '')
}

export function patchElectronSqliteDatabase(database) {
  if (!process.versions.electron || typeof database?.loadExtension !== 'function') return database
  const original = database.loadExtension.bind(database)
  database.loadExtension = filename => original(normalizeElectronExtensionPath(filename))
  return database
}

export function loadSqliteDriver() {
  try {
    const sqlite = require('node:sqlite')
    return { DatabaseSync: sqlite.DatabaseSync, backup: sqlite.backup, driver: 'node:sqlite' }
  } catch (error) {
    if (!isMissingSqliteDriverError(error)) throw error
    const BetterSqlite = require('better-sqlite3')
    class ElectronDatabaseSync extends BetterSqlite {
      constructor(filename, options = {}) {
        super(filename, { readonly: options.readOnly === true, fileMustExist: options.fileMustExist === true })
      }
      loadExtension(filename) {
        return super.loadExtension(normalizeElectronExtensionPath(filename))
      }
    }
    return { DatabaseSync: ElectronDatabaseSync, backup: (database, destination) => database.backup(destination), driver: 'better-sqlite3' }
  }
}
