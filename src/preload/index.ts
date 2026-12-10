import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('api', {
  // STTN
  sttn: {
    probe: () => ipcRenderer.invoke('sttn:probe'),
    models: () => ipcRenderer.invoke('sttn:models'),
    inpaint: (input: string, mask: string, output: string, range?: { startTime?: number; endTime?: number }) =>
      ipcRenderer.invoke('sttn:inpaint', { input, mask, output, ...range }),
    stop: () => ipcRenderer.invoke('sttn:stop'),
    detectSubtitles: (videoPath: string, options?: { padX?: number; padY?: number; timePadFrames?: number }) =>
      ipcRenderer.invoke('sttn:detectSubtitles', videoPath, options),
    subscribeLog: () => ipcRenderer.invoke('sttn:subscribeLog'),
  },

  // 读取工作目录内文件为 data URL（dev http 源无法加载 file://）
  file: {
    readDataUrl: (filePath: string) => ipcRenderer.invoke('file:readDataUrl', { filePath }),
  },

  // 本地媒体播放地址（<video> 用）
  media: {
    fileUrl: (filePath: string) => ipcRenderer.invoke('media:fileUrl', filePath),
  },

  // 系统默认输出目录
  settings: {
    getDefaultOutputDir: () => ipcRenderer.invoke('settings:defaultOutputDir'),
  },

  // 快速擦除（ffmpeg removelogo）
  fastErase: {
    run: (input: string, boxes: Array<{ x: number; y: number; w: number; h: number; timeStart?: number; timeEnd?: number; keyframes?: Array<{ t: number; rects: Array<[number, number, number, number]> }> }>, output?: string, options?: { pad?: number }) =>
      ipcRenderer.invoke('fastErase:run', { input, boxes, output, options }),
    stop: () => ipcRenderer.invoke('fastErase:stop'),
  },

  // 快速擦除进度推送
  onFastEraseProgress: (cb: (p: { percent: number }) => void) => {
    const listener = (_e: unknown, p: { percent: number }) => cb(p)
    ipcRenderer.on('fastErase:progress', listener)
    return () => ipcRenderer.removeListener('fastErase:progress', listener)
  },

  // AI 擦除（支持每区域独立时间段 + 关键帧动态轨迹）
  aiErase: {
    run: (input: string, boxes: Array<{ x: number; y: number; w: number; h: number; timeStart?: number; timeEnd?: number; keyframes?: Array<{ t: number; rects: Array<[number, number, number, number]> }> }>, output: string, options?: { neighborStride?: number; maxRef?: number; clipGap?: number; engine?: 'sttn' | 'lama' }) =>
      ipcRenderer.invoke('aiErase:run', { input, boxes, output, options }),
  },

  // AI 擦除阶段进度推送
  onAiEraseProgress: (cb: (p: { message: string; percent?: number }) => void) => {
    const listener = (_e: unknown, p: { message: string; percent?: number }) => cb(p)
    ipcRenderer.on('aiErase:progress', listener)
    return () => ipcRenderer.removeListener('aiErase:progress', listener)
  },

  // 模型下载进度推送（主进程 → renderer）
  onModelProgress: (cb: (p: { percent: number; bytes: number; total: number }) => void) => {
    const listener = (_e: unknown, p: { percent: number; bytes: number; total: number }) => cb(p)
    ipcRenderer.on('model:progress', listener)
    return () => ipcRenderer.removeListener('model:progress', listener)
  },

  // 日志
  onLog: (cb: (data: string) => void) => {
    const listener = (_e: unknown, data: string) => cb(data)
    ipcRenderer.on('sttn:log', listener)
    return () => ipcRenderer.removeListener('sttn:log', listener)
  },

  // 对话框
  dialog: {
    openVideo: () => ipcRenderer.invoke('dialog:openVideo'),
    openVideos: () => ipcRenderer.invoke('dialog:openVideos'),
    saveVideo: (defaultName: string) => ipcRenderer.invoke('dialog:saveVideo', defaultName),
    openDir: () => ipcRenderer.invoke('dialog:openDir'),
  },

  // 路径
  path: {
    open: (target: string) => ipcRenderer.invoke('path:open', target),
  },

  // mask
  mask: {
    pathFor: (videoPath: string) =>
      ipcRenderer.invoke('mask:pathFor', { videoPath }),
    generateDefault: (width: number, height: number, outPath: string) =>
      ipcRenderer.invoke('mask:generateDefault', { width, height, outPath }),
    save: (dataUrl: string, outPath: string) =>
      ipcRenderer.invoke('mask:save', { dataUrl, outPath }),
  },

  // video
  video: {
    extractFrame: (videoPath: string) =>
      ipcRenderer.invoke('video:extractFrame', { videoPath }),
    extractSampleFrames: (videoPath: string, times: number[]) =>
      ipcRenderer.invoke('video:extractSampleFrames', { videoPath, times }),
  },

  // model
  model: {
    info: () => ipcRenderer.invoke('model:info'),
    download: (url: string) => ipcRenderer.invoke('model:download', { url }),
    importLocal: () => ipcRenderer.invoke('model:importLocal'),
    openRelease: () => ipcRenderer.invoke('model:openRelease'),
  },
  // 系统功能
  sys: {
    openExternal: (url: string) => ipcRenderer.invoke('sys:openExternal', { url }),
    detectGpu: () => ipcRenderer.invoke('sys:detectGpu'),
    /** 轻量 GPU 信息（带缓存，启动时检测一次） */
    gpuInfo: () => ipcRenderer.invoke('sys:gpuInfo') as Promise<{ hasNvidia: boolean; gpuName: string | null }>,
    setGpuMode: (mode: 0 | 1 | 2) => ipcRenderer.invoke('sys:setGpuMode', mode),
  },

  // app
  app: {
    getVersion: () => ipcRenderer.invoke('app:getVersion'),
    setTitleBarOverlay: (dark: boolean) => ipcRenderer.invoke('app:setTitleBarOverlay', { dark }),
  },

  // === 授权 ===
  license: {
    status: () => ipcRenderer.invoke('license:status'),
    machineCode: () => ipcRenderer.invoke('license:machineCode'),
    activate: (key: string) => ipcRenderer.invoke('license:activate', { key }),
    refresh: () => ipcRenderer.invoke('license:refresh'),
    rebind: (args?: { key?: string; licenseId?: number }) => ipcRenderer.invoke('license:rebind', args || {}),
    unbind: () => ipcRenderer.invoke('license:unbind'),
    clear: () => ipcRenderer.invoke('license:clear'),
    checkEraseQuota: () => ipcRenderer.invoke('license:checkEraseQuota'),
  },
})
