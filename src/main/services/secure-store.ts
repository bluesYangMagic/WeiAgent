/**
 * 本地主密钥管理。
 *
 * 侧车用它加密供应商 API Key。密钥只存在于本机：优先用系统密钥链
 * （Electron `safeStorage`）加密后落盘，不可用时退化为 0600 权限的明文文件；
 * 运行时仅通过环境变量交给侧车进程，不经过渲染进程。
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app, safeStorage } from 'electron'

/**
 * 读取已有主密钥，不存在时生成并保存。
 *
 * 解密失败通常意味着系统密钥链发生变化，此时抛出可操作的错误而不是
 * 静默生成新密钥——否则旧密钥加密的供应商 Key 将永久无法解开。
 */
export function loadOrCreateMasterKey(): string {
  const file = join(app.getPath('userData'), 'secret.key')
  mkdirSync(dirname(file), { recursive: true })

  if (existsSync(file)) {
    const raw = readFileSync(file)
    try {
      if (safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(raw)
      }
      return raw.toString('utf8')
    } catch (error) {
      throw new Error(
        `无法读取本地密钥（${(error as Error).message}）。如系统密钥链发生变化，请删除 ${file} 后重新录入供应商 Key。`
      )
    }
  }

  // 32 字节随机密钥，base64url 便于放进环境变量与文件。
  const key = randomBytes(32).toString('base64url')
  if (safeStorage.isEncryptionAvailable()) {
    writeFileSync(file, safeStorage.encryptString(key), { mode: 0o600 })
  } else {
    writeFileSync(file, key, { mode: 0o600 })
  }
  try {
    // Windows 等平台不支持 POSIX 权限位，失败可忽略。
    chmodSync(file, 0o600)
  } catch {
    // 尽力而为
  }
  return key
}
