import { defineStore } from 'pinia'
import { ref, computed } from 'vue'

export interface LicenseStatus {
  activated: boolean
  plan?: string
  expiresAt?: number
  machineCode: string
  licenseId?: number
  rebindCount?: number
  rebindLimit?: number
  rebindRemaining?: number
  lastVerifiedAt?: number
  dailyEraseUsed: number
  dailyEraseLimit: number
  dailyEraseResetDate?: string
}

export const useLicenseStore = defineStore('license', () => {
  const status = ref<LicenseStatus | null>(null)
  const loading = ref(false)
  const activating = ref(false)

  const activated = computed(() => !!status.value?.activated)
  const machineCode = computed(() => status.value?.machineCode || '')
  const plan = computed(() => status.value?.plan || '未激活')
  const expiresAt = computed(() => status.value?.expiresAt ?? 0)

  /** 是否在宽限期内（有票据但宽限过期 = 视为未激活） */
  function isWithinGrace(): boolean {
    if (!status.value) return false
    return status.value.activated
  }

  async function refresh(): Promise<void> {
    loading.value = true
    try {
      const s = await window.api.license.status()
      status.value = s as LicenseStatus
    } finally {
      loading.value = false
    }
  }

  async function activate(key: string): Promise<{ ok: boolean; error?: string; hint?: string }> {
    activating.value = true
    try {
      const r = await window.api.license.activate(key.trim())
      if (r.ok && r.status) {
        status.value = r.status as LicenseStatus
      } else {
        // 激活失败后也刷新一次状态（防止本地有残留票据）
        await refresh()
      }
      return { ok: r.ok, error: r.error, hint: r.hint }
    } finally {
      activating.value = false
    }
  }

  async function unbind(): Promise<{ ok: boolean; error?: string; hint?: string }> {
    const r = await window.api.license.unbind()
    if (r.ok) await refresh()
    return { ok: r.ok, error: r.error, hint: r.hint }
  }

  /** 换机重绑（已激活设备换到新机器，或当前机器需要重新绑定） */
  async function rebind(key: string): Promise<{ ok: boolean; error?: string; hint?: string }> {
    activating.value = true
    try {
      const r = await window.api.license.rebind({ key: key.trim() })
      await refresh()
      return { ok: r.ok, error: r.error, hint: r.hint }
    } finally {
      activating.value = false
    }
  }

  async function clear(): Promise<void> {
    await window.api.license.clear()
    status.value = null
  }

  /** 格式化到期时间 */
  function formatExpiresAt(ts: number): string {
    if (!ts || ts === 0) return '永久'
    const d = new Date(ts * 1000)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }

  return {
    status, loading, activating,
    activated, machineCode, plan, expiresAt,
    isWithinGrace,
    refresh, activate, rebind, unbind, clear,
    formatExpiresAt,
  }
})
