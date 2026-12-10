/**
 * 二进制与模型路径解析
 * 开发态：<项目根>/resources/{bin,models}
 * 打包态：<安装目录>/resources/{bin,models}（extraResources）
 */
import { app } from 'electron'
import { existsSync } from 'node:fs'
import fs from 'node:fs'
import path from 'node:path'

const isMac = process.platform === 'darwin'
export const BIN_EXT = isMac ? '' : '.exe'
/** PyInstaller sidecar 可执行文件名（macOS/Linux 无 .exe 后缀） */
const SIDECAR_BIN = isMac ? 'lama-sidecar' : 'lama-sidecar.exe'

function resourcesDir(): string {
  // 打包态：直接用 process.resourcesPath
  if (app.isPackaged) {
    const packaged = process.resourcesPath
    try {
      if (existsSync(path.join(packaged, `ffmpeg${BIN_EXT}`))) {
        return packaged
      }
    } catch {}
    // 打包态也可能 fallback 到项目目录（dev 模式下 isPackaged 也可能是 true）
  }

  // 开发态 / fallback：多候选，靠 ffmpeg 存在性定位
  const candidates = [
    path.join(app.getAppPath(), 'resources'),
    path.join(app.getAppPath(), '..', 'resources'),
    path.join(app.getAppPath(), '..', '..', 'resources'),
    path.resolve('resources'),                    // cwd 下
    path.resolve('..', 'resources'),
  ]
  const marker = `ffmpeg${BIN_EXT}`
  for (const dir of candidates) {
    try {
      if (existsSync(path.join(dir, marker))) {
        return path.resolve(dir)
      }
    } catch {}
  }
  return path.resolve(candidates[0])
}

function binPath(name: string): string {
  return path.join(resourcesDir(), name)
}

export const ffmpegPath = (): string => binPath(`ffmpeg${BIN_EXT}`)

let _workDir: string | null = null

/**
 * 应用工作目录（帧、mask 等中间产物）。
 * userData 可能被安全软件（如腾讯电脑管家）按进程拦截写入，
 * 依次探测候选目录，选第一个真实可写的。
 */
export function workDir(): string {
  if (_workDir) return _workDir
  const os = require('node:os') as typeof import('node:os')
  const candidates = [
    app.getPath('userData'),
    path.join(app.getAppPath(), '.vsr-work'),
    path.join(os.tmpdir(), 'video-watermark-remover'),
  ]
  for (const c of candidates) {
    try {
      fs.mkdirSync(c, { recursive: true })
      const probe = path.join(c, '.write-probe')
      fs.writeFileSync(probe, 'ok')
      fs.unlinkSync(probe)
      _workDir = c
      return c
    } catch {
      // 下一个候选
    }
  }
  _workDir = candidates[0]
  return _workDir
}

/** 默认输出目录：视频文件夹，不可用时桌面，再兜底工作目录 */
export function defaultOutputDir(): string {
  for (const name of ['videos', 'desktop'] as const) {
    try {
      const p = app.getPath(name)
      if (p) return p
    } catch {}
  }
  return workDir()
}

/** 用户下载的模型目录 */
export function userModelDir(): string {
  return path.join(app.getPath('userData'), 'models')
}

/** 内置（打包进 resources）的模型目录 */
export function bundledModelDir(): string {
  return path.join(resourcesDir(), 'models', 'sttn')
}

/** STTN sidecar 路径：打包态优先 PyInstaller exe（自包含 torch/rapidocr/ffmpeg），开发态才回裸脚本 */
export function sttnSidecarPath(): string | null {
  // 打包态或 PyInstaller exe 存在 → 用自包含的 exe（带依赖，不依赖系统 python）
  // 注意：sidecar 打包产物虽然历史上叫 lama-sidecar.exe，但已移除 LaMa 模型，仅保留 STTN
  const exe = path.join(resourcesDir(), 'bin', 'lama', 'lama', SIDECAR_BIN)
  if (existsSync(exe)) return exe

  // 开发态 fallback：sidecar 目录里的裸 Python 脚本
  if (!app.isPackaged) {
    const devScript = findDevSidecarScript()
    if (devScript) return devScript
  }

  return null
}

/** 开发态的 STTN sidecar 脚本（仅开发环境存在） */
function findDevSidecarScript(): string | null {
  const candidates = [
    path.join(app.getAppPath(), 'sidecar', 'sttn', 'sttn_sidecar.py'),
    path.join(app.getAppPath(), '..', 'sidecar', 'sttn', 'sttn_sidecar.py'),
    path.join(app.getAppPath(), '..', '..', 'sidecar', 'sttn', 'sttn_sidecar.py'),
  ]
  for (const s of candidates) {
    if (existsSync(s)) return s
  }
  return null
}

/** 开发态快速 inpaint 脚本路径（OpenCV inpaint，用于快速去字幕） */
export function fastInpaintScriptPath(): string | null {
  const candidates = [
    path.join(app.getAppPath(), 'sidecar', 'fast_inpaint.py'),
    path.join(app.getAppPath(), '..', 'sidecar', 'fast_inpaint.py'),
    path.join(app.getAppPath(), '..', '..', 'sidecar', 'fast_inpaint.py'),
  ]
  for (const s of candidates) {
    if (existsSync(s)) return s
  }
  return null
}

/** 开发态 sidecar 使用的 Python 解释器：优先项目内置 venv（带 torch） */
export function sttnSidecarPython(): string | null {
  const candidates = [
    // Windows
    path.join(app.getAppPath(), 'sidecar', 'venv', 'Scripts', 'python.exe'),
    path.join(app.getAppPath(), '..', 'sidecar', 'venv', 'Scripts', 'python.exe'),
    path.join(app.getAppPath(), '..', '..', 'sidecar', 'venv', 'Scripts', 'python.exe'),
    // macOS / Linux
    path.join(app.getAppPath(), 'sidecar', 'venv', 'bin', 'python3'),
    path.join(app.getAppPath(), '..', 'sidecar', 'venv', 'bin', 'python3'),
    path.join(app.getAppPath(), '..', '..', 'sidecar', 'venv', 'bin', 'python3'),
  ]
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return null
}

/** STTN 模型目录：内置优先，fallback userData */
export function sttnModelDir(): string {
  if (existsSync(path.join(bundledModelDir(), 'sttn.pth'))) {
    return bundledModelDir()
  }
  return path.join(userModelDir(), 'sttn')
}

export function sttnModelPath(): string {
  return path.join(sttnModelDir(), 'sttn.pth')
}

export function sttnModelReady(): boolean {
  return existsSync(sttnModelPath())
}
