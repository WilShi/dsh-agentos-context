import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { pathsRepresentSameTarget } from '../lib/index.js'

export class DirectoryGrantBroker {
  constructor(options = {}) {
    this.homeDirectory = options.homeDirectory
    this.picker = options.picker
    this.ttlMs = options.ttlMs ?? 60_000
    this.caseSensitive = options.caseSensitive
    this.unicodeInsensitive = options.unicodeInsensitive
    this.now = options.now ?? Date.now
    this.tickets = new Map()
  }
  recommended(directoryId) {
    const directory = { documents: 'Documents', desktop: 'Desktop', downloads: 'Downloads' }[directoryId]
    if (!directory || !this.homeDirectory) throw Object.assign(new Error('Unknown recommended directory'), { code: 'NATIVE_GRANT_REQUIRED' })
    return path.join(this.homeDirectory, directory)
  }
  async pick({ scopeId, directoryIds }) {
    if (typeof scopeId !== 'string' || !scopeId || !Array.isArray(directoryIds) || directoryIds.length < 1 || directoryIds.length > 3 || new Set(directoryIds).size !== directoryIds.length) throw Object.assign(new Error('One to three directories and a scope are required'), { code: 'INVALID_INPUT' })
    if (typeof this.picker !== 'function') throw Object.assign(new Error('A native directory picker is required'), { code: 'NATIVE_GRANT_REQUIRED' })
    const selection = await this.picker({ scopeId, directoryIds: [...directoryIds] })
    const paths = Array.isArray(selection) ? selection : selection?.paths
    if (!Array.isArray(paths) || paths.length === 0) throw Object.assign(new Error('Directory authorization was cancelled'), { code: 'NATIVE_GRANT_CANCELLED' })
    if (paths.length !== directoryIds.length) throw Object.assign(new Error('The selected directories do not match the authorization request'), { code: 'NATIVE_GRANT_REQUIRED' })
    const remaining = [...paths]
    for (const directoryId of directoryIds) {
      const expected = this.recommended(directoryId)
      const index = remaining.findIndex(candidate => typeof candidate === 'string' && pathsRepresentSameTarget(candidate, expected, { caseSensitive: this.caseSensitive, unicodeInsensitive: this.unicodeInsensitive }))
      if (index < 0) throw Object.assign(new Error('The selected path is not an approved recommended directory'), { code: 'NATIVE_GRANT_REQUIRED' })
      remaining.splice(index, 1)
    }
    const ticketId = randomUUID(), expiresAt = this.now() + this.ttlMs
    this.tickets.set(ticketId, { scopeId, directoryIds: [...directoryIds], expiresAt, capabilities: Array.isArray(selection) ? null : selection?.bookmarks ?? null })
    return { ticketId, expiresAt }
  }
  consume({ ticketId, scopeId }) {
    const ticket = this.tickets.get(ticketId)
    if (!ticket || ticket.scopeId !== scopeId || ticket.expiresAt <= this.now()) {
      if (ticket?.expiresAt <= this.now()) this.tickets.delete(ticketId)
      throw Object.assign(new Error('A valid, unexpired native grant ticket is required'), { code: 'NATIVE_GRANT_REQUIRED' })
    }
    this.tickets.delete(ticketId)
    return { directoryIds: [...ticket.directoryIds] }
  }
}
