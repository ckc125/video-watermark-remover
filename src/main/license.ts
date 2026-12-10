/**
 * XPuzi 授权系统 — 主进程模块
 * 严格遵循授权管理平台接入说明（最新版）
 *
 * 架构：
 *   machine.ts  → 机器码生成（APP_SALT 硬编码）
 *   verify.ts   → 验签 + 数据模型
 *   store.ts    → 加密存储（safeStorage 优先，AES-256-GCM 降级）
 *   activate.ts → 激活 / 复核 / 换机
 *   index.ts    → 门面
 *
 * 三常量（按文档 §12.4）：
 *   PUB_KEY_DER_HEX  — Ed25519 公钥（平台共用）
 *   SOFTWARE_CODE    — 本软件标识
 *   APP_SALT         — 机器码哈希盐（定稿后不可修改）
 */

import { app, safeStorage } from 'electron'
import {
  createHash,
  createPublicKey,
  createSign,
  createVerify,
  randomBytes,
  createCipheriv,
  createDecipheriv,
  verify as cryptoVerify,
  sign as cryptoSign,
} from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'

// ============ 三常量（按文档 §12.4） ============

const SOFTWARE_CODE = 'xpuzi-remover'
const APP_SALT = 'xpuzi-remover-v1-20261208'
const PUB_KEY_DER_HEX = '302a300506032b6570032100a619262d1d13b2a0434078d4a762ed56d7e343814a8562737488429db345b7f4'

// ============ 数据模型 ============

export interface LicensePayload {
  licenseId: number
  machineCode: string
  plan: string
  issuedAt: number
  seats: number
  expiresAt: number
}

export interface LicenseBundle {
  payload: LicensePayload
  signature: string
}

export interface LicenseMeta {
  lastVerifiedAt: number
  rebindCount?: number
  rebindLimit?: number
}

export interface LicenseState {
  activated: boolean
  machineCode: string
  plan?: string
  licenseId?: number
  issuedAt?: number
  seats?: number
  expiresAt?: number
  rebindCount?: number
  rebindLimit?: number
  rebindRemaining?: number
  offlineDays: number
  freeLimit: number
}

export interface ActivateResult {
  ok: boolean
  activated: boolean
  payload?: LicensePayload
  error?: string
  errorCode?: string
}

const FREE_LIMIT = 5

// ============ 日志 ============

function log(tag: string, msg: string) {
  const ts = new Date().toISOString()
  // eslint-disable-next-line no-console
  console.log(`[${ts}] [license][${tag}] ${msg}`)
}

// ============ machine.ts — 机器码生成（文档 §5） ============

const VENDOR_PREFIX = 'XPZ-'
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

let cachedMachineCode: string | null = null

export function machineCode(): string {
  if (cachedMachineCode) return cachedMachineCode

  let rawId = ''
  // Windows: MachineGuid
  if (process.platform === 'win32') {
    try {
      const { execSync } = require('node:child_process')
      rawId = execSync(
        "powershell.exe -NoProfile -Command \"(Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography').MachineGuid\"",
        { timeout: 5000, windowsHide: true, encoding: 'utf8' }
      ).trim().toLowerCase()
    } catch { rawId = '' }
  }
  if (!rawId) {
    // 回退：MAC 地址
    try {
      const { networkInterfaces } = require('node:os')
      const ifaces = networkInterfaces()
      for (const name of Object.keys(ifaces)) {
        for (const net of ifaces[name]!) {
          if (!net.internal && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(net.mac) && net.mac !== '00:00:00:00:00:00') {
            rawId = net.mac.toLowerCase().replace(/:/g, '')
            break
          }
        }
        if (rawId) break
      }
    } catch { rawId = '' }
  }
  if (!rawId) rawId = 'unknown-fallback-' + process.arch

  const hash = createHash('sha256').update(`${process.platform}:${rawId}|${APP_SALT}`).digest('hex')
  let n = BigInt('0x' + hash)
  let body = ''
  for (let i = 0; i < 16; i++) {
    body = ALPHABET[Number(n % 32n)] + body
    n = n / 32n
  }
  cachedMachineCode = `${VENDOR_PREFIX}${body.slice(0, 5)}-${body.slice(5, 10)}-${body.slice(10, 16)}`
  log('machine', `机器码: ${cachedMachineCode} (rawId=${rawId.slice(0, 12)}...)`)
  return cachedMachineCode
}

// ============ verify.ts — 验签（文档 §4 示例代码 L215-230） ============

let cachedPubKey: ReturnType<typeof createPublicKey> | null = null

function getPubKey() {
  if (cachedPubKey) return cachedPubKey
  const pubDer = Buffer.from(PUB_KEY_DER_HEX, 'hex')
  const pem =
    '-----BEGIN PUBLIC KEY-----\n' +
    pubDer.toString('base64').match(/.{1,64}/g)!.join('\n') +
    '\n-----END PUBLIC KEY-----\n'
  cachedPubKey = createPublicKey(pem)
  return cachedPubKey
}

/**
 * 验签 —— 严格按文档 L215-230 实现
 *
 * 关键点：服务端签的是 `json.Marshal(licenseStruct)` 的结果，
 * 客户端必须对 **反序列化后的 LicensePayload 做 JSON.stringify**，
 * 保持键顺序：licenseId → machineCode → plan → issuedAt → seats → expiresAt
 *
 * 因为文档明确说 Node.js 的 JSON.parse/JSON.stringify 保留插入顺序，
 * 而服务端返回的 JSON 里键顺序正好是这个，所以 JSON.stringify 会输出相同字节。
 */
export function verifyLicense(payload: LicensePayload, signatureBase64Url: string): boolean {
  try {
    // base64url → base64 → Buffer
    let sigB64 = signatureBase64Url.replace(/-/g, '+').replace(/_/g, '/')
    while (sigB64.length % 4 !== 0) sigB64 += '='
    const sig = Buffer.from(sigB64, 'base64')

    // payload JSON.stringify（键顺序由服务端原始 JSON 决定，JavaScript 保留插入顺序）
    const data = Buffer.from(JSON.stringify(payload), 'utf8')

    const key = getPubKey()
    const ok = cryptoVerify(null, data, key, sig)

    log('verify', `payload=${data.length}B, sig=${sig.length}B → ${ok ? 'PASS' : 'FAIL'}`)
    if (!ok) {
      log('verify', `DIAG: payload=${data.toString('utf8')}`)
      log('verify', `DIAG: sigPrefix=${signatureBase64Url.slice(0, 32)} pubKeyDER=${PUB_KEY_DER_HEX.slice(0, 20)}...`)
    }
    return ok
  } catch (e) {
    log('verify', `异常: ${(e as Error).message}`)
    return false
  }
}

// ============ store.ts — 加密存储（文档 §6） ============

function userDataDir(): string {
  return app.getPath('userData')
}

function licenseDir(): string {
  const dir = path.join(userDataDir(), 'license')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

function encrypt(data: string): Buffer {
  try {
    if (safeStorage.isEncryptionAvailable()) return safeStorage.encryptString(data)
  } catch { /* ignore */ }
  const key = createHash('sha256').update('xpuzi-fallback-key|' + machineCode()).digest()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), enc])
}

function decrypt(buf: Buffer): string {
  try {
    if (safeStorage.isEncryptionAvailable()) return safeStorage.decryptString(buf)
  } catch { /* ignore */ }
  const key = createHash('sha256').update('xpuzi-fallback-key|' + machineCode()).digest()
  const iv = buf.subarray(0, 12)
  const tag = buf.subarray(12, 28)
  const enc = buf.subarray(28)
  const d = createDecipheriv('aes-256-gcm', key, iv)
  d.setAuthTag(tag)
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8')
}

export function saveBundle(bundle: LicenseBundle) {
  const dir = licenseDir()
  const enc = encrypt(JSON.stringify(bundle))
  writeFileSync(path.join(dir, 'license.dat'), enc)
  log('store', `license.dat 已保存 (${enc.length} bytes)`)
}

export function loadBundle(): LicenseBundle | null {
  const file = path.join(licenseDir(), 'license.dat')
  if (!existsSync(file)) return null
  try {
    const buf = readFileSync(file)
    const plain = decrypt(buf)
    const bundle = JSON.parse(plain) as LicenseBundle
    if (!bundle?.payload || !bundle?.signature) return null
    return bundle
  } catch (e) {
    log('store', `license.dat 读取/解密失败: ${(e as Error).message}`)
    return null
  }
}

export function clearBundle() {
  const dir = licenseDir()
  rmSync(path.join(dir, 'license.dat'), { force: true })
  rmSync(path.join(dir, 'meta.dat'), { force: true })
  log('store', '已清除本地票据')
}

export function saveMeta(meta: LicenseMeta) {
  const dir = licenseDir()
  const enc = encrypt(JSON.stringify(meta))
  writeFileSync(path.join(dir, 'meta.dat'), enc)
}

export function loadMeta(): LicenseMeta | null {
  const file = path.join(licenseDir(), 'meta.dat')
  if (!existsSync(file)) return null
  try {
    const buf = readFileSync(file)
    return JSON.parse(decrypt(buf))
  } catch { return null }
}

// ============ isActivated 判定（文档 §7） ============

export function isActivated(): LicensePayload | null {
  const bundle = loadBundle()
  if (!bundle?.payload || !bundle?.signature) return null
  if (bundle.payload.machineCode !== machineCode()) {
    log('activated', `machineCode 不匹配: file=${bundle.payload.machineCode} local=${machineCode()}`)
    return null
  }
  if (!verifyLicense(bundle.payload, bundle.signature)) {
    log('activated', '验签失败')
    return null
  }
  if (bundle.payload.expiresAt > 0 && Date.now() / 1000 >= bundle.payload.expiresAt) {
    log('activated', `已过期: expiresAt=${bundle.payload.expiresAt}`)
    return null
  }
  return bundle.payload
}

// ============ API 客户端 ============

type ApiRawResult =
  | { ok: true; rawText: string; httpStatus: number }
  | { ok: false; rawText: string; httpStatus: number; error: string; hint?: string }

const SERVER_BASE = 'https://license.xpuzi.com'

async function apiCall(endpoint: string, body: Record<string, unknown>): Promise<ApiRawResult> {
  const url = `${SERVER_BASE}${endpoint}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15000)

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': 'XpuziRemover/' + app.getVersion(),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    // arrayBuffer + TextDecoder（比 resp.text() 更可靠）
    const rawBytes = new Uint8Array(await resp.arrayBuffer())
    const rawText = new TextDecoder('utf-8').decode(rawBytes)
    clearTimeout(timer)

    let data: any
    try { data = JSON.parse(rawText) } catch {
      // 非 JSON 响应 → 可能是 HTML 错误页 / 404
      const preview = rawText.slice(0, 120).replace(/\s+/g, ' ')
      return {
        ok: false, rawText, httpStatus: resp.status,
        error: resp.status === 404 ? 'API_NOT_FOUND' : 'BAD_RESPONSE',
        hint: resp.status === 404
          ? '授权服务暂不可用（HTTP 404），请稍后重试或联系客服'
          : `服务端返回非 JSON (HTTP ${resp.status}): ${preview}`,
      }
    }

    if (!resp.ok || !data.ok) {
      return { ok: false, rawText, httpStatus: resp.status, error: data.error || 'NET_ERROR', hint: data.hint }
    }
    return { ok: true, rawText, httpStatus: resp.status }
  } catch (e) {
    clearTimeout(timer)
    const msg = (e as Error).message || String(e)
    if (msg.includes('aborted')) return { ok: false, rawText: '', httpStatus: 0, error: 'NET_ERROR', hint: '请求超时，请检查网络后重试' }
    return { ok: false, rawText: '', httpStatus: 0, error: 'NET_ERROR', hint: msg }
  }
}

// ============ activate.ts — 激活 / 换机 / 复核 ============

function trimKey(key: string): string {
  return key.trim().toUpperCase()
}

export async function handleActivate(code: string): Promise<ActivateResult> {
  const key = trimKey(code)
  if (!key) return { ok: false, activated: false, errorCode: 'EMPTY_CODE', error: '请输入激活码' }

  const res = await apiCall('/v1/license/activate', {
    key, machineCode: machineCode(), os: process.platform, softwareCode: SOFTWARE_CODE,
  })

  if (!res.ok) return { ok: false, activated: false, errorCode: res.error, error: res.hint || res.error }

  let data: any
  try { data = JSON.parse(res.rawText) } catch {
    return { ok: false, activated: false, error: '响应格式错误' }
  }

  const payload: LicensePayload = data.license
  const signature: string = data.signature
  if (!payload || !signature) return { ok: false, activated: false, error: '响应缺少 license/signature' }

  // 本地验签
  if (!verifyLicense(payload, signature)) {
    log('activate', '本地验签失败，激活拒绝')
    return { ok: false, activated: false, error: '本地验签失败，票据可能被篡改' }
  }

  // machineCode 必须匹配
  if (payload.machineCode !== machineCode()) {
    return { ok: false, activated: false, error: '机器码不匹配' }
  }

  saveBundle({ payload, signature })
  saveMeta({
    lastVerifiedAt: Math.floor(Date.now() / 1000),
    rebindCount: data.rebindCount ?? 0,
    rebindLimit: data.rebindLimit,
  })

  log('activate', `激活成功! plan=${payload.plan}, expiresAt=${payload.expiresAt || '永久'}`)
  return { ok: true, activated: true, payload }
}

export async function handleRebind(code: string): Promise<ActivateResult> {
  const key = trimKey(code)
  if (!key) return { ok: false, activated: false, errorCode: 'EMPTY_CODE', error: '请输入激活码' }

  const res = await apiCall('/v1/license/rebind', {
    key, machineCode: machineCode(), os: process.platform, softwareCode: SOFTWARE_CODE,
  })

  if (!res.ok) {
    if (res.error === 'REBIND_LIMIT_EXCEEDED') return { ok: false, activated: false, errorCode: res.error, error: '换机次数已用完，请联系客服' }
    return { ok: false, activated: false, errorCode: res.error, error: res.hint || res.error }
  }

  let data: any
  try { data = JSON.parse(res.rawText) } catch { return { ok: false, activated: false, error: '响应格式错误' } }

  const payload: LicensePayload = data.license
  const signature: string = data.signature
  if (!verifyLicense(payload, signature)) return { ok: false, activated: false, error: '本地验签失败' }

  saveBundle({ payload, signature })
  saveMeta({ lastVerifiedAt: Math.floor(Date.now() / 1000), rebindCount: data.rebindCount ?? 0, rebindLimit: data.rebindLimit })

  log('rebind', '换机重绑成功')
  return { ok: true, activated: true, payload }
}

export function handleUnbind(): ActivateResult {
  clearBundle()
  return { ok: true, activated: false }
}

// 文档 §3.3 / §9 — 静默复核
const INVALID_CODES = new Set([
  'LICENSE_NOT_FOUND', 'LICENSE_NOT_ACTIVATED', 'LICENSE_REVOKED',
  'LICENSE_DISABLED', 'LICENSE_EXPIRED', 'MACHINE_MISMATCH',
  'SOFTWARE_DISABLED', 'SOFTWARE_MISMATCH',
])

export async function verifyOnStartup(): Promise<void> {
  const bundle = loadBundle()
  if (!bundle?.payload) return

  try {
    const res = await apiCall('/v1/license/verify', {
      licenseId: bundle.payload.licenseId,
      machineCode: machineCode(),
      signature: bundle.signature,
      softwareCode: SOFTWARE_CODE,
    })
    if (res.ok) {
      saveMeta({ ...(loadMeta() || {}), lastVerifiedAt: Math.floor(Date.now() / 1000) })
      log('verify', '启动静默复核通过')
    } else if (INVALID_CODES.has(res.error)) {
      log('verify', `服务端明确失效 (${res.error})，清除本地票据`)
      clearBundle()
    } else {
      log('verify', `复核返回非失效错误: ${res.error}，保持离线放行`)
    }
  } catch (e) {
    // 网络错误一律放行
    log('verify', `网络异常放行: ${(e as Error).message}`)
  }
}

// ============ 门面：getLicenseState ============

export function getLicenseState(): LicenseState {
  const payload = isActivated()
  const meta = loadMeta()
  const nowSec = Math.floor(Date.now() / 1000)
  const offlineDays = meta ? Math.max(0, Math.floor((nowSec - meta.lastVerifiedAt) / 86400)) : 999

  return {
    activated: !!payload,
    machineCode: machineCode(),
    plan: payload?.plan,
    licenseId: payload?.licenseId,
    issuedAt: payload?.issuedAt,
    seats: payload?.seats,
    expiresAt: payload?.expiresAt,
    rebindCount: meta?.rebindCount,
    rebindLimit: meta?.rebindLimit,
    rebindRemaining: meta?.rebindLimit != null ? (meta.rebindLimit - (meta.rebindCount || 0)) : undefined,
    offlineDays,
    freeLimit: FREE_LIMIT,
  }
}

export { SOFTWARE_CODE, PUB_KEY_DER_HEX, APP_SALT }

// ============ 兼容层（供旧 ipc.ts / index.ts 调用） ============

export const getStatus = getLicenseState
export const activate = handleActivate
export const unbind = handleUnbind
export const refresh = verifyOnStartup
export const clear = clearBundle
export const getMachineCode = machineCode

// index.ts 启动时加载票据 → 实际就是 getLicenseState
export async function loadLocalLicense(): Promise<LicenseState> {
  return getLicenseState()
}

// index.ts 启动时注册后台复核 → verifyOnStartup + 30min 周期
let schedulerTimer: NodeJS.Timeout | null = null
export function startRefreshScheduler() {
  // 立即跑一次
  void verifyOnStartup()
  // 之后每 30min 静默复核一次
  if (schedulerTimer) clearInterval(schedulerTimer)
  schedulerTimer = setInterval(() => void verifyOnStartup(), 30 * 60 * 1000)
}

// 旧 rebind IPC 签名: rebind({ key, licenseId }) → 我们只需要 key
export async function rebind(args: { key?: string; licenseId?: number }): Promise<ActivateResult> {
  return handleRebind(args.key || '')
}

// ============ 免费额度门控 ============

interface UsageData {
  mc: string
  counters: { [feature: string]: number }
  taskIds: string[]
}

const USAGE_FILE = 'usage.dat'

function usageKey(): string {
  return createHash('sha256').update(machineCode() + '|' + APP_SALT).digest('hex').slice(0, 16)
}

function loadUsage(): UsageData {
  const file = path.join(licenseDir(), USAGE_FILE)
  if (!existsSync(file)) return { mc: usageKey(), counters: {}, taskIds: [] }
  try {
    const buf = readFileSync(file)
    const plain = decrypt(buf)
    const data = JSON.parse(plain) as UsageData
    if (data.mc !== usageKey()) return { mc: usageKey(), counters: {}, taskIds: [] }
    return data
  } catch { return { mc: usageKey(), counters: {}, taskIds: [] } }
}

function saveUsage(data: UsageData) {
  const enc = encrypt(JSON.stringify(data))
  writeFileSync(path.join(licenseDir(), USAGE_FILE), enc)
}

// 每日重置（自然日 UTC）
function usageDayKey(): string {
  const d = new Date()
  return `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}`
}

let lastDayCheck = ''
let dailyCounters: { [k: string]: number } = {}

function ensureDailyReset() {
  const day = usageDayKey()
  if (day === lastDayCheck) return
  lastDayCheck = day
  const usage = loadUsage()
  dailyCounters = usage.counters[day] || {}
}

export async function checkAndConsumeEraseQuota(): Promise<{ ok: boolean; remaining: number; message?: string }> {
  if (isActivated()) return { ok: true, remaining: 999 }
  ensureDailyReset()
  const today = usageDayKey()
  const used = dailyCounters['erase'] || 0
  if (used >= FREE_LIMIT) {
    return { ok: false, remaining: 0, message: `每日免费额度已用完（${FREE_LIMIT}/${FREE_LIMIT}），请激活后继续使用` }
  }
  dailyCounters['erase'] = used + 1
  const usage = loadUsage()
  usage.counters[today] = dailyCounters
  saveUsage(usage)
  return { ok: true, remaining: FREE_LIMIT - used - 1 }
}

