/**
 * 快速擦除字幕：框选区域（支持多区域、每区域独立时间段）→ ffmpeg removelogo 按遮罩修复导出
 * 参考 mac-build-kit erase.ts 的技术方案，失败时退化为区域高斯模糊
 */
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import cp from 'node:child_process'

import { ffmpegPath, workDir, defaultOutputDir, sttnSidecarPython, fastInpaintScriptPath } from './paths'

export interface EraseBox {
  x: number
  y: number
  w: number
  h: number
  /** 起始秒，0/缺省 表示该区域全片擦除 */
  timeStart?: number
  /** 结束秒，0/缺省 表示该区域全片擦除 */
  timeEnd?: number
}

interface ProbeInfo {
  width: number
  height: number
  duration: number
}

interface RunResult {
  code: number
  stderr: string
  stdout: string
}

interface RunOptions {
  timeoutMs?: number
  onStderr?: (chunk: string) => void
}

/** 当前正在运行的进程（ffmpeg 或 python inpaint，用于取消） */
let currentProc: cp.ChildProcess | null = null
/** 用户是否请求了取消（区分“取消”与“失败”，取消时不再走回退） */
let cancelRequested = false

/** 杀掉进程及其子进程树（python inpaint 会派生子 ffmpeg，必须 /T 才能杀干净） */
function killProcTree(proc: cp.ChildProcess): void {
  if (!proc.pid) return
  if (process.platform === 'win32') {
    cp.exec(`taskkill /F /T /PID ${proc.pid}`, () => {})
  } else {
    proc.kill()
  }
}

/** 取消当前快速擦除 */
export function cancelFastErase(): void {
  cancelRequested = true
  if (currentProc) {
    try {
      killProcTree(currentProc)
    } catch {}
  }
  currentProc = null
}

function ffmpegRun(bin: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const proc = cp.spawn(bin, args, { windowsHide: true })
    currentProc = proc
    let stderr = ''
    let stdout = ''
    let killed = false
    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      stderr += text
      if (stderr.length > 512 * 1024) stderr = stderr.slice(-256 * 1024)
      options.onStderr?.(text)
    })
    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    const timer = options.timeoutMs
      ? setTimeout(() => {
          killed = true
          proc.kill()
        }, options.timeoutMs)
      : null
    proc.on('error', (err) => {
      if (timer) clearTimeout(timer)
      currentProc = null
      resolve({ code: -1, stderr: stderr + '\n' + err.message, stdout })
    })
    proc.on('close', (code) => {
      if (timer) clearTimeout(timer)
      currentProc = null
      resolve({ code: killed ? -2 : code ?? -1, stderr, stdout })
    })
  })
}

/** 探测可用的 H.264 编码器（libopenh264 → libx264 → mpeg4），结果缓存 */
let encoderCache: string | null = null
async function pickVideoEncoder(): Promise<string> {
  if (encoderCache) return encoderCache
  const { stdout } = await ffmpegRun(ffmpegPath(), ['-hide_banner', '-encoders'], { timeoutMs: 20000 })
  for (const name of ['libopenh264', 'libx264']) {
    if (stdout.includes(name)) {
      encoderCache = name
      return name
    }
  }
  encoderCache = 'mpeg4'
  return encoderCache
}

/** 用 ffmpeg -i 的 stderr 解析视频尺寸与时长（项目未内置 ffprobe） */
async function probeVideo(videoPath: string): Promise<ProbeInfo> {
  const { code, stderr } = await ffmpegRun(ffmpegPath(), ['-i', videoPath], { timeoutMs: 30000 })
  if (code !== 0 && !stderr.includes('Duration:')) {
    throw new Error('视频探测失败：' + stderr.split('\n').filter(Boolean).slice(-2).join(' '))
  }
  const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
  const duration = durMatch
    ? Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])
    : 0
  // 取视频流分辨率（跳过 yuv420p 之类带 "x" 的干扰，匹配 " 1920x1080" 形态）
  let width = 0
  let height = 0
  const sizeMatches = [...stderr.matchAll(/, (\d{2,5})x(\d{2,5})[ ,]/g)]
  for (const m of sizeMatches) {
    const w = Number(m[1])
    const h = Number(m[2])
    if (w > 100 && h > 100) {
      width = w
      height = h
      break
    }
  }
  if (!width || !height) throw new Error('无法解析视频分辨率')
  return { width, height, duration }
}

function eraseDir(): string {
  const dir = path.join(workDir(), 'erase')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

interface BoxRect {
  x: number
  y: number
  w: number
  h: number
}

/** 已解析时间段的区域；start/end 为空表示该区域全片擦除 */
interface TimedRegion extends BoxRect {
  start?: number
  end?: number
}

interface EraseGroup {
  rects: BoxRect[]
  start?: number
  end?: number
}

/** 预处理后的时间分组：附带遮罩文件与修复分辨率 */
interface PreparedGroup extends EraseGroup {
  maskFile: string
  scale: number
  width: number
  height: number
}

/** 归一化框选区域（对齐偶数像素，避免 yuv420p 色度错位） */
function normalizeBoxes(boxes: EraseBox[], info: { width: number; height: number }): BoxRect[] {
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)
  return boxes.map((box) => {
    const w = even(Math.min(box.w, info.width))
    const h = even(Math.min(box.h, info.height))
    const x = even(Math.max(0, Math.min(box.x, info.width - w)))
    const y = even(Math.max(0, Math.min(box.y, info.height - h)))
    return { x, y, w, h }
  })
}

/**
 * 解析每个区域的时间段：
 * - 起止都为 0 → 全片擦除
 * - 只设置起点 → 截止到片尾
 * - 止 <= 起 → 参数错误
 */
function resolveRegions(
  boxes: EraseBox[],
  info: { width: number; height: number; duration: number },
): TimedRegion[] {
  const rects = normalizeBoxes(boxes, info)
  return rects.map((rect, i) => {
    const raw = boxes[i]
    const start = Math.max(0, Number(raw.timeStart) || 0)
    let end = Math.max(0, Number(raw.timeEnd) || 0)
    if (end <= 0 && start > 0) end = info.duration
    if (end > 0 && end <= start) {
      throw new Error(`区域 #${i + 1} 的时间段无效：结束时间必须大于开始时间`)
    }
    if (end > info.duration) end = info.duration
    if (!(end > start) || end <= 0) return rect
    return { ...rect, start, end }
  })
}

/** 相同时间段的区域共享一张遮罩，减少滤镜次数 */
function groupRegions(regions: TimedRegion[]): EraseGroup[] {
  const groups = new Map<string, EraseGroup>()
  for (const region of regions) {
    const key = region.start === undefined ? 'all' : `${region.start}-${region.end}`
    const group = groups.get(key)
    const rect = { x: region.x, y: region.y, w: region.w, h: region.h }
    if (group) {
      group.rects.push(rect)
    } else {
      groups.set(key, { rects: [rect], start: region.start, end: region.end })
    }
  }
  // 全片组排在最前，作为后续时间窗口叠加的基础
  return [...groups.values()].sort((a, b) =>
    a.start === undefined ? -1 : b.start === undefined ? 1 : 0,
  )
}

/** 生成黑白遮罩图：白色区域即需要擦除的水印位置（removelogo 使用） */
async function buildMask(
  rects: BoxRect[],
  info: { width: number; height: number },
  outFile: string,
  outWidth = info.width,
  outHeight = info.height,
): Promise<void> {
  const draw = rects
    .map((r) => `drawbox=x=${r.x}:y=${r.y}:w=${r.w}:h=${r.h}:color=white:t=fill`)
    .join(',')
  const filter =
    outWidth === info.width && outHeight === info.height
      ? draw
      : `${draw},scale=${outWidth}:${outHeight}:flags=area`
  const { code, stderr } = await ffmpegRun(
    ffmpegPath(),
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=black:s=${info.width}x${info.height}:d=1`,
      '-vf',
      filter,
      '-frames:v',
      '1',
      outFile,
    ],
    { timeoutMs: 60000 },
  )
  if (code !== 0) throw new Error('生成擦除遮罩失败：' + stderr.split('\n').filter(Boolean).slice(-2).join(' '))
}

/**
 * 选择修复分辨率：removelogo 的耗时与遮罩像素量成正比。
 * 按遮罩面积降采样到约 4000 像素内，速度可提升 10 倍以上；小区域保持原分辨率。
 */
function pickScale(rects: BoxRect[]): number {
  const maxArea = Math.max(...rects.map((r) => r.w * r.h))
  const scale = Math.ceil(Math.sqrt(maxArea / 4000))
  return Math.min(6, Math.max(1, scale))
}

/** 遮罩向外扩：抵消坐标取整误差，并覆盖字幕描边/光晕（不足会残留轮廓） */
function padRects(
  rects: BoxRect[],
  info: { width: number; height: number },
  pad: number,
): BoxRect[] {
  return rects.map((r) => {
    const x = Math.max(0, r.x - pad)
    const y = Math.max(0, r.y - pad)
    const x2 = Math.min(info.width, r.x + r.w + pad)
    const y2 = Math.min(info.height, r.y + r.h + pad)
    return { x, y, w: x2 - x, h: y2 - y }
  })
}

function enableExpr(start?: number, end?: number): string {
  return start !== undefined && end !== undefined && end > start
    ? `:enable='between(t,${start},${end})'`
    : ''
}

function escapePath(file: string): string {
  return file.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")
}

/**
 * removelogo：按遮罩用周边像素修复。
 * - 大区域先降采样再修复、修复后放大，只把区域裁片叠加回原帧（大幅提速）
 * - 时间窗口用 overlay 的 enable 控制
 */
function buildRemoveLogoFilter(
  groups: PreparedGroup[],
  info: { width: number; height: number },
): string {
  const parts: string[] = []
  let current = '[0:v]'
  groups.forEach((group, i) => {
    const enable = enableExpr(group.start, group.end)
    const logo = `removelogo=f='${escapePath(group.maskFile)}'`
    if (group.scale > 1) {
      parts.push(`${current}split=2[b${i}][w${i}]`)
      parts.push(
        `[w${i}]scale=${group.width}:${group.height}:flags=bicubic,` +
          `${logo},scale=${info.width}:${info.height}:flags=bicubic[p${i}]`,
      )
      if (group.rects.length === 1) {
        const r = group.rects[0]
        parts.push(`[p${i}]crop=${r.w}:${r.h}:${r.x}:${r.y}[c${i}]`)
        parts.push(`[b${i}][c${i}]overlay=${r.x}:${r.y}${enable}[v${i}]`)
      } else {
        const labels = group.rects.map((_, j) => `[p${i}_${j}]`).join('')
        parts.push(`[p${i}]split=${group.rects.length}${labels}`)
        let base = `[b${i}]`
        group.rects.forEach((r, j) => {
          parts.push(`[p${i}_${j}]crop=${r.w}:${r.h}:${r.x}:${r.y}[c${i}_${j}]`)
          parts.push(`${base}[c${i}_${j}]overlay=${r.x}:${r.y}${enable}[v${i}_${j}]`)
          base = `[v${i}_${j}]`
        })
        parts.push(`${base}null[v${i}]`)
      }
    } else if (group.start === undefined) {
      parts.push(`${current}${logo}[v${i}]`)
    } else {
      parts.push(`${current}split=2[b${i}][r${i}]`)
      parts.push(`[r${i}]${logo}[c${i}]`)
      parts.push(`[b${i}][c${i}]overlay=0:0${enable}[v${i}]`)
    }
    current = `[v${i}]`
  })
  parts.push(`${current}scale=trunc(iw/2)*2:trunc(ih/2)*2[out]`)
  return parts.join(';')
}

/** 兜底：裁剪 + 高斯模糊 + 覆盖（removelogo 不可用时，逐区域独立时间段） */
function buildBlurFilter(regions: TimedRegion[]): string {
  const parts: string[] = []
  let current = '[0:v]'
  regions.forEach((r, i) => {
    const sigma = Math.max(10, Math.round(Math.min(r.w, r.h) / 5))
    parts.push(`${current}split=2[base${i}][region${i}]`)
    parts.push(`[region${i}]crop=${r.w}:${r.h}:${r.x}:${r.y},gblur=sigma=${sigma}[blur${i}]`)
    parts.push(`[base${i}][blur${i}]overlay=${r.x}:${r.y}${enableExpr(r.start, r.end)}[v${i}]`)
    current = `[v${i}]`
  })
  parts.push(`${current}scale=trunc(iw/2)*2:trunc(ih/2)*2[out]`)
  return parts.join(';')
}

async function runErase(
  filePath: string,
  outFile: string,
  filter: string,
  duration: number,
  codec: string,
  onProgress?: (percent: number) => void,
): Promise<RunResult> {
  const codecArgs = codec === 'libx264'
    ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20']
    : codec === 'mpeg4'
      ? ['-c:v', 'mpeg4', '-q:v', '4']
      : ['-c:v', codec, '-b:v', '4M']
  return ffmpegRun(
    ffmpegPath(),
    [
      '-y',
      '-i',
      filePath,
      '-filter_complex',
      filter,
      '-map',
      '[out]',
      '-map',
      '0:a?',
      ...codecArgs,
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      outFile,
    ],
    {
      timeoutMs: 2 * 60 * 60 * 1000,
      onStderr: (chunk) => {
        const matches = [...chunk.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)]
        if (!matches.length || !duration) return
        const m = matches[matches.length - 1]
        const seconds = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
        onProgress?.(Math.min(99, Math.round((seconds / duration) * 100)))
      },
    },
  )
}

/** 把成品文件投递到目标路径；被拦截时回退到应用输出目录（与 AI 擦除一致） */
function deliverFile(tmpFile: string, target: string, onProgress?: (percent: number) => void): string {
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(tmpFile, target)
    fs.rmSync(tmpFile, { force: true })
    return target
  } catch {
    const fallbackDir = path.join(workDir(), 'output')
    fs.mkdirSync(fallbackDir, { recursive: true })
    const fallback = path.join(fallbackDir, path.basename(target))
    fs.copyFileSync(tmpFile, fallback)
    fs.rmSync(tmpFile, { force: true })
    onProgress?.(100)
    return fallback
  }
}

/**
 * 调用 sidecar/fast_inpaint.py：OpenCV inpaint (Telea) + 羽化 alpha 混合。
 * 输出先写到 tmpOut（workDir 内，规避受保护目录写入拦截），成功后由外层 deliver。
 * 进度：解析 stderr 里的 {"progress": <pct>} 行。
 */
async function runFastInpaint(
  python: string,
  script: string,
  filePath: string,
  regions: TimedRegion[],
  tmpOut: string,
  onProgress?: (percent: number) => void,
): Promise<RunResult> {
  const regionFile = path.join(eraseDir(), `regions-${Date.now()}.json`)
  const payload = regions.map((r) => {
    const o: Record<string, number> = { x: r.x, y: r.y, w: r.w, h: r.h }
    if (r.start !== undefined) o.start = r.start
    if (r.end !== undefined) o.end = r.end
    return o
  })
  fs.writeFileSync(regionFile, JSON.stringify(payload), 'utf-8')

  const workdir = path.join(workDir(), 'erase', `fastinp-${Date.now()}`)
  fs.mkdirSync(workdir, { recursive: true })

  return new Promise((resolve) => {
    const proc = cp.spawn(
      python,
      [
        script,
        '--input', filePath,
        '--output', tmpOut,
        '--regions', regionFile,
        '--pad', '6',
        '--feather', '9',
        '--radius', '4',
        '--workdir', workdir,
      ],
      { windowsHide: true },
    )
    currentProc = proc
    let stderr = ''
    let stdout = ''
    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      stderr += text
      if (stderr.length > 512 * 1024) stderr = stderr.slice(-256 * 1024)
      for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*(\{.*\})\s*$/)
        if (!m) continue
        try {
          const obj = JSON.parse(m[1])
          if (typeof obj.progress === 'number') onProgress?.(Math.min(99, Math.round(obj.progress)))
        } catch {
          // 非 JSON 行忽略
        }
      }
    })
    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    proc.on('error', (err) => {
      currentProc = null
      try { fs.rmSync(workdir, { recursive: true, force: true }) } catch {}
      try { fs.unlinkSync(regionFile) } catch {}
      resolve({ code: -1, stderr: stderr + '\n' + err.message, stdout })
    })
    proc.on('close', (code) => {
      currentProc = null
      try { fs.rmSync(workdir, { recursive: true, force: true }) } catch {}
      try { fs.unlinkSync(regionFile) } catch {}
      resolve({ code: cancelRequested ? -2 : code ?? -1, stderr, stdout })
    })
  })
}

export async function eraseWatermark(
  filePath: string,
  boxes: EraseBox[],
  options: { onProgress?: (percent: number) => void; outputPath?: string; pad?: number } = {},
): Promise<string> {
  if (!boxes.length) throw new Error('请先框选需要擦除的字幕/水印区域')
  cancelRequested = false
  const info = await probeVideo(filePath)
  const regions = resolveRegions(boxes, info)
  const groups = groupRegions(regions)

  const outDir = options.outputPath?.trim()
    ? path.dirname(options.outputPath.trim())
    : defaultOutputDir()
  fs.mkdirSync(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const outFile =
    options.outputPath?.trim() ||
    path.join(outDir, `${path.basename(filePath, path.extname(filePath))}_去水印_${stamp}.mp4`)

  // 优先 OpenCV inpaint（修复型：重建纹理而非模糊覆盖，无灰色补丁块/字幕轮廓残留）。
  // venv python 或脚本缺失时跳过，直接走 ffmpeg 回退。
  const python = sttnSidecarPython()
  const inpaintScript = fastInpaintScriptPath()
  if (python && inpaintScript) {
    const tmpDir = path.join(workDir(), 'erase', `fast-${Date.now()}`)
    fs.mkdirSync(tmpDir, { recursive: true })
    const tmpOut = path.join(tmpDir, 'out.mp4')
    try {
      const r = await runFastInpaint(python, inpaintScript, filePath, regions, tmpOut, options.onProgress)
      if (cancelRequested) throw new Error('已取消')
      if (r.code === 0) {
        const delivered = deliverFile(tmpOut, outFile, options.onProgress)
        options.onProgress?.(100)
        return delivered
      }
      // inpaint 失败（code != 0）：落到下面的 ffmpeg 回退
    } catch (e) {
      if (cancelRequested || (e as Error).message === '已取消') {
        throw new Error('已取消')
      }
      // 其他异常：落到 ffmpeg 回退
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
    }
  }

  // 回退：优先 removelogo（按遮罩修复），失败后退化为区域模糊
  const codec = await pickVideoEncoder()
  let lastFilter: string | null = null
  let result: RunResult | null = null
  try {
    const prepared: PreparedGroup[] = []
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i]
      const scale = pickScale(group.rects)
      const width = scale > 1 ? Math.max(2, Math.round(info.width / scale / 2) * 2) : info.width
      const height = scale > 1 ? Math.max(2, Math.round(info.height / scale / 2) * 2) : info.height
      const maskFile = path.join(eraseDir(), `mask-${stamp}-${i}.png`)
      // 外扩 = 取整误差补偿(scale) + 用户设置的余量（覆盖字幕描边/光晕）
      await buildMask(padRects(group.rects, info, scale + Math.max(0, options.pad ?? 10)), info, maskFile, width, height)
      prepared.push({ ...group, maskFile, scale, width, height })
    }
    lastFilter = buildRemoveLogoFilter(prepared, info)
    result = await runErase(
      filePath,
      outFile,
      lastFilter,
      info.duration,
      codec,
      options.onProgress,
    )
  } catch {
    result = null
  }
  if (cancelRequested) throw new Error('已取消')

  if (!result || result.code !== 0) {
    lastFilter = buildBlurFilter(regions)
    result = await runErase(filePath, outFile, lastFilter, info.duration, codec, options.onProgress)
  }
  if (cancelRequested) throw new Error('已取消')

  if (result.code !== 0) {
    if (result.code === -2 || cancelRequested) throw new Error('已取消')
    // 目标目录可能被受控文件夹访问等安全策略拦截，回退到应用输出目录
    if (result.stderr.includes('Permission denied') && lastFilter) {
      const fallbackDir = path.join(workDir(), 'output')
      fs.mkdirSync(fallbackDir, { recursive: true })
      const fallbackOut = path.join(fallbackDir, path.basename(outFile))
      const retry = await runErase(filePath, fallbackOut, lastFilter, info.duration, codec, options.onProgress)
      if (cancelRequested) throw new Error('已取消')
      if (retry.code === 0) {
        options.onProgress?.(100)
        return fallbackOut
      }
      if (retry.code === -2) throw new Error('已取消')
      throw new Error('快速擦除导出失败：' + retry.stderr.split('\n').filter(Boolean).slice(-3).join(' '))
    }
    throw new Error('快速擦除导出失败：' + result.stderr.split('\n').filter(Boolean).slice(-3).join(' '))
  }
  options.onProgress?.(100)
  return outFile
}

/** 默认输出目录（用户未选择时使用） */
export function defaultEraseOutput(input: string): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  return path.join(
    path.dirname(input),
    `${path.basename(input, path.extname(input))}_去水印_${stamp}.mp4`,
  )
}

export const isEraseBusy = (): boolean => currentProc !== null

// 避免 app 未使用告警（保留 electron 依赖语义）
void app
