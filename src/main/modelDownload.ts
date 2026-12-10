/**
 * STTN 模型下载 — 支持直链 / GitHub raw 多镜像轮询 / Google Drive
 * 主进程专用（Node runtime）
 *
 * 设计原则：快速失败，明确反馈。每个 URL 10s 超时。
 */
import https from 'node:https'
import http from 'node:http'
import { writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { URL } from 'node:url'

const USER_AGENT = 'VideoWatermarkRemover/0.1'
const PER_URL_TIMEOUT = 10000 // 每个 URL 最多等 10s

/** 为 GitHub raw 生成候选 URL（原地址 + 镜像） */
function expandGitHubRaw(url: string): string[] {
  const m = url.match(/^https?:\/\/(?:raw\.githubusercontent\.com|raw\.github\.com|github\.com)\/(.+)$/)
  if (!m) return [url]

  const rest = m[1] // e.g. YaoFANGUK/video-subtitle-remover/main/backend/models/sttn/infer_model.pth
  const fullOriginal = `https://raw.githubusercontent.com/${rest}`

  // 多个镜像 — 每个只试 10s，轮流来
  return [
    fullOriginal,                                   // 0. 原始直连（可能 ECONNRESET）
    `https://gh-proxy.com/${fullOriginal}`,          // 1. gh-proxy
    `https://mirror.ghproxy.com/${fullOriginal}`,   // 2. ghproxy 镜像
    `https://raw.kkgithub.com/${rest}`,              // 3. kkgithub
    `https://ghfast.top/${fullOriginal}`,            // 4. ghfast
  ]
}

/** 跟随重定向下载（单个 URL） */
function fetchOne(
  targetUrl: string,
  destPath: string,
  cookies: string[],
  redirectCount: number,
  onProgress: (percent: number, bytes: number, total: number) => void,
): Promise<{ ok: boolean; size: number; error?: string; finalUrl?: string }> {
  return new Promise((resolve) => {
    if (redirectCount > 10) {
      resolve({ ok: false, size: 0, error: '重定向过多' })
      return
    }

    let parsed: URL
    try {
      parsed = new URL(targetUrl)
    } catch {
      resolve({ ok: false, size: 0, error: `无效 URL: ${targetUrl}` })
      return
    }

    const lib = parsed.protocol === 'https:' ? https : http
    const options: https.RequestOptions = {
      method: 'GET',
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': '*/*',
        ...(cookies.length ? { 'Cookie': cookies.join('; ') } : {}),
      },
      timeout: PER_URL_TIMEOUT,
      rejectUnauthorized: false,
    }

    let req: ReturnType<typeof lib.request>
    let settled = false

    const finish = (result: { ok: boolean; size: number; error?: string; finalUrl?: string }) => {
      if (settled) return
      settled = true
      try { req.destroy() } catch {}
      resolve(result)
    }

    try {
      req = lib.request(options, (res) => {
        const status = res.statusCode || 0

        // 重定向
        if ([301, 302, 303, 307, 308].includes(status)) {
          const loc = res.headers.location
          if (loc) {
            const nextCookies = cookies.concat(
              (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).filter(Boolean),
            )
            res.resume() // 丢弃 body
            const next = new URL(loc, targetUrl).toString()
            fetchOne(next, destPath, nextCookies, redirectCount + 1, onProgress)
              .then((r) => finish(r))
            return
          }
        }

        if (status >= 400) {
          res.resume()
          finish({ ok: false, size: 0, error: `HTTP ${status}` })
          return
        }

        // 下载正文
        const total = parseInt(res.headers['content-length'] || '0', 10) || 0
        let received = 0
        const chunks: Buffer[] = []

        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
          received += chunk.length
          if (total > 0) {
            onProgress(Math.round((received / total) * 100), received, total)
          } else {
            onProgress(0, received, 0)
          }
        })

        res.on('end', async () => {
          if (settled) return
          const buf = Buffer.concat(chunks)
          // 防误下载 HTML 错误页
          if (buf.length > 0 && buf[0] === 0x3c) {
            const head = buf.slice(0, 200).toString('utf-8').toLowerCase()
            if (head.includes('<!doctype html') || head.includes('<html') || head.includes('<body')) {
              finish({ ok: false, size: 0, error: 'URL 返回了 HTML 页面（可能是错误页）' })
              return
            }
          }
          try {
            await writeFile(destPath, buf)
            onProgress(100, buf.length, buf.length)
            finish({ ok: true, size: buf.length, finalUrl: targetUrl })
          } catch (e) {
            finish({ ok: false, size: 0, error: (e as Error).message })
          }
        })

        res.on('error', (e) => finish({ ok: false, size: 0, error: e.message }))
      })

      req.on('error', (e) => finish({ ok: false, size: 0, error: e.code || e.message }))
      req.on('timeout', () => finish({ ok: false, size: 0, error: `连接超时（${PER_URL_TIMEOUT / 1000}s）` }))

      req.end()
    } catch (e) {
      finish({ ok: false, size: 0, error: (e as Error).message })
    }
  })
}

export async function downloadWithProgress(
  url: string,
  destPath: string,
  onProgress: (percent: number, bytes: number, total: number) => void,
): Promise<{ ok: boolean; size: number; error?: string; tried?: string[] }> {
  await mkdir(path.dirname(destPath), { recursive: true })

  let downloadUrl = url.trim()

  // Google Drive share → 直链
  const driveMatch = downloadUrl.match(/drive\.google\.com\/file\/d\/([^/]+)/)
  if (driveMatch) {
    downloadUrl = `https://drive.google.com/uc?export=download&id=${driveMatch[1]}`
  }

  // GitHub raw → 展开多个候选 URL 轮询
  const candidates = expandGitHubRaw(downloadUrl)
  const tried: string[] = []

  let lastErr = '未知错误'
  for (const candidate of candidates) {
    tried.push(candidate)
    console.log('[model] trying:', candidate)
    const result = await fetchOne(candidate, destPath, [], 0, onProgress)
    if (result.ok) {
      console.log('[model] SUCCESS from:', result.finalUrl)
      return { ok: true, size: result.size }
    }
    console.log('[model] failed:', candidate, '→', result.error)
    lastErr = result.error || lastErr
  }

  return {
    ok: false,
    size: 0,
    error: `所有镜像均失败：${lastErr}（共尝试 ${candidates.length} 个源）。请换用本地模型文件或在设置页输入能直接访问的 URL。`,
    tried,
  }
}
