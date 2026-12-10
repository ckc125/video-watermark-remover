<template>
  <div class="home">
    <div class="hero">
      <h2>软件主要功能</h2>
    </div>

    <div class="feature-grid">
      <!-- 快速去字幕 -->
      <div class="feature-card fast" @click="pickAndGo('fast')"
           @dragover.prevent @drop.prevent="onDrop($event, 'fast')">
        <div class="card-icon"><el-icon :size="32" color="var(--xp-primary)"><MagicStick /></el-icon></div>
        <h3>快速去字幕</h3>
        <p>像素修复，无需模型，速度快。每个区域可设独立时间段。</p>
        <span class="card-action">点击选择视频 →</span>
      </div>

      <!-- AI 去字幕 -->
      <div class="feature-card ai" :class="{ disabled: !hasNvidia }"
           @click="pickAndGo(hasNvidia ? 'ai' : 'ai-disabled')"
           @dragover.prevent @drop.prevent="onDrop($event, hasNvidia ? 'ai' : 'fast')">
        <div class="card-icon"><el-icon :size="32" color="var(--xp-primary)"><Cpu /></el-icon></div>
        <h3>AI 去字幕
          <el-tag v-if="!hasNvidia" type="warning" size="small">需要 NVIDIA 显卡</el-tag>
          <el-tag v-else-if="modelReady" type="success" size="small">模型就绪</el-tag>
          <el-tag v-else type="warning" size="small">需下载模型</el-tag>
        </h3>
        <p v-if="hasNvidia">深度模型修复，动态字幕效果更佳。多区域按时间段分段推理后自动拼接。</p>
        <p v-else>需要 NVIDIA 显卡（CUDA 加速）。当前电脑未检测到，AI 去字幕不可用。</p>
        <span class="card-action">点击选择视频 →</span>

        <!-- 模型未就绪：内嵌下载/导入 -->
        <div v-if="!modelReady" class="ai-model-area" @click.stop>
          <div v-if="isDownloading" class="progress-wrap">
            <el-progress
              :percentage="displayPercent"
              :stroke-width="14"
              :indeterminate="indeterminate"
              status="success"
            />
            <div class="progress-detail">
              <span v-if="progress.total">{{ formatBytes(progress.bytes) }} / {{ formatBytes(progress.total) }}</span>
              <span v-else>{{ formatBytes(progress.bytes) }} · 连接中...</span>
              <span class="cancel-link" @click="stopDownload">取消</span>
            </div>
          </div>

          <el-alert
            v-else-if="downloadError"
            :closable="false" show-icon type="error"
            title="下载失败" :description="downloadError"
            style="margin-bottom: 10px;"
          />

          <div class="btn-row">
            <el-button type="primary" size="small" :loading="isDownloading" @click="model.download()">
              {{ isDownloading ? '下载中...' : '一键下载模型' }}
            </el-button>
            <el-button size="small" @click="importLocal" :disabled="isDownloading">从本地选择 .pth 文件</el-button>
          </div>
        </div>
      </div>

      <!-- 视频翻译 -->
      <div class="feature-card translate" @click="openLink('https://video-translate.xpuzi.com/download.html')">
        <div class="card-icon"><el-icon :size="32" color="var(--xp-primary)"><Promotion /></el-icon></div>
        <h3>视频翻译</h3>
        <p>一键翻译视频，批量翻译，多语翻译。</p>
        <span class="card-action">前往下载 →</span>
      </div>

      <!-- 视频下载 -->
      <div class="feature-card download" @click="openLink('https://video-download.xpuzi.com')">
        <div class="card-icon"><el-icon :size="32" color="var(--xp-primary)"><Download /></el-icon></div>
        <h3>视频下载</h3>
        <p>视频、音频、图片一键提取，批量下载。</p>
        <span class="card-action">前往使用 →</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { useVideoStore } from '@/stores/video'
import { useModelDownload, formatBytes } from '@/composables/useModelDownload'

const store = useVideoStore()
const router = useRouter()
const model = useModelDownload()

// GPU 能力（AI 擦除依赖 NVIDIA 显卡 + CUDA）
const hasNvidia = ref(false)

onMounted(async () => {
  try {
    const gi = await window.api.sys.gpuInfo()
    hasNvidia.value = gi.hasNvidia
  } catch {}
})

// 关键：model.xxx 是 Ref，模板嵌套访问不会自动解包，必须用 computed 解包
const modelInfo = computed(() => model.modelInfo.value)
const isDownloading = computed(() => model.downloading.value)
const downloadError = computed(() => model.downloadError.value)
const progress = computed(() => model.progress.value)
const modelReady = computed(() => modelInfo.value.ready)

// 进度百分比显示：没 total 或 percent 是 0 时用 indeterminate 动画
const displayPercent = computed(() => {
  const p = progress.value.percent ?? 0
  return p > 0 ? p : 0
})

const indeterminate = computed(() => {
  return isDownloading.value && (progress.value.total === 0 || progress.value.percent === 0)
})

function stopDownload() {
  // 主进程侧没有独立的下载取消接口，手动置 downloading=false 等自然结束
  model.downloading.value = false
  ElMessage.info('已取消（下载进程会在 30s 超时后自动终止）')
}

async function importLocal() {
  const result = await window.api.model.importLocal()
  if (!result) return
  ElMessage.success(`导入成功！${(result.size / 1024 / 1024).toFixed(1)} MB`)
  await model.refresh()
}

/** 打开视频选择窗口 → 加载 → 进入对应擦除模式 */
async function pickAndGo(mode: 'fast' | 'ai' | 'ai-disabled') {
  if (mode === 'ai-disabled') {
    ElMessage.warning('未检测到 NVIDIA 显卡，AI 去字幕不可用。请使用快速擦除，或在带 NVIDIA 显卡的电脑上使用。')
    return
  }
  const p = await window.api.dialog.openVideo()
  if (p) await loadVideo(p, mode)
}

async function onDrop(e: DragEvent, mode: 'fast' | 'ai') {
  const files = e.dataTransfer?.files
  if (files && files.length > 0) {
    // Electron 环境下 File 对象带原生 path 属性（TS 类型未声明）
    const p = (files[0] as File & { path?: string }).path
    if (p) await loadVideo(p, mode)
    else ElMessage.error('无法获取拖拽文件的路径')
  }
}

async function loadVideo(filePath: string, mode: 'fast' | 'ai') {
  try {
    const name = filePath.split(/[/\\]/).pop()!
    // “reply was never sent” 多为主进程瞬时未响应（安全软件拦截 ffmpeg / 写入导致 IPC 回复丢失），自动重试一次
    let info
    try {
      info = await window.api.video.extractFrame(filePath)
    } catch (e) {
      if (!/reply was never sent/i.test((e as Error).message || '')) throw e
      info = await window.api.video.extractFrame(filePath)
    }
    const { width, height, framePath, duration, fps } = info
    if (!framePath) throw new Error('抽帧结果异常（framePath 缺失），请重启应用后重试')
    store.setVideo({ path: filePath, name, width, height, framePath, duration, fps })
    store.setEraseMode(mode)
    router.push('/erase')
  } catch (e) {
    ElMessage.error(`加载失败：${(e as Error).message}`)
  }
}

function openLink(url: string) {
  window.api.sys.openExternal(url)
}
</script>

<style scoped>
.home { max-width: 960px; margin: 0 auto; }

.hero { text-align: center; margin: 8px 0 24px; }
.hero h2 { margin: 0; font-size: 22px; color: #303133; }

.feature-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; }
.feature-card {
  background: #fff; border-radius: 14px; padding: 26px 24px;
  border: 1px solid #e4e7ed; cursor: pointer;
  transition: all 0.2s; display: flex; flex-direction: column;
  position: relative;
}
.feature-card:hover { transform: translateY(-2px); box-shadow: 0 6px 18px rgba(0, 0, 0, 0.08); }
.feature-card.fast:hover { border-color: var(--xp-primary); }
.feature-card.ai:hover { border-color: #7c4dff; }
.feature-card.translate:hover { border-color: #00b578; }
.feature-card.download:hover { border-color: #ff7d00; }

.card-icon {
  width: 56px; height: 56px; border-radius: 12px;
  display: flex; align-items: center; justify-content: center;
  margin-bottom: 14px;
}
.feature-card .card-icon { background: var(--xp-green-100); color: var(--xp-primary); }

.feature-card h3 {
  margin: 0 0 8px; font-size: 17px; color: #303133;
  display: flex; align-items: center; gap: 8px;
}
.feature-card p { margin: 0 0 14px; color: #606266; font-size: 13px; line-height: 1.6; flex: 1; }
.card-action { font-size: 13px; color: var(--xp-primary); font-weight: 500; }
.feature-card.ai .card-action { color: #7c4dff; }
.feature-card.disabled { opacity: 0.55; cursor: not-allowed; }
.feature-card.disabled:hover { transform: none; border-color: var(--el-border-color-lighter); box-shadow: none; }
.feature-card.translate .card-action { color: #00b578; }
.feature-card.download .card-action { color: #ff7d00; }

.ai-model-area { margin-top: 12px; }
.progress-wrap { margin-bottom: 10px; }
.progress-detail {
  margin-top: 6px; font-size: 12px; color: #8c9199;
  display: flex; align-items: center; gap: 8px;
}
.cancel-link { margin-left: auto; cursor: pointer; color: #94a9ff; font-size: 12px; }
.cancel-link:hover { color: var(--xp-primary); }
.btn-row { display: flex; gap: 8px; flex-wrap: wrap; }
.btn-row :deep(.el-button) { border-radius: 8px; }
</style>


