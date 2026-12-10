/**
 * 本地媒体自定义协议 vsr://local/<encodeURIComponent(path)>
 * 让渲染进程的 <video> 能播放本地视频并支持 Range 拖动时间轴
 * （dev 模式 http 源无法直接加载 file:// 媒体资源）
 */
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { protocol } from 'electron'

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
}

/** 必须在 app ready 之前调用 */
export function privilegeMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'vsr',
      privileges: {
        standard: true,
        secure: true,
        stream: true,
        supportFetchAPI: true,
      },
    },
  ])
}

export function mediaFileUrl(filePath: string): string {
  return `vsr://local/${encodeURIComponent(filePath)}`
}

function mediaResponse(filePath: string, status: number, extraHeaders: Record<string, string>, start?: number, end?: number): Response {
  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream'
  const headers: Record<string, string> = {
    'Content-Type': type,
    'Access-Control-Allow-Origin': '*',
    ...extraHeaders,
  }
  if (start !== undefined && end !== undefined) {
    return new Response(
      Readable.toWeb(fs.createReadStream(filePath, { start, end })) as unknown as ReadableStream,
      { status, headers },
    )
  }
  return new Response(
    Readable.toWeb(fs.createReadStream(filePath)) as unknown as ReadableStream,
    { status, headers },
  )
}

/** app ready 之后调用 */
export function registerMediaProtocol(): void {
  protocol.handle('vsr', async (request) => {
    try {
      console.log('[vsr] request:', request.url, 'range:', request.headers.get('range'))
      const url = new URL(request.url)
      if (url.host !== 'local') {
        console.error('[vsr] bad host:', url.host)
        return new Response('not found', { status: 404 })
      }
      const filePath = path.normalize(decodeURIComponent(url.pathname).replace(/^\/+/, ''))
      console.log('[vsr] resolved file:', filePath)
      const stat = await fs.promises.stat(filePath)
      if (!stat.isFile()) return new Response('not found', { status: 404 })

      const range = request.headers.get('range')
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range)
        let start = m && m[1] ? Number(m[1]) : 0
        let end = m && m[2] ? Number(m[2]) : stat.size - 1
        if (Number.isNaN(start) || start < 0) start = 0
        if (Number.isNaN(end) || end >= stat.size) end = stat.size - 1
        if (start > end) start = 0
        return mediaResponse(filePath, 206, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': String(end - start + 1),
          'Accept-Ranges': 'bytes',
        }, start, end)
      }
      return mediaResponse(filePath, 200, {
        'Content-Length': String(stat.size),
        'Accept-Ranges': 'bytes',
      })
    } catch (e) {
      console.error('[vsr] media error:', (e as Error).message)
      return new Response('media error: ' + (e as Error).message, { status: 500 })
    }
  })
}
