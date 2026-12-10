import { app, BrowserWindow, shell } from 'electron'
import path from 'node:path'

// 全局错误捕获 — dev 调试用
process.on('uncaughtException', (err) => {
  console.error('[main] uncaughtException:', err)
})
process.on('unhandledRejection', (err) => {
  console.error('[main] unhandledRejection:', err)
})

import { registerIpc, extractFrame } from './ipc'
import { stopSttnSidecar } from './sttnEngine'
import { privilegeMediaScheme, registerMediaProtocol } from './mediaProtocol'
import { ffmpegPath, workDir } from './paths'
import { log } from './logger'
import { loadLocalLicense, startRefreshScheduler } from './license'

// 自定义协议特权必须注册在 app ready 之前
privilegeMediaScheme()

// electron-vite dev 模式会注入 ELECTRON_RENDERER_URL 环境变量
// app.isPackaged 在某些启动方式下行为不稳定，以 env var 为准
const isDev = !!process.env.ELECTRON_RENDERER_URL
console.log('[main] starting, isDev=', isDev, 'rendererURL=', process.env.ELECTRON_RENDERER_URL, 'isPackaged=', app.isPackaged)

let mainWindow: BrowserWindow | null = null
let cleanupDone = false

/** 抽帧链路自测：生成测试视频 → extractFrame → 写日志 → 退出 */
async function selftestExtract(): Promise<void> {
  const { execFile } = require('node:child_process') as typeof import('node:child_process')
  const os = require('node:os') as typeof import('node:os')
  const fsx = require('node:fs') as typeof import('node:fs')
  try {
    const tmp = path.join(os.tmpdir(), 'vsr-selftest')
    fsx.mkdirSync(tmp, { recursive: true })
    const video = path.join(tmp, 'test.mp4')
    log('selftest', `workDir=${workDir()} ffmpeg=${ffmpegPath()} exists=${fsx.existsSync(ffmpegPath())}`)
    await new Promise<void>((resolve, reject) => {
      execFile(
        ffmpegPath(),
        ['-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30:duration=2',
         '-pix_fmt', 'yuv420p', video, '-loglevel', 'error'],
        { timeout: 30000, windowsHide: true },
        (err) => (err ? reject(err) : resolve()),
      )
    })
    const r = await extractFrame(video)
    log('selftest', `OK ${JSON.stringify(r)}`)
    app.exit(0)
  } catch (e) {
    log('selftest', `FAIL ${(e as Error).stack || (e as Error).message}`)
    app.exit(1)
  }
}

function createWindow(): void {
  console.log('[main] createWindow()')
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 960,
    minHeight: 640,
    show: false,
    backgroundColor: '#ffffff',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#ffffff',
      symbolColor: '#303133',
      height: 42,
    },
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  mainWindow.on('ready-to-show', () => {
    console.log('[main] window ready-to-show')
    mainWindow?.show()
  })
  mainWindow.on('closed', () => {
    console.log('[main] window closed')
    mainWindow = null
  })
  mainWindow.webContents.on('did-fail-load', (_e, code, desc) => {
    console.error('[main] did-fail-load:', code, desc)
  })
  // 关键：把渲染进程（包括 preload）的 console 输出转到主进程
  mainWindow.webContents.on('console-message', (_e, level, message, line, source) => {
    const tag = level === 0 ? '[renderer/INFO]' : level === 1 ? '[renderer/WARN]' : '[renderer/ERR]'
    console.log(`${tag} ${message}  (line ${line}, ${source})`)
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    console.log('[main] loadURL:', process.env.ELECTRON_RENDERER_URL)
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    const idx = path.join(__dirname, '../renderer/index.html')
    console.log('[main] loadFile:', idx)
    void mainWindow.loadFile(idx)
  }
}

// 开发模式跳过单实例锁，避免残留进程导致卡死
const gotLock = isDev ? true : app.requestSingleInstanceLock()
console.log('[main] requestSingleInstanceLock:', gotLock, '(dev skip:', isDev, ')')
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) createWindow()
    else {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
  })

  app.whenReady().then(async () => {
    console.log('[main] app ready')
    registerMediaProtocol()
    registerIpc()

    // 授权模块：加载本地票据 + 启动后台复核调度
    try {
      const status = await loadLocalLicense()
      log('license', `启动状态: activated=${status.activated} plan=${status.plan || 'trial'} machineCode=${status.machineCode}`)
    } catch (e) {
      log('license', `加载本地票据异常: ${(e as Error).message}`)
    }
    startRefreshScheduler()

    // 自测钩子：VideoWatermarkRemover.exe --selftest-extract
    // 生成 2 秒测试视频 → 走完整 extractFrame 链路 → 结果写 main.log → 退出
    if (process.argv.includes('--selftest-extract')) {
      void selftestExtract()
      return
    }

    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

app.on('window-all-closed', () => {
  console.log('[main] window-all-closed')
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', (event) => {
  console.log('[main] before-quit')
  if (cleanupDone) return
  event.preventDefault()
  void Promise.allSettled([stopSttnSidecar()]).then(() => {
    cleanupDone = true
    app.quit()
  })
})
