const { safeStorage } = require('electron')
const { createHash, randomUUID } = require('node:crypto')
const { mkdir, readFile, rename, rm, stat, writeFile } = require('node:fs/promises')
const { join } = require('node:path')

function createCredentialStore(directory) {
  async function request({ action, scope, key }) {
    if (typeof scope !== 'string' || !scope || scope.length > 4096) throw new Error('API 连接标识无效')
    const available = process.platform === 'win32' && await safeStorage.isAsyncEncryptionAvailable()
    const name = createHash('sha256').update(scope).digest('hex')
    const file = join(directory, name + '.bin')
    if (action === 'status') {
      const saved = available && await stat(file).then(() => true, (error) => {
        if (error.code === 'ENOENT') return false
        throw error
      })
      return { available, saved }
    }
    if (action === 'read') {
      if (!available) return undefined
      const ciphertext = await readFile(file).catch((error) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      if (!ciphertext) return undefined
      const decrypted = await safeStorage.decryptStringAsync(ciphertext)
      if (typeof decrypted.result !== 'string' || !decrypted.result) throw new Error('无法解锁已保存的 API Key，请重新保存')
      return decrypted.result
    }
    if (!available) throw new Error('当前 Windows 会话无法使用系统凭据保护')
    if (action === 'remove') {
      await rm(file, { force: true })
      return { available, saved: false }
    }
    if (action !== 'write' || typeof key !== 'string' || !key.trim() || key.length > 4096) {
      throw new Error('API Key 无效')
    }
    await mkdir(directory, { recursive: true })
    const temporary = join(directory, randomUUID() + '.tmp')
    try {
      await writeFile(temporary, await safeStorage.encryptStringAsync(key), { flag: 'wx' })
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true })
    }
    return { available, saved: true }
  }
  return { request }
}

module.exports = { createCredentialStore }
