import test from 'node:test'
import assert from 'node:assert/strict'
import Module from 'node:module'
import { createRequire } from 'node:module'
import { loadSqliteDriver } from '../src/context/sqlite-driver.js'
import { openSqlite } from '../src/context/sqlite.js'

const require = createRequire(import.meta.url)

test('missing node:sqlite binding falls back to better-sqlite3 with the same schema API', () => {
  const original = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'node:sqlite') throw Object.assign(new Error('No such binding: sqlite'), { code: 'ERR_DLOPEN_FAILED' })
    return original.call(this, request, parent, isMain)
  }
  try {
    const loaded = loadSqliteDriver()
    assert.equal(loaded.driver, 'better-sqlite3')
    const db = openSqlite(':memory:')
    try {
      db.run('INSERT INTO ctx_scopes(id,label) VALUES (?,?)', 'local:fallback', 'Fallback')
      assert.equal(db.driver, 'better-sqlite3')
      assert.equal(db.get('SELECT label FROM ctx_scopes WHERE id=?', 'local:fallback').label, 'Fallback')
      assert.throws(() => db.exec("UPDATE ctx_scopes SET label='changed' WHERE id='local:fallback'"), { code: 'STORE_FAILURE' })
      try {
        const sqliteVec = require('sqlite-vec')
        const extensionDb = new loaded.DatabaseSync(':memory:')
        try {
          extensionDb.loadExtension(sqliteVec.getLoadablePath())
          assert.equal(typeof extensionDb.prepare('SELECT vec_version() AS version').get().version, 'string')
        } finally { extensionDb.close() }
      } catch (error) {
        if (!String(error?.message ?? '').includes('Unsupported platform')) throw error
      }
    } finally { db.close() }
  } finally { Module._load = original }
})
