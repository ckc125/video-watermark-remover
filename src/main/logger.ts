/**
 * 主进程文件日志：打包版没有控制台，写 <workDir>/main.log 便于现场排查。
 */
import { appendFileSync } from 'node:fs'
import path from 'node:path'
import { workDir } from './paths'

export function log(tag: string, message: string): void {
  const line = `[${new Date().toISOString()}] [${tag}] ${message}`
  try {
    appendFileSync(path.join(workDir(), 'main.log'), line + '\n')
  } catch {}
  console.log(line)
}
