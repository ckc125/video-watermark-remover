# Video Watermark Remover — 独立客户端开发方案

> **替代产品**: X-Translate（AI 翻译软件）内置的"AI 去字幕"功能  
> **新项目路径**: `E:\ai_projects\video-watermark-remover`  
> **sidecar 来源**: 从 X-Translate desktop-client/sidecar/sttn/ 搬来，**已验证 GPU e2e 全绿**  
> **sidecar 体积**: 3739 MB（含 cu121 torch + STTN 模型定义）  
> **模型权重**: sttn.pth 66.3 MB（用户下载，不打包）

---

## 一、技术选型

| 层 | 技术 | 理由 |
|----|------|------|
| **UI 框架** | Electron 30 + Vue 3 + TypeScript | 和 X-Translate 同技术栈，sidecar 交互协议已验证 |
| **打包** | electron-builder (`--win dir --x64`) | 主项目同构，5.7 GB 可接受（GPU 加速刚性需求） |
| **sidecar 协议** | NDJSON over stdin/stdout（一行 JSON） | 已跑通 ping/info/list_models/inpaint_video/shutdown |
| **模型** | STTN v1（固定输入 640×120，多帧联合 Transformer） | 12x 加速 对比 LaMa；无时序闪烁；sidecar 已写好 |
| **OCR（可选）** | PaddleOCR v5 或 RapidOCR | 用于自动检测字幕位置（非 MVP 必需，MVP 手动框选或全屏遮罩） |
| **视频 I/O** | ffmpeg.exe（bundled，libopenh264） | sidecar 已实现 |

**sidecar 现状**（从主项目搬过来即可用）：
```
sidecar/sttn/
├── sttn_sidecar.py    ← NDJSON 协议 + 连通组件裁剪 + STTN 推理 + ffmpeg 合成
└── sttn_model.py      ← InpaintGenerator (8层 Transformer + 多尺度 patch attention)
打包后 (PyInstaller --clean): resources/bin/lama/lama-sidecar.exe + _internal/ 3739 MB
```

---

## 二、架构

```
┌──────────────────────────────────────────────────────────┐
│  X-Translate.exe                                          │
│  ┌────────────────────────────────────────────────────┐  │
│  │  main/                                              │  │
│  │  ├─ main.ts        (Electron 主进程入口)           │  │
│  │  ├─ sttnEngine.ts  (sidecar 启动/停止/NDJSON 交互) │  │
│  │  ├─ videoService.ts (ffmpeg 抽帧/合成封装)          │  │
│  │  └─ ipc.ts         (ipcMain ↔ renderer 事件桥)      │  │
│  │                                                      │  │
│  │  preload/                                           │  │
│  │  └─ index.ts       (contextBridge 暴露安全 API)      │  │
│  └────────────────────────────────────────────────────┘  │
│                      ↕ IPC                                │
│  ┌────────────────────────────────────────────────────┐  │
│  │  renderer/ (Vue 3 + Element Plus)                   │  │
│  │  ├─ App.vue                                        │  │
│  │  ├─ views/                                         │  │
│  │  │  ├─ Home.vue          (拖拽视频 → 开始)          │  │
│  │  │  ├─ Erase.vue         (框选/自动检测 → 擦除)      │  │
│  │  │  ├─ Progress.vue      (进度/日志)                │  │
│  │  │  └─ Settings.vue      (GPU/CPU 切换/模型下载)    │  │
│  │  └─ stores/settings.ts                              │  │
│  └────────────────────────────────────────────────────┘  │
│                                                           │
│  resources/                                               │
│  ├─ app.asar                                              │
│  ├─ ffmpeg.exe                                            │
│  └─ bin/lama/lama-sidecar.exe + _internal/  (3739 MB)     │
└──────────────────────────────────────────────────────────┘
                         ↕ stdin/stdout NDJSON
┌──────────────────────────────────────────────────────────┐
│  sttn-sidecar.exe (PyInstaller 打包)                      │
│                                                           │
│  Commands: ping / info / list_models / inpaint_video      │
│            / shutdown                                     │
│                                                           │
│  模型权重:  ~/X-Translate/models/sttn/sttn.pth (用户下载) │
└──────────────────────────────────────────────────────────┘
```

---

## 三、MVP 功能范围

### Phase 1（核心，~5 天）

| # | 功能 | 复杂度 | 来源/说明 |
|---|------|--------|----------|
| 1 | 拖拽视频到窗口 | ⭐ | 原生 Electron open dialog |
| 2 | 视频预览 + 帧快照 | ⭐ | ffmpeg 抽第一帧 |
| 3 | **手动框选字幕区域** | ⭐⭐ | 前端 canvas overlay |
| 4 | **全屏快速遮罩**（用户不想框选） | ⭐⭐ | 默认底部 3/16 高区域 = VSR split_h |
| 5 | STTN sidecar 启动 + NDJSON 交互 | ⭐⭐ | 从主项目 `eraseSidecar.ts` 复制改路径 |
| 6 | GPU/CPU 自动检测 | ⭐⭐ | sidecar 已实现：`map_location='cuda:0' if available else 'cpu'` |
| 7 | 进度条 + 实时日志 | ⭐⭐ | sidecar stderr 解析 + IPC |
| 8 | 导出完成提示 + 打开目录 | ⭐ | shell.openPath() |
| 9 | **模型下载器**（首次运行引导） | ⭐⭐ | Google Drive gdown → userData/models/sttn/sttn.pth |
| 10 | Settings 页面（GPU/CPU 切换、模型路径、日志） | ⭐⭐ | 一个 tab 页 |

### Phase 2（增强，可选，~3 天）

| # | 功能 | 复杂度 | 说明 |
|---|------|--------|------|
| A | **PaddleOCR 自动检测字幕区域** | ⭐⭐⭐ | 省去手动框选，打包需 +200MB（PP-OCRv5 wheel） |
| B | 多区域 + 时间段（VSR 的 per-box 独立时间段） | ⭐⭐ | sidecar 支持多 mask，改参数即可 |
| C | 多模型切换（保留 LaMa CPU 版给纯 CPU 用户） | ⭐⭐⭐ | CPU 用户 STTN 太慢，LaMa 0.9 FPS 比 STTN 0.27 FPS 快 3x |
| D | 批处理（批量视频目录扫） | ⭐⭐ | 逐个调 sidecar，串行走队列 |

### Phase 3（远期）

| # | 功能 | 说明 |
|---|------|------|
| a | **AMD GPU DirectML** | ONNX Runtime DirectML EP，需先把 STTN 导出 ONNX（FFC 算子可能有障碍） |
| b | **分发包**（CPU 版 / GPU 版） | 运行时检测 GPU 自动选 sidecar，让 CPU 用户省 3.2 GB |

---

## 四、sidecar NDJSON 协议（已实现）

```
启动 ready:  {"ok": true, "op": "ready", "version": "0.1.0"}
ping:        {"op":"ping"}
             → {"ok": true, "pong": true}
info:        {"op":"info"}
             → {"ok":true,"device":"cuda:0","torch_loaded":true,
                "loaded_model":"...sttn.pth","model_input_size":"640x120",
                "cuda_available":true,"cuda_device":"RTX 4070 SUPER"}
list_models: {"op":"list_models"}
             → {"ok":true,"models":[{"id":"sttn","name":"...","installed":true}]}
inpaint_video:
             {"op":"inpaint_video",
              "input":"D:/video/in.mp4",
              "mask":"D:/video/mask.png",
              "output":"D:/video/out.mp4",
              "model":"sttn",
              "id":"v1"}
             → 边处理边 stderr 输出进度
             → {"ok":true,"frames":301,"fps":10.9,"infer_sec":27.5,"total_sec":141.0,"id":"v1"}
shutdown:    {"op":"shutdown"}
```

---

## 五、性能基准（已实测）

| 指标 | GPU (RTX 4070 SUPER 12GB) | CPU |
|------|---------------------------|-----|
| 301 帧推理 | **27.5s (10.9 FPS)** | 37.4s / 10 帧 (0.27 FPS) |
| 1 分钟视频 (1800 帧) | ~165s 推理 + ~200s IO = **6 min 总** | 112 min 推理 + ~200s IO = **近 2 小时** |
| 10 分钟视频 | **~55 min** | ~19 小时 |

## 六、体积预估

| 组成 | 大小 |
|------|------|
| Electron 30 壳 | ~350 MB |
| ffmpeg.exe | 80 MB |
| **lama sidecar** (cu121 torch + STTN) | **3739 MB** |
| 主程序 (app.asar) | ~10 MB |
| locales + icon | ~40 MB |
| **win-unpacked 总** | **≈ 4220 MB ≈ 4.1 GB** |
| NSIS 安装包 (压缩率 45%) | **≈ 1.9 GB** |

## 七、目录结构

```
E:\ai_projects\video-watermark-remover\
├── package.json                  ← Electron + Vue 3 脚手架
├── electron-builder.yml          ← win dir x64 配置
├── README.md
│
├── src/
│   ├── main/                     ← Electron 主进程
│   │   ├── index.ts              ← 入口
│   │   ├── sttnEngine.ts         ← sidecar 启动/停止/NDJSON 交互
│   │   ├── ipc.ts                ← ipcMain handlers
│   │   └── paths.ts              ← 路径常量（sidecar/ffmpeg/userData）
│   │
│   ├── preload/
│   │   └── index.ts              ← contextBridge
│   │
│   └── renderer/                 ← Vue 3 前端
│       ├── index.html
│       ├── src/
│       │   ├── App.vue
│       │   ├── main.ts
│       │   ├── views/
│       │   │   ├── Home.vue
│       │   │   ├── Erase.vue
│       │   │   └── Settings.vue
│       │   └── stores/settings.ts
│
├── sidecar/                      ← sidecar 源码（从主项目复制）
│   ├── sttn/
│   │   ├── sttn_sidecar.py
│   │   └── sttn_model.py
│   └── lama-sidecar.spec
│
├── resources/                    ← 打包时原样拷到 win-unpacked/resources/
│   ├── bin/lama/                 ← 已 PyInstaller 的 sidecar
│   └── ffmpeg.exe
│
└── scripts/
    └── build-sidecar.ps1
```

## 八、开发计划（Phase 1）

| 天 | 任务 | 交付 |
|----|------|------|
| D1 | 脚手架搭建 + Electron + Vue 3 + TS + electron-builder 配置 | npm run build → 空壳 win-unpacked |
| D1 | 搬 sidecar 源码 + PyInstaller --clean 打包 sidecar | resources/bin/lama/ 3739 MB sidecar |
| D2 | sttnEngine.ts + paths.ts + ipc.ts（sidecar 启动 + ping/info 打通） | main ↔ sidecar NDJSON 全通 |
| D2 | Erase.vue 手动框选 UI（canvas overlay + 遮罩导出） | 帧快照 + 区域选择 + mask.png |
| D3 | inpaint_video IPC + 进度条 + stderr 实时日志解析 | sidecar 推理过程实时可见 |
| D3 | 模型下载器（首次引导 + Google Drive 权重下载） | userData/models/sttn/sttn.pth 自动就位 |
| D4 | Settings.vue（GPU/CPU 切换、日志开关、打开目录） | settings.json 持久化 |
| D5 | 端到端验证 + bug 修复 + README | 拖拽 1080p 视频 → 框选 → 6 min 内擦完 |

## 九、风险 & 对策

| 风险 | 对策 |
|------|------|
| **CPU 用户 STTN 太慢**（0.27 FPS） | Phase 2 保留 LaMa CPU 版 sidecar，settings.json 选模型 |
| **sidecar 3.7 GB** | Phase 2 分发包：CPU 用户走 LaMa sidecar (489MB) |
| **PyInstaller DLL 收集**（已验证 OK） | cu121 torch PyInstaller 14→39 binary entries，spec 已加 TensorRT 黑名单 |
| **Python 3.12 encoding**（已验证 OK） | sidecar 启动时强制 `PYTHONUTF8=1` + `reconfigure(encoding='utf-8')` |
| **numpy negative stride**（已验证 OK） | `.copy()` 修复 BGR→RGB slice |
| **旧 torch total_mem API**（已验证 OK） | torch 2.4+ 改叫 `.total_memory` |



