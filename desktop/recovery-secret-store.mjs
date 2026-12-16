import { safeStorage } from 'electron'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

function unavailable(cause) { return Object.assign(new Error('OS secure storage is unavailable'), { code: 'RECOVERY_SECRET_STORE_UNAVAILABLE', cause }) }

function assertOsProtected() {
  if (!safeStorage.isEncryptionAvailable()) throw unavailable()
  // On Linux, encryption can be "available" via the basic_text backend, which only
  // obfuscates with a hardcoded key. Reject it: the secret must be OS-keyring protected.
  const backend = typeof safeStorage.getSelectedStorageBackend === 'function' ? safeStorage.getSelectedStorageBackend() : undefined
  if (backend === 'basic_text') throw unavailable()
}

export function createElectronRecoverySecretStore({ directory }) {
  const file = path.join(directory, 'recovery-secret.bin')
  return {
    async read() {
      assertOsProtected()
      try { return safeStorage.decryptString(await readFile(file)) }
      catch (error) {
        if (error?.code === 'ENOENT') return undefined
        throw Object.assign(new Error('Unable to read the OS-protected recovery secret'), { code: 'RECOVERY_SECRET_STORE_INVALID', cause: error })
      }
    },
    async write(secret) {
      assertOsProtected()
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const temporary = file + '.tmp-' + process.pid
      try {
        await writeFile(temporary, safeStorage.encryptString(String(secret)), { mode: 0o600 })
        await rename(temporary, file)
        await chmod(file, 0o600)
      } finally { await rm(temporary, { force: true }).catch(() => {}) }
    },
  }
}
