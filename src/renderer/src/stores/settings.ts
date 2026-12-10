import { defineStore } from 'pinia'
import { ref } from 'vue'

export const useSettingsStore = defineStore('settings', () => {
  // 0 = auto, 1 = GPU, 2 = CPU
  const gpuMode = ref<0 | 1 | 2>(0)
  const defaultAreaMode = ref<'custom' | 'default-bottom'>('default-bottom')
  /** 输出目录：空 = 默认（视频文件夹，不可用时桌面） */
  const outputDir = ref('')
  /** 快速擦除遮罩外扩（px）：覆盖字幕描边/光晕，0-40 */
  const fastPadPx = ref(10)
  /** AI 擦除（STTN）邻域步长：对应 VSR STTN_NEIGHBOR_STRIDE。注意 attention 是 O(n²)，
   *  该值越大每窗口邻居帧越多、计算量暴涨、越慢；默认 5 是速度/质量平衡点，不要调大。 */
  const aiNeighborStride = ref(5)
  /** AI 擦除（STTN）全局参考帧数上限：对应 VSR STTN_REFERENCE_LENGTH，越少越快但长程一致性略降 */
  const aiMaxRef = ref(5)
  /** AI 擦除（STTN）一次处理帧数：对应 VSR STTN_MAX_LOAD_NUM，越大越慢效果越好 */
  const aiClipGap = ref(50)
  /** 自动识别字幕 · 区域外扩像素：对应 VSR 允许的像素偏移量（默认10），防止擦除残留文字边 */
  const ocrPadPx = ref(10)
  /** 自动识别字幕 · 时间轴前后扩展帧数：对应 VSR 字幕时间轴回退/前进帧数，处理淡入淡出延迟 */
  const timePadFrames = ref(3)
  /** LaMa 遮罩二值化阈值（pixel 灰度值）：越小越多像素被认成需要修复 */
  const lamaMaskThreshold = ref(127)
  /** LaMa mask 腐蚀迭代：调大一点遮罩收缩，避免边缘残留 */
  const lamaErodeIter = ref(1)
  /** LaMa mask 膨胀迭代：调大遮罩外扩，覆盖字幕光晕 */
  const lamaDilateIter = ref(1)

  /** 参数版本：用于对老用户已保存的慢速 STTN 参数做一次性迁移 */
  const PARAM_VERSION = 2

  function load() {
    try {
      const saved = localStorage.getItem('vwr-settings')
      if (saved) {
        const data = JSON.parse(saved)
        if (typeof data.gpuMode === 'number') gpuMode.value = data.gpuMode
        if (data.defaultAreaMode) defaultAreaMode.value = data.defaultAreaMode
        if (typeof data.outputDir === 'string') outputDir.value = data.outputDir
        if (typeof data.fastPadPx === 'number') fastPadPx.value = data.fastPadPx
        if (typeof data.aiNeighborStride === 'number') aiNeighborStride.value = data.aiNeighborStride
        if (typeof data.aiMaxRef === 'number') aiMaxRef.value = data.aiMaxRef
        if (typeof data.aiClipGap === 'number') aiClipGap.value = data.aiClipGap
        if (typeof data.ocrPadPx === 'number') ocrPadPx.value = data.ocrPadPx
        if (typeof data.timePadFrames === 'number') timePadFrames.value = data.timePadFrames
        if (typeof data.lamaMaskThreshold === 'number') lamaMaskThreshold.value = data.lamaMaskThreshold
        if (typeof data.lamaErodeIter === 'number') lamaErodeIter.value = data.lamaErodeIter
        if (typeof data.lamaDilateIter === 'number') lamaDilateIter.value = data.lamaDilateIter
        // 一次性迁移（v2）：旧默认 stride=10 / maxref=10 会让 attention 计算量约 4 倍，推理极慢
        if ((data.aiParamVersion || 1) < PARAM_VERSION) {
          if (aiNeighborStride.value === 10) aiNeighborStride.value = 5
          if (aiMaxRef.value === 10) aiMaxRef.value = 5
          save()
        }
      }
    } catch {}
  }
  function save() {
    try {
      localStorage.setItem('vwr-settings', JSON.stringify({
        aiParamVersion: PARAM_VERSION,
        gpuMode: gpuMode.value,
        defaultAreaMode: defaultAreaMode.value,
        outputDir: outputDir.value,
        fastPadPx: fastPadPx.value,
        aiNeighborStride: aiNeighborStride.value,
        aiMaxRef: aiMaxRef.value,
        aiClipGap: aiClipGap.value,
        ocrPadPx: ocrPadPx.value,
        timePadFrames: timePadFrames.value,
        lamaMaskThreshold: lamaMaskThreshold.value,
        lamaErodeIter: lamaErodeIter.value,
        lamaDilateIter: lamaDilateIter.value,
      }))
    } catch {}
  }

  load()
  return { gpuMode, defaultAreaMode, outputDir, fastPadPx, aiNeighborStride, aiMaxRef, aiClipGap, ocrPadPx, timePadFrames, lamaMaskThreshold, lamaErodeIter, lamaDilateIter, save }
})
