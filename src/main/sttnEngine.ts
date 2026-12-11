/**
 * STTN sidecar 引擎 — NDJSON over stdin/stdout
 * 懒启动、超时与崩溃恢复。
 */
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { app } from 'electron'

import {
  sttnSidecarPath,
  sttnSidecarPython,
  sttnModelDir,
  sttnModelPath,
  ffmpegPath,
  workDir,
} from './paths'

export interface SttnInfo {
  version: string
  engine: string
  model_name: string
  model_input_size: string
  torch_loaded: boolean
  loaded_model: string | null
  device: string
  ffmpeg: string | null
  cuda_available: boolean
  cuda_device: string | null
}

export interface SttnModelInfo {
  id: string
  name: string
  path: string | null
  installed: boolean
}

export interface InpaintProgress {
  /** 当前正在处理的帧数 / 总帧数 */
  stage?: string
  message?: string
}

export interface InpaintResult {
  ok: boolean
  frames?: number
  fps?: number
  infer_sec?: number
  total_sec?: number
  error?: string
}

interface PendingRequest {
  resolve: (response: any) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export interface SttnEngineEvents {
  (event: 'stderr', data: string): void
  (event: 'info', info: SttnInfo): void
  (event: 'error', err: Error): void
}

const pending = new Map<string, PendingRequest>()
let child: ChildProcessWithoutNullStreams | null = null
let starting: Promise<void> | null = null
let stopping = false
let stderrBuffer = ''

const emitter = new EventEmitter()

export function onStderr(cb: (data: string) => void): void {
  emitter.on('stderr', cb)
}
export function offStderr(cb: (data: string) => void): void {
  emitter.off('stderr', cb)
}

export function onSidecarProgress(cb: (info: { message: string; percent?: number }) => void): () => void {
  emitter.on('progress', cb)
  return () => emitter.off('progress', cb)
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function rejectPending(error: Error): void {
  for (const req of pending.values()) {
    clearTimeout(req.timer)
    req.reject(error)
  }
  pending.clear()
}

function attachProcess(proc: ChildProcessWithoutNullStreams): void {
  proc.stdout.setEncoding('utf8')
  proc.stderr.setEncoding('utf8')

  // stdout — NDJSON
  createInterface({ input: proc.stdout, crlfDelay: Infinity }).on('line', (line) => {
    if (!line.trim()) return
    let response: any
    try {
      response = JSON.parse(line)
    } catch {
      failProcess(proc, new Error('STTN sidecar 返回了无效 JSON'), true)
      return
    }
    // --- 旁路事件：progress（sidecar 实时进度，没有 id） ---
    if (response.op === 'progress' && response.message !== undefined) {
      emitter.emit('progress', { message: String(response.message), percent: typeof response.percent === 'number' ? response.percent : undefined })
      return
    }
    const request = pending.get(response.id)
    if (!request) return
    pending.delete(response.id)
    clearTimeout(request.timer)
    if (response.ok) request.resolve(response)
    else request.reject(new Error(response.error || 'STTN sidecar 请求失败'))
  })

  // stderr — 实时日志
  proc.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString()
    stderrBuffer += text
    emitter.emit('stderr', text)
  })

  proc.on('error', (error) => {
    failProcess(proc, new Error(`STTN sidecar 启动失败: ${error.message}`), false)
  })
  proc.on('close', (code) => {
    if (child === proc) child = null
    if (!pending.size) return
    const detail = stderrBuffer.trim().split(/\r?\n/).slice(-3).join(' ').trim()
    rejectPending(
      new Error(`STTN sidecar 意外退出（${code ?? '未知'}）${detail ? `: ${detail}` : ''}`),
    )
  })
}

function request(
  op: string,
  payload: Record<string, unknown> = {},
  timeoutMs = 600000,
): Promise<any> {
  const proc = child
  if (!proc || !proc.stdin.writable) {
    return Promise.reject(new Error('STTN sidecar 尚未启动'))
  }

  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      // 超时只 reject 当前请求，不杀 sidecar
      // 防止一个慢请求把整个 sidecar 杀掉导致后续全部失败
      const cur = pending.get(id)
      if (cur) {
        pending.delete(id)
        reject(new Error(`STTN sidecar ${op} 超时（${Math.round(timeoutMs / 1000)}s）`))
      }
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    proc.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`, (error) => {
      if (!error) return
      const cur = pending.get(id)
      if (!cur) return
      pending.delete(id)
      clearTimeout(cur.timer)
      cur.reject(new Error(`STTN sidecar 写入失败: ${error.message}`))
    })
  })
}

function failProcess(
  proc: ChildProcessWithoutNullStreams | null,
  error: Error,
  kill: boolean,
): void {
  if (!proc) return
  if (child === proc) child = null
  rejectPending(error)
  if (kill && proc.exitCode === null && proc.signalCode === null) proc.kill()
}

// 全局 GPU 模式设置：0 = 自动检测，1 = 强制 GPU，2 = 强制 CPU
let _gpuMode: 0 | 1 | 2 = 0

/** 设置 GPU 模式（主进程初始化时调用） */
export function setGpuMode(mode: 0 | 1 | 2): void {
  _gpuMode = mode
}

/** 系统 GPU 检测结果 */
export interface SystemGpuInfo {
  hasNvidia: boolean
  gpuName: string | null
  memoryMB: number | null
  driverVersion: string | null
}

/**
 * 系统级 GPU 检测。
 * 策略：nvidia-smi → WMI wmic → 注册表驱动
 * 多显卡场景下 nvidia-smi 可能因某张卡驱动异常而崩溃（ACCESS_VIOLATION），
 * 因此必须有降级方案确保能识别到正常工作的 NVIDIA 卡。
 */
export async function detectSystemGpu(): Promise<SystemGpuInfo> {
  const onWindows = process.platform === 'win32'

  // --- 1. nvidia-smi（最准确，但可能崩溃） ---
  const smiResult = await tryNvidiaSmi()
  if (smiResult) return smiResult

  // --- 2. WMI fallback（Windows） ---
  if (onWindows) {
    const wmiResult = await tryWmiNvidia()
    if (wmiResult) {
      // 再补一下驱动版本
      const drv = await tryReadNvidiaDriverRegistry()
      if (drv) wmiResult.driverVersion = drv
      return wmiResult
    }
  }

  // --- 3. 彻底没 NVIDIA ---
  return { hasNvidia: false, gpuName: null, memoryMB: null, driverVersion: null }
}

/** 尝试 nvidia-smi，崩了也不抛，返回 null */
function tryNvidiaSmi(): Promise<{ hasNvidia: boolean; gpuName: string | null; memoryMB: number | null; driverVersion: string | null } | null> {
  return new Promise((resolve) => {
    const exe = process.platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi'
    let done = false
    const timeout = setTimeout(() => {
      if (!done) { done = true; resolve(null) }
    }, 3000)

    execFile(
      exe,
      ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader,nounits'],
      { timeout: 3000, windowsHide: true },
      (err, stdout) => {
        if (done) return
        done = true
        clearTimeout(timeout)
        if (err || !stdout) { resolve(null); return }
        const firstLine = stdout.toString().split('\n')[0].trim()
        if (!firstLine) { resolve(null); return }
        const parts = firstLine.split(',').map((s) => s.trim())
        resolve({
          hasNvidia: true,
          gpuName: parts[0] || null,
          memoryMB: parts[1] ? Number(parts[1]) : null,
          driverVersion: parts[2] || null,
        })
      },
    )
  })
}

/** Windows WMI fallback：用 wmic path win32_videocontroller 枚举显卡 */
function tryWmiNvidia(): Promise<{ hasNvidia: boolean; gpuName: string | null; memoryMB: number | null; driverVersion: string | null } | null> {
  return new Promise((resolve) => {
    let done = false
    const timeout = setTimeout(() => {
      if (!done) { done = true; resolve(null) }
    }, 5000)

    execFile(
      'wmic.exe',
      ['path', 'win32_videocontroller', 'get', 'name,adapterram,driverversion', '/format:csv'],
      { timeout: 5000, windowsHide: true },
      (err, stdout) => {
        if (done) return
        done = true
        clearTimeout(timeout)
        if (err || !stdout) { resolve(null); return }
        // wmic CSV 列按字母序排列：Node,AdapterRAM,DriverVersion,Name
        // parts[0]=Node, parts[1]=AdapterRAM(bytes), parts[2]=DriverVersion, parts[3]=Name
        const lines = stdout.toString().split(/\r?\n/).map((l) => l.replace(/\0/g, '').trim()).filter(Boolean)
        for (const line of lines) {
          if (line.toLowerCase().includes('nvidia')) {
            const parts = line.split(',')
            const name = parts[3] || null
            const ramBytes = parts[1] ? Number(parts[1]) : 0
            const driverVersion = parts[2] || null
            resolve({
              hasNvidia: true,
              gpuName: name,
              memoryMB: ramBytes > 0 && ramBytes < 8 * 1024 * 1024 * 1024 ? Math.round(ramBytes / (1024 * 1024)) : null,
              driverVersion,
            })
            return
          }
        }
        resolve(null)
      },
    )
  })
}

/** 从注册表读 NVIDIA 驱动版本 */
function tryReadNvidiaDriverRegistry(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['query', 'HKLM\\SOFTWARE\\NVIDIA Corporation\\Installer\\Display', '/v', 'DisplayDriverVersion'],
      { timeout: 2000, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) { resolve(null); return }
        // 输出里有类似:  DisplayDriverVersion    REG_SZ    566.36
        const m = stdout.toString().match(/DisplayDriverVersion\s+REG_\w+\s+(\S+)/)
        resolve(m ? m[1] : null)
      },
    )
  })
}

async function launch(): Promise<void> {
  const pathOrScript = sttnSidecarPath()
  if (!pathOrScript) {
    throw new Error(
      '未找到 STTN sidecar。请确保 resources/bin/lama/lama/ 下有 lama-sidecar（Windows 为 .exe）。',
    )
  }

  // --- GPU 前置校验（sidecar 打包的是 cu121 torch，无 NVIDIA 显卡跑不动 AI 擦除）---
  // gpuMode 强制 CPU 时允许（开发调试用），否则必须有 NVIDIA
  if (_gpuMode !== 2) {
    const gpu = await detectSystemGpu()
    if (!gpu.hasNvidia) {
      throw new Error(
        '未检测到 NVIDIA 显卡，AI 去字幕不可用。' +
        '本软件内置的 AI 推理引擎（STTN / LaMa）依赖 NVIDIA CUDA 加速。' +
        '请使用带 NVIDIA 显卡的电脑，或使用"快速擦除"功能。'
      )
    }
    console.log(`[sttn] GPU 就绪: ${gpu.gpuName ?? 'NVIDIA'} (VRAM ${gpu.memoryMB ? (gpu.memoryMB / 1024).toFixed(1) + ' GB' : '?'}, driver ${gpu.driverVersion ?? '?'})`)
  }

  // 只有 .py 脚本才需要交给 Python 解释器；PyInstaller 产物（Windows .exe / macOS 无后缀）直接执行
  const isScript = pathOrScript.toLowerCase().endsWith('.py')
  const args: string[] = isScript
    ? [
        process.env.STTN_PYTHON || sttnSidecarPython() || (process.platform === 'darwin' ? 'python3' : 'python'),
        pathOrScript,
      ]
    : [pathOrScript]

  const scriptDir = path.dirname(pathOrScript)
  const modelDir = sttnModelDir()
  await mkdir(modelDir, { recursive: true })

  const ffmpeg = ffmpegPath()
  const ffmpegDir = path.dirname(ffmpeg)

  stderrBuffer = ''
  console.log('[sttn] launching:', pathOrScript)
  console.log('[sttn] model path:', sttnModelPath())
  console.log('[sttn] ffmpeg:', ffmpeg)

  // 根据 gpuMode 决定是否强制禁用 CUDA
  const extraEnv: Record<string, string> = {}
  if (_gpuMode === 2) {
    // 强制 CPU
    extraEnv.XPUZI_FORCE_CPU = '1'
    extraEnv.CUDA_VISIBLE_DEVICES = ''
    console.log('[sttn] 强制 CPU 模式')
  } else if (_gpuMode === 1) {
    // 强制 GPU
    extraEnv.XPUZI_FORCE_GPU = '1'
    console.log('[sttn] 强制 GPU 模式')
  } else {
    console.log('[sttn] 自动检测 GPU/CPU')
  }

  const proc = spawn(args[0], args.slice(1), {
    cwd: scriptDir,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      // 关键：告诉 sidecar 模型在哪里
      STTN_MODEL_PATH: sttnModelPath(),
      // GPU/CPU 模式（sidecar 内部读取 XPUZI_FORCE_CPU / XPUZI_FORCE_GPU）
      ...extraEnv,
      // 关键：让 sidecar 的临时文件目录指向可写工作目录（userData 可能被杀软拦截）
      XPUZI_USER_DATA_DIR: workDir(),
      // 让 Python subprocess 能找到 ffmpeg
      PATH: `${ffmpegDir}${path.delimiter}${process.env.PATH || ''}`,
    },
  })

  child = proc
  attachProcess(proc)

  // 等待 ready 消息（PyInstaller onedir 首次启动解压大体积文件可能较慢，给足 2 分钟）
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('STTN sidecar 启动超时（120s），请检查杀毒软件是否拦截或在任务管理器中查看 lama-sidecar 是否仍在运行')), 120000)
    const checkReady = (line: string) => {
      try {
        const obj = JSON.parse(line)
        if (obj.ok && obj.op === 'ready') {
          clearTimeout(timer)
          proc.stdout.removeListener('data', onData)
          resolve()
        }
      } catch {}
    }
    const onData = (chunk: Buffer) => {
      const text = chunk.toString()
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) checkReady(line)
      }
    }
    proc.stdout.on('data', onData)
  })
}

async function ensureStarted(): Promise<void> {
  if (stopping) throw new Error('STTN sidecar 正在停止')
  if (starting) return starting
  if (child) return

  const promise = launch()
  starting = promise
  try {
    await promise
  } catch (error) {
    const proc = child
    if (proc) failProcess(proc, asError(error), true)
    throw error
  } finally {
    if (starting === promise) starting = null
  }
}

// ---------------------------------------------------------------------------
// 公共 API
// ---------------------------------------------------------------------------

export async function probeSttnInfo(): Promise<SttnInfo> {
  await ensureStarted()
  return request('info', {}, 30000)
}

export async function probeSttnModels(): Promise<SttnModelInfo[]> {
  await ensureStarted()
  // 超时 60 秒：sidecar 首次启动后 list_models 可能需要加载 torch/验证模型
  // 如果 sidecar 已在运行（模型已加载），实际响应很快
  const resp = await request('list_models', {}, 60000)
  return resp.models ?? []
}

export interface KeyframeMask {
  /** 关键帧时间（秒，相对输入视频起点） */
  t: number
  /** 该关键帧的矩形 [x, y, w, h]（视频像素坐标） */
  rects: Array<[number, number, number, number]>
}

export async function startInpaint(
  input: string,
  mask: string,
  output: string,
  range?: { startTime?: number; endTime?: number; neighborStride?: number; maxRef?: number; clipGap?: number; keyframes?: KeyframeMask[]; engine?: 'sttn' | 'lama'; lamaParams?: Record<string, unknown> },
): Promise<InpaintResult> {
  await ensureStarted()
  const engine = range?.engine ?? 'sttn'
  const params: Record<string, unknown> = { input, mask, output, model: 'sttn', engine }
  if (range?.startTime != null && range.startTime > 0) params.start_time = range.startTime
  if (range?.endTime != null && range.endTime > 0) params.end_time = range.endTime
  if (range?.neighborStride != null) params.neighbor_stride = range.neighborStride
  if (range?.maxRef != null) params.max_ref = range.maxRef
  if (range?.clipGap != null) params.clip_gap = range.clipGap
  if (range?.keyframes?.length) params.keyframes = range.keyframes
  if (range?.lamaParams) params.lama_params = range.lamaParams
  const resp = await request(
    'inpaint_video',
    params,
    1800000, // 30min：LaMa 逐帧推理 + 大视频抽帧/写帧都需要更多时间
  )
  return {
    ok: resp.ok,
    frames: resp.frames,
    fps: resp.fps,
    infer_sec: resp.infer_sec,
    total_sec: resp.total_sec,
    error: resp.error,
  }
}

export interface DetectedSubtitleRegion {
  x: number
  y: number
  w: number
  h: number
  timeStart: number
  timeEnd: number
  hits: number
}

export async function detectSubtitles(
  videoPath: string,
  sampleFps = 1.0,
  opts?: { padX?: number; padY?: number; timePadFrames?: number },
): Promise<{ ok: boolean; regions?: DetectedSubtitleRegion[]; frames?: number; error?: string }> {
  await ensureStarted()
  const params: Record<string, unknown> = { input: videoPath, sample_fps: sampleFps }
  if (opts?.padX != null) params.pad_x = opts.padX
  if (opts?.padY != null) params.pad_y = opts.padY
  if (opts?.timePadFrames != null) params.time_pad_frames = opts.timePadFrames
  const resp = await request('detect_subs', params, 600000)
  return resp
}

export async function stopSttnSidecar(): Promise<void> {
  if (starting) {
    try { await starting } catch {}
  }
  const proc = child
  if (!proc) return
  stopping = true
  const alreadyClosed = proc.exitCode !== null || proc.signalCode !== null
  const closed = alreadyClosed
    ? Promise.resolve()
    : new Promise<void>((resolve) => proc.once('close', () => resolve()))
  try {
    if (!alreadyClosed) await request('shutdown', {}, 5000)
  } catch {}
  if (proc.exitCode === null && proc.signalCode === null) proc.kill()
  await closed
  if (child === proc) child = null
  stopping = false
}
