﻿<template>
  <div class="erase-root">
    <!-- ============ 批量视频列表 ============ -->
    <div v-if="batchList.length > 0" class="batch-sidebar">
      <div class="batch-header">
        <el-button size="small" link class="back-btn" @click="backToUpload">
          <el-icon><ArrowLeft /></el-icon> 返回
        </el-button>
        <h4>视频列表（{{ batchList.length }}）</h4>
        <div class="batch-tools">
          <el-tooltip content="继续添加视频">
            <el-button size="small" circle @click="pickMoreVideos"><el-icon><Plus /></el-icon></el-button>
          </el-tooltip>
          <el-tooltip content="清空列表">
            <el-button size="small" circle @click="clearBatchList" :disabled="batchProcessing">
              <el-icon><Delete /></el-icon>
            </el-button>
          </el-tooltip>
        </div>
      </div>

      <div class="batch-list">
        <div v-for="(item, i) in batchList" :key="item.path"
             class="batch-item"
             :class="{ active: currentVideoPath === item.path, done: item.done, error: item.error }"
             @click="selectBatchVideo(item)">
          <!-- 擦除进度：作为该视频条目的背景填充 -->
          <div v-if="typeof item.progress === 'number'" class="batch-item-progress"
               :style="{ width: item.progress + '%' }"></div>
          <div class="batch-item-thumb">
            <span class="batch-index">{{ i + 1 }}</span>
            <el-icon v-if="item.done" class="batch-ok" color="#67c23a"><CircleCheckFilled /></el-icon>
            <el-icon v-else-if="item.error" class="batch-err" color="#f56c6c"><WarningFilled /></el-icon>
            <el-icon v-else-if="item.recognizing" class="batch-spin" color="var(--xp-primary)"><Loading /></el-icon>
            <el-icon v-else-if="item.processing" class="batch-spin" color="#7c4dff"><Loading /></el-icon>
          </div>
          <div class="batch-item-info">
            <div class="batch-item-name" :title="item.name">{{ item.name }}</div>
            <div class="batch-item-meta">
              <span v-if="item.duration" class="batch-dur">{{ fmtDuration(item.duration) }}</span>
              <span v-if="item.regions?.length" class="batch-regions">· {{ item.regions.length }} 区</span>
              <span v-if="item.error" class="batch-err-msg">· {{ item.error }}</span>
              <span v-else-if="item.recognizing">· 识别中</span>
              <span v-else-if="item.processing">
                · 处理中<span v-if="typeof item.progress === 'number'"> {{ item.progress }}%</span>
              </span>
            </div>
          </div>
        </div>
      </div>

      <!-- 批量操作 -->
      <div class="batch-actions">
        <el-button size="small" type="primary" :loading="batchRecognizing"
                   :disabled="batchProcessing"
                   @click="batchRecognizeAll">
          <el-icon><MagicStick /></el-icon> 全部识别字幕
        </el-button>
        <el-button size="small" type="warning" :loading="batchProcessing"
                   :disabled="batchRecognizing"
                   @click="batchProcessAll">
          <el-icon><VideoPlay /></el-icon> 批量开始擦除
        </el-button>
      </div>
    </div>

    <!-- ============ 无视频：上传区 ============ -->
    <div v-if="batchList.length === 0 && !store.video" class="upload-area"
         @click="pickVideos"
         @dragover.prevent="dragOver = true"
         @dragleave.prevent="dragOver = false"
         @drop.prevent="onDrop">
      <div class="upload-inner" :class="{ hover: dragOver }">
        <el-icon :size="72" class="upload-icon" color="var(--xp-primary)"><UploadFilled /></el-icon>
        <h3>选择视频开始去字幕</h3>
        <p class="upload-tip">点击选择视频文件，或直接把视频拖到这里</p>
        <div class="upload-btns">
          <el-button type="primary" size="large" @click.stop="pickVideo">
            <el-icon><VideoPlay /></el-icon> 选择单个视频
          </el-button>
          <el-button size="large" @click.stop="pickVideos">
            <el-icon><Files /></el-icon> 批量选择视频
          </el-button>
        </div>
        <p class="upload-hint">支持 MP4、MKV、AVI、MOV、WMV、FLV、WebM 等格式</p>
      </div>
    </div>

    <!-- ============ 有视频：原有的擦除界面 ============ -->
    <div class="erase" v-if="store.video">
      <!-- 左侧：视频预览 + 框选 -->
      <div class="left-panel">
        <div v-if="batchList.length === 0" class="single-back-bar">
          <el-button size="small" link @click="backToUpload">
            <el-icon><ArrowLeft /></el-icon> 返回上传视频
          </el-button>
          <span class="single-back-title">{{ store.video.name }}</span>
        </div>
        <div class="video-viewport" ref="viewportRef"
             :class="{ pan: isPan, grabbing: panning }"
             @mousedown="onViewportMouseDown">
          <div class="video-stage" ref="stageRef"
               :style="{ width: displayW + 'px', height: displayH + 'px' }">
            <video v-if="videoUrl && !videoFailed"
                   ref="videoRef"
                   class="preview-video"
                   :src="videoUrl"
                   preload="auto"
                   @dragstart.prevent
                   @loadedmetadata="onLoadedMetadata"
                   @timeupdate="onTimeUpdate"
                   @play="playing = true"
                   @pause="playing = false"
                   @error="onVideoError" />
          <!-- 播放失败回退：静帧预览（擦除功能不受影响） -->
          <img v-else-if="frameDataUrl"
               :src="frameDataUrl"
               class="preview-video"
               draggable="false" />
          <div v-else class="preview-missing">视频与帧预览均不可用</div>
          <canvas ref="overlayRef" class="overlay-canvas"
                  :style="{ width: displayW + 'px', height: displayH + 'px' }"
                  @mousedown.prevent="startDraw"
                  @mousemove="onDraw"
                  @mouseup="endDraw"
                  @mouseleave="endDraw"
                  @dragstart.prevent />
          </div>
        </div>

        <!-- 播放控制条（静帧回退模式下隐藏） -->
        <div v-if="!videoFailed" class="player-bar">
          <button class="play-btn" @click="togglePlay" :title="playing ? '暂停 (空格)' : '播放 (空格)'">
            <svg v-if="playing" viewBox="0 0 24 24" fill="currentColor" width="20" height="20">
              <rect x="6" y="4" width="4" height="16" rx="1" />
              <rect x="14" y="4" width="4" height="16" rx="1" />
            </svg>
            <svg v-else viewBox="0 0 24 24" fill="currentColor" width="20" height="20">
              <path d="M8 5v14l11-7z" />
            </svg>
          </button>
          <span class="time-text">{{ formatTime(currentTime) }} / {{ formatTime(duration) }}</span>
          <el-slider class="seek-slider" v-model="currentTime" :min="0" :max="duration || 1"
                     :step="0.05" :format-tooltip="formatTime" @input="onSeek" />
          <div class="zoom-box">
            <el-button size="small" circle @click="zoomStep(-20)"><el-icon><ZoomOut /></el-icon></el-button>
            <el-button size="small" circle @click="zoomStep(20)"><el-icon><ZoomIn /></el-icon></el-button>
          </div>
          <el-tooltip :content="panMode ? '拖动模式：点击切换回框选' : '框选模式（按住空格可临时拖动画面）'">
            <el-button circle size="small" :type="panMode ? 'primary' : 'default'" @click="panMode = !panMode">
              <el-icon><Rank v-if="panMode" /><Crop v-else /></el-icon>
            </el-button>
          </el-tooltip>
        </div>

        <!-- 视频下方：最近擦除记录 -->
        <div class="video-actions">
          <div class="rec-head">
            <span class="rec-label">最近擦除</span>
            <span v-if="history.length" class="rec-count">{{ history.length }} 条</span>
            <el-button link size="small" class="rec-open-latest"
                       @click="openOutput"
                       :disabled="!store.result?.output && !store.outputPath">
              <el-icon><FolderOpened /></el-icon><span>打开最新</span>
            </el-button>
            <el-button v-if="history.length" link size="small" class="rec-clear" @click="clearHistory">
              <el-icon><Delete /></el-icon><span>清空</span>
            </el-button>
          </div>
          <div v-if="history.length" class="rec-list">
            <div v-for="h in history" :key="h.output" class="rec-item"
                 @click="openPath(h.output)" :title="h.name + '（点击打开文件）'">
              <el-tag size="small" :type="h.mode === 'ai' ? 'warning' : 'info'" effect="plain" class="rec-mode">
                {{ h.mode === 'ai' ? 'AI' : '快速' }}
              </el-tag>
              <span class="rec-name">{{ h.name }}</span>
              <span class="rec-meta">
                <span v-if="h.durationSec != null" class="rec-dur">{{ fmtDuration(h.durationSec) }}</span>
                <span class="rec-time">{{ h.timeText }}</span>
              </span>
              <el-icon class="rec-go"><FolderOpened /></el-icon>
            </div>
          </div>
          <span v-else class="rec-empty">暂无擦除记录，完成一次擦除后会显示在这里</span>
        </div>
      </div>

      <!-- 右侧：操作面板 -->
      <div class="right-panel">
        <!-- 擦除模式 -->
        <div class="section">
          <h4>擦除模式</h4>
          <el-radio-group v-model="mode" :disabled="store.processing">
            <el-radio-button value="fast">快速擦除</el-radio-button>
            <el-radio-button value="ai" :disabled="!gpuChecked || !hasNvidia">
              AI 擦除
              <el-tag v-if="!gpuChecked" size="small" type="info">检测中</el-tag>
              <el-tag v-else-if="!hasNvidia" size="small" type="warning">需要 NVIDIA 显卡</el-tag>
            </el-radio-button>
          </el-radio-group>
          <div class="mode-desc">
            {{ mode === 'fast'
              ? '像素修复，无需模型，速度快。每个区域可设独立时间段。'
              : hasNvidia
                ? '深度模型修复（STTN 多帧联合推理），动态字幕效果更佳。'
                : '当前电脑未检测到 NVIDIA 显卡，AI 擦除需要 CUDA 加速引擎。请使用快速擦除。' }}
          </div>
          <div v-if="mode === 'ai'" class="traj-toggle">
            <el-checkbox v-model="trajectoryMode" :disabled="store.processing">
              动态轨迹模式（飘动水印）
            </el-checkbox>
            <div v-if="trajectoryMode" class="traj-tip">
              开启后在当前播放时间画框 = 记录一个关键帧；拖到新时间再画框，
              擦除框会随时间在关键帧之间自动移动，适合位置飘动的水印/贴片。
              STTN 时序联合推理，适合动态字幕和水印。
            </div>
          </div>
        </div>

        <!-- 已选区域列表 -->
        <div class="section">
          <div class="section-head">
            <h4>擦除区域（{{ rects.length }}）</h4>
            <div>
              <el-button size="small" text type="primary" :loading="detecting" :disabled="store.processing"
                         @click="detectSubtitles">
                <el-icon v-if="!detecting"><MagicStick /></el-icon>
                {{ detecting ? '识别中...' : '自动识别字幕' }}
              </el-button>
              <el-button size="small" text type="primary" :disabled="rects.length === 0 || store.processing"
                         @click="previewTrajectory">
                <el-icon><View /></el-icon> 轨迹预览
              </el-button>
              <el-button size="small" text @click="clearRects" :disabled="rects.length === 0">清空</el-button>
            </div>
          </div>
          <div v-if="rects.length === 0" class="empty-tip">
            在视频上按住鼠标拖动即可框选区域（框选时自动暂停）
          </div>
          <div v-for="(r, i) in rects" :key="i" class="rect-item" :class="{ traj: r.keyframes?.length }">
            <div class="rect-head">
              <span class="rect-badge" :class="{ traj: r.keyframes?.length }">#{{ i + 1 }}</span>
              <span v-if="r.keyframes?.length" class="rect-coords">
                动态轨迹 · {{ r.keyframes.length }} 个关键帧
              </span>
              <span v-else class="rect-coords">{{ Math.round(r.x) }},{{ Math.round(r.y) }} · {{ Math.round(r.w) }}×{{ Math.round(r.h) }}</span>
              <el-icon class="close" @click="removeRect(i)"><Close /></el-icon>
            </div>
            <template v-if="r.keyframes?.length">
              <div v-for="(k, ki) in r.keyframes" :key="ki" class="kf-item">
                <span class="kf-time" title="点击跳转到该时间" @click="seekTo(k.t)">{{ formatTime(k.t) }}</span>
                <span class="kf-coords">{{ Math.round(k.x) }},{{ Math.round(k.y) }} · {{ Math.round(k.w) }}×{{ Math.round(k.h) }}</span>
                <el-icon class="close" @click="removeKeyframe(ki)"><Close /></el-icon>
              </div>
              <div class="kf-hint">拖动进度条到新时间后画框可追加关键帧</div>
            </template>
            <div v-else class="rect-time">
              <span class="time-label">时间</span>
              <el-input-number v-model="r.timeStart" :min="0" :max="maxEnd" :step="0.5" size="small"
                               controls-position="right" :disabled="store.processing" />
              <span class="time-sep">→</span>
              <el-input-number v-model="r.timeEnd" :min="0" :max="maxEnd" :step="0.5" size="small"
                               controls-position="right" :disabled="store.processing" />
              <span class="time-hint">0 = 全片</span>
            </div>
          </div>
        </div>

        <!-- 擦除参数 -->
        <div class="section">
          <template v-if="mode === 'ai'">
            <!-- 引擎选择（并列按钮 + hover tooltip） -->
            <h4>引擎</h4>
            <div class="engine-row">
              <el-tooltip placement="top" :show-after="400" content="多帧联合推理：利用前后帧信息填补被遮掉的字幕，有时间一致性，效果最好。GPU 必需。">
                <el-button v-if="aiEngine !== 'sttn'" text class="engine-btn" @click="aiEngine = 'sttn'" :disabled="store.processing">STTN（推荐）</el-button>
                <el-button v-else class="engine-btn primary" :disabled="store.processing">STTN（推荐）</el-button>
              </el-tooltip>
              <el-tooltip placement="top" :show-after="400" content="逐帧单图修复：每帧独立用 LaMa 大遮罩模型修复，速度快但逐帧间可能有轻微抖动。">
                <el-button v-if="aiEngine !== 'lama'" text class="engine-btn" @click="aiEngine = 'lama'" :disabled="store.processing">LaMa</el-button>
                <el-button v-else class="engine-btn primary" :disabled="store.processing">LaMa</el-button>
              </el-tooltip>
            </div>

            <!-- STTN 参数（默认折叠，选 STTN 时才显示） -->
            <el-collapse v-show="aiEngine === 'sttn'" class="param-collapse">
              <el-collapse-item title="STTN 设置" name="sttn">
                <div class="preset-row">
                  <span class="param-name">运行档位</span>
                  <div class="preset-btns">
                    <el-button size="small" :type="aiPreset === 'turbo' ? 'primary' : 'default'" @click="applyAiPreset('turbo')">速度优先</el-button>
                    <el-button size="small" :type="aiPreset === 'quality' ? 'primary' : 'default'" @click="applyAiPreset('quality')">质量优先</el-button>
                  </div>
                </div>
                <div class="param-line">
                  <span class="param-name">参数帧步长</span>
                  <el-slider v-model="settingsStore.aiNeighborStride" :min="2" :max="10" :step="1" size="small"
                             @change="settingsStore.save()" />
                  <span class="param-num">{{ settingsStore.aiNeighborStride }}</span>
                </div>
                <div class="param-line">
                  <span class="param-name">参考帧数量</span>
                  <el-slider v-model="settingsStore.aiMaxRef" :min="4" :max="30" :step="1" size="small"
                             @change="settingsStore.save()" />
                  <span class="param-num">{{ settingsStore.aiMaxRef }}</span>
                </div>
                <div class="param-line">
                  <span class="param-name">最大同时处理的帧数量</span>
                  <el-slider v-model="settingsStore.aiClipGap" :min="10" :max="80" :step="5" size="small"
                             @change="settingsStore.save()" />
                  <span class="param-num">{{ settingsStore.aiClipGap }}</span>
                </div>
              </el-collapse-item>
            </el-collapse>

            <!-- LaMa 参数（默认折叠，选 LaMa 时才显示） -->
            <el-collapse v-show="aiEngine === 'lama'" class="param-collapse">
              <el-collapse-item title="LaMa 设置" name="lama">
                <div class="param-line">
                  <span class="param-name">遮罩阈值</span>
                  <el-slider v-model="settingsStore.lamaMaskThreshold" :min="30" :max="200" :step="5" size="small"
                             @change="settingsStore.save()" />
                  <span class="param-num">{{ settingsStore.lamaMaskThreshold }}</span>
                </div>
                <div class="param-line">
                  <span class="param-name">遮罩腐蚀迭代</span>
                  <el-slider v-model="settingsStore.lamaErodeIter" :min="0" :max="6" :step="1" size="small"
                             @change="settingsStore.save()" />
                  <span class="param-num">{{ settingsStore.lamaErodeIter }}</span>
                </div>
                <div class="param-line">
                  <span class="param-name">遮罩膨胀迭代</span>
                  <el-slider v-model="settingsStore.lamaDilateIter" :min="0" :max="6" :step="1" size="small"
                             @change="settingsStore.save()" />
                  <span class="param-num">{{ settingsStore.lamaDilateIter }}</span>
                </div>
              </el-collapse-item>
            </el-collapse>
          </template>

          <!-- 字幕检测设置（默认折叠） -->
          <el-collapse class="param-collapse">
            <el-collapse-item :title="'字幕检测设置'" :name="'ocr'">
              <div class="param-line">
                <span class="param-name">允许的像素偏移量</span>
                <el-slider v-model="settingsStore.ocrPadPx" :min="0" :max="40" :step="1" size="small"
                           @change="settingsStore.save()" />
                <span class="param-num">{{ settingsStore.ocrPadPx }}px</span>
              </div>
              <div class="param-line">
                <span class="param-name">字幕时间轴前后帧数</span>
                <el-slider v-model="settingsStore.timePadFrames" :min="0" :max="10" :step="1" size="small"
                           @change="settingsStore.save()" />
                <span class="param-num">{{ settingsStore.timePadFrames }}帧</span>
              </div>
              <div v-if="mode === 'fast'" class="param-line">
                <span class="param-name">遮罩外扩</span>
                <el-slider v-model="settingsStore.fastPadPx" :min="0" :max="40" :step="1" size="small"
                           @change="settingsStore.save()" />
                <span class="param-num">{{ settingsStore.fastPadPx }}px</span>
              </div>
            </el-collapse-item>
          </el-collapse>
        </div>

        <!-- 操作 -->
        <div class="section actions-section">
          <el-button type="primary" size="large" :loading="store.processing"
                     :disabled="rects.length === 0"
                     @click="startProcess">
            {{ store.processing ? '处理中...' : '开始擦除' }}
          </el-button>
          <el-button size="large" :disabled="!store.processing" @click="cancelProcess">取消</el-button>
        </div>

        <!-- 擦除进度：进度条不单独显示，批量模式下作为视频列表项背景；单视频模式仅保留文字提示 -->
        <div v-if="store.processing && batchList.length === 0" class="section">
          <div v-if="mode === 'fast'" class="progress-msg">快速擦除中... {{ fastPercent }}%</div>
          <div v-else class="progress-msg">{{ aiProgress.message || 'AI 推理中...' }}</div>
        </div>

        <!-- 实时日志 -->
        <div class="section">
          <div class="log-header">
            <h4>实时日志</h4>
            <el-button link size="small" @click="store.clearLogs()">清空</el-button>
          </div>
          <div class="log-box" ref="logBoxRef">
            <div v-for="(line, i) in store.progressLogs" :key="i" class="log-line">{{ line }}</div>
          </div>
        </div>
      </div>
    </div>

    <!-- 轨迹预览弹窗 -->
    <el-dialog v-model="previewVisible" title="轨迹预览" width="900px" top="6vh">
      <div class="preview-tip">红框 = 静态区域 · 橙框 = 动态轨迹在该时间的插值位置。确认框能覆盖水印的全部移动轨迹。</div>
      <div class="preview-grid">
        <div v-for="f in previewFrames" :key="f.t" class="preview-frame">
          <div class="frame-wrap">
            <img :src="f.url" class="frame-img" draggable="false" />
            <canvas class="preview-overlay-canvas" :data-t="f.t"></canvas>
          </div>
          <span class="frame-time">{{ formatTime(f.t) }}</span>
        </div>
      </div>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted, nextTick, computed, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  Close, VideoPlay, VideoPause, ZoomIn, ZoomOut, Rank, Crop, MagicStick,
  FolderOpened, Delete, View, Plus, CircleCheckFilled, WarningFilled, Loading,
  UploadFilled, Files, ArrowLeft,
} from '@element-plus/icons-vue'
import { useVideoStore } from '@/stores/video'
import { useSettingsStore } from '@/stores/settings'
import { useLicenseStore } from '@/stores/license'

const store = useVideoStore()
const settingsStore = useSettingsStore()
const lic = useLicenseStore()

// ==================== 批量相关类型与状态 ====================
interface BatchItem {
  path: string
  name: string
  width?: number
  height?: number
  duration?: number
  fps?: number
  framePath?: string
  regions?: Array<{ x: number; y: number; w: number; h: number; timeStart?: number; timeEnd?: number }>
  done?: boolean
  processing?: boolean
  recognizing?: boolean
  /** 0-100 擦除进度：显示为该视频条目的背景填充 */
  progress?: number
  error?: string
  output?: string
}

const batchList = ref<BatchItem[]>([])
const currentVideoPath = ref<string | null>(null)
const batchRecognizing = ref(false)
const batchProcessing = ref(false)
const dragOver = ref(false)

function fmtDuration(sec: number): string {
  if (!sec) return ''
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return `${m}分${s}秒`
}

async function pickVideo() {
  const p = await window.api.dialog.openVideo()
  if (p) await loadSingleVideo(p)
}

async function pickVideos() {
  const paths: string[] = await window.api.dialog.openVideos()
  if (paths && paths.length > 0) {
    await addBatchVideos(paths)
  }
}

async function pickMoreVideos() {
  await pickVideos()
}

async function onDrop(e: DragEvent) {
  dragOver.value = false
  const files = e.dataTransfer?.files
  if (files && files.length > 0) {
    const paths: string[] = []
    for (const f of Array.from(files)) {
      const p = (f as File & { path?: string }).path
      if (p) paths.push(p)
    }
    if (paths.length === 1) {
      await loadSingleVideo(paths[0])
    } else if (paths.length > 1) {
      await addBatchVideos(paths)
    } else {
      ElMessage.error('无法获取拖拽文件的路径')
    }
  }
}

/** 加载单个视频到擦除界面 */
async function loadSingleVideo(filePath: string) {
  try {
    const name = filePath.split(/[/\\]/).pop()!
    let info
    try {
      info = await window.api.video.extractFrame(filePath)
    } catch (e) {
      if (!/reply was never sent/i.test((e as Error).message || '')) throw e
      info = await window.api.video.extractFrame(filePath)
    }
    const { width, height, framePath, duration, fps } = info
    if (!framePath) throw new Error('抽帧结果异常')
    store.setVideo({ path: filePath, name, width, height, framePath, duration, fps })
    currentVideoPath.value = filePath
  } catch (e) {
    ElMessage.error(`加载失败：${(e as Error).message}`)
  }
}

/** 批量加载视频 */
async function addBatchVideos(paths: string[]) {
  const extRe = /\.(mp4|mkv|avi|mov|wmv|flv|webm)$/i
  const valid = paths.filter((p) => extRe.test(p))
  if (valid.length === 0) {
    ElMessage.warning('没有找到支持的视频格式')
    return
  }

  ElMessage.info(`正在加载 ${valid.length} 个视频...`)

  let loaded = 0
  for (const p of valid) {
    // 去重
    if (batchList.value.some((b) => b.path === p)) continue
    try {
      const name = p.split(/[/\\]/).pop()!
      let info
      try { info = await window.api.video.extractFrame(p) } catch {
        info = await window.api.video.extractFrame(p)
      }
      const item: BatchItem = {
        path: p, name,
        width: info.width, height: info.height,
        duration: info.duration, fps: info.fps,
        framePath: info.framePath,
      }
      batchList.value.push(item)
      loaded++
    } catch (e) {
      batchList.value.push({ path: p, name: p.split(/[/\\]/).pop()!, error: (e as Error).message })
    }
  }
  ElMessage.success(`已加载 ${loaded} 个视频`)

  // 自动选中第一个未完成的视频
  const firstPending = batchList.value.find((b) => !b.done && !b.error)
  if (firstPending) selectBatchVideo(firstPending)
}

function selectBatchVideo(item: BatchItem) {
  // 切换前先把当前视频手动框选的区域保存回 batchList，避免切换后丢失
  syncCurrentRegionsToBatch()
  currentVideoPath.value = item.path
  store.setVideo({
    path: item.path,
    name: item.name,
    width: item.width || 1920,
    height: item.height || 1080,
    framePath: item.framePath || '',
    duration: item.duration,
    fps: item.fps,
  })
  // 同步已识别的区域到当前 rects
  nextTick(() => {
    rects.value = (item.regions || []).map((r) => ({ ...r }))
    redraw()
  })
}

function clearBatchList() {
  batchList.value = []
  store.reset()
  currentVideoPath.value = null
}

/** 返回上传视频页 */
function backToUpload() {
  batchList.value = []
  store.reset()
  currentVideoPath.value = null
}

/** 保存当前视频的区域到 batchList */
function syncCurrentRegionsToBatch() {
  if (!currentVideoPath.value) return
  const item = batchList.value.find((b) => b.path === currentVideoPath.value)
  if (item) item.regions = rects.value.map((r) => ({
    x: r.x, y: r.y, w: r.w, h: r.h,
    timeStart: r.timeStart, timeEnd: r.timeEnd,
  }))
}

/** 批量识别字幕：逐个视频调用 OCR */
async function batchRecognizeAll() {
  const pending = batchList.value.filter((b) => !b.done && !b.error)
  if (pending.length === 0) {
    ElMessage.info('没有可识别的视频')
    return
  }
  batchRecognizing.value = true
  let okCount = 0
  let failCount = 0
  for (const item of pending) {
    if (item.error || item.done) continue
    item.recognizing = true
    try {
      const result = await window.api.sttn.detectSubtitles(item.path, {
        padX: settingsStore.ocrPadPx,
        padY: settingsStore.ocrPadPx,
        timePadFrames: settingsStore.timePadFrames,
      })
      if (result.ok && result.regions?.length) {
        item.regions = result.regions.map((r: any) => ({
          x: Math.max(0, Math.min((item.width || 1920) - 2, Math.round(r.x))),
          y: Math.max(0, Math.min((item.height || 1080) - 2, Math.round(r.y))),
          w: Math.max(2, Math.min(item.width || 1920, Math.round(r.w))),
          h: Math.max(2, Math.min(item.height || 1080, Math.round(r.h))),
          timeStart: r.timeStart,
          timeEnd: r.timeEnd,
        }))
        okCount++
      } else {
        item.regions = []
        // 不标记 error，让用户可以手动框选后再擦除
      }
    } catch (e) {
      item.error = (e as Error).message
      failCount++
    } finally {
      item.recognizing = false
    }
  }
  batchRecognizing.value = false
  ElMessage.success(`识别完成：${okCount} 个成功，${failCount} 个失败`)

  // 如果当前选中的视频刚被识别，同步到界面
  if (currentVideoPath.value) {
    const cur = batchList.value.find((b) => b.path === currentVideoPath.value)
    if (cur && cur.regions) {
      rects.value = cur.regions.map((r) => ({ ...r }))
      redraw()
    }
  }
}

/** 批量开始擦除：逐个视频执行 */
async function batchProcessAll() {
  // 先把当前编辑的视频的最新 rects 同步过去（可能是手动框选的）
  syncCurrentRegionsToBatch()

  const pending = batchList.value.filter((b) => !b.done && !b.error && b.regions && b.regions.length > 0)
  if (pending.length === 0) {
    ElMessage.warning('没有可擦除的视频（需要先识别字幕或手动框选区域）')
    return
  }

  batchProcessing.value = true
  store.addLog(`\n========== 开始批量处理（${pending.length} 个视频）==========`)
  let okCount = 0
  let failCount = 0

  for (const item of pending) {
    if (!item.regions || item.regions.length === 0) continue
    item.processing = true
    item.progress = 0
    activeProgressPath.value = item.path

    store.addLog(`\n===== 处理视频：${item.name} =====`)
    store.addLog(`区域数：${item.regions.length}`)

    const taskStart = Date.now()
    const rects = item.regions
    const output = resolveBatchOutput(item.name)

    try {
      let result
      if (mode.value === 'fast') {
        store.addLog(`开始快速擦除...`)
        result = await window.api.fastErase.run(item.path, rects.map(boxOfSimple), output, { pad: settingsStore.fastPadPx })
      } else {
        store.addLog(`开始 AI 擦除（${aiEngine.value === 'lama' ? 'LaMa' : 'STTN'}）...`)
        result = await window.api.aiErase.run(item.path, rects.map(boxOfSimple), output || '', {
          neighborStride: settingsStore.aiNeighborStride,
          maxRef: settingsStore.aiMaxRef,
          clipGap: settingsStore.aiClipGap,
          engine: aiEngine.value,
        })
      }

      if (result.ok) {
        const dur = (Date.now() - taskStart) / 1000
        item.done = true
        item.progress = 100
        item.output = result.output
        okCount++
        pushToHistory(result.output, mode.value, dur, item.name)
        store.addLog(`${item.name} 完成！耗时 ${dur.toFixed(1)}s → ${result.output}`)
      } else {
        item.error = result.error || '未知错误'
        item.progress = undefined
        failCount++
        store.addLog(`${item.name} 失败：${result.error}`)
      }
    } catch (e) {
      item.error = (e as Error).message
      item.progress = undefined
      failCount++
      store.addLog(`${item.name} 异常：${(e as Error).message}`)
    } finally {
      item.processing = false
    }
  }

  activeProgressPath.value = ''
  batchProcessing.value = false
  store.addLog(`\n========== 批量处理完成：成功 ${okCount}，失败 ${failCount} ==========`)
  ElMessage[failCount > 0 ? 'warning' : 'success'](`批量处理完成：${okCount} 成功，${failCount} 失败`)
}

function boxOfSimple(r: { x: number; y: number; w: number; h: number; timeStart?: number; timeEnd?: number }) {
  return { x: r.x, y: r.y, w: r.w, h: r.h, timeStart: r.timeStart, timeEnd: r.timeEnd }
}

function resolveBatchOutput(name: string): string | undefined {
  const base = name.replace(/\.[^.]+$/, '')
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const ext = mode.value === 'fast' ? '去水印' : 'AI修复'
  const filename = `${base}_${ext}_${stamp}.mp4`
  if (settingsStore.outputDir) {
    return `${settingsStore.outputDir}\\${filename}`
  }
  return undefined // 让主进程用默认
}

// ==================== 以下为原有的单个视频擦除逻辑（完全保留） ====================
interface Keyframe { t: number; x: number; y: number; w: number; h: number }

interface Rect {
  x: number; y: number; w: number; h: number
  timeStart?: number
  timeEnd?: number
  keyframes?: Keyframe[]
}

const viewportRef = ref<HTMLElement | null>(null)
const stageRef = ref<HTMLElement | null>(null)
const overlayRef = ref<HTMLCanvasElement | null>(null)
const videoRef = ref<HTMLVideoElement | null>(null)
const logBoxRef = ref<HTMLElement | null>(null)

const mode = ref<'fast' | 'ai'>(store.eraseMode)
watch(mode, (m) => store.setEraseMode(m))

// GPU 能力（决定 AI 擦除是否可用）
const hasNvidia = ref(false)
const gpuChecked = ref(false)

// AI 引擎选择
const aiEngine = ref<'sttn' | 'lama'>(localStorage.getItem('vsr.aiEngine') as 'sttn' | 'lama' || 'sttn')
watch(aiEngine, (e) => localStorage.setItem('vsr.aiEngine', e))

// AI 擦除档位：速度优先（stride=5 / maxref=5）vs 质量优先（stride=5 / maxref=10）
// 注意 neighbor_stride 影响 attention 序列长度（O(n²)），默认 5 是速度/质量平衡点，不要调大
const aiPreset = computed<'turbo' | 'quality' | 'custom'>(() => {
  const s = settingsStore.aiNeighborStride, m = settingsStore.aiMaxRef
  if (s === 5 && m <= 5) return 'turbo'
  if (s === 5 && m >= 10) return 'quality'
  return 'custom'
})
function applyAiPreset(p: 'turbo' | 'quality') {
  if (p === 'turbo') { settingsStore.aiNeighborStride = 5; settingsStore.aiMaxRef = 5 }
  else { settingsStore.aiNeighborStride = 5; settingsStore.aiMaxRef = 10 }
  settingsStore.save()
}

const rects = ref<Rect[]>([])
const drawing = ref(false)
const currentRect = ref<Rect | null>(null)

const trajectoryMode = ref(false)
const trajRect = computed(() => rects.value.find((r) => r.keyframes?.length) || null)

function trajRectAt(kfs: Keyframe[], t: number): Keyframe {
  const sorted = [...kfs].sort((a, b) => a.t - b.t)
  if (t <= sorted[0].t) return sorted[0]
  if (t >= sorted[sorted.length - 1].t) return sorted[sorted.length - 1]
  for (let j = 0; j < sorted.length - 1; j++) {
    const a = sorted[j]
    const b = sorted[j + 1]
    if (t >= a.t && t <= b.t) {
      const f = b.t - a.t < 1e-6 ? 0 : (t - a.t) / (b.t - a.t)
      return { t, x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, w: a.w + (b.w - a.w) * f, h: a.h + (b.h - a.h) * f }
    }
  }
  return sorted[sorted.length - 1]
}

function updateTrajMeta(traj: Rect) {
  const ks = traj.keyframes!
  traj.timeStart = Math.max(0, Math.round((ks[0].t - 0.1) * 20) / 20)
  traj.timeEnd = Math.round((ks[ks.length - 1].t + 0.1) * 20) / 20
  traj.x = Math.min(...ks.map((k) => k.x))
  traj.y = Math.min(...ks.map((k) => k.y))
  traj.w = Math.max(...ks.map((k) => k.x + k.w)) - traj.x
  traj.h = Math.max(...ks.map((k) => k.y + k.h)) - traj.y
}

function addKeyframe(box: { x: number; y: number; w: number; h: number }) {
  const t = Math.round(currentTime.value * 20) / 20
  let traj = trajRect.value
  if (!traj) { traj = { x: box.x, y: box.y, w: box.w, h: box.h, keyframes: [] }; rects.value.push(traj) }
  const list = traj.keyframes!
  const idx = list.findIndex((k) => Math.abs(k.t - t) < 0.05)
  if (idx >= 0) list[idx] = { t, ...box }
  else list.push({ t, ...box })
  list.sort((a, b) => a.t - b.t)
  updateTrajMeta(traj)
  redraw()
}

function removeKeyframe(idx: number) {
  const traj = trajRect.value
  if (!traj) return
  traj.keyframes!.splice(idx, 1)
  if (!traj.keyframes!.length) rects.value.splice(rects.value.indexOf(traj), 1)
  else updateTrajMeta(traj)
  redraw()
}

function seekTo(t: number) {
  const v = videoRef.value
  if (v) v.currentTime = Math.max(0, t)
  else currentTime.value = t
}

const videoUrl = ref('')
const videoFailed = ref(false)
const frameDataUrl = ref('')
const playing = ref(false)
const duration = ref(0)
const currentTime = ref(0)

const zoomPercent = ref(100)
const fitScale = ref(1)
const displayW = ref(0)
const displayH = ref(0)
const panMode = ref(false)
const spaceHeld = ref(false)
const panning = ref(false)
const isPan = computed(() => panMode.value || spaceHeld.value)

const pixelZoom = computed(() => {
  const vw = store.video?.width || 1
  const vh = store.video?.height || 1
  const fit = Math.min((viewportRef.value?.clientWidth || vw) / vw, (viewportRef.value?.clientHeight || vh) / vh) || 1
  return Math.min(300, Math.max(50, Math.round((1 / fit) * 100)))
})
void pixelZoom

watch(zoomPercent, () => nextTick(updateStageSize))
watch(currentTime, () => redraw())

function zoomStep(delta: number) {
  zoomPercent.value = Math.min(300, Math.max(50, zoomPercent.value + delta))
}

const maxEnd = computed(() => {
  const d = duration.value || store.video?.duration || 0
  return d > 0 ? d : 99999
})

const fastPercent = ref(0)
const aiProgress = ref<{ message: string; percent?: number }>({ message: '' })
/** 正在擦除的视频路径：用于把进度事件定位到批量列表对应的条目 */
const activeProgressPath = ref('')

/** 把当前进度写到对应视频条目（批量模式下显示为条目背景） */
function applyProgress(pct: number) {
  const path = activeProgressPath.value || currentVideoPath.value
  if (!path) return
  const item = batchList.value.find((b) => b.path === path)
  if (item) item.progress = Math.max(0, Math.min(100, Math.round(pct)))
}

let logUnsubscribe: (() => void) | null = null
let progressUnsubscribe: (() => void) | null = null
let aiProgressUnsubscribe: (() => void) | null = null
let eventsBound = false

async function initVideo() {
  if (!store.video) return

  // 清掉旧视频的状态
  videoUrl.value = ''
  videoFailed.value = false
  frameDataUrl.value = ''
  playing.value = false
  duration.value = store.video.duration || 0
  currentTime.value = 0
  rects.value = []
  fastPercent.value = 0
  aiProgress.value = { message: '' }

  try { videoUrl.value = await window.api.media.fileUrl(store.video.path) }
  catch (e) { ElMessage.error(`视频地址获取失败：${(e as Error).message}`) }

  // 订阅 sidecar 日志 / 进度（先取消旧的）
  if (logUnsubscribe) { logUnsubscribe(); logUnsubscribe = null }
  if (progressUnsubscribe) { progressUnsubscribe(); progressUnsubscribe = null }
  if (aiProgressUnsubscribe) { aiProgressUnsubscribe(); aiProgressUnsubscribe = null }

  await window.api.sttn.subscribeLog()
  logUnsubscribe = window.api.onLog((data: string) => {
    const lines = data.split(/\r?\n/)
    for (const line of lines) { if (line.trim()) store.addLog(line) }
    scrollLog()
  })
  progressUnsubscribe = window.api.onFastEraseProgress(({ percent }) => {
    fastPercent.value = percent
    applyProgress(percent)
    if (percent > 0 && percent % 10 === 0) store.addLog(`快速擦除进度 ${percent}%`)
  })
  aiProgressUnsubscribe = window.api.onAiEraseProgress(({ message, percent }) => {
    aiProgress.value = { message, percent }
    if (typeof percent === 'number') applyProgress(percent)
    if (message) store.addLog(message)
  })

  // 事件监听（只绑定一次）
  if (!eventsBound) {
    window.addEventListener('resize', updateStageSize)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    eventsBound = true
  }

  // 初始化 canvas 和 stage
  await nextTick()
  updateStageSize()
  const canvas = overlayRef.value
  if (canvas) {
    canvas.width = store.video.width
    canvas.height = store.video.height
    redraw()
  }
}

onMounted(async () => {
  await initVideo()
  // GPU 检测（缓存值，很快）
  try {
    const gi = await window.api.sys.gpuInfo()
    hasNvidia.value = gi.hasNvidia
  } catch {}
  gpuChecked.value = true
  // 如果当前选了 AI 但无 GPU，自动切回快速擦除
  if (!hasNvidia.value && mode.value === 'ai') {
    mode.value = 'fast'
  }
})

// 监听 video 变化（从空上传区导入 / 批量列表切换）
watch(() => store.video?.path, async () => {
  await initVideo()
  // 同步批量列表中已有的 regions（手动/自动识别过的区域）
  if (!store.video) return
  const item = batchList.value.find((b) => b.path === store.video!.path)
  if (item?.regions?.length && rects.value.length === 0) {
    rects.value = item.regions.map((r) => ({ ...r }))
    nextTick(() => redraw())
  }
})

onUnmounted(() => {
  window.removeEventListener('resize', updateStageSize)
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('keyup', onKeyUp)
  stopPan()
  if (logUnsubscribe) logUnsubscribe()
  if (progressUnsubscribe) progressUnsubscribe()
  if (aiProgressUnsubscribe) aiProgressUnsubscribe()
})

function onKeyDown(e: KeyboardEvent) {
  if (e.code !== 'Space') return
  const t = e.target as HTMLElement | null
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
  e.preventDefault()
  spaceHeld.value = true
}
function onKeyUp(e: KeyboardEvent) { if (e.code === 'Space') spaceHeld.value = false }

function onViewportMouseDown(e: MouseEvent) {
  if (!isPan.value || e.button !== 0) return
  e.preventDefault()
  beginPan(e)
}
function beginPan(e: MouseEvent) {
  const viewport = viewportRef.value
  if (!viewport) return
  panning.value = true
  const startX = e.clientX; const startY = e.clientY
  const startL = viewport.scrollLeft; const startT = viewport.scrollTop
  const move = (ev: MouseEvent) => { viewport.scrollLeft = startL - (ev.clientX - startX); viewport.scrollTop = startT - (ev.clientY - startY) }
  const up = () => { panning.value = false; window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up) }
  window.addEventListener('mousemove', move); window.addEventListener('mouseup', up)
}
function stopPan() { panning.value = false }

function scrollLog() { nextTick(() => { if (logBoxRef.value) logBoxRef.value.scrollTop = logBoxRef.value.scrollHeight }) }

function updateStageSize() {
  const viewport = viewportRef.value
  if (!viewport || !store.video) return
  const vw = store.video.width; const vh = store.video.height
  const fit = Math.min(Math.max(viewport.clientWidth - 16, 200) / vw, Math.max(viewport.clientHeight - 16, 200) / vh)
  fitScale.value = fit
  const s = fit * (zoomPercent.value / 100)
  displayW.value = Math.round(vw * s); displayH.value = Math.round(vh * s)
}

function togglePlay() { const v = videoRef.value; if (!v) return; if (v.paused) void v.play(); else v.pause() }
function onSeek(val: number) { const v = videoRef.value; if (v && Number.isFinite(val)) v.currentTime = val }
function onTimeUpdate() {
  const v = videoRef.value; if (!v) return
  currentTime.value = v.currentTime
  if (Number.isFinite(v.duration) && v.duration > 0) duration.value = v.duration
}
function onLoadedMetadata() {
  const v = videoRef.value
  if (v && Number.isFinite(v.duration) && v.duration > 0) duration.value = v.duration
  if (v && v.videoWidth) {
    if (v.videoWidth !== store.video!.width || v.videoHeight !== store.video!.height) {
      store.video!.width = v.videoWidth; store.video!.height = v.videoHeight
      const canvas = overlayRef.value
      if (canvas) { canvas.width = v.videoWidth; canvas.height = v.videoHeight; redraw() }
      updateStageSize()
    }
  }
}
function onVideoError() {
  const code = videoRef.value?.error?.code
  console.error('[Erase] video load failed, MediaError code =', code)
  videoFailed.value = true
  if (!frameDataUrl.value && store.video?.framePath) {
    window.api.file.readDataUrl(store.video.framePath).then((url) => { frameDataUrl.value = url }).catch((e) => console.error('[Erase] 帧预览加载失败:', e))
  }
  ElMessage.warning('该视频编码无法直接预览（如 HEVC），已切换为静帧模式，擦除功能不受影响')
}
function formatTime(sec: number): string {
  sec = Math.max(0, sec || 0)
  const s = Math.floor(sec % 60); const m = Math.floor(sec / 60) % 60; const h = Math.floor(sec / 3600)
  const mm = String(m).padStart(2, '0'); const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

function toCanvasCoord(e: MouseEvent): { x: number; y: number } {
  const canvas = overlayRef.value!
  const rect = canvas.getBoundingClientRect()
  const x = ((e.clientX - rect.left) / rect.width) * canvas.width
  const y = ((e.clientY - rect.top) / rect.height) * canvas.height
  return { x: Math.max(0, Math.min(x, canvas.width)), y: Math.max(0, Math.min(y, canvas.height)) }
}
function startDraw(e: MouseEvent) {
  if (e.button !== 0 || isPan.value) return
  if (videoRef.value && !videoRef.value.paused) videoRef.value.pause()
  const { x, y } = toCanvasCoord(e)
  drawing.value = true; currentRect.value = { x, y, w: 0, h: 0 }
}
function onDraw(e: MouseEvent) {
  if (!drawing.value || !currentRect.value) return
  const { x, y } = toCanvasCoord(e)
  const r = currentRect.value
  r.w = x - r.x; r.h = y - r.y
  redraw()
}
function endDraw() {
  if (!drawing.value) return
  drawing.value = false
  if (currentRect.value && Math.abs(currentRect.value.w) > 5 && Math.abs(currentRect.value.h) > 5) {
    const r = currentRect.value
    const norm = { x: Math.min(r.x, r.x + r.w), y: Math.min(r.y, r.y + r.h), w: Math.abs(r.w), h: Math.abs(r.h) }
    if (trajectoryMode.value && mode.value === 'ai') { addKeyframe(norm); ElMessage.success(`已记录关键帧 @ ${formatTime(currentTime.value)}（共 ${trajRect.value!.keyframes!.length} 个）`) }
    else rects.value.push(norm)
  }
  currentRect.value = null; redraw()
}

function redraw() {
  const canvas = overlayRef.value
  if (!canvas) return
  const ctx = canvas.getContext('2d')!
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  const traj = trajRect.value
  const curKf = traj ? trajRectAt(traj.keyframes!, currentTime.value) : null

  // 实时绘制中的选区：半透明高亮 + 框线（不再压暗视频其余区域，去除整层暗色遮罩）
  if (currentRect.value && (currentRect.value.w !== 0 || currentRect.value.h !== 0)) {
    const r = currentRect.value
    const rx = Math.min(r.x, r.x + r.w), ry = Math.min(r.y, r.y + r.h)
    const rw = Math.abs(r.w), rh = Math.abs(r.h)
    ctx.fillStyle = 'rgba(64, 158, 255, 0.18)'; ctx.fillRect(rx, ry, rw, rh)
    ctx.strokeStyle = '#409eff'; ctx.lineWidth = Math.max(2, canvas.width / 800); ctx.strokeRect(rx, ry, rw, rh)
  }
  const lw = Math.max(2, canvas.width / 800); const fs = Math.max(16, Math.round(canvas.width / 45))
  ctx.font = `bold ${fs}px sans-serif`; ctx.textBaseline = 'top'
  rects.value.forEach((r, i) => {
    if (r.keyframes?.length) return
    ctx.strokeStyle = '#ff4d4f'; ctx.lineWidth = lw; ctx.strokeRect(r.x, r.y, r.w, r.h)
    drawRectLabel(ctx, `#${i + 1}`, r.x, r.y, lw, fs, '#ff4d4f')
  })
  if (traj && curKf) {
    const idx = rects.value.indexOf(traj)
    ctx.strokeStyle = '#ff9800'; ctx.lineWidth = lw; ctx.setLineDash([14, 10])
    ctx.strokeRect(curKf.x, curKf.y, curKf.w, curKf.h); ctx.setLineDash([])
    ctx.lineWidth = Math.max(1, lw * 0.6)
    for (const k of traj.keyframes!) ctx.strokeRect(k.x, k.y, k.w, k.h)
    drawRectLabel(ctx, `#${idx + 1} 轨迹`, curKf.x, curKf.y, lw, fs, '#ff9800')
  }
}

function drawRectLabel(ctx: CanvasRenderingContext2D, label: string, x: number, y: number, lw: number, fs: number, color: string) {
  const padX = Math.round(fs * 0.35); const padY = Math.round(fs * 0.12)
  const tw = ctx.measureText(label).width
  const bx = x + Math.max(3, lw); const by = y + Math.max(3, lw)
  ctx.fillStyle = color; ctx.fillRect(bx, by, tw + padX * 2, fs + padY * 2)
  ctx.fillStyle = '#ffffff'; ctx.fillText(label, bx + padX, by + padY)
}

function clearRects() { rects.value = []; redraw() }
function removeRect(i: number) { rects.value.splice(i, 1); redraw() }

const detecting = ref(false)
async function detectSubtitles() {
  if (!store.video || detecting.value || store.processing) return
  detecting.value = true
  store.addLog('正在自动识别字幕（OCR）...')
  try {
    const result = await window.api.sttn.detectSubtitles(store.video.path, {
      padX: settingsStore.ocrPadPx, padY: settingsStore.ocrPadPx, timePadFrames: settingsStore.timePadFrames,
    })
    if (!result.ok || !result.regions?.length) {
      ElMessage.warning(result.error || '未识别到字幕，请手动框选')
      store.addLog(result.error ? `识别失败：${result.error}` : '未识别到字幕，请手动框选')
      return
    }
    const { width, height } = store.video
    let added = 0
    for (const region of result.regions) {
      if (added >= 6) break
      rects.value.push({
        x: Math.max(0, Math.min(width - 2, Math.round(region.x))),
        y: Math.max(0, Math.min(height - 2, Math.round(region.y))),
        w: Math.max(2, Math.min(width, Math.round(region.w))),
        h: Math.max(2, Math.min(height, Math.round(region.h))),
        timeStart: region.timeStart, timeEnd: region.timeEnd,
      })
      added += 1
    }
    redraw()
    // 同步到 batchList
    syncCurrentRegionsToBatch()
    store.addLog(`识别到 ${result.regions.length} 处字幕，已添加 ${added} 个区域`)
    ElMessage.success(`识别到 ${result.regions.length} 处字幕`)
  } catch (e) {
    ElMessage.error(`识别失败：${(e as Error).message}`)
    store.addLog(`识别异常：${(e as Error).message}`)
  } finally { detecting.value = false }
}

const previewVisible = ref(false); const previewLoading = ref(false); const previewFrames = ref<Array<{ t: number; url: string }>>([])
async function previewTrajectory() {
  if (!store.video || previewLoading.value) return
  const traj = trajRect.value
  const dur = duration.value || store.video.duration || 0
  let t0 = 0; let t1 = dur
  if (traj && traj.keyframes!.length >= 2) {
    const ks = traj.keyframes!; t0 = ks[0].t; t1 = ks[ks.length - 1].t
  }
  if (t1 <= t0) { ElMessage.warning('没有可预览的时间范围（动态轨迹需 2 个以上关键帧，否则预览全片）'); return }
  const n = 6
  const times = Array.from({ length: n }, (_, i) => t0 + ((t1 - t0) * i) / (n - 1))
  previewLoading.value = true
  try {
    const res = await window.api.video.extractSampleFrames(store.video.path, times)
    if (!res.ok || !res.frames?.length) { ElMessage.error(res.error || '采样帧提取失败'); return }
    const urls: Array<{ t: number; url: string }> = []
    for (const f of res.frames) urls.push({ t: f.t, url: await window.api.file.readDataUrl(f.path) })
    previewFrames.value = urls; previewVisible.value = true
    await nextTick(); drawPreviewOverlays()
  } catch (e) { ElMessage.error(`轨迹预览失败：${(e as Error).message}`) }
  finally { previewLoading.value = false }
}
function drawPreviewOverlays() {
  const video = store.video; if (!video) return
  const vw = video.width; const vh = video.height
  document.querySelectorAll<HTMLCanvasElement>('canvas.preview-overlay-canvas').forEach((cv) => {
    const t = Number(cv.dataset.t || 0)
    cv.width = vw; cv.height = vh
    const ctx = cv.getContext('2d')!; ctx.clearRect(0, 0, vw, vh)
    const lw = Math.max(2, vw / 500)
    for (const r of rects.value) {
      if (r.keyframes?.length) {
        const cur = trajRectAt(r.keyframes, t)
        ctx.strokeStyle = '#ff9800'; ctx.lineWidth = lw; ctx.strokeRect(cur.x, cur.y, cur.w, cur.h)
      } else {
        const s = r.timeStart || 0; const e = r.timeEnd || 0
        if (e > 0 && (t < s - 1e-6 || t > e + 1e-6)) continue
        ctx.strokeStyle = '#ff4d4f'; ctx.lineWidth = lw; ctx.strokeRect(r.x, r.y, r.w, r.h)
      }
    }
  })
}

function autoOutputName(): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const base = store.video!.name.replace(/\.[^.]+$/, '')
  return mode.value === 'fast' ? `${base}_去水印_${stamp}.mp4` : `${base}_AI修复_${stamp}.mp4`
}
function resolveOutput(): string | undefined {
  if (settingsStore.outputDir) {
    const dir = settingsStore.outputDir.replace(/[\\/]+$/, '')
    return `${dir}\\${autoOutputName()}`
  }
  return undefined
}
function boxOf(r: Rect) {
  if (r.keyframes?.length) {
    const kfs = [...r.keyframes].sort((a, b) => a.t - b.t)
    const x = Math.min(...kfs.map((k) => k.x))
    const y = Math.min(...kfs.map((k) => k.y))
    const w = Math.max(...kfs.map((k) => k.x + k.w)) - x
    const h = Math.max(...kfs.map((k) => k.y + k.h)) - y
    return { x, y, w, h, timeStart: r.timeStart, timeEnd: r.timeEnd, keyframes: kfs.map((k) => ({ t: k.t, rects: [[k.x, k.y, k.w, k.h] as [number, number, number, number]] })) }
  }
  return { x: r.x, y: r.y, w: r.w, h: r.h, timeStart: r.timeStart, timeEnd: r.timeEnd }
}

async function startProcess() {
  if (!store.video) return
  syncCurrentRegionsToBatch()
  if (rects.value.length === 0) { ElMessage.warning('请先在视频上框选擦除区域'); return }
  for (let i = 0; i < rects.value.length; i++) {
    const r = rects.value[i]; const s = r.timeStart || 0; const e = r.timeEnd || 0
    if (e > 0 && e <= s) { ElMessage.error(`区域 #${i + 1} 的时间段无效：结束时间必须大于开始时间`); return }
  }

  // === 授权门禁：未激活用户每日 5 次 ===
  try {
    const quota = await window.api.license.checkEraseQuota()
    if (!quota.ok && quota.reason === 'DAILY_LIMIT_EXCEEDED') {
      try {
        await ElMessageBox.confirm(
          '您今天的试用次数已用完（每天 5 个视频）。购买激活码后可无限使用。',
          '试用次数已用完',
          {
            confirmButtonText: '立即购买',
            cancelButtonText: '稍后',
            type: 'warning',
          },
        )
        window.api.sys.openExternal('https://xpuzi.com/')
      } catch { /* 用户点了稍后 */ }
      return
    }
  } catch { /* 配额检查失败不阻断（降级为允许，避免主进程异常影响使用） */ }
  const output = resolveOutput(); const taskStart = Date.now()
  store.setProcessing(true); store.clearLogs(); store.setResult(null)
  fastPercent.value = 0; aiProgress.value = { message: '准备中...' }
  activeProgressPath.value = ''
  applyProgress(0)

  try {
    if (mode.value === 'fast') {
      store.addLog(`开始快速擦除（${rects.value.length} 个区域）...`)
      const result = await window.api.fastErase.run(store.video.path, rects.value.map((r) => boxOf(r)), output, { pad: settingsStore.fastPadPx })
      if (result.ok) {
        const dur = (Date.now() - taskStart) / 1000
        store.setResult({ ok: true, output: result.output, total_sec: dur })
        store.addLog(`完成！输出：${result.output}（耗时 ${dur.toFixed(1)}s）`)
        pushToHistory(result.output, 'fast', dur); showCompleteDialog('快速擦除完成', result.output || '')
      } else { store.setResult({ ok: false, error: result.error }); store.addLog(`失败：${result.error}`); showErrorDialog(result.error) }
    } else {
      store.addLog(`开始 AI 擦除（${rects.value.length} 个区域，${aiEngine.value === 'lama' ? 'LaMa' : 'STTN'}）...`)
      const result = await window.api.aiErase.run(store.video.path, rects.value.map((r) => boxOf(r)), output || '', {
        neighborStride: settingsStore.aiNeighborStride, maxRef: settingsStore.aiMaxRef, clipGap: settingsStore.aiClipGap,
        engine: aiEngine.value,
      })
      if (result.ok) {
        const dur = (Date.now() - taskStart) / 1000
        store.setResult({ ok: true, output: result.output, total_sec: dur })
        store.addLog(`完成！输出：${result.output}（耗时 ${dur.toFixed(1)}s）`)
        pushToHistory(result.output, 'ai', dur); showCompleteDialog('AI 擦除完成', result.output || '')
      } else { store.setResult({ ok: false, error: result.error }); store.addLog(`失败：${result.error}`); showErrorDialog(result.error) }
    }
  } catch (e) { ElMessage.error((e as Error).message); store.addLog(`异常：${(e as Error).message}`) }
  finally { store.setProcessing(false) }
}

async function cancelProcess() {
  try {
    if (mode.value === 'fast') { await window.api.fastErase.stop(); ElMessage.info('已取消快速擦除') }
    else { await window.api.sttn.stop(); ElMessage.info('已取消（STTN sidecar 已停止）') }
  } catch (e) { ElMessage.warning('取消时出错：' + (e as Error).message) }
  const path = activeProgressPath.value || currentVideoPath.value
  if (path) {
    const item = batchList.value.find((b) => b.path === path)
    if (item && !item.done) item.progress = undefined
  }
  store.setProcessing(false)
}

const HISTORY_KEY = 'vsr.erase.history'
interface HistoryItem { output: string; name: string; mode: 'ai' | 'fast'; timeText: string; durationSec?: number }
const history = ref<HistoryItem[]>(loadHistory())
function loadHistory(): HistoryItem[] { try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]') } catch { return [] } }
function saveHistory() { localStorage.setItem(HISTORY_KEY, JSON.stringify(history.value.slice(0, 8))) }
async function clearHistory() {
  try { await ElMessageBox.confirm('确定清空所有最近擦除记录吗？此操作不可恢复。', '清空记录', { confirmButtonText: '清空', cancelButtonText: '取消', type: 'warning' }) } catch { return }
  history.value = []; saveHistory(); ElMessage.success('已清空擦除记录')
}
function pushToHistory(output: string | undefined, mode: 'ai' | 'fast', durationSec?: number, name?: string) {
  if (!output) return
  const videoName = name || store.video?.name || ''
  const timeText = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  history.value = [{ output, name: videoName, mode, timeText, durationSec }, ...history.value.filter((h) => h.output !== output)].slice(0, 8)
  saveHistory()
}
async function openPath(p: string) { if (p) await window.api.path.open(p) }
async function openOutput() { const target = store.result?.output || store.outputPath; if (target) await window.api.path.open(target) }
function showCompleteDialog(title: string, output: string) {
  const r = store.result; const speed = r?.fps ? ` · 推理速度 ${r.fps} FPS` : ''
  ElMessageBox.alert(`已保存到：\n${output}\n\n总耗时 ${r?.total_sec || '—'} 秒${speed}`, title,
    { confirmButtonText: '打开', cancelButtonText: '关闭', showCancelButton: true, type: 'success' })
    .then(() => openOutput()).catch(() => {})
}
function showErrorDialog(error?: string) {
  ElMessageBox.alert(error || '未知错误', '处理失败', { confirmButtonText: '知道了', type: 'error' }).catch(() => {})
}
</script>

<style scoped>
/* ========== 根容器 ========== */
.erase-root {
  display: flex; gap: 16px;
}

/* ========== 批量侧边栏 ========== */
.batch-sidebar {
  width: 260px; flex-shrink: 0;
  background: #fff; border-radius: 12px; padding: 14px;
  display: flex; flex-direction: column; height: calc(100vh - 120px);
  overflow: hidden;
}
.batch-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; flex-shrink: 0; }
.batch-header h4 { margin: 0; font-size: 14px; color: #303133; }
.back-btn { margin-left: -6px; flex-shrink: 0; padding: 0 4px; }
.back-btn .el-icon { margin-right: 2px; }
.batch-tools { display: flex; gap: 6px; flex-shrink: 0; }
.batch-list {
  flex: 1; overflow-y: auto; overflow-x: hidden;
  margin-bottom: 12px;
  scrollbar-width: thin; scrollbar-color: #dcdfe6 transparent;
}
.batch-list::-webkit-scrollbar { width: 5px; }
.batch-list::-webkit-scrollbar-track { background: transparent; }
.batch-list::-webkit-scrollbar-thumb { background: #dcdfe6; border-radius: 3px; }
.batch-item {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 8px; border-radius: 8px; cursor: pointer;
  transition: all 0.15s; margin-bottom: 4px;
  border: 1px solid transparent;
  overflow: hidden; min-width: 0;
  position: relative;
}
/* 擦除进度：条目背景填充 */
.batch-item-progress {
  position: absolute; left: 0; top: 0; bottom: 0;
  background: linear-gradient(90deg, rgba(103, 194, 58, 0.18), rgba(103, 194, 58, 0.35));
  border-radius: 8px 0 0 8px;
  transition: width 0.3s ease;
  pointer-events: none;
  z-index: 0;
}
.batch-item-thumb, .batch-item-info { position: relative; z-index: 1; }
.batch-item:hover { background: #f5f7fa; }
.batch-item.active { background: var(--xp-green-100); border-color: var(--xp-primary); }
.batch-item.done { background: #f0f9eb; }
.batch-item.error { background: #fef0f0; }
.batch-item-thumb {
  width: 28px; height: 28px; border-radius: 6px; flex-shrink: 0;
  background: #e4e7ed; display: flex; align-items: center; justify-content: center;
  position: relative; font-size: 12px; font-weight: 600; color: #606266;
}
.batch-item.active .batch-item-thumb { background: var(--xp-primary); color: #fff; }
.batch-ok, .batch-err, .batch-spin { position: absolute; top: -4px; right: -4px; font-size: 14px; background: #fff; border-radius: 50%; }
.batch-item-info { flex: 1; min-width: 0; overflow: hidden; }
.batch-item-name {
  font-size: 12px; color: #303133;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.batch-item-meta { font-size: 11px; color: #909399; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.batch-err-msg { color: #f56c6c; }
.batch-actions {
  display: grid; grid-template-columns: 1fr 1fr; gap: 8px;
  border-top: 1px solid var(--xp-border-light); padding-top: 12px; flex-shrink: 0;
}
.batch-actions .el-button { width: 100%; justify-content: center; font-size: 12px; padding: 8px 4px; }

/* ========== 单视频返回栏 ========== */
.single-back-bar {
  display: flex; align-items: center; gap: 10px;
  padding-bottom: 10px; margin-bottom: 10px;
  border-bottom: 1px solid #f0f0f0;
}
.single-back-btn { padding: 0; }
.single-back-title {
  font-size: 13px; color: #606266; font-weight: 500;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0;
}

/* ========== 播放按钮 ========== */
.play-btn {
  width: 32px; height: 32px; border-radius: 50%;
  border: none; cursor: pointer; display: flex; align-items: center; justify-content: center;
  background: var(--xp-primary); color: #fff;
  transition: all 0.15s; flex-shrink: 0;
  padding: 0; line-height: 0;
}
.play-btn:hover { background: var(--xp-primary-light); transform: scale(1.06); }
.play-btn:active { transform: scale(0.94); }
.play-btn svg { display: block; }

/* ========== 上传区 ========== */
.upload-area {
  flex: 1;
  background: #fff; border-radius: 12px;
  display: flex; align-items: center; justify-content: center;
  min-height: calc(100vh - 160px);
  cursor: pointer; transition: all 0.2s;
  border: 2px dashed #e4e7ed;
}
.upload-area:hover { border-color: var(--xp-primary); background: var(--xp-surface-hover); }
.upload-inner { text-align: center; padding: 60px 40px; }
.upload-inner.hover .upload-icon { transform: scale(1.1); }
.upload-icon { transition: transform 0.2s; margin-bottom: 16px; }
.upload-inner h3 { margin: 0 0 8px; font-size: 18px; color: #303133; }
.upload-tip { margin: 0 0 24px; font-size: 13px; color: #909399; }
.upload-btns { display: flex; gap: 12px; justify-content: center; margin-bottom: 16px; }
.upload-hint { font-size: 12px; color: #c0c4cc; }

/* ========== 擦除界面 ========== */
.erase {
  display: flex; gap: 20px; height: calc(100vh - 120px);
  flex: 1; min-width: 0;
}
.left-panel { flex: 1; background: #fff; border-radius: 12px; padding: 16px; display: flex; flex-direction: column; overflow: hidden; }
.right-panel { width: 360px; background: #fff; border-radius: 12px; padding: 16px; overflow-y: auto; scrollbar-width: none; }
.right-panel::-webkit-scrollbar { display: none; }

.video-viewport {
  flex: 1; overflow: auto; position: relative;
  background: #1a1a1a; border-radius: 8px;
  display: flex; min-height: 200px;
  user-select: none; -webkit-user-select: none;
  scrollbar-width: none;
}
.video-viewport::-webkit-scrollbar { display: none; }
.video-viewport.pan { cursor: grab; }
.video-viewport.grabbing { cursor: grabbing; }
.video-stage { position: relative; margin: auto; flex-shrink: 0; }
.preview-video { width: 100%; height: 100%; display: block; pointer-events: none; user-select: none; }
.preview-missing { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: #909399; font-size: 14px; }
.overlay-canvas { position: absolute; top: 0; left: 0; cursor: crosshair; user-select: none; -webkit-user-select: none; }

.player-bar { margin-top: 14px; display: flex; align-items: center; gap: 14px; }
.time-text { font-size: 12px; color: #606266; white-space: nowrap; font-variant-numeric: tabular-nums; margin-right: 4px; }
.seek-slider { flex: 1; }
.zoom-box { display: flex; align-items: center; gap: 6px; color: #909399; }

.section { margin-bottom: 18px; }
.section h4 { margin: 0; color: #303133; font-size: 14px; }
.section-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.section-head h4 { margin: 0; }
.mode-desc { margin-top: 8px; font-size: 12px; color: #909399; line-height: 1.6; }

.empty-tip { padding: 10px; background: #f4f4f5; border-radius: 6px; font-size: 12px; color: #909399; }
.rect-item { padding: 8px; background: #f0f7ff; border-radius: 6px; margin-bottom: 6px; }
.rect-head { display: flex; align-items: center; gap: 8px; }
.rect-badge { background: var(--xp-primary); color: #fff; font-size: 11px; padding: 1px 6px; border-radius: 8px; flex-shrink: 0; }
.rect-coords { font-size: 12px; color: #606266; flex: 1; }
.rect-head .close { cursor: pointer; color: #909399; flex-shrink: 0; }
.rect-head .close:hover { color: #ff4d4f; }
.rect-time { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
.rect-time .el-input-number { width: 100px !important; }
.time-label { font-size: 12px; color: #909399; }
.time-sep { color: #c0c4cc; font-size: 12px; }
.time-hint { font-size: 11px; color: #c0c4cc; }

.traj-toggle { margin-top: 8px; }
.engine-row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.engine-btn { border: 1px solid var(--el-border-color); border-radius: 6px; padding: 6px 14px; font-size: 13px; min-width: 120px; }
.engine-btn.primary { border-color: var(--el-color-primary); color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
.engine-btn .check { margin-left: 4px; font-size: 11px; }
.param-collapse { margin-top: 6px; border-top: none !important; border-bottom: none !important; }
.param-collapse :deep(.el-collapse-item__header) { font-size: 13px; font-weight: 500; height: 34px; }
.param-collapse :deep(.el-collapse-item__content) { padding-bottom: 6px; }
.engine-label { font-size: 13px; color: #606266; flex-shrink: 0; }
.traj-tip { font-size: 11px; color: #909399; line-height: 1.6; margin-top: 4px; }
.rect-item.traj { background: #fff7ec; }
.rect-badge.traj { background: #ff9800; }
.kf-item { display: flex; align-items: center; gap: 8px; margin-top: 4px; padding: 3px 6px; background: #fff; border-radius: 4px; font-size: 12px; }
.kf-time { color: #ff9800; font-weight: 600; cursor: pointer; font-variant-numeric: tabular-nums; flex-shrink: 0; }
.kf-time:hover { text-decoration: underline; }
.kf-coords { color: #909399; flex: 1; font-variant-numeric: tabular-nums; }
.kf-item .close { cursor: pointer; color: #c0c4cc; flex-shrink: 0; }
.kf-item .close:hover { color: #ff4d4f; }
.kf-hint { font-size: 11px; color: #c0c4cc; margin-top: 4px; }

.preview-tip { font-size: 12px; color: #909399; margin-bottom: 12px; }
.preview-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
.preview-frame { text-align: center; }
.frame-wrap { position: relative; border-radius: 6px; overflow: hidden; background: #1a1a1a; line-height: 0; }
.frame-img { width: 100%; display: block; pointer-events: none; }
.preview-overlay-canvas { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.frame-time { display: block; margin-top: 4px; font-size: 12px; color: #606266; font-variant-numeric: tabular-nums; }

.actions-section { display: flex; gap: 8px; }
.param-line { display: flex; align-items: center; gap: 8px; margin: 6px 0; }
.param-line .el-slider { flex: 1; }
.param-name { font-size: 12px; color: #606266; width: 128px; flex-shrink: 0; cursor: help; }
.param-num { font-size: 12px; color: #303133; width: 38px; text-align: right; flex-shrink: 0; }
.preset-row { display: flex; align-items: center; gap: 8px; margin: 6px 0 10px; padding-bottom: 8px; border-bottom: 1px dashed #ebeef5; }
.preset-row .param-name { width: auto; }
.preset-btns { display: flex; gap: 6px; }

.log-header { display: flex; justify-content: space-between; align-items: center; }
.log-header h4 { margin: 0 0 8px; }
.log-box {
  background: #1e1e1e; color: #d4d4d4;
  font-family: Consolas, 'Courier New', monospace;
  font-size: 11px; padding: 8px; border-radius: 4px;
  height: 160px; overflow-y: auto; overflow-x: hidden; scrollbar-width: none;
}
.log-box :deep(::-webkit-scrollbar) { display: none; }
.log-line { line-height: 1.5; white-space: pre-wrap; word-break: break-all; }
.progress-msg { font-size: 12px; color: #606266; margin-bottom: 6px; }

.video-actions { margin-top: 10px; padding: 8px 10px; background: #f7f8fa; border-radius: 6px; }
.rec-head { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
.rec-label { font-size: 12px; color: #606266; font-weight: 600; }
.rec-count { font-size: 11px; color: #909399; }
.rec-open-latest { margin-left: auto; padding: 0; font-size: 12px; }
.rec-clear { padding: 0; font-size: 12px; color: #f56c6c; }
.rec-list { display: flex; flex-direction: column; gap: 2px; max-height: 120px; overflow-y: auto; }
.rec-list::-webkit-scrollbar { width: 4px; }
.rec-list::-webkit-scrollbar-thumb { background: #dcdfe6; border-radius: 2px; }
.rec-item { display: flex; align-items: center; gap: 8px; padding: 4px 6px; border-radius: 4px; cursor: pointer; transition: background .15s; }
.rec-item:hover { background: var(--xp-green-100); }
.rec-mode { flex-shrink: 0; }
.rec-name { flex: 1; min-width: 0; font-size: 12px; color: #303133; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rec-meta { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.rec-dur { font-size: 11px; color: #67c23a; font-variant-numeric: tabular-nums; }
.rec-time { font-size: 11px; color: #909399; font-variant-numeric: tabular-nums; }
.rec-go { font-size: 14px; color: #c0c4cc; flex-shrink: 0; transition: color .15s; }
.rec-item:hover .rec-go { color: var(--xp-primary); }
.rec-empty { font-size: 12px; color: #c0c4cc; display: block; padding: 2px 0; }
</style>


