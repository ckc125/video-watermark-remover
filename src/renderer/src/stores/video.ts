import { defineStore } from 'pinia'
import { ref, computed } from 'vue'

export interface VideoState {
  path: string
  name: string
  width: number
  height: number
  framePath: string
  duration?: number
  fps?: number
}

export const useVideoStore = defineStore('video', () => {
  const video = ref<VideoState | null>(null)
  const maskPath = ref<string | null>(null)
  const outputPath = ref<string | null>(null)
  const outputDir = ref<string | null>(null)
  const processing = ref(false)
  const progressLogs = ref<string[]>([])
  const result = ref<{ ok: boolean; frames?: number; output?: string; error?: string; fps?: number; infer_sec?: number; total_sec?: number } | null>(null)
  /** 擦除模式：fast = ffmpeg removelogo 快速擦除，ai = STTN 模型 */
  const eraseMode = ref<'fast' | 'ai'>('fast')

  const hasVideo = computed(() => !!video.value)

  function setVideo(v: VideoState) {
    video.value = v
    maskPath.value = null
    outputPath.value = null
    progressLogs.value = []
    result.value = null
  }
  function setMask(p: string) { maskPath.value = p }
  function setOutput(p: string) { outputPath.value = p; outputDir.value = null }
  function setOutputDir(p: string) { outputDir.value = p; outputPath.value = null }
  function resetOutput() { outputPath.value = null; outputDir.value = null }
  function addLog(line: string) {
    progressLogs.value.push(line)
    if (progressLogs.value.length > 500) progressLogs.value.shift()
  }
  function clearLogs() { progressLogs.value = [] }
  function setProcessing(b: boolean) { processing.value = b }
  function setResult(r: any) { result.value = r }
  function setEraseMode(m: 'fast' | 'ai') { eraseMode.value = m }
  function reset() {
    video.value = null
    maskPath.value = null
    outputPath.value = null
    outputDir.value = null
    processing.value = false
    progressLogs.value = []
    result.value = null
    eraseMode.value = 'fast'
  }

  return { video, maskPath, outputPath, outputDir, processing, progressLogs, result, eraseMode, hasVideo,
    setVideo, setMask, setOutput, setOutputDir, resetOutput, addLog, clearLogs, setProcessing, setResult, setEraseMode, reset }
})
