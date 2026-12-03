import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'

/**
 * Smoke test: boots the real app (with the real Python sidecar), verifies the
 * renderer security baseline, waits for /health, and navigates to providers.
 *
 * Requires server/.venv with dependencies installed (see README).
 */
test('boots, secures the renderer and starts the sidecar', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'weiagent-e2e-'))
  const app = await electron.launch({
    args: ['.'],
    cwd: process.cwd(),
    env: {
      ...process.env,
      WEIAGENT_USER_DATA_DIR: userDataDir,
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true'
    }
  })

  try {
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await expect(page.getByText('WEIAGENT', { exact: true })).toBeVisible()

    const preferences = await app.evaluate(({ BrowserWindow }) => {
      const target = BrowserWindow.getAllWindows()[0]
      const contents = target?.webContents as unknown as {
        getLastWebPreferences?: () => Record<string, unknown> | null
      }
      const prefs = contents?.getLastWebPreferences?.()
      return {
        sandbox: Boolean(prefs?.['sandbox']),
        contextIsolation: Boolean(prefs?.['contextIsolation']),
        nodeIntegration: Boolean(prefs?.['nodeIntegration']),
        webSecurity: Boolean(prefs?.['webSecurity'])
      }
    })
    expect(preferences).toEqual({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true
    })

    const status = await page.evaluate(async () => {
      const deadline = Date.now() + 45_000
      for (;;) {
        const current = await window.api.app.getStatus()
        if (current.status === 'ready' || current.status === 'error') return current
        if (Date.now() > deadline) return { status: 'timeout' as const }
        await new Promise((resolve) => setTimeout(resolve, 300))
      }
    })
    expect(status.status).toBe('ready')

    await page.getByRole('button', { name: '供应商' }).click()
    await expect(page.getByRole('heading', { name: '供应商' })).toBeVisible()
    await expect(page.getByText('OpenAI', { exact: true })).toBeVisible()

    await page.getByRole('button', { name: '设置' }).click()
    await expect(page.getByRole('heading', { name: '设置' })).toBeVisible()
  } finally {
    await app.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})
