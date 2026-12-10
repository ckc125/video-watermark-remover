/**
 * IPC Handlers — main process
 */
import { ipcMain, dialog, shell, app, BrowserWindow } from 'electron'
import { writeFile, mkdir, readFile, exists } from 'node:fs/promises'
import path from 'node:path'
import fs from 'node:fs'

import {
  probeSttnInfo,
  probeSttnModels,
  startInpaint,
  stopSttnSidecar,
  onStderr,
  onSidecarProgress,
  detectSubtitles,
  detectSystemGpu,
  setGpuMode,
  type SystemGpuInfo,
} from './sttnEngine'
import {
  ffmpegPath,
  sttnModelPath,
  sttnModelDir,
  sttnModelReady,
  workDir,
} from './paths'
import { eraseWatermark, cancelFastErase, type EraseBox } from './fastErase'
import { aiErase, groupRectsByTime } from './aiErase'
import { mediaFileUrl } from './mediaProtocol'
import { defaultOutputDir } from './paths'
import { log } from './logger'
import {
  activate as licenseActivate,
  getStatus as licenseStatus,
  refresh as licenseRefresh,
  rebind as licenseRebind,
  unbind as licenseUnbind,
  clear as licenseClear,
  getMachineCode as licenseMachineCode,
  checkAndConsumeEraseQuota,
} from './license'

/** 生成单帧 mask.png（全屏底部 3/16 区域 = VSR split_h） */
async function buildDefaultMask(
  width: number,
  height: number,
  outPath: string,
): Promise<void> {
  const split_h = Math.min(height, Math.floor((width * 3) / 16))
  // 用纯 255 填充底部 split_h 区域
  const { execFile } = require('node:child_process') as typeof import('node:child_process')
  const cmd = ffmpegPath()
  await new Promise<void>((resolve, reject) => {
    execFile(
      cmd,
      [
        '-nostdin',
        '-y',
        '-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}`,
        '-f', 'lavfi', '-i', `color=c=white:s=${width}x${split_h}`,
        '-filter_complex',
        `[0:v][1:v]overlay=0:${height - split_h}:format=auto,format=gray`,
        '-frames:v', '1',
        '-update', '1',
        outPath,
        '-loglevel', 'error',
      ],
      { timeout: 30000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
      (err: Error | null) => {
        err ? reject(err) : resolve()
      },
    )
  })
}

/** 从视频抽一帧（导出供 --selftest-extract 自测使用） */
export async function extractFrame(
  videoPath: string,
): Promise<{ width: number; height: number; framePath: string; duration: number; fps: number }> {
  const { execFile } = require('node:child_process') as typeof import('node:child_process')
  // 抽帧写到可写工作目录，避免写入用户视频目录被杀软/受控文件夹访问拦截
  const { createHash } = require('node:crypto') as typeof import('node:crypto')
  const framesDir = path.join(workDir(), 'frames')
  await mkdir(framesDir, { recursive: true })
  const framePath = path.join(framesDir, createHash('sha1').update(videoPath).digest('hex') + '.png')
  const cmd = ffmpegPath()
  if (!fs.existsSync(cmd)) {
    throw new Error(`未找到 ffmpeg 组件（${cmd}），请重新安装客户端`)
  }
  log('extractFrame', `开始抽帧: ${videoPath}`)
  await new Promise<void>((resolve, reject) => {
    execFile(
      cmd,
      ['-nostdin', '-y', '-i', videoPath, '-frames:v', '1', '-update', '1', framePath, '-loglevel', 'error'],
      { timeout: 30000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
      (err: Error | null, _stdout: string, stderr: string) =>
        err ? reject(new Error(stderr.trim() || err.message)) : resolve(),
    )
  })
  log('extractFrame', `ffmpeg 抽帧完成: ${framePath} (${fs.existsSync(framePath) ? fs.statSync(framePath).size : 0}B)`)

  // 用 ffprobe 获取尺寸；无 ffprobe 时读 PNG IHDR 头（宽高位于第 16-24 字节）
  let width = 0
  let height = 0
  try {
    const ffprobe = ffmpegPath().replace('ffmpeg', 'ffprobe')
    log('extractFrame', `[fn] ffprobe 路径=${ffprobe} exists=${fs.existsSync(ffprobe)}`)
    if (fs.existsSync(ffprobe)) {
      const out = await new Promise<string>((resolve, reject) => {
        execFile(
          ffprobe,
          ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', videoPath],
          { timeout: 15000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
          (err: Error | null, stdout: string) => (err ? reject(err) : resolve(stdout.trim())),
        )
      })
      const [w, h] = out.split(',').map(Number)
      if (w > 0 && h > 0) { width = w; height = h }
    }
  } catch (e) { log('extractFrame', `[fn] ffprobe 异常: ${(e as Error).message}`) }
  if (!width || !height) {
    try {
      const buf = fs.readFileSync(framePath)
      log('extractFrame', `[fn] IHDR 读取 bufLen=${buf.length}`)
      if (buf.length >= 24 && buf.readUInt32BE(12) === 0x49484452) { // 'IHDR'
        width = buf.readUInt32BE(16)
        height = buf.readUInt32BE(20)
      }
    } catch (e) { log('extractFrame', `[fn] IHDR 异常: ${(e as Error).message}`) }
  }
  if (!width || !height) { width = 1920; height = 1080 }
  log('extractFrame', `[fn] 尺寸解析完毕 width=${width} height=${height}`)

  // 解析视频时长与帧率（ffmpeg -i 的 stderr 含 "Duration: ..." / "xx fps"）
  let duration = 0
  let fps = 0
  try {
    log('extractFrame', '[fn] 开始 ffmpeg -i 解析时长')
    const out = await new Promise<string>((resolve, reject) => {
      execFile(cmd, ['-nostdin', '-i', videoPath], { timeout: 15000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
        (err: Error | null, _stdout: string, stderr: string) =>
          resolve(stderr),
      )
    })
    const m = out.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
    if (m) duration = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
    const fm = out.match(/(\d+(?:\.\d+)?)\s+fps/)
    if (fm) fps = Number(fm[1])
  } catch (e) { log('extractFrame', `[fn] 时长解析异常: ${(e as Error).message}`) }
  log('extractFrame', `[fn] 时长解析完毕 duration=${duration} fps=${fps}`)

  log('extractFrame', `[fn] 返回 width=${width} height=${height} duration=${duration} fps=${fps}`)
  return { width, height, framePath, duration, fps }
}
/** 按给定时间点批量抽取缩放采样帧（轨迹预览用） */
async function extractSampleFrames(
  videoPath: string,
  times: number[],
): Promise<Array<{ t: number; path: string }>> {
  const { execFile } = require('node:child_process') as typeof import('node:child_process')
  const { createHash } = require('node:crypto') as typeof import('node:crypto')
  const samplesDir = path.join(workDir(), 'samples')
  await mkdir(samplesDir, { recursive: true })
  const hash = createHash('sha1').update(videoPath).digest('hex').slice(0, 12)
  const results: Array<{ t: number; path: string }> = []
  const runExtract = (t: number, outPath: string) =>
    new Promise<void>((resolve, reject) => {
      execFile(
        ffmpegPath(),
        ['-nostdin', '-y', '-ss', String(t), '-i', videoPath, '-frames:v', '1', '-vf', 'scale=640:-2',
         outPath, '-loglevel', 'error'],
        { timeout: 60000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
        (err: Error | null, _stdout: string, stderr: string) =>
          err ? reject(new Error(stderr.trim() || err.message)) : resolve(),
      )
    })
  for (let i = 0; i < times.length; i += 1) {
    const t = Math.max(0, times[i] || 0)
    const outPath = path.join(samplesDir, `${hash}_${String(i).padStart(2, '0')}.png`)
    try {
      await runExtract(t, outPath)
      // -ss 越过视频末尾时 ffmpeg 退出码为 0 但不产出文件 → 往前挪重试一次
      if (!fs.existsSync(outPath) && t > 0.2) {
        await runExtract(Math.max(0, t - 0.2), outPath)
      }
    } catch {
      // 单帧失败跳过，不阻断整体预览
    }
    if (fs.existsSync(outPath)) results.push({ t, path: outPath })
  }
  return results
}

export function registerIpc(): void {
  // --- 快速擦除（ffmpeg removelogo） ---
  ipcMain.handle('fastErase:run', async (event, { input, boxes, output, options }: { input: string; boxes: EraseBox[]; output?: string; options?: { pad?: number } }) => {
    try {
      const outFile = await eraseWatermark(input, boxes, {
        outputPath: output,
        pad: options?.pad,
        onProgress: (percent) => {
          if (!event.sender.isDestroyed()) event.sender.send('fastErase:progress', { percent })
        },
      })
      return { ok: true, output: outFile }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('fastErase:stop', async () => {
    cancelFastErase()
    return { ok: true }
  })

  // --- OCR 自动识别字幕区域 ---
  ipcMain.handle('sttn:detectSubtitles', async (event, videoPath: string, options?: { padX?: number; padY?: number; timePadFrames?: number }) => {
    try {
      return await detectSubtitles(videoPath, 1.0, options)
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  })

  // --- AI 擦除（STTN / LaMa，支持每区域独立时间段：分段推理 + 拼接） ---
  ipcMain.handle('aiErase:run', async (event, { input, boxes, output, options }: { input: string; boxes: Array<EraseBox & { keyframes?: Array<{ t: number; rects: Array<[number, number, number, number]> }> }>; output?: string; options?: { neighborStride?: number; maxRef?: number; clipGap?: number; engine?: 'sttn' | 'lama' } }) => {
    // 订阅 sidecar 实时进度（sidecar 内部模型加载 / 逐段推理都会发 progress 事件）
    const offProgress = onSidecarProgress(({ message, percent }) => {
      if (!event.sender.isDestroyed()) event.sender.send('aiErase:progress', { message, percent })
    })
    try {
      const groups = groupRectsByTime(boxes)
      const { output: outFile } = await aiErase(input, groups, output, (message, percent) => {
        if (!event.sender.isDestroyed()) event.sender.send('aiErase:progress', { message, percent })
      }, {
        neighborStride: options?.neighborStride,
        maxRef: options?.maxRef,
        clipGap: options?.clipGap,
        engine: options?.engine,
      })
      return { ok: true, output: outFile }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    } finally {
      offProgress()
    }
  })

  // --- 本地媒体播放地址（<video> 播放用） ---
  ipcMain.handle('media:fileUrl', (_e, filePath: string) => mediaFileUrl(filePath))

  // --- 默认输出目录（视频文件夹，兜底桌面） ---
  ipcMain.handle('settings:defaultOutputDir', () => defaultOutputDir())

  // --- GPU/CPU（第一次检测后缓存，后续直接返回） ---
  let _gpuCache: SystemGpuInfo | null = null
  let _gpuPromise: Promise<SystemGpuInfo> | null = null

  async function _getGpu(force = false): Promise<SystemGpuInfo> {
    if (!force && _gpuCache) return _gpuCache
    if (!force && _gpuPromise) return _gpuPromise
    _gpuPromise = detectSystemGpu()
      .catch(() => ({ hasNvidia: false, gpuName: null, memoryMB: null, driverVersion: null }))
      .then((r) => { _gpuCache = r; return r })
    return _gpuPromise
  }

  ipcMain.handle('sys:detectGpu', async () => _getGpu())
  ipcMain.handle('sys:gpuInfo', async () => {
    const r = await _getGpu()
    return { hasNvidia: r.hasNvidia, gpuName: r.gpuName }
  })

  ipcMain.handle('sys:setGpuMode', async (_e, mode: 0 | 1 | 2) => {
    setGpuMode(mode)
    return { ok: true }
  })

  // --- STTN sidecar ---
  ipcMain.handle('sttn:probe', async () => {
    try {
      return await probeSttnInfo()
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('sttn:models', async () => {
    try {
      return await probeSttnModels()
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('sttn:inpaint', async (_event, { input, mask, output, startTime, endTime }: { input: string; mask: string; output: string; startTime?: number; endTime?: number }) => {
    try {
      return await startInpaint(input, mask, output, { startTime, endTime })
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  })

  ipcMain.handle('sttn:stop', async () => {
    await stopSttnSidecar()
    return { ok: true }
  })

  // --- 日志推送 ---
  ipcMain.handle('sttn:subscribeLog', (event) => {
    const cb = (data: string) => {
      if (!event.sender.isDestroyed()) event.sender.send('sttn:log', data)
    }
    onStderr(cb)
    event.sender.on('destroyed', () => {
      // offStderr 不暴露，进程销毁时自然清理
    })
  })

  // --- 文件操作 ---
  ipcMain.handle('dialog:openVideo', async () => {
    const result = await dialog.showOpenDialog({
      title: '选择视频文件',
      properties: ['openFile'],
      filters: [
        { name: '视频文件', extensions: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  ipcMain.handle('dialog:openVideos', async () => {
    const result = await dialog.showOpenDialog({
      title: '批量选择视频文件',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '视频文件', extensions: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    })
    if (result.canceled || result.filePaths.length === 0) return []
    return result.filePaths
  })

  ipcMain.handle('dialog:saveVideo', async (_e, defaultName: string) => {
    const result = await dialog.showSaveDialog({
      title: '保存视频',
      defaultPath: defaultName,
      filters: [{ name: '视频文件', extensions: ['mp4'] }],
    })
    if (result.canceled || !result.filePath) return null
    return result.filePath
  })

  ipcMain.handle('dialog:openDir', async () => {
    const result = await dialog.showOpenDialog({
      title: '选择输出目录',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  ipcMain.handle('path:open', async (_e, target: string) => {
    if (fs.existsSync(target)) {
      await shell.showItemInFolder(target)
      return true
    }
    return false
  })

  // --- mask 相关 ---
  // mask 路径由主进程基于可写工作目录生成（不写视频所在目录）
  ipcMain.handle('mask:pathFor', async (_e, { videoPath }: { videoPath: string }) => {
    const { createHash } = require('node:crypto') as typeof import('node:crypto')
    const masksDir = path.join(workDir(), 'masks')
    await mkdir(masksDir, { recursive: true })
    return path.join(masksDir, createHash('sha1').update(videoPath).digest('hex') + '.mask.png')
  })

  ipcMain.handle('mask:generateDefault', async (_e, { width, height, outPath }: { width: number; height: number; outPath: string }) => {
    await mkdir(path.dirname(outPath), { recursive: true })
    await buildDefaultMask(width, height, outPath)
    return outPath
  })

  ipcMain.handle('mask:save', async (_e, { dataUrl, outPath }: { dataUrl: string; outPath: string }) => {
    // dataURL 转 Buffer
    const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, '')
    const buf = Buffer.from(base64, 'base64')
    await mkdir(path.dirname(outPath), { recursive: true })
    await writeFile(outPath, buf)
    return outPath
  })

  ipcMain.handle('video:extractFrame', async (event, { videoPath }: { videoPath: string }) => {
    log('extractFrame', `[handler] invoke 进入 videoPath=${videoPath} senderDestroyed=${event.sender.isDestroyed()}`)
    let timer: NodeJS.Timeout | undefined
    const guard = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('抽帧整体超时（45s）')), 45000)
    })
    try {
      const r = await Promise.race([extractFrame(videoPath), guard])
      log('extractFrame', `[handler] 即将回复成功 senderDestroyed=${event.sender.isDestroyed()}`)
      return r
    } catch (e) {
      log('extractFrame', `[handler] 即将回复错误: ${(e as Error).message} senderDestroyed=${event.sender.isDestroyed()}`)
      // 统一转成明确的拒绝，避免处理器挂起时渲染端只看到 "reply was never sent"
      throw new Error(`抽帧失败：${(e as Error).message || 'ffmpeg 未响应（可能被安全软件拦截）'}`)
    } finally {
      clearTimeout(timer)
      log('extractFrame', '[handler] finally 完毕')
    }
  })

  // 批量抽取采样帧（轨迹预览）
  ipcMain.handle('video:extractSampleFrames', async (_e, { videoPath, times }: { videoPath: string; times: number[] }) => {
    try {
      return { ok: true, frames: await extractSampleFrames(videoPath, times || []) }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  })

  // 读取工作目录内文件为 data URL（dev 模式 http 源无法加载 file:// 图片）
  ipcMain.handle('file:readDataUrl', async (_e, { filePath }: { filePath: string }) => {
    const resolved = path.resolve(filePath)
    if (!resolved.startsWith(path.resolve(workDir()))) {
      throw new Error('路径不在应用工作目录内')
    }
    const buf = await readFile(resolved)
    return 'data:image/png;base64,' + buf.toString('base64')
  })

  // --- 模型管理 ---
  ipcMain.handle('model:info', async () => {
    return {
      ready: sttnModelReady(),
      path: sttnModelPath(),
      dir: sttnModelDir(),
    }
  })

  ipcMain.handle('model:download', async (event, { url }: { url: string }) => {
    console.log('[main] model:download called, url:', url)
    try {
      const { downloadWithProgress } = await import('./modelDownload')
      await mkdir(sttnModelDir(), { recursive: true })
      const result = await downloadWithProgress(url, sttnModelPath(), (percent, bytes, total) => {
        event.sender.send('model:progress', { percent, bytes, total })
      })
      console.log('[main] model:download result:', JSON.stringify(result))
      return result
    } catch (e) {
      console.error('[main] model:download EXCEPTION:', e)
      return { ok: false, size: 0, error: (e as Error).message }
    }
  })

  /** 从本地文件选择 .pth 模型，复制到模型目录并重命名为 sttn.pth */
  ipcMain.handle('model:importLocal', async () => {
    const result = await dialog.showOpenDialog({
      title: '选择 STTN 模型文件（.pth）',
      properties: ['openFile'],
      filters: [
        { name: 'PyTorch 模型', extensions: ['pth', 'pt'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const src = result.filePaths[0]
    await mkdir(sttnModelDir(), { recursive: true })
    const dest = sttnModelPath()
    const buf = await readFile(src)
    await writeFile(dest, buf)
    return { ok: true, path: dest, size: buf.length }
  })

  /** 打开浏览器跳转到 VSR 模型下载页面 */
  ipcMain.handle('model:openRelease', async () => {
    await shell.openExternal('https://github.com/YaoFANGUK/video-subtitle-remover/releases')
    return true
  })

  // 打开外部链接（仅允许 https，防止任意协议调用）
  ipcMain.handle('sys:openExternal', async (_e, { url }: { url: string }) => {
    if (!/^https:\/\/[^\s]+$/i.test(url)) {
      return { ok: false, error: '仅允许打开 https 链接' }
    }
    await shell.openExternal(url)
    return { ok: true }
  })

  // --- 授权（XPuzi License） ---
  ipcMain.handle('license:status', async () => {
    return await licenseStatus()
  })

  ipcMain.handle('license:machineCode', async () => {
    return await licenseMachineCode()
  })

  ipcMain.handle('license:activate', async (_e, { key }: { key: string }) => {
    return await licenseActivate(key)
  })

  ipcMain.handle('license:refresh', async () => {
    return await licenseRefresh()
  })

  ipcMain.handle('license:rebind', async (_e, args: { key?: string; licenseId?: number }) => {
    return await licenseRebind(args)
  })

  ipcMain.handle('license:unbind', async () => {
    return await licenseUnbind()
  })

  ipcMain.handle('license:clear', async () => {
    await licenseClear()
    return { ok: true }
  })

  ipcMain.handle('license:checkEraseQuota', async () => {
    return await checkAndConsumeEraseQuota()
  })

  // --- app ---
  ipcMain.handle('app:getVersion', () => app.getVersion())
  ipcMain.handle('app:setTitleBarOverlay', (_e, { dark }: { dark: boolean }) => {
    const win = BrowserWindow.getFocusedWindow()
    if (!win) return false
    if (dark) {
      win.setBackgroundColor('#1a1f16')
      win.setTitleBarOverlay({ color: '#242a1e', symbolColor: '#eef2ea', height: 42 })
    } else {
      win.setBackgroundColor('#ffffff')
      win.setTitleBarOverlay({ color: '#ffffff', symbolColor: '#303133', height: 42 })
    }
    return true
  })
}
