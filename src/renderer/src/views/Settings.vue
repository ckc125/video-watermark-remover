﻿<template>
  <div class="settings">
    <el-tabs v-model="tab">
      <el-tab-pane label="性能" name="perf">
        <div class="card">
          <h3>GPU/CPU 选择</h3>
          <!-- GPU 信息展示 -->
          <div v-if="gpuInfo" class="gpu-info">
            <el-tag v-if="gpuInfo.hasNvidia" type="success" effect="light">
              <el-icon><Cpu /></el-icon> 检测到 NVIDIA GPU
            </el-tag>
            <el-tag v-else type="warning" effect="light">
              <el-icon><Warning /></el-icon> 未检测到 NVIDIA GPU
            </el-tag>
            <div v-if="gpuInfo.gpuName" class="gpu-detail">
              <span>{{ gpuInfo.gpuName }}</span>
              <span v-if="gpuInfo.memoryMB">· {{ (gpuInfo.memoryMB / 1024).toFixed(1) }} GB</span>
              <span v-if="gpuInfo.driverVersion">· 驱动 {{ gpuInfo.driverVersion }}</span>
            </div>
          </div>
          <el-radio-group v-model="settings.gpuMode" @change="onGpuModeChange">
            <el-radio-button :value="0">自动检测</el-radio-button>
            <el-radio-button :value="1">强制 GPU</el-radio-button>
            <el-radio-button :value="2">强制 CPU</el-radio-button>
          </el-radio-group>
          <p class="hint">CPU 模式下 STTN 推理速度约 0.27 FPS（GPU 约 10.9 FPS），差距显著。切换模式后重新开始擦除即生效。</p>
        </div>

        <div class="card">
          <h3>输出目录</h3>
          <div class="action-row">
            <el-button type="primary" @click="chooseOutputDir">
              <el-icon><FolderOpened /></el-icon> 选择输出目录
            </el-button>
            <el-button v-if="settings.outputDir" @click="resetOutputDir">恢复默认</el-button>
          </div>
          <p class="hint">当前：{{ settings.outputDir || defaultOutputDir }}</p>
          <p class="hint">输出文件自动命名（如：视频名_去水印_时间戳.mp4）。默认使用系统的视频文件夹，不可用时使用桌面。</p>
        </div>

        <div class="card">
          <h3>默认遮罩区域</h3>
          <el-radio-group v-model="settings.defaultAreaMode" @change="settings.save()">
            <el-radio-button value="default-bottom">底部 3/16 区域</el-radio-button>
            <el-radio-button value="custom">手动框选</el-radio-button>
          </el-radio-group>
        </div>
      </el-tab-pane>

      <el-tab-pane :label="licTabLabel" name="license">
        <div class="card license-card">
          <!-- 激活状态 -->
          <div class="license-header">
            <div class="license-badge" :class="lic.activated ? 'ok' : 'trial'">
              <el-icon :size="20">
                <CircleCheckFilled v-if="lic.activated" />
                <WarningFilled v-else />
              </el-icon>
              <span>{{ lic.activated ? '已激活' : '未激活 · 试用版' }}</span>
            </div>
            <div v-if="lic.activated" class="license-info">
              <span class="info-tag">{{ lic.plan }}</span>
              <span class="info-item">到期：{{ lic.formatExpiresAt(lic.expiresAt) }}</span>
              <span v-if="lic.status?.rebindRemaining !== undefined" class="info-item">剩余换机次数：{{ lic.status.rebindRemaining }}</span>
            </div>
            <div v-else class="license-info">
              <span class="info-item">每日擦除上限：{{ DAILY_LIMIT }} 个视频</span>
              <span class="info-item">升级后：无限制 + 永久使用</span>
            </div>
          </div>

          <el-divider />

          <!-- 激活码输入 -->
          <div class="activate-section">
            <h4>{{ lic.activated ? '重新激活 / 换机' : '输入激活码' }}</h4>
            <div class="activate-row">
              <el-input
                v-model="activateKey"
                placeholder="请输入激活码"
                size="large"
                clearable
                @keyup.enter="doActivate"
              />
              <el-button type="primary" size="large" :loading="lic.activating" @click="doActivate">
                {{ lic.activated ? '重新激活' : '激活' }}
              </el-button>
              <el-button
                size="large"
                :loading="lic.activating"
                @click="doRebind"
                :title="'该激活码已绑定其他设备？用这个按钮做换机重绑'"
              >
                序列号换绑
              </el-button>
            </div>
            <p v-if="activateHint" class="hint activate-hint">{{ activateHint }}</p>

            <!-- 购买按钮（放在激活码输入框下方） -->
            <div v-if="!lic.activated" class="purchase-row">
              <el-button @click="openLink(BUY_URL)">
                <el-icon><ShoppingCart /></el-icon> 立即购买激活码
              </el-button>
              <span class="hint">还没有激活码？点击前往购买</span>
            </div>
          </div>

          <el-divider />

          <!-- 机器码（用户报给客服用） -->
          <div class="machinecode-section">
            <h4>本机机器码（换机 / 客服处理时需要）</h4>
            <div class="mc-row">
              <el-input :model-value="lic.machineCode" readonly>
                <template #suffix>
                  <el-button link type="primary" @click="copyMachineCode">
                    {{ copied ? '已复制' : '复制' }}
                  </el-button>
                </template>
              </el-input>
            </div>
            <p class="hint">机器码是您设备的唯一标识符，换机时需要提供给客服。它由系统硬件生成，重装系统后可能变化。</p>
          </div>

          <!-- 解绑 / 清除 -->
          <div v-if="lic.activated" class="danger-zone">
            <el-button type="danger" plain size="small" @click="doUnbind">
              <el-icon><Lock /></el-icon> 解绑当前设备
            </el-button>
            <p class="hint">解绑后需要重新激活。解绑会消耗一次换机次数。</p>
          </div>
        </div>
      </el-tab-pane>

      <el-tab-pane label="关于" name="about">
        <div class="card about-card">
          <div class="about-header">
            <img src="@/assets/app-logo.png" alt="X铺子" class="about-logo" />
            <div class="about-title">
              <h3>X铺子 · 视频字幕擦除工具</h3>
              <span class="about-version">v{{ version }}</span>
            </div>
          </div>

          <div class="about-links">
            <a class="link-btn" @click="openLink('https://xpuzi.com/')">
              <el-icon><Link /></el-icon> 官方网站 xpuzi.com
            </a>
            <a class="link-btn" @click="openLink('https://video-translate.xpuzi.com/download.html')">
              <el-icon><Promotion /></el-icon> 视频翻译工具
            </a>
            <a class="link-btn" @click="openLink('https://video-download.xpuzi.com')">
              <el-icon><Download /></el-icon> 视频下载工具
            </a>
          </div>

          <el-divider />

          <div class="tech-stack">
            <h4>技术栈</h4>
            <div class="tag-row">
              <el-tag type="primary" effect="light">Electron</el-tag>
              <el-tag type="primary" effect="light">Vue 3</el-tag>
              <el-tag type="success" effect="light">PyTorch</el-tag>
              <el-tag type="success" effect="light">OpenCV</el-tag>
              <el-tag type="warning" effect="light">FFmpeg</el-tag>
              <el-tag type="info" effect="light">RapidOCR</el-tag>
            </div>
          </div>

          <div class="about-desc">
            <p>基于 STTN (Spatial-Temporal Transformer Networks) 深度模型的视频去字幕工具。</p>
            <p>软件模型已内置，开箱即用，同时支持快速擦除（像素修复）和 AI 擦除（深度模型修复）两种模式。</p>
          </div>
        </div>
      </el-tab-pane>
    </el-tabs>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, computed } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { FolderOpened, PictureFilled, Link, Promotion, Download, ShoppingCart, CircleCheckFilled, WarningFilled, Lock, Cpu } from '@element-plus/icons-vue'
import { useSettingsStore } from '@/stores/settings'
import { useLicenseStore } from '@/stores/license'

const BUY_URL = 'https://xpuzi.com/34057.html'
const DAILY_LIMIT = 5

const settings = useSettingsStore()
const lic = useLicenseStore()

const tab = ref('perf')
const version = ref('0.1.0')
const defaultOutputDir = ref('')

const activateKey = ref('')
const activateHint = ref('')
const copied = ref(false)
const gpuInfo = ref<{ hasNvidia: boolean; gpuName: string | null; memoryMB: number | null; driverVersion: string | null } | null>(null)

async function onGpuModeChange() {
  settings.save()
  try {
    await window.api.sys.setGpuMode(settings.gpuMode)
  } catch {}
}

onMounted(async () => {
  version.value = await window.api.app.getVersion()
  try {
    defaultOutputDir.value = await window.api.settings.getDefaultOutputDir()
  } catch {}
  // 加载 GPU 信息
  try {
    gpuInfo.value = await window.api.sys.detectGpu()
  } catch {}
  // 加载授权状态
  await lic.refresh()
})

const licTabLabel = computed(() => `授权${lic.activated ? '（已激活）' : ''}`)

async function chooseOutputDir() {
  const p = await window.api.dialog.openDir()
  if (p) {
    settings.outputDir = p
    settings.save()
    ElMessage.success('输出目录已保存')
  }
}

function resetOutputDir() {
  settings.outputDir = ''
  settings.save()
}

function openLink(url: string) {
  window.api.sys.openExternal(url)
}

async function doActivate() {
  activateHint.value = ''
  const key = activateKey.value.trim()
  if (!key) {
    activateHint.value = '请输入激活码'
    return
  }
  // 已激活状态下点"激活"按钮 → 先解绑再重新激活（保留同一激活码在当前机器上）
  // 未激活状态下点"激活"按钮 → 正常激活
  const result = lic.activated ? await lic.rebind(key) : await lic.activate(key)
  if (result.ok) {
    ElMessage.success(lic.activated ? '重新激活成功！' : '激活成功！')
    activateKey.value = ''
  } else {
    const msg = result.hint || errorLabel(result.error) || `激活失败（${result.error || '未知错误'}）`
    activateHint.value = msg
    ElMessage.error(msg)
  }
}

/** 序列号换绑：激活码已绑定到其他机器时，直接走 rebind 接口迁移过来 */
async function doRebind() {
  activateHint.value = ''
  const key = activateKey.value.trim()
  if (!key) {
    activateHint.value = '请输入要换绑的激活码'
    return
  }
  try {
    await ElMessageBox.confirm(
      '序列号换绑会把该激活码从当前绑定的设备迁移到这台电脑上。确定继续吗？',
      '序列号换绑',
      { confirmButtonText: '继续换绑', cancelButtonText: '取消', type: 'info' },
    )
  } catch { return }

  const result = await lic.rebind(key)
  if (result.ok) {
    ElMessage.success('换绑成功！激活码已绑定到本设备。')
    activateKey.value = ''
  } else {
    const msg = result.hint || errorLabel(result.error) || `换绑失败（${result.error || '未知错误'}）`
    activateHint.value = msg
    ElMessage.error(msg)
  }
}

function errorLabel(code?: string): string {
  const map: Record<string, string> = {
    LICENSE_NOT_FOUND: '激活码不存在，请检查是否输入正确',
    LICENSE_ALREADY_BOUND: '激活码已绑定其他设备，请使用「序列号换绑」功能',
    LICENSE_REVOKED: '激活码已被吊销',
    LICENSE_NOT_ACTIVATED: '激活码未激活',
    MACHINE_MISMATCH: '激活码与本机设备不匹配',
    REBIND_LIMIT_EXCEEDED: '换机次数已用完，请联系客服',
    REBIND_DISABLED: '服务端未启用自助换机，请联系客服',
    LICENSE_INVALID: '授权校验失败',
    LICENSE_EXPIRED: '激活码已到期',
    LICENSE_DISABLED: '激活码已停用',
    SOFTWARE_MISMATCH: '激活码不属于本软件',
    SOFTWARE_DISABLED: '软件已停止授权',
    NET_ERROR: '网络连接失败，请检查网络后重试',
    API_NOT_FOUND: '授权服务暂不可用（HTTP 404），请稍后重试',
    BAD_RESPONSE: '服务端返回异常，请稍后重试',
  }
  return code ? (map[code] || '') : ''
}

async function copyMachineCode() {
  try {
    await navigator.clipboard.writeText(lic.machineCode)
    copied.value = true
    setTimeout(() => copied.value = false, 2000)
  } catch {
    ElMessage.error('复制失败，请手动选择文本复制')
  }
}

async function doUnbind() {
  try {
    await ElMessageBox.confirm(
      '解绑后本设备将无法继续使用，需要重新输入激活码。确定要解绑吗？',
      '确认解绑',
      { confirmButtonText: '解绑', cancelButtonText: '取消', type: 'warning' },
    )
  } catch { return }

  const r = await lic.unbind()
  if (r.ok) {
    ElMessage.success('已解绑')
  } else {
    ElMessage.error(r.hint || errorLabel(r.error) || '解绑失败')
  }
}
</script>

<style scoped>
.settings { max-width: 800px; }
.card { background: #fff; border-radius: 8px; padding: 20px; margin-bottom: 16px; }
.card h3 { margin: 0 0 12px; color: #303133; font-size: 16px; display: flex; align-items: center; gap: 8px; }
.card h3 .ver { font-size: 12px; color: #909399; font-weight: normal; }
.action-row { display: flex; gap: 10px; flex-wrap: wrap; }
.hint { font-size: 12px; color: #909399; margin-top: 12px; line-height: 1.6; }
.hint code { background: #f5f5f5; padding: 1px 4px; border-radius: 3px; font-size: 11px; }
.gpu-info { margin-bottom: 12px; padding: 10px 14px; background: #f5f7fa; border-radius: 6px; }
.gpu-detail { font-size: 12px; color: #606266; margin-top: 6px; }

/* === 授权页面 === */
.license-card { padding: 24px; }
.license-header { display: flex; align-items: center; gap: 14px; margin-bottom: 4px; flex-wrap: wrap; }
.license-badge {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 14px; border-radius: 999px;
  font-size: 14px; font-weight: 600;
}
.license-badge.ok { background: #f0fdf4; color: #16a34a; border: 1px solid #bbf7d0; }
.license-badge.trial { background: #fffbeb; color: #d97706; border: 1px solid #fde68a; }

.license-info { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.info-tag {
  background: linear-gradient(135deg, var(--xp-primary-light), var(--xp-primary));
  color: #fff; padding: 2px 10px; border-radius: 4px; font-size: 12px; font-weight: 600;
}
.info-item { font-size: 12px; color: #606266; }

.purchase-row {
  display: flex; align-items: center; gap: 12px; margin-top: 14px;
  padding: 12px 16px; background: var(--xp-green-100);
  border-radius: 8px; border: 1px solid var(--xp-border);
}
.purchase-row .el-button {
  background: linear-gradient(135deg, var(--xp-primary-light), var(--xp-primary));
  border: none; color: #fff; font-weight: 600;
}
.purchase-row .el-button:hover {
  background: linear-gradient(135deg, var(--xp-primary), var(--xp-primary-dark));
}

.activate-section h4 { margin: 0 0 10px; color: #303133; font-size: 14px; font-weight: 600; }
.activate-row { display: flex; gap: 10px; }
.activate-row :deep(.el-input) { flex: 1; }
.activate-hint { color: #dc2626; }

.machinecode-section h4 { margin: 0 0 10px; color: #303133; font-size: 14px; font-weight: 600; }
.mc-row { max-width: 480px; }

.danger-zone { margin-top: 16px; padding-top: 12px; border-top: 1px solid #fee2e2; }

/* === 关于页面 === */
.about-card { padding: 28px 24px; }
.about-header { display: flex; align-items: center; gap: 16px; margin-bottom: 20px; }
.about-logo {
  width: 56px; height: 56px; border-radius: 12px; flex-shrink: 0;
  object-fit: contain;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.1);
}
.about-title h3 { margin: 0; font-size: 20px; color: #1d2129; font-weight: 700; }
.about-version { font-size: 13px; color: #909399; }

.about-links { display: flex; flex-direction: column; gap: 8px; margin-bottom: 16px; }
.link-btn {
  display: flex; align-items: center; gap: 8px;
  padding: 10px 14px; background: #f5f7fa; border-radius: 8px;
  font-size: 13px; color: #303133; cursor: pointer; text-decoration: none;
  transition: all 0.2s;
}
.link-btn:hover { background: var(--xp-green-100); color: var(--xp-primary); }

.tech-stack h4 { margin: 0 0 10px; color: #303133; font-size: 14px; }
.tag-row { display: flex; gap: 8px; flex-wrap: wrap; }

.about-desc { margin-top: 16px; }
.about-desc p { margin: 6px 0; font-size: 13px; color: #606266; line-height: 1.7; }
.about-credit { margin-top: 12px !important; font-size: 12px !important; color: #909399 !important; }
.about-credit a { color: var(--xp-primary); cursor: pointer; text-decoration: none; }
.about-credit a:hover { text-decoration: underline; }
</style>

