'use strict'

const fs = require('node:fs')
const path = require('node:path')

/**
 * Fail the build when the packaged sidecar is missing, and make sure the
 * binary is executable. ffmpeg is optional: without it only frame extraction
 * is unavailable (Gemini native video still works).
 */
exports.default = async function afterPack(context) {
  const platform = context.electronPlatformName
  const resources =
    platform === 'darwin'
      ? path.join(
          context.appOutDir,
          `${context.packager.appInfo.productFilename}.app`,
          'Contents',
          'Resources'
        )
      : path.join(context.appOutDir, 'resources')

  const exe = platform === 'win32' ? 'weiagent-server.exe' : 'weiagent-server'
  const candidates = [
    path.join(resources, 'sidecar', 'weiagent-server', exe),
    path.join(resources, 'sidecar', exe)
  ]
  const binary = candidates.find((candidate) => fs.existsSync(candidate))
  if (!binary) {
    throw new Error(
      `Packaged sidecar not found. Expected one of:\n${candidates.join('\n')}\n` +
        'Run scripts/build-sidecar.sh (or .ps1) before packaging.'
    )
  }
  if (platform !== 'win32') fs.chmodSync(binary, 0o755)

  const ffmpeg = path.join(
    resources,
    'bin',
    'ffmpeg',
    platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  )
  if (!fs.existsSync(ffmpeg)) {
    console.warn(
      '[afterPack] ffmpeg not bundled — video frame extraction will be unavailable in this build.'
    )
  }

  console.log(`[afterPack] sidecar: ${binary}`)
}
