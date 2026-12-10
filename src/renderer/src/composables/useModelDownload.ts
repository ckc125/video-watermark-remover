/**
 * 模型下载共享逻辑 — Home / Settings 页面通用
 */
import { ref, onMounted, onUnmounted } from 'vue'

export const DEFAULT_STTN_MODEL_URL =
  'https://raw.githubusercontent.com/YaoFANGUK/video-subtitle-remover/main/backend/models/sttn/infer_model.pth'

export function useModelDownload() {
  const modelInfo = ref<{ ready: boolean; path: string; dir: string }>({ ready: false, path: '', dir: '' })
  const downloading = ref(false)
  const progress = ref({ percent: 0, bytes: 0, total: 0 })
  const downloadError = ref<string>('')
  const downloadResult = ref<{ ok: boolean; size: number; error?: string } | null>(null)

  let unsubscribe: (() => void) | null = null

  async function refresh() {
    try {
      if (window.api?.model?.info) {
        modelInfo.value = await window.api.model.info()
      } else {
        // 非 Electron 环境 fallback
        modelInfo.value = { ready: false, path: '', dir: '' }
      }
    } catch (e) {
      console.warn('[useModelDownload] refresh failed:', e)
    }
  }

  function startListening() {
    try {
      if (window.api?.onModelProgress) {
        unsubscribe = window.api.onModelProgress((p) => {
          progress.value = p
        })
      }
    } catch (e) {
      console.warn('[useModelDownload] onModelProgress not available (non-Electron env)')
    }
  }

  function stopListening() {
    try { unsubscribe?.() } catch {}
    unsubscribe = null
  }

  async function download(url: string = DEFAULT_STTN_MODEL_URL) {
    downloadError.value = ''
    downloadResult.value = null
    progress.value = { percent: 0, bytes: 0, total: 0 }
    downloading.value = true
    try {
      if (!window.api?.model?.download) {
        downloadError.value = '非 Electron 环境无法下载'
        downloadResult.value = { ok: false, size: 0, error: downloadError.value }
        return
      }
      const result = await window.api.model.download(url)
      downloadResult.value = result
      if (!result.ok) {
        downloadError.value = result.error || '下载失败'
      }
      await refresh()
    } catch (e) {
      downloadError.value = (e as Error).message
      downloadResult.value = { ok: false, size: 0, error: downloadError.value }
    } finally {
      downloading.value = false
    }
  }

  onMounted(async () => {
    startListening()
    await refresh()
  })
  onUnmounted(() => {
    stopListening()
  })

  return {
    modelInfo, downloading, progress, downloadError, downloadResult,
    refresh, download,
  }
}

export function formatBytes(bytes: number, total = 0): string {
  if (!bytes) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}
