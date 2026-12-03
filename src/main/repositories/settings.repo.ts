/**
 * 设置仓储。
 *
 * 设置以 key/value 行存储（value 为 JSON），读取时与默认值合并，
 * 因此新增设置字段不需要迁移旧数据。
 */
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/domain/settings'
import { clampZoom } from '@shared/lib/zoom'
import type { Database } from '../storage/database'

/** 设置的读写入口。 */
export class SettingsRepository {
  constructor(private readonly database: Database) {}

  /** 读取全部设置；损坏或缺失的条目回退到默认值。 */
  get(): AppSettings {
    const rows = this.database.db.prepare('SELECT key, value FROM settings').all() as unknown as {
      key: string
      value: string
    }[]
    const stored: Record<string, unknown> = {}
    for (const row of rows) {
      try {
        stored[row.key] = JSON.parse(row.value)
      } catch {
        // 单条损坏不应影响其他设置
      }
    }
    const merged = { ...DEFAULT_SETTINGS, ...stored } as AppSettings
    // 旧数据/手动改库可能写入字符串或越界值；统一钳制后再交给 setZoomFactor。
    return { ...merged, uiScale: clampZoom(merged.uiScale) }
  }

  /** 增量写入设置并返回合并后的完整值；`undefined` 字段被忽略。 */
  set(patch: Partial<AppSettings>): AppSettings {
    const next = { ...this.get(), ...patch }
    const statement = this.database.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    )
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) statement.run(key, JSON.stringify(value))
    }
    return next
  }
}
