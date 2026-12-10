/**
 * AI 擦除编排：支持多区域各自时间段。
 * 思路（与 ffmpeg 滤镜链思路一致）：
 * 1. 把所有区域按时间段分组；每个时间段组对应一张 union mask
 * 2. 按 cut 点把原视频切成若干片段（时间段内的片段 / 未擦除的空隙片段）
 * 3. 对含擦除区域的片段逐个调用 STTN sidecar（整段推理）
 * 4. concat 所有片段输出成片
 */
import fs from 'node:fs'
import path from 'node:path'
import cp from 'node:child_process'

import { ffmpegPath, workDir, defaultOutputDir } from './paths'
import { startInpaint } from './sttnEngine'

export interface KeyframeRects {
  /** 关键帧时间（秒，相对原视频） */
  t: number
  rects: Array<[number, number, number, number]>
}

export interface EraseBox {
  x: number
  y: number
  w: number
  h: number
  timeStart?: number
  timeEnd?: number
  /** 动态轨迹关键帧（可选）：提供时 sidecar 按帧插值生成动态 mask */
  keyframes?: KeyframeRects[]
}

export interface RectGroup {
  rects: Array<{ x: number; y: number; w: number; h: number }>
  start?: number
  end?: number
  keyframes?: KeyframeRects[]
}

interface RunResult { code: number; stderr: string }

function ffmpegRun(args: string[], timeoutMs = 2 * 60 * 60 * 1000): Promise<RunResult> {
  return new Promise((resolve) => {
    const proc = cp.spawn(ffmpegPath(), args, { windowsHide: true })
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      try { proc.kill() } catch { /* ignore */ }
    }, timeoutMs)
    const finish = (code: number, extra = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stderr: stderr + extra })
    }
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      if (stderr.length > 512 * 1024) stderr = stderr.slice(-256 * 1024)
    })
    proc.on('error', (err) => finish(-1, '\n' + err.message))
    proc.on('close', (code) => finish(code ?? -1))
  })
}

/** 一次 ffmpeg -i 同时解析时长与分辨率（原 probeDuration/probeSize 各跑一次，合并省一次扫描） */
async function probeVideo(videoPath: string): Promise<{ duration: number; width: number; height: number }> {
  const { stderr } = await ffmpegRun(['-i', videoPath], 30000)
  const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
  const duration = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0
  let width = 0
  let height = 0
  const matches = [...stderr.matchAll(/, (\d{2,5})x(\d{2,5})[ ,]/g)]
  for (const mm of matches) {
    const w = Number(mm[1])
    const h = Number(mm[2])
    if (w > 100 && h > 100) { width = w; height = h; break }
  }
  return { duration, width, height }
}

/** 按时间段给区域分组；无时间段的区域归入全片组 */
export function groupRectsByTime(boxes: EraseBox[]): RectGroup[] {
  const groups = new Map<string, RectGroup>()
  for (const box of boxes) {
    const start = Math.max(0, Number(box.timeStart) || 0)
    const end = Math.max(0, Number(box.timeEnd) || 0)
    const rect = { x: box.x, y: box.y, w: box.w, h: box.h }
    const key = end > 0 && end > start ? `${start}-${end}` : 'all'
    const group = groups.get(key)
    if (group) {
      group.rects.push(rect)
      if (box.keyframes?.length) group.keyframes = [...(group.keyframes || []), ...box.keyframes]
    } else {
      groups.set(key, {
        rects: [rect],
        ...(box.keyframes?.length ? { keyframes: [...box.keyframes] } : {}),
        ...(key === 'all' ? {} : { start, end }),
      })
    }
  }
  // 全片组放最前
  return [...groups.values()].sort((a) => (a.start === undefined ? -1 : 1))
}

interface Segment {
  start: number
  end: number
  group?: RectGroup
}

/** 根据 cut 点划分片段，并把对应时间段组挂到片段上 */
function buildSegments(duration: number, groups: RectGroup[]): Segment[] {
  const timed = groups.filter((g) => g.start !== undefined) as Array<RectGroup & { start: number; end: number }>
  const allGroup = groups.find((g) => g.start === undefined)
  const cuts = new Set<number>([0, duration])
  for (const g of timed) {
    cuts.add(Math.max(0, Math.min(g.start, duration)))
    cuts.add(Math.max(0, Math.min(g.end, duration)))
  }
  const points = [...cuts].filter((p) => p > 0 && p < duration).sort((a, b) => a - b)
  const bounds = [0, ...points, duration]
  const segments: Segment[] = []
  for (let i = 0; i < bounds.length - 1; i += 1) {
    const start = bounds[i]
    const end = bounds[i + 1]
    if (end - start < 0.05) continue
    // 收集所有覆盖 [start,end] 的定时组：时间段重叠/包含时多个组都应生效
    // （旧逻辑只用 find 取第一个，导致其余区域丢失——"只有一个区域生效"）
    const covering = timed.filter((g) => start >= g.start - 1e-6 && end <= g.end + 1e-6)
    const rects: Array<{ x: number; y: number; w: number; h: number }> = []
    const keyframes: KeyframeRects[] = []
    for (const g of covering) {
      rects.push(...g.rects)
      if (g.keyframes?.length) keyframes.push(...g.keyframes)
    }
    if (allGroup) rects.push(...allGroup.rects) // 全片组在任何片段都生效
    const group: RectGroup | undefined = rects.length || keyframes.length
      ? {
          rects,
          ...(keyframes.length ? { keyframes } : {}),
          ...(covering.length ? { start, end } : {}),
        }
      : undefined
    segments.push({ start, end, group })
  }
  return segments
}

function pad2(n: number): string {
  return String(Math.floor(n)).padStart(2, '0')
}

function fmt(sec: number): string {
  return `00:${pad2(Math.floor(sec / 60))}:${pad2(Math.round(sec % 60))}`
}

/** 关键帧所有矩形的并集 bbox（用于生成兜底静态 mask） */
function unionRectsOfKeyframes(kfs: KeyframeRects[]): Array<{ x: number; y: number; w: number; h: number }> {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const k of kfs) {
    for (const [x, y, w, h] of k.rects) {
      x0 = Math.min(x0, x)
      y0 = Math.min(y0, y)
      x1 = Math.max(x1, x + w)
      y1 = Math.max(y1, y + h)
    }
  }
  return [{ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }]
}

/**
 * AI 擦除入口：groups 为按时间分组后的区域。
 * 单组全片时退化为单次 sidecar 调用；否则分段推理 + concat。
 */
export async function aiErase(
  input: string,
  groups: RectGroup[],
  outputArg?: string,
  onProgress?: (message: string, percent?: number) => void,
  params?: { neighborStride?: number; maxRef?: number; clipGap?: number; engine?: 'sttn' | 'lama' },
): Promise<{ output: string }> {
  if (!groups.length) throw new Error('没有可擦除的区域')
  const probed = await probeVideo(input)
  const duration = probed.duration
  const size = { width: probed.width, height: probed.height }
  if (!size.width || !size.height) throw new Error('无法解析视频分辨率')
  const segments = duration > 0 ? buildSegments(duration, groups) : []
  const allGroup = groups.find((g) => g.start === undefined)

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const output =
    outputArg?.trim() ||
    path.join(
      defaultOutputDir(),
      `${path.basename(input, path.extname(input))}_AI修复_${stamp}.mp4`,
    )

  // 单组（全片）→ 直接一次 sidecar（写临时目录再投递，规避受保护目录写入拦截）
  if (groups.length === 1 && (allGroup || segments.length <= 1)) {
    const group = allGroup ?? groups[0]
    const mask = await writeMask(
      group.rects.length ? group.rects : (group.keyframes ? unionRectsOfKeyframes(group.keyframes) : group.rects),
      size,
      'single',
    )
    const tmpDir = path.join(workDir(), 'erase', `ai-${Date.now()}`)
    fs.mkdirSync(tmpDir, { recursive: true })
    try {
      const tmpOut = path.join(tmpDir, 'single_out.mp4')
      await startInpaint(input, mask, tmpOut, {
        startTime: group.start,
        endTime: group.end,
        neighborStride: params?.neighborStride,
        maxRef: params?.maxRef,
        clipGap: params?.clipGap,
        // 关键帧时间 = 原视频时间（sidecar 内部按 start_time 偏移换算帧号）
        keyframes: group.keyframes,
        engine: params?.engine,
      })
      const delivered = await deliver(tmpOut, output, onProgress)
      onProgress?.('完成', 100)
      return { output: delivered }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  const tmpDir = path.join(workDir(), 'erase', `ai-${Date.now()}`)
  fs.mkdirSync(tmpDir, { recursive: true })
  try {
    const segFiles: string[] = []
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]
      const rawSeg = path.join(tmpDir, `seg_${pad2(i)}_raw.mp4`)
      const doneSeg = path.join(tmpDir, `seg_${pad2(i)}_done.mp4`)
      onProgress?.(`切割片段 ${i + 1}/${segments.length}（${fmt(seg.start)} → ${fmt(seg.end)}）`,
        Math.round((i / segments.length) * 100))
      const { code, stderr } = await ffmpegRun([
        '-y', '-ss', String(seg.start), '-to', String(seg.end), '-i', input,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
        '-c:a', 'aac', '-b:a', '192k', '-pix_fmt', 'yuv420p',
        '-avoid_negative_ts', 'make_zero', rawSeg,
      ])
      if (code !== 0) throw new Error('切割片段失败：' + stderr.split('\n').filter(Boolean).slice(-2).join(' '))

      if (seg.group) {
        onProgress?.(`AI 推理片段 ${i + 1}/${segments.length}`, Math.round((i / segments.length) * 100))
        // 纯关键帧组没有静态 rects：用关键帧并集生成兜底 mask
        const maskRects = seg.group.rects.length
          ? seg.group.rects
          : (seg.group.keyframes ? unionRectsOfKeyframes(seg.group.keyframes) : seg.group.rects)
        const mask = await writeMask(maskRects, size, String(i))
        // 关键帧时间换算到片段内相对时间（rawSeg 已从 seg.start 重新计时）
        const segKeyframes = seg.group.keyframes?.length
          ? seg.group.keyframes
              .filter((k) => k.t >= seg.start - 1e-3)
              .map((k) => ({ t: Math.max(0, k.t - seg.start), rects: k.rects }))
          : undefined
        const r = await startInpaint(rawSeg, mask, doneSeg, {
          neighborStride: params?.neighborStride,
          maxRef: params?.maxRef,
          clipGap: params?.clipGap,
          keyframes: segKeyframes,
          engine: params?.engine,
        })
        if (!r.ok) throw new Error(r.error || 'AI 推理失败')
        segFiles.push(doneSeg)
      } else {
        segFiles.push(rawSeg)
      }
    }

    // concat
    onProgress?.('拼接片段...', 95)
    const listFile = path.join(tmpDir, 'list.txt')
    fs.writeFileSync(
      listFile,
      segFiles.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'),
    )
    const concatArgs = [
      '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
      '-c:a', 'aac', '-b:a', '192k', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
    ]
    // 先拼到临时目录，再投递到目标目录（受保护目录可能写入被拦）
    const concatTmp = path.join(tmpDir, 'concat_out.mp4')
    const { code, stderr } = await ffmpegRun([...concatArgs, concatTmp])
    if (code !== 0) {
      throw new Error('拼接失败：' + stderr.split('\n').filter(Boolean).slice(-2).join(' '))
    }
    const delivered = await deliver(concatTmp, output, onProgress)
    onProgress?.('完成', 100)
    return { output: delivered }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

/** 把成品文件投递到目标路径；被拦截时回退到应用输出目录 */
function deliver(
  tmpFile: string,
  target: string,
  onProgress?: (message: string, percent?: number) => void,
): string {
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
    onProgress?.(`目标目录不可写（可能被安全软件拦截），已改存：${fallback}`, 100)
    return fallback
  }
}

/** 生成 union mask PNG（drawbox 白块，分辨率与视频一致） */
async function writeMask(
  rects: Array<{ x: number; y: number; w: number; h: number }>,
  size: { width: number; height: number },
  tag: string,
): Promise<string> {
  const dir = path.join(workDir(), 'erase')
  fs.mkdirSync(dir, { recursive: true })
  const maskFile = path.join(dir, `ai-mask-${tag}-${Date.now()}.png`)
  const draw = rects
    .map((r) => `drawbox=x=${r.x}:y=${r.y}:w=${r.w}:h=${r.h}:color=white:t=fill`)
    .join(',')
  const { code, stderr } = await ffmpegRun([
    '-y', '-f', 'lavfi', '-i', `color=c=black:s=${size.width}x${size.height}:d=1`,
    '-vf', draw, '-frames:v', '1', maskFile,
  ], 60000)
  if (code !== 0) throw new Error('生成遮罩失败：' + stderr.split('\n').filter(Boolean).slice(-2).join(' '))
  return maskFile
}
