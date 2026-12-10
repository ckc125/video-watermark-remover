/**
 * window.api 类型声明
 */

declare global {
  interface Window {
    api: {
      sttn: {
        probe(): Promise<any>
        models(): Promise<any>
        inpaint(input: string, mask: string, output: string, range?: { startTime?: number; endTime?: number }): Promise<any>
        stop(): Promise<any>
        detectSubtitles(videoPath: string, options?: { padX?: number; padY?: number; timePadFrames?: number }): Promise<{
          ok: boolean
          regions?: Array<{ x: number; y: number; w: number; h: number; timeStart: number; timeEnd: number; hits: number }>
          frames?: number
          error?: string
        }>
        subscribeLog(): Promise<any>
      }
      file: {
        readDataUrl(filePath: string): Promise<string>
      }
      media: {
        fileUrl(filePath: string): Promise<string>
      }
      settings: {
        getDefaultOutputDir(): Promise<string>
      }
      fastErase: {
        run(
          input: string,
          boxes: Array<{ x: number; y: number; w: number; h: number; timeStart?: number; timeEnd?: number; keyframes?: Array<{ t: number; rects: Array<[number, number, number, number]> }> }>,
          output?: string,
          options?: { pad?: number },
        ): Promise<{ ok: boolean; output?: string; error?: string }>
        stop(): Promise<any>
      }
      onFastEraseProgress(cb: (p: { percent: number }) => void): () => void
      aiErase: {
        run(
          input: string,
          boxes: Array<{ x: number; y: number; w: number; h: number; timeStart?: number; timeEnd?: number; keyframes?: Array<{ t: number; rects: Array<[number, number, number, number]> }> }>,
          output: string,
          options?: { neighborStride?: number; maxRef?: number; clipGap?: number },
        ): Promise<{ ok: boolean; output?: string; error?: string }>
      }
      onAiEraseProgress(cb: (p: { message: string; percent?: number }) => void): () => void
      onModelProgress(cb: (p: { percent: number; bytes: number; total: number }) => void): () => void
      onLog(cb: (data: string) => void): () => void
      dialog: {
        openVideo(): Promise<string | null>
        openVideos(): Promise<string[]>
        saveVideo(defaultName: string): Promise<string | null>
        openDir(): Promise<string | null>
      }
      path: {
        open(target: string): Promise<boolean>
      }
      mask: {
        pathFor(videoPath: string): Promise<string>
        generateDefault(width: number, height: number, outPath: string): Promise<string>
        save(dataUrl: string, outPath: string): Promise<string>
      }
      video: {
        extractFrame(videoPath: string): Promise<{ width: number; height: number; framePath: string; duration: number; fps: number }>
        extractSampleFrames(videoPath: string, times: number[]): Promise<{
          ok: boolean
          frames?: Array<{ t: number; path: string }>
          error?: string
        }>
      }
      model: {
        info(): Promise<{ ready: boolean; path: string; dir: string }>
        download(url: string): Promise<{ ok: boolean; size: number; error?: string }>
        importLocal(): Promise<{ ok: boolean; path: string; size: number } | null>
        openRelease(): Promise<boolean>
      }
      sys: {
        openExternal(url: string): Promise<{ ok: boolean; error?: string }>
        detectGpu(): Promise<{
          hasNvidia: boolean
          gpuName: string | null
          memoryMB: number | null
          driverVersion: string | null
        }>
        setGpuMode(mode: 0 | 1 | 2): Promise<{ ok: boolean }>
      }
      app: {
        getVersion(): Promise<string>
        setTitleBarOverlay(dark: boolean): Promise<boolean>
      }
      license: {
        status(): Promise<{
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
        }>
        machineCode(): Promise<string>
        activate(key: string): Promise<{ ok: boolean; error?: string; hint?: string; status?: any }>
        refresh(): Promise<{ ok: boolean; cleared?: boolean; error?: string }>
        rebind(args?: { key?: string; licenseId?: number }): Promise<{ ok: boolean; error?: string; hint?: string; status?: any }>
        unbind(): Promise<{ ok: boolean; error?: string; hint?: string }>
        clear(): Promise<{ ok: boolean }>
        checkEraseQuota(): Promise<{ ok: boolean; reason?: string; remaining?: number }>
      }
    }
  }
}

export {}
