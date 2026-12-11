"""
STTN (Spatial-Temporal Transformer Networks) Sidecar
====================================================
NDJSON 协议: stdin 一行 JSON command → stdout 一行 JSON response
所有日志走 stderr（绝对不能污染 stdout 的 NDJSON 流）。

Commands:
    ping               → {"ok": true, "pong": true}
    info               → {"ok": true, ... 环境信息 ...}
    list_models        → {"ok": true, "models": [...]}
    inpaint_image      → {"op":"inpaint_image","input":"in.png","mask":"mask.png",
                           "output":"out.png","model":"sttn"}
    inpaint_video      → {"op":"inpaint_video","input":"in.mp4","output":"out.mp4",
                           "mask":"mask.png","model":"sttn"}
    shutdown           → {"ok": true}

模型权重位置（按优先级枚举）：
    1. $STTN_MODEL_PATH 环境变量
    2. $XPUZI_USER_DATA_DIR/models/sttn/sttn.pth
    3. sidecar/_models/sttn.pth
"""

import json
import os
import sys
import locale
import traceback
import time
import signal
import subprocess

# PyInstaller 后 filesystem 默认 cp936，中文路径会乱码！强制 UTF-8
os.environ['PYTHONUTF8'] = '1'
os.environ['PYTHONIOENCODING'] = 'utf-8'
try:
    locale.setlocale(locale.LC_ALL, 'en_US.UTF-8')
except (locale.Error, ValueError):
    try:
        locale.setlocale(locale.LC_ALL, 'C.UTF-8')
    except (locale.Error, ValueError):
        pass

from pathlib import Path
from typing import Optional, List

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


# ---------------------------------------------------------------------------
# 日志 / 路径工具
# ---------------------------------------------------------------------------

def _log(msg: str) -> None:
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()


def _progress(message: str, percent: float) -> None:
    """向主进程发 progress 事件（stdout NDJSON），主进程会转发给前端。"""
    sys.stdout.write(json.dumps({"op": "progress", "message": message, "percent": percent}, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _base_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).parent
    return Path(__file__).resolve().parent


def _find_binary_upward(name: str, max_levels: int = 6) -> Optional[str]:
    """从 sidecar 所在目录向上逐级查找可执行文件。

    打包态 sidecar 位于 <resources>/bin/lama/lama/，而 ffmpeg/ffprobe 位于
    <resources>/（需往上 3 级）；开发态位于项目根 resources/。逐级向上查找以兼容
    两种布局，避免只查相邻目录导致打包态找不到内置二进制（ffmpeg: null → 探测失败）。
    """
    cur = _base_dir()
    for _ in range(max_levels):
        cand = cur / name
        if cand.exists():
            return str(cand)
        if cur == cur.parent:
            break
        cur = cur.parent
    cand = _base_dir() / "_internal" / name
    if cand.exists():
        return str(cand)
    return None


def _ffmpeg_path() -> Optional[str]:
    ext = ".exe" if sys.platform == "win32" else ""
    found = _find_binary_upward(f"ffmpeg{ext}")
    if found:
        return found
    import shutil
    return shutil.which("ffmpeg")


_ENCODER_CACHE: Optional[str] = None


def _pick_encoder(ff: str) -> str:
    """探测可用的 H.264 编码器（内置 ffmpeg 可能不带 libopenh264）"""
    global _ENCODER_CACHE
    if _ENCODER_CACHE:
        return _ENCODER_CACHE
    try:
        r = subprocess.run([ff, "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=20)
        text = r.stdout or ""
        for name in ("libopenh264", "libx264"):
            if name in text:
                _ENCODER_CACHE = name
                return name
    except Exception:
        pass
    _ENCODER_CACHE = "mpeg4"
    return _ENCODER_CACHE


def _user_data_dir() -> Optional[Path]:
    raw = os.environ.get("XPUZI_USER_DATA_DIR", "").strip()
    if raw:
        return Path(raw)
    if sys.platform == "win32":
        localappdata = os.environ.get("LOCALAPPDATA", "")
        if localappdata:
            return Path(localappdata) / "X-Translate"
    return None


# ---------------------------------------------------------------------------
# 模型定位 + 加载
# ---------------------------------------------------------------------------

def _model_candidates() -> list[Path]:
    fname = "sttn.pth"
    base = _base_dir()
    cands: list[Path] = []
    env = os.environ.get("STTN_MODEL_PATH", "").strip()
    if env:
        cands.append(Path(env))
    ud = _user_data_dir()
    if ud:
        cands.append(ud / "models" / "sttn" / fname)
    cands.append(base / "_models" / fname)
    cands.append(base.parent / "models" / "sttn" / fname)
    return cands


def _find_model() -> Optional[Path]:
    for p in _model_candidates():
        if p.exists():
            return p
    return None


class _SttnEngine:
    """懒加载的 STTN 推理引擎（单例）。"""

    # STTN 模型固定输入尺寸（patchsize 约束: 160×30 特征图 → 640×120 原图）
    MODEL_W = 640
    MODEL_H = 120

    def __init__(self):
        self._model = None          # nn.Module (InpaintGenerator)
        self._model_path = None
        self._device = "cpu"
        self._loaded = False

    def load(self) -> dict:
        global torch, cv2, np, InpaintGenerator
        if self._loaded:
            return {"ok": True, "cached": True, "device": self._device}

        model_path = _find_model()
        if model_path is None:
            return {
                "ok": False,
                "error": "STTN 模型权重未找到 (sttn.pth)。"
                         "请先在设置→模型管理下载 STTN 模型。",
            }

        _log(f"[sttn] 加载模型 from {model_path}")
        t0 = time.time()
        try:
            import torch
            import cv2
            import numpy as np
            # 把 sidecar 目录加入 path，以便 import sttn_model
            sys.path.insert(0, str(_base_dir()))
            from sttn_model import InpaintGenerator

            # ---- CUDA 能力探测（诊断信息，帮助定位"CUDA 不可用"的根因）----
            _log(f"[sttn] PyTorch {torch.__version__} (CUDA build: {torch.version.cuda}, cuDNN: {torch.backends.cudnn.version() if torch.backends.cudnn.is_available() else 'N/A'})")
            try:
                _nv_ver = torch.cuda.nvrtc_version() if hasattr(torch.cuda, 'nvrtc_version') else 'N/A'
                _log(f"[sttn] NVRTC version: {_nv_ver}")
            except Exception as _e:
                _log(f"[sttn] NVRTC 查询失败: {_e}")

            device = "cuda:0" if torch.cuda.is_available() else "cpu"
            if device.startswith("cuda"):
                self._device = device
            else:
                # CUDA 不可用时，尝试给出诊断提示
                _cuda_err = ""
                try:
                    # 尝试直接调用一次 cuda runtime，捕获底层错误
                    torch.zeros(1).cuda()
                except Exception as _e:
                    _cuda_err = str(_e)
                if _cuda_err:
                    _log(f"[sttn] CUDA 初始化失败详情: {_cuda_err}")
                # 额外提示：如果 PyTorch 是 CUDA 版但仍不可用，多半是驱动太老
                if torch.version.cuda and not torch.cuda.is_available():
                    _log("[sttn] >>> 诊断：检测到 CUDA 版 PyTorch 但 torch.cuda.is_available()=False")
                    _log("[sttn] >>> 最常见原因：NVIDIA 显卡驱动版本过旧。")
                    _log("[sttn] >>> 解决：前往 https://www.nvidia.com/Download/ 下载并安装最新驱动。")
                    _log("[sttn] >>> 本程序内置 PyTorch 2.4.1+cu121，需要 NVIDIA 驱动 >= 535.54.03 (CUDA 12.1)")
                    try:
                        import subprocess as _sp
                        _drv = _sp.run(
                            ["wmic", "path", "win32_videocontroller", "get", "driverversion,name", "/format:csv"],
                            capture_output=True, text=True, timeout=5,
                        )
                        if _drv.stdout:
                            for _ln in _drv.stdout.strip().splitlines():
                                _ll = _ln.lower()
                                if "nvidia" in _ll:
                                    _log(f"[sttn] >>> 你当前的 NVIDIA 驱动信息: {_ln.strip()}")
                    except Exception:
                        pass
                self._device = device

            self._model = InpaintGenerator(init_weights=False).to(device)
            ckpt = torch.load(str(model_path), map_location=device, weights_only=False)
            state_dict = ckpt.get('netG', ckpt)  # 兼容 VSR checkpoint 格式
            self._model.load_state_dict(state_dict, strict=True)
            self._model.eval()

            # GPU 上启用 fp16 autocast（RTX 10xx+ 架构加速 1.5-2x）
            self._use_amp = device.startswith("cuda")
            if self._use_amp:
                _log("[sttn] 启用 AMP autocast (fp16) 加速推理")
                try:
                    torch.backends.cudnn.benchmark = True
                    torch.backends.cuda.matmul.allow_tf32 = True
                except Exception:
                    pass

            self._model_path = model_path
            self._loaded = True
            dt = time.time() - t0

            if device.startswith("cuda"):
                gpu_name = torch.cuda.get_device_name(0)
                vram_gb = torch.cuda.get_device_properties(0).total_memory / 1024**3
                _log(f"[sttn] GPU: {gpu_name} (VRAM {vram_gb:.1f} GB)")
            else:
                _log("[sttn] CUDA 不可用，使用 CPU（速度较慢）")

            _log(f"[sttn] 模型加载完成，耗时 {dt:.1f}s (device={device})")
            return {"ok": True, "cached": False, "load_sec": round(dt, 2), "device": device}

        except Exception as e:
            traceback.print_exc()
            return {"ok": False, "error": f"STTN 模型加载失败: {e}"}


_engine = _SttnEngine()


# ---------------------------------------------------------------------------
# 辅助函数：连通组件分析 + 带状区域裁剪
# ---------------------------------------------------------------------------

def _get_inpaint_area_by_mask(W: int, H: int, mask, multiple: int = 1) -> list[tuple]:
    """从 mask 中找出所有需要修复的水平带状区域。

    借鉴 VSR 的 inpaint_tools.get_inpaint_area_by_mask。
    连通组件分析 → 合并相近孤岛 → 以孤岛中心为基准裁剪固定高度的水平带。

    Args:
        W, H: 图像宽高
        mask: 二值 mask (H, W)，uint8
        multiple: 区域尺寸对齐倍数

    Returns:
        区域列表 [(ymin, ymax, xmin, xmax), ...]
    """
    import cv2 as _cv2
    import numpy as _np

    # 字幕区域高度 = min(H, W * 3/16) —— 借鉴 VSR
    split_h = min(H, int(W * 3 / 16))

    if _np.all(mask == 0):
        return []

    binary = (mask > 0).astype(_np.uint8) * 255
    num_labels, labels, stats, centroids = _cv2.connectedComponentsWithStats(binary, connectivity=8)

    islands = []
    for i in range(1, num_labels):
        area = stats[i, _cv2.CC_STAT_AREA]
        if area < 10:
            continue
        y = int(stats[i, _cv2.CC_STAT_TOP])
        height = int(stats[i, _cv2.CC_STAT_HEIGHT])
        center_y = int(centroids[i][1])
        islands.append((y, y + height, center_y, area))

    if not islands:
        return []

    islands.sort(key=lambda x: x[2])

    # 合并相近孤岛
    merged = []
    current = [islands[0]]
    for i in range(1, len(islands)):
        ymin_curr = min(x[0] for x in current)
        ymax_curr = max(x[1] for x in current)
        top_y, bottom_y, center_y, _ = islands[i]
        new_min = min(ymin_curr, top_y)
        new_max = max(ymax_curr, bottom_y)
        has_connection = (ymax_curr >= top_y - 1) or _np.any(
            binary[ymax_curr:top_y, :] > 0
        ) if ymax_curr < top_y else True
        if new_max - new_min <= split_h and has_connection:
            current.append(islands[i])
        else:
            merged.append(current)
            current = [islands[i]]
    merged.append(current)

    # 为每个组创建带状区域
    result = []
    for group in merged:
        min_y = min(x[0] for x in group)
        max_y = max(x[1] for x in group)
        center_y = sum(x[2] for x in group) // len(group)

        half = split_h // 2
        ymin = max(0, center_y - half)
        ymax = ymin + split_h
        if ymax > H:
            ymax = H
            ymin = max(0, H - split_h)
        # 如果不能完整包含所有孤岛，优先调整位置包含
        if (ymin > min_y or ymax < max_y) and (max_y - min_y <= split_h):
            ymin = min_y
            ymax = min(H, ymin + split_h)
            if ymax > H:
                ymax = H
                ymin = max(0, H - split_h)

        # 使用完整宽度
        area = (ymin, ymax, 0, W)
        if area not in result:
            result.append(area)
    return result


# ---------------------------------------------------------------------------
# 视频修复（STTN 多帧联合推理）
# ---------------------------------------------------------------------------

# 推理参数（由 inpaint_video 请求注入：neighbor_stride / ref_length / max_ref）
_INFERENCE_PARAMS: dict = {}


def _build_text_masks(frames: list, mask_bin, std_k: float = 0.7,
                      dilate_it: int = 1, min_cc: int = 20,
                      loc_thr: int = 6, lo_q: int = 50):
    """把"大块实心矩形"mask 细化为逐帧精确文字 mask。

    背景：主进程 writeMask 用 drawbox t=fill 生成的是整块实心矩形（含文字间隙背景），
    若直接用它混合，STTN 在 640x120 低分辨率重建后放大回原尺寸 → 整块矩形模糊发灰，
    与周围清晰纹理形成明显"模糊补丁"（用户反馈的残影/毛玻璃）。VSR 的做法是 mask 只覆盖
    实际文字像素，间隙背景保留原帧。

    检测算法（双阈值迟滞 + 局部对比，2026-12-06 第六轮修复"AI 白点"）：
    仅用时间中值差分 + 单阈值会漏检文字抗锯齿边缘/描边（这些像素 diff 仅 1-7，与背景噪声
    同量级，低于阈值 → 混合时透岀原帧文字 → 散布白点）。单纯加大膨胀会均匀侵入背景 → 模糊。
    改为：① 高阈值 thr_hi 找文字实心种子；② 低阈值 thr_lo（背景噪声上沿）作时间候选；
    ③ 额外叠加"局部对比度"信号（文字边缘无论多淡都是局部极值，背景噪声是随机散点）；
    ④ 候选集中只保留与种子 8 连通的分量（区域生长）——精准沿文字边缘扩展，不成片侵入背景。
    背景估计仍用整段时间中值（字幕换句，中值滤掉文字）。

    多区域支持：mask 可能含多个分离连通域（不同位置/时间段的字幕）。若直接取并集 bbox，
    两区域之间的大片背景会把填充率拉低到 <0.45 → 整体放弃细化 → 回退静态整块 mask →
    毛玻璃模糊。因此按连通域分别估计背景、分别细化，再合并成全分辨率逐帧 mask。

    Args:
        frames: 所有帧 list[np.ndarray (H,W,3) BGR]
        mask_bin: 二值 mask (H,W) 0/1
        std_k: 高阈值 = b_mean + b_std*std_k（文字实心种子）
        dilate_it: 最终膨胀次数（生长已覆盖边缘，1 次即可，靠羽化软化边界）
        min_cc: 连通域最小面积（过滤散落噪点）
        loc_thr: 局部对比度阈值（|gray - gaussian| > loc_thr 视为文字边缘）
        lo_q: 低阈值分位（bg_px 的 lo_q 分位 +1）

    Returns:
        list[np.ndarray (H,W) float32 0/1]，逐帧精确文字 mask；
        若无有效连通域，返回 None（调用方回退用静态 mask）。
    """
    import cv2 as _cv2
    import numpy as _np

    H, W = mask_bin.shape[:2]
    binary = (mask_bin > 0).astype(_np.uint8)
    num, _labels, cstats, _ = _cv2.connectedComponentsWithStats(binary, connectivity=8)
    comps = []
    for i in range(1, num):
        if int(cstats[i, _cv2.CC_STAT_AREA]) < 10:
            continue
        cx = int(cstats[i, _cv2.CC_STAT_LEFT]); cy = int(cstats[i, _cv2.CC_STAT_TOP])
        cw = int(cstats[i, _cv2.CC_STAT_WIDTH]); ch = int(cstats[i, _cv2.CC_STAT_HEIGHT])
        if cw < 20 or ch < 8:
            continue
        comps.append((cx, cy, cw, ch))
    if not comps:
        return None

    n = len(frames)
    sample_idx = _np.linspace(0, n - 1, min(100, n)).round().astype(int)
    k = _cv2.getStructuringElement(_cv2.MORPH_ELLIPSE, (3, 3))
    full_masks = [_np.zeros((H, W), _np.float32) for _ in frames]
    any_refined = False

    for (cx, cy, cw, ch) in comps:
        x0, y0, x1, y1 = cx, cy, cx + cw - 1, cy + ch - 1
        bw, bh = cw, ch
        sub = binary[y0:y1 + 1, x0:x1 + 1]
        fill_ratio = float(sub.mean())
        # 已是文字/不规则形状（填充率低）→ 该连通域不细化，用其静态形状
        if fill_ratio < 0.45:
            for full in full_masks:
                full[y0:y1 + 1, x0:x1 + 1] = sub.astype(_np.float32)
            continue

        # ---- 背景估计：在该连通域 bbox 基础上外扩（获得更多纯背景像素）----
        ex_y = max(20, int(bh * 0.6))
        ex_x = max(10, int(bw * 0.15))
        bx0, bx1 = max(0, x0 - ex_x), min(W - 1, x1 + ex_x)
        by0, by1 = max(0, y0 - ex_y), min(H - 1, y1 + ex_y)
        bww, bhh = bx1 - bx0 + 1, by1 - by0 + 1
        max_w = 400
        scale = min(1.0, max_w / bww)
        sw, sh = max(1, int(bww * scale)), max(1, int(bhh * scale))
        samples = []
        for i in sample_idx:
            p = frames[i][by0:by1 + 1, bx0:bx1 + 1, :]
            if scale < 1.0:
                p = _cv2.resize(p, (sw, sh), _cv2.INTER_AREA)
            samples.append(p.astype(_np.float32))
        stack = _np.stack(samples, axis=0)
        bg_small = _np.median(stack, axis=0)
        del stack
        bg_full = _cv2.resize(bg_small.astype(_np.uint8), (bww, bhh), _cv2.INTER_LINEAR)
        oy, ox = y0 - by0, x0 - bx0
        bg = bg_full[oy:oy + bh, ox:ox + bw]

        min_area = bh * bw * 0.03
        for fi, f in enumerate(frames):
            patch = f[y0:y1 + 1, x0:x1 + 1, :]
            diff = _np.abs(patch.astype(_np.float32) - bg.astype(_np.float32)).max(axis=2)
            # 背景像素统计：先用严格阈值找出明显文字，剩余视为背景，
            # 用背景像素的 mean/std 定高阈值（小 bbox 文字占比高时整体统计会被拉高）。
            rough_thr = max(28.0, float(diff.mean() + diff.std() * 2.0))
            bg_px = diff[diff < rough_thr]
            if bg_px.size > 50:
                b_mean, b_std = float(bg_px.mean()), float(bg_px.std())
                # 低阈值 = 背景噪声上沿（bg_px 低分位 +1）：与背景有可区分差异即可作候选
                thr_lo = max(3.0, float(_np.percentile(bg_px, lo_q)) + 1.0)
            else:
                b_mean, b_std = float(diff.mean()), float(diff.std())
                thr_lo = 3.0
            thr_hi = max(12.0, b_mean + b_std * std_k)
            # 局部对比：文字边缘（含淡抗锯齿）无论时间差分多弱都是局部极值；
            # 背景噪声是随机散点，靠"必须与种子连通"过滤，不会成片侵入背景。
            gray = _cv2.cvtColor(patch, _cv2.COLOR_BGR2GRAY)
            gblur = _cv2.GaussianBlur(gray, (0, 0), 11)
            loc = _np.abs(gray.astype(_np.int16) - gblur.astype(_np.int16)) > loc_thr
            # 种子（高置信文字）= 强时间差分 或 局部对比；候选 = 弱差分 或 局部对比
            seed = ((diff > thr_hi) | loc) & sub
            cand = ((diff > thr_lo) | loc) & sub
            # 区域生长：候选集中只保留与种子 8 连通的分量
            tm = _np.zeros_like(cand, dtype=_np.uint8)
            if _np.any(seed):
                n_lab, _lab, lstats, _ = _cv2.connectedComponentsWithStats(
                    cand.astype(_np.uint8), connectivity=8)
                for li in range(1, n_lab):
                    if lstats[li, _cv2.CC_STAT_AREA] < min_cc:
                        continue
                    if _np.any(seed & (_lab == li)):
                        tm[_lab == li] = 1
            tm = _cv2.morphologyEx(tm, _cv2.MORPH_CLOSE, k)
            tm = _cv2.dilate(tm, k, iterations=dilate_it)
            full = full_masks[fi]
            if tm.sum() < min_area:
                full[y0:y1 + 1, x0:x1 + 1] = sub.astype(_np.float32)
            else:
                full[y0:y1 + 1, x0:x1 + 1] = tm.astype(_np.float32)
        any_refined = True

    _log(f"[sttn] mask 细化：{len(comps)} 个连通域 → 逐帧文字 mask（采样 {len(sample_idx)} 帧，"
         f"std_k={std_k} dilate={dilate_it} min_cc={min_cc} loc_thr={loc_thr} lo_q={lo_q}）")
    return full_masks


def _sttn_inpaint_frames(frames: list, input_mask, text_masks=None) -> list:
    """对一组帧用 STTN 做多帧联合推理。

    Args:
        frames: list[np.ndarray] (H, W, 3), BGR
        input_mask: np.ndarray (H, W), 二值 0/255
        text_masks: 可选，逐帧精确文字 mask list[np.ndarray (H,W) float32 0/1]。
            提供时混合只覆盖文字像素（间隙保留原帧，避免整块模糊补丁）；
            None 时用静态 input_mask 整块混合。STTN 挖洞仍用静态 input_mask。

    Returns:
        inpainted_frames: list[np.ndarray], 同样形状
    """
    import torch
    import torch.nn.functional as F
    import numpy as np
    import cv2

    engine = _engine
    model = engine._model
    device = engine._device
    IS_GPU = device.startswith("cuda")

    _, mask_bin = cv2.threshold(input_mask, 127, 1, cv2.THRESH_BINARY)
    H_ori, W_ori = mask_bin.shape[:2]

    # 1. 连通组件分析 → 带状区域
    inpaint_areas = _get_inpaint_area_by_mask(W_ori, H_ori, mask_bin)

    if not inpaint_areas:
        return [f.copy() for f in frames]

    frames_hr = [f.copy() for f in frames]
    inpainted_frames = [None] * len(frames_hr)

    # 2. 对每个带状区域，STTN 多帧联合推理
    for area_idx, (ymin, ymax, xmin, xmax) in enumerate(inpaint_areas):
        area_h = ymax - ymin
        _log(f"[sttn] 区域 {area_idx + 1}/{len(inpaint_areas)}: y=[{ymin},{ymax}] 高度={area_h}px")

        # 2a. 裁剪带状区域 + resize 到 STTN 固定输入尺寸
        cropped = [f[ymin:ymax, :, :] for f in frames_hr]
        resized = [cv2.resize(c, (engine.MODEL_W, engine.MODEL_H), cv2.INTER_LINEAR)
                   for c in cropped]  # (W, H) = (640, 120)

        # 2b. 构造 tensor (T, 3, H, W), [-1,1], RGB
        # STTN 权重按 [-1,1] 训练（VSR 用 *2-1），输入必须映射到 [-1,1]，
        # 否则 encoder 特征偏移、decoder 输出整体偏色 → 字幕位置出现横向色残影带。
        frames_np = np.stack(resized)                           # (T, 120, 640, 3), BGR
        frames_rgb = frames_np[:, :, :, ::-1].copy()            # BGR → RGB (.copy: PyTorch 不支持负 stride)
        frames_t = torch.from_numpy(frames_rgb).float() / 127.5 - 1.0   # [0,255] → [-1,1]
        frames_t = frames_t.permute(0, 3, 1, 2).contiguous()    # (T, 3, 120, 640)

        # 关键：把 mask 区域置 0（挖洞）再喂给 encoder。
        # STTN 是补全模型，若不挖洞，attention 会把邻居帧中的字幕原样复制回来。
        area_mask = mask_bin[ymin:ymax, :]                      # (area_h, W) 0/1
        mask_small = cv2.resize(
            area_mask.astype(np.float32),
            (engine.MODEL_W, engine.MODEL_H),
            interpolation=cv2.INTER_NEAREST,
        )                                                       # (120, 640)
        masks_t = torch.from_numpy(mask_small).float()[None, None, :, :]
        T = frames_rgb.shape[0]
        masks_t = masks_t.repeat(T, 1, 1, 1)                    # (T, 1, 120, 640)
        frames_t = frames_t * (1.0 - masks_t)

        T = len(frames_t)
        if T < 2:
            _log(f"[sttn] 帧数太少 ({T})，跳过 STTN 推理，保留原帧")
            for i in range(len(frames_hr)):
                if inpainted_frames[i] is None:
                    inpainted_frames[i] = frames_hr[i]
            continue

        # 2c. STTN 推理参数（可由请求注入；邻域/参考帧越大质量越好但越慢）
        neighbor_stride = max(2, min(int(_INFERENCE_PARAMS.get("neighbor_stride", 5) or 5), 10))
        ref_length = max(5, min(int(_INFERENCE_PARAMS.get("ref_length", 10) or 10), 20))
        max_ref = max(4, min(int(_INFERENCE_PARAMS.get("max_ref", 10) or 10), 30))
        # clip_gap: 一次处理多少帧（对应 VSR 的 STTN_MAX_LOAD_NUM，越大越慢效果越好）
        default_clip_gap = 50 if IS_GPU else 20
        clip_gap = max(10, min(int(_INFERENCE_PARAMS.get("clip_gap", default_clip_gap) or default_clip_gap), 80))

        _log(f"[sttn] 推理参数: neighbor_stride={neighbor_stride} ref_length={ref_length} "
             f"max_ref={max_ref} clip_gap={clip_gap} (gpu={IS_GPU})")

        # 2d. encoder 所有帧一次编码
        t0 = time.time()
        use_amp = getattr(engine, '_use_amp', False)
        amp_ctx = torch.autocast(device_type='cuda', dtype=torch.float16) if use_amp else torch.no_grad()
        with torch.inference_mode():
            with amp_ctx:
                all_feats = model.encoder(frames_t.to(device))   # (T, 256, 30, 160)

        _log(f"[sttn] encoder: {T} 帧 → {all_feats.shape}, 耗时 {time.time()-t0:.1f}s")

        comp_frames = [None] * T  # 存放修复结果（120, 640, 3) RGB [0,255]

        # 2e. 滑窗 transformer inference + decoder
        t0 = time.time()
        # 分 chunk 处理（显存保护）。每个 chunk 的预测在 GPU 上累积（含重叠融合），
        # chunk 结束后一次性搬回 CPU —— 消除逐帧 .cpu() 同步导致的 GPU 空转。
        model_h = engine.MODEL_H
        model_w = engine.MODEL_W
        for chunk_start in range(0, T, clip_gap):
            chunk_end = min(chunk_start + clip_gap, T)
            chunk_len = chunk_end - chunk_start
            feats_chunk = all_feats[chunk_start:chunk_end]  # (clip, C, h, w)

            # GPU 累积缓冲区：pred 累加值 + 命中次数（重叠帧取平均，等价原 0.5/0.5 融合）
            chunk_pred = torch.zeros((chunk_len, 3, model_h, model_w), device=device, dtype=torch.float32)
            chunk_count = torch.zeros((chunk_len, 1, 1, 1), device=device, dtype=torch.float32)
            ones_nc = None  # 延迟构造，避免每窗口重复

            with torch.inference_mode():
                with amp_ctx:
                    for f in range(0, chunk_len, neighbor_stride):
                        # 邻居帧 ID（相对 chunk）
                        local_neighbor_ids = list(range(
                            max(0, f - neighbor_stride),
                            min(chunk_len, f + neighbor_stride + 1)
                        ))
                        # 参考帧：从整个 T 中均匀采样（跳过邻居帧），数量上限避免 attention 爆炸
                        neighbor_global_set = set(chunk_start + n for n in local_neighbor_ids)
                        global_ref_ids = [i for i in range(0, T, ref_length)
                                          if i not in neighbor_global_set][:max_ref]

                        # 组装 feat（邻居 + 参考，从 all_feats 里取）
                        sel_ids = [chunk_start + n for n in local_neighbor_ids] + global_ref_ids
                        sel_ids_tensor = torch.tensor(sel_ids, device=device)
                        feat_sel = all_feats[sel_ids_tensor]   # (sel_count, C, h, w)

                        pred_feat = model.infer(feat_sel)       # (sel_count, C, h, w)
                        neighbor_count = len(local_neighbor_ids)
                        pred_dec = torch.tanh(
                            model.decoder(pred_feat[:neighbor_count])
                        )                                       # (neighbor_count, 3, H, W), GPU

                        # 写回当前窗口的邻居帧：在 GPU 上 index_add_ 累加（重叠帧平均）。
                        # 必须在 for f 循环内写回，否则每个 chunk 只剩最后窗口的帧被修复。
                        if ones_nc is None or ones_nc.shape[0] != neighbor_count:
                            ones_nc = torch.ones((neighbor_count, 1, 1, 1), device=device, dtype=torch.float32)
                        idx = torch.tensor(local_neighbor_ids, device=device)
                        chunk_pred.index_add_(0, idx, pred_dec.float())
                        chunk_count.index_add_(0, idx, ones_nc)

            # 融合（重叠帧取平均）+ 反归一化 [-1,1]→[0,255]，全部在 GPU 完成后一次性搬回 CPU
            chunk_pred = (chunk_pred / chunk_count.clamp(min=1.0) + 1.0) * 127.5
            chunk_pred = chunk_pred.clamp(0, 255).to(torch.uint8)
            chunk_np = chunk_pred.permute(0, 2, 3, 1).cpu().numpy()  # (chunk_len, H, W, 3) RGB
            hit = chunk_count[:, 0, 0, 0].cpu().numpy() > 0
            for j in range(chunk_len):
                if hit[j]:
                    comp_frames[chunk_start + j] = chunk_np[j]

            del feats_chunk, chunk_pred, chunk_count, sel_ids_tensor, feat_sel, pred_feat, pred_dec
            # 小显存（如 GTX 1060 3GB）下每个 chunk 清理一次缓存，避免累积到显存上限触发频繁重分配
            if IS_GPU:
                torch.cuda.empty_cache()

        infer_dt = time.time() - t0
        _log(f"[sttn] transformer+decoder: {T} 帧, 耗时 {infer_dt:.1f}s ({T/max(infer_dt,0.01):.1f} FPS)")

        # 2f. 把 comp_frames resize 回原带状区域大小，贴回原帧
        if area_idx == 0:
            # 初始化 inpainted_frames（复制原帧）
            for i in range(len(frames_hr)):
                inpainted_frames[i] = frames_hr[i].copy()

        for i in range(T):
            if comp_frames[i] is None:
                continue
            comp_bgr = cv2.cvtColor(comp_frames[i], cv2.COLOR_RGB2BGR)
            comp_orig = cv2.resize(comp_bgr, (W_ori, area_h), cv2.INTER_LINEAR)
            comp_orig = comp_orig.astype(np.float32)
            orig_area = inpainted_frames[i][ymin:ymax, :, :].astype(np.float32)

            # 羽化 mask：优先用逐帧精确文字 mask（只覆盖文字像素，间隙背景保留原帧），
            # 未细化时回退到静态 mask_bin（整块矩形）。
            if text_masks is not None:
                m_src = text_masks[i][ymin:ymax, :].astype(np.float32)   # (area_h, W) 0/1
            else:
                m_src = mask_bin[ymin:ymax, :].astype(np.float32)
            m_u8 = (m_src * 255).astype(np.uint8)
            feather_ksize = int(_INFERENCE_PARAMS.get("feather_ksize", 11) or 11)
            if feather_ksize < 3:
                feather_ksize = 3
            if feather_ksize % 2 == 0:
                feather_ksize += 1
            m_feather = cv2.GaussianBlur(m_u8, (feather_ksize, feather_ksize), 0).astype(np.float32) / 255.0
            # 保证洞中心仍为 1，仅边缘羽化
            m_core = cv2.erode(m_u8, np.ones((3, 3), np.uint8)).astype(np.float32) / 255.0
            m_f = np.maximum(m_feather, m_core)[..., None]          # (area_h, W, 1)

            # 颜色对齐：用 mask 外围环形背景统计均值/方差，线性校正 comp 亮度色调。
            # 归一化修正后 comp 已接近原帧，颜色对齐主要消除残余全局偏差；
            # 可通过 color_align=False 关闭以避免过度校正导致 mask 区发灰。
            if bool(_INFERENCE_PARAMS.get("color_align", False)):
                ring = cv2.dilate(m_u8, np.ones((9, 9), np.uint8), iterations=2)
                ring = cv2.erode(ring, np.ones((3, 3), np.uint8))       # 去掉羽化边缘毛刺
                ring_px = (ring > 0) & (m_u8 == 0)
                if np.count_nonzero(ring_px) > 50:
                    om = orig_area[ring_px].mean(axis=0)
                    osd = orig_area[ring_px].std(axis=0) + 1e-3
                    cm = comp_orig[ring_px].mean(axis=0)
                    csd = comp_orig[ring_px].std(axis=0) + 1e-3
                    comp_orig = np.clip((comp_orig - cm) / csd * osd + om, 0, 255)

            blended = comp_orig * m_f + orig_area * (1.0 - m_f)
            inpainted_frames[i][ymin:ymax, :, :] = blended.astype(np.uint8)

        del cropped, resized, frames_np, frames_rgb, frames_t, all_feats, comp_frames
        import gc
        gc.collect()
        if IS_GPU:
            torch.cuda.empty_cache()

    return inpainted_frames


def _interp_keyframe_rects(kfs: list, t: float) -> list:
    """按时间在相邻关键帧之间线性插值框坐标。kfs: [(t, rects)] 升序。"""
    if t <= kfs[0][0]:
        return kfs[0][1]
    if t >= kfs[-1][0]:
        return kfs[-1][1]
    for j in range(len(kfs) - 1):
        t0, r0 = kfs[j]
        t1, r1 = kfs[j + 1]
        if t0 <= t <= t1:
            if t1 - t0 < 1e-6:
                return r0
            a = (t - t0) / (t1 - t0)
            out = []
            for k in range(min(len(r0), len(r1))):
                x0, y0, w0, h0 = r0[k][:4]
                x1, y1, w1, h1 = r1[k][:4]
                out.append([x0 + (x1 - x0) * a, y0 + (y1 - y0) * a,
                            w0 + (w1 - w0) * a, h0 + (h1 - h0) * a])
            return out
    return kfs[-1][1]


def _build_keyframe_masks(keyframes: list, n_frames: int, src_fps: float,
                          offset_time: float, width: int, height: int):
    """关键帧 → 逐帧二值 mask（相邻关键帧框坐标线性插值，区间外保持端点值）。

    keyframes: [{"t": 秒(原视频时间), "rects": [[x,y,w,h], ...]}, ...]
    返回 list[np.ndarray (H,W) uint8 0/255]，无有效关键帧时返回 None。
    """
    import numpy as _np

    kfs = []
    for k in keyframes:
        try:
            tt = float(k.get("t") or 0)
        except (TypeError, ValueError):
            continue
        rects = []
        for r in (k.get("rects") or []):
            try:
                rects.append([float(r[0]), float(r[1]), float(r[2]), float(r[3])])
            except (TypeError, ValueError, IndexError):
                continue
        if rects:
            kfs.append((tt, rects))
    if not kfs:
        return None
    kfs.sort(key=lambda x: x[0])
    _log(f"[sttn] 关键帧动态 mask: {len(kfs)} 个关键帧, t=[{kfs[0][0]:.2f}, {kfs[-1][0]:.2f}]s")

    masks = []
    fps = max(src_fps, 0.01)
    for i in range(n_frames):
        t = offset_time + i / fps
        rects = _interp_keyframe_rects(kfs, t)
        m = _np.zeros((height, width), _np.uint8)
        for (x, y, w, h) in rects:
            x0, y0 = max(0, int(round(x))), max(0, int(round(y)))
            x1 = min(width, int(round(x + w)))
            y1 = min(height, int(round(y + h)))
            if x1 > x0 and y1 > y0:
                m[y0:y1, x0:x1] = 255
        masks.append(m)
    return masks


def _probe_video_fps(ff: str, video_path: str) -> float:
    """从 ffmpeg -i stderr 解析源视频帧率（fps，解析失败回退 30）。"""
    import re as _re
    try:
        probe = subprocess.run([ff, "-i", video_path], capture_output=True, text=True, timeout=30)
        m = _re.search(r"(\d+(?:\.\d+)?)\s+fps", probe.stderr or "")
        if m:
            return float(m.group(1))
    except Exception:
        pass
    return 30.0


def _ffprobe_path() -> Optional[str]:
    """定位 ffprobe：与 ffmpeg 同级目录（打包态 resources/ 下），向上逐级查找。"""
    ext = ".exe" if sys.platform == "win32" else ""
    found = _find_binary_upward(f"ffprobe{ext}")
    if found:
        return found
    import shutil
    return shutil.which("ffprobe")


def _probe_video(ff: str, video_path: str) -> dict:
    """探测视频 width/height/fps。优先 ffprobe（快且准），回退 ffmpeg -i stderr 解析。

    raw pipe 抽帧必须预先知道 W/H 才能按帧切分字节流，因此集中探测一次，
    避免后续合成阶段再重复跑 ffmpeg -i 扫描整段视频。
    """
    import re as _re
    fp = _ffprobe_path()
    if fp:
        try:
            r = subprocess.run(
                [fp, "-v", "error", "-select_streams", "v:0",
                 "-show_entries", "stream=width,height,avg_frame_rate",
                 "-of", "csv=p=0", video_path],
                capture_output=True, timeout=30,
            )
            out = r.stdout.decode("utf-8", "replace") if isinstance(r.stdout, bytes) else r.stdout
            if r.returncode == 0 and out:
                parts = out.strip().split(",")
                if len(parts) >= 3:
                    w, h = int(parts[0]), int(parts[1])
                    fr = parts[2].strip()
                    if "/" in fr:
                        num, den = fr.split("/")
                        fps = float(num) / float(den) if float(den) else 30.0
                    else:
                        fps = float(fr) if fr else 30.0
                    if w > 0 and h > 0 and fps > 0:
                        return {"width": w, "height": h, "fps": fps}
        except Exception:
            pass
    # 回退：ffmpeg -i stderr 解析
    if ff:
        try:
            probe = subprocess.run([ff, "-i", video_path], capture_output=True, timeout=30)
            err = probe.stderr.decode("utf-8", "replace") if isinstance(probe.stderr, bytes) else (probe.stderr or "")
            w = h = 0
            for m in _re.finditer(r", (\d{2,5})x(\d{2,5})[ ,]", err):
                mw, mh = int(m.group(1)), int(m.group(2))
                if mw > 100 and mh > 100:
                    w, h = mw, mh
                    break
            fm = _re.search(r"(\d+(?:\.\d+)?)\s+fps", err)
            fps = float(fm.group(1)) if fm else 30.0
            if w > 0 and h > 0:
                return {"width": w, "height": h, "fps": fps}
        except Exception as e:
            _log(f"[sttn] ffmpeg -i 探测失败: {e}")

    # 最终兜底：抽第一帧 PNG 到内存，imdecode 拿尺寸。
    # 不依赖预先知道尺寸，也不依赖 stderr 正则，应对 ffmpeg 输出格式差异。
    if ff:
        try:
            import cv2 as _cv2
            import numpy as _np
            r = subprocess.run(
                [ff, "-hide_banner", "-loglevel", "error", "-i", video_path,
                 "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"],
                capture_output=True, timeout=30,
            )
            if r.returncode == 0 and r.stdout:
                arr = _np.frombuffer(r.stdout, dtype=_np.uint8)
                img = _cv2.imdecode(arr, _cv2.IMREAD_COLOR)
                if img is not None:
                    h, w = img.shape[:2]
                    _log(f"[sttn] 兜底抽帧探测尺寸: {w}x{h}")
                    return {"width": w, "height": h, "fps": 30.0}
        except Exception as e:
            _log(f"[sttn] 兜底抽帧探测失败: {e}")
    else:
        _log("[sttn] _probe_video: 未找到 ffmpeg，无法探测分辨率")
    return {"width": 0, "height": 0, "fps": 30.0}


# ---------------------------------------------------------------------------
# LaMa 引擎（TorchScript big-lama.pt，单图修复，逐帧推理）
# ---------------------------------------------------------------------------

_lama_state: dict = {"model": None, "device": None}


def _find_lama_model():
    """定位 big-lama.pt：PyInstaller frozen-aware，优先 sidecar.exe 同级/上级目录的 resources/models/lama/。"""
    import glob as _glob
    cands = []
    # 1) 环境变量最高优先
    env = os.environ.get("LAMA_MODEL_PATH")
    if env:
        cands.append(env)
    # 2) frozen (PyInstaller) — 从 sidecar.exe 位置向上找 resources/models/lama/
    if getattr(sys, "frozen", False):
        exe_dir = os.path.dirname(sys.executable)
        # sidecar.exe 在 resources/bin/lama/lama/ 下
        # resources/models/lama/big-lama.pt 就在 resources/models/lama/
        cands += [
            os.path.join(exe_dir, "..", "..", "..", "models", "lama", "big-lama.pt"),
            os.path.join(exe_dir, "..", "..", "..", "..", "resources", "models", "lama", "big-lama.pt"),
            os.path.join(exe_dir, "_models", "big-lama.pt"),
        ]
    # 3) 源码模式（开发时）
    cands.append(os.path.join(os.path.dirname(os.path.abspath(__file__)), "_models", "big-lama.pt"))
    # 4) 用户数据目录（fallback）
    cands.append(os.path.join(_user_data_dir() or "", "models", "lama", "big-lama.pt"))
    for c in cands:
        try:
            p = os.path.normpath(c)
            if p and os.path.isfile(p) and os.path.getsize(p) > 10 * 1024 * 1024:
                _log(f"[lama] 找到模型: {p}")
                return p
        except OSError:
            continue
    _log(f"[lama] 所有候选均未命中: {[os.path.normpath(c) for c in cands]}")
    return None


def _lama_load() -> dict:
    """懒加载 LaMa TorchScript 模型。"""
    if _lama_state["model"] is not None:
        return {"ok": True}
    import torch
    path = _find_lama_model()
    if not path:
        return {"ok": False, "error": "未找到 big-lama.pt（LaMa 模型）"}
    device = "cuda" if torch.cuda.is_available() else "cpu"
    t0 = time.time()
    _log(f"[lama] 加载模型 from {path}")
    model = torch.jit.load(path, map_location=device).eval()
    _lama_state["model"] = model
    _lama_state["device"] = device
    if device.startswith("cuda"):
        try:
            torch.backends.cudnn.benchmark = True
            torch.backends.cuda.matmul.allow_tf32 = True
        except Exception:
            pass
    _log(f"[lama] 模型加载完成，耗时 {time.time()-t0:.1f}s (device={device})")
    return {"ok": True}


def _lama_inpaint_frames(frames: list, masks: list, opts: dict = None) -> list:
    """LaMa 逐帧修复。

    Args:
        frames: list[np.ndarray (H,W,3) BGR]
        masks:  list[np.ndarray (H,W) uint8 0/255]，与 frames 一一对应
        opts:   {pad: 遮罩外扩px, feather: 边缘羽化px, max_side: 最大处理边长(0=原始)}
    Returns:
        list[np.ndarray (H,W,3) BGR]；加载失败抛 RuntimeError。
    """
    import torch
    import numpy as _np
    import cv2 as _cv2

    opts = opts or {}
    pad = max(0, int(opts.get("pad") or 0))
    feather = max(1, int(opts.get("feather") or 11)) | 1  # 高斯核必须为奇数
    # 默认 max_side=720：>720p 的视频自动降采样到 720p 修复再放大回去，速度快 1.5x+
    max_side_raw = opts.get("max_side")
    max_side = max(0, int(max_side_raw)) if max_side_raw is not None else 720

    r = _lama_load()
    if not r.get("ok"):
        raise RuntimeError(r.get("error", "LaMa 模型加载失败"))
    model = _lama_state["model"]
    device = _lama_state["device"]

    H, W = frames[0].shape[:2]
    out = []
    t0 = time.time()
    pad_kernel = _cv2.getStructuringElement(_cv2.MORPH_ELLIPSE, (2 * pad + 1, 2 * pad + 1)) if pad > 0 else None

    for i, (f, m) in enumerate(zip(frames, masks)):
        if m is None or not (m > 0).any():
            out.append(f.copy())
            continue

        # 外扩遮罩：覆盖水印描边/光晕
        mm = _cv2.dilate(m, pad_kernel) if pad_kernel is not None else m
        work_img = _cv2.cvtColor(f, _cv2.COLOR_BGR2RGB)
        work_mask = mm
        scale = 1.0
        if max_side > 0 and max(H, W) > max_side:
            scale = max_side / max(H, W)
            sw, sh = max(8, int(round(W * scale))), max(8, int(round(H * scale)))
            work_img = _cv2.resize(work_img, (sw, sh), interpolation=_cv2.INTER_AREA)
            work_mask = _cv2.resize(mm, (sw, sh), interpolation=_cv2.INTER_NEAREST)

        # LaMa FFC 结构要求边长为 8 的倍数
        ph = (8 - work_img.shape[0] % 8) % 8
        pw = (8 - work_img.shape[1] % 8) % 8
        if ph or pw:
            work_img = _cv2.copyMakeBorder(work_img, 0, ph, 0, pw, _cv2.BORDER_REFLECT)
            work_mask = _cv2.copyMakeBorder(work_mask, 0, ph, 0, pw, _cv2.BORDER_CONSTANT, value=0)

        ti = torch.from_numpy(work_img.astype(_np.float32) / 255.0).permute(2, 0, 1)[None].to(device)
        tm = torch.from_numpy((work_mask > 127).astype(_np.float32))[None, None].to(device)
        with torch.inference_mode():
            res = model(ti, tm)
        o = res[0].permute(1, 2, 0).detach().cpu().numpy()          # (H,W,3) RGB 0-1
        o = (_np.clip(o, 0.0, 1.0) * 255.0).astype(_np.uint8)
        o = _cv2.cvtColor(o[:work_img.shape[0], :work_img.shape[1]], _cv2.COLOR_RGB2BGR)
        if scale != 1.0:
            o = _cv2.resize(o, (W, H), interpolation=_cv2.INTER_LINEAR)

        # 羽化混合：遮罩中心全用修复结果，边缘平滑过渡到原画面
        fm = _cv2.GaussianBlur(mm, (feather, feather), 0).astype(_np.float32) / 255.0
        core = _cv2.erode(mm, _np.ones((3, 3), _np.uint8)).astype(_np.float32) / 255.0
        alpha = _np.maximum(fm, core)[..., None]
        blended = (o.astype(_np.float32) * alpha + f.astype(_np.float32) * (1.0 - alpha)).astype(_np.uint8)
        out.append(blended)
        if device.startswith("cuda") and (i + 1) % 100 == 0:
            torch.cuda.empty_cache()
        # 每 50 帧发 progress（让主进程知道在跑，也让用户看到进度）
        if (i + 1) % 50 == 0 or (i + 1) == len(frames):
            _progress(
                f"LaMa 推理中 {i + 1}/{len(frames)} 帧...",
                45 + int(50 * (i + 1) / len(frames)),
            )
    dt = time.time() - t0
    fps_out = len(frames) / max(dt, 0.01)
    _log(f"[lama] 逐帧修复完成: {len(frames)} 帧，耗时 {dt:.1f}s (avg {fps_out:.1f} FPS, pad={pad}, feather={feather}, max_side={max_side or '原始'})")
    return out


def _inpaint_video(video_path: str, mask_path: str, out_path: str,
                   start_time: float = 0.0, end_time: float = 0.0,
                   keyframes: list = None, engine: str = "sttn",
                   lama_params: dict = None) -> dict:
    """视频修复主流程。engine: 'sttn'（多帧联合推理）或 'lama'（逐帧单图修复）；
    keyframes 非空时使用逐帧动态 mask（关键帧插值）。"""
    import subprocess
    import cv2
    import numpy as np
    from PIL import Image

    def _imread_cn(path, flags=cv2.IMREAD_COLOR):
        """cv2.imread Windows 下不支持中文路径，用 np.fromfile + imdecode 绕开。"""
        data = np.fromfile(str(path), dtype=np.uint8)
        if data.size == 0:
            return None
        return cv2.imdecode(data, flags)

    _progress("准备中...", 2)

    if not _engine._loaded:
        _progress(f"加载 AI 模型（{engine}）...", 5)
        r = _engine.load()
        if not r.get("ok"):
            return r
        device = _engine._device
        _progress(f"模型就绪，设备: {device}", 8)

    ff = _ffmpeg_path()
    if ff is None:
        return {"ok": False, "error": "未找到 ffmpeg"}

    video_path_str = str(Path(video_path))
    mask_path_str = str(Path(mask_path))

    tmp_dir = Path(os.environ.get("TEMP", "/tmp")) / ("sttn_vid_" + str(os.getpid()))
    tmp_dir.mkdir(parents=True, exist_ok=True)

    t_total_start = time.time()

    # 预先探测分辨率/帧率：raw pipe 抽帧必须知道 W/H 才能按帧切分字节流；
    # 集中探测一次，后续合成直接复用，避免重复跑 ffmpeg -i 扫描整段视频。
    _progress("准备中...", 3)
    probe_info = _probe_video(ff, video_path_str)
    orig_w, orig_h = probe_info["width"], probe_info["height"]
    src_fps = probe_info["fps"]
    if orig_w <= 0 or orig_h <= 0:
        return {"ok": False, "error": "无法解析视频分辨率"}
    _log(f"[sttn] 源视频: {orig_w}x{orig_h} @ {src_fps:.3f} fps")

    # 可选时间段裁剪参数（-ss 放 -i 前快速定位，-t 限定时长）
    trim_args = []
    if start_time and start_time > 0:
        trim_args += ["-ss", str(start_time)]
    if end_time and end_time > 0 and end_time > (start_time or 0):
        trim_args += ["-t", str(end_time - start_time)]

    try:
        # ---------- Step 1+2: ffmpeg raw pipe 抽帧 → 内存（不落盘 PNG）----------
        # 旧版把所有帧写成 PNG 再逐张 imread：PNG 无损编解码 + 磁盘读写是最大瓶颈
        # （1080p 每帧 2-5MB，1000 帧 = 数 GB I/O 往返）。改为 rawvideo 管道直读内存，
        # 省掉两次全量 PNG 编解码与磁盘往返，抽帧/读帧合并为一步，速度提升数倍。
        _progress("Step 1/4: 抽帧...", 10)
        _log("[sttn] Step 1/4: ffmpeg raw pipe 抽帧 (bgr24)...")
        t0 = time.time()
        extract_cmd = [
            ff, "-y", *trim_args, "-i", video_path_str,
            "-f", "rawvideo", "-pix_fmt", "bgr24", "-vsync", "0",
            "pipe:1", "-loglevel", "error",
        ]
        ext_proc = subprocess.Popen(
            extract_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            bufsize=orig_w * orig_h * 3 * 4,
        )
        frame_size = orig_w * orig_h * 3
        frames = []
        # 流式按帧读取：每次恰好读一帧字节，避免 read() 一次性吞下整段视频
        while True:
            chunk = ext_proc.stdout.read(frame_size)
            if len(chunk) < frame_size:
                break
            arr = np.frombuffer(chunk, dtype=np.uint8).reshape(orig_h, orig_w, 3).copy()
            frames.append(arr)
        ext_err = ext_proc.stderr.read().decode(errors='replace') if ext_proc.stderr else ""
        ext_proc.wait()
        if ext_proc.returncode != 0 or not frames:
            return {"ok": False, "error": f"ffmpeg 抽帧失败: {(ext_err or '无帧输出')[-500:]}"}
        n_frames = len(frames)
        _log(f"[sttn] 抽帧完成: {n_frames} 帧，耗时 {time.time()-t0:.1f}s (raw pipe, 无落盘)")
        _progress(f"抽帧完成 {n_frames} 帧，准备 AI 推理", 35)

        # ---------- mask：关键帧动态 mask 优先，否则静态单张 mask ----------
        keyframe_masks = None
        if keyframes:
            offset = start_time if start_time and start_time > 0 else 0.0
            keyframe_masks = _build_keyframe_masks(
                keyframes, n_frames, src_fps, offset, orig_w, orig_h)

        if keyframe_masks:
            import numpy as _np
            # 静态 mask（若有）与关键帧 mask 逐帧取并集；
            # STTN 挖洞用并集（覆盖整条轨迹），混合用逐帧 mask（只盖当前帧位置）
            static_img = None
            raw_mask = _imread_cn(mask_path_str, cv2.IMREAD_GRAYSCALE)
            if raw_mask is not None:
                static_img = cv2.resize(raw_mask, (orig_w, orig_h), cv2.INTER_NEAREST)
            union = None
            text_masks = []
            kf_u8_masks = []
            for i, m in enumerate(keyframe_masks):
                if static_img is not None:
                    m = cv2.bitwise_or(m, static_img)
                if union is None:
                    union = m.copy()
                else:
                    union = cv2.bitwise_or(m, union)
                kf_u8_masks.append(m.copy())
                text_masks.append((m > 0).astype(_np.float32))
            mask_img = union
            per_frame_u8_masks = kf_u8_masks
            _log("[sttn] 使用关键帧动态 mask（逐帧插值）")
        else:
            mask_img = _imread_cn(mask_path_str, cv2.IMREAD_GRAYSCALE)
            if mask_img is None:
                return {"ok": False, "error": f"mask 读取失败: {mask_path_str}"}
            mask_img = cv2.resize(mask_img, (orig_w, orig_h), cv2.INTER_NEAREST)
            per_frame_u8_masks = None

            # 把主进程生成的实心矩形 mask 细化为逐帧精确文字 mask（只覆盖文字像素），
            # 间隙背景保留原帧 → 消除 STTN 低分辨率重建放大导致的整块模糊补丁。
            text_masks = _build_text_masks(frames, mask_img)

        # ---------- Step 3: 推理（LaMa 逐帧 / STTN 多帧联合） ----------
        _progress(f"Step 3/4: AI 推理（{engine}）...", 40)
        t_infer_start = time.time()
        if engine == "lama":
            _progress(f"LaMa 逐帧修复（{n_frames} 帧）...", 45)
            _log(f"[lama] Step 3/4: LaMa 逐帧修复 ({n_frames} 帧)...")
            lama_masks = per_frame_u8_masks if per_frame_u8_masks is not None else [mask_img] * n_frames
            try:
                inpainted = _lama_inpaint_frames(frames, lama_masks, lama_params)
            except RuntimeError as e:
                return {"ok": False, "error": str(e)}
        else:
            _progress(f"STTN 推理（{n_frames} 帧，device={_engine._device}）...", 45)
            _log(f"[sttn] Step 3/4: STTN 推理 ({n_frames} 帧)...")

            # 如果帧数超过 clip_gap * 3，分两段处理避免 OOM
            IS_GPU = _engine._device.startswith("cuda")
            segment_size = 400 if IS_GPU else 50
            if n_frames <= segment_size:
                inpainted = _sttn_inpaint_frames(frames, mask_img, text_masks)
            else:
                _log(f"[sttn] 分段推理: segment_size={segment_size}")
                inpainted = [None] * n_frames
                # 每个 segment 前后多取 stride 帧做边界 padding
                pad = 5
                total_segments = (n_frames + segment_size - pad * 2 - 1) // (segment_size - pad * 2)
                _progress(f"分段推理: {total_segments} 段，每段 {segment_size} 帧", 45)
                seg_idx = 0
                for seg_start in range(0, n_frames, segment_size - pad * 2):
                    seg_end = min(seg_start + segment_size, n_frames)
                    seg_start_clamped = max(0, seg_start - pad)
                    seg_idx += 1
                    _progress(
                        f"STTN 推理段 {seg_idx}/{total_segments} [{seg_start_clamped}:{seg_end})",
                        50 + int((seg_idx / total_segments) * 40),
                    )
                    _log(f"[sttn] 处理 segment [{seg_start_clamped}:{seg_end}) (含 padding)")
                    seg_frames = frames[seg_start_clamped:seg_end]
                    seg_masks = text_masks[seg_start_clamped:seg_end] if text_masks else None
                    seg_inpainted = _sttn_inpaint_frames(seg_frames, mask_img, seg_masks)
                    # 去掉前后 padding，只保留对应原始帧
                    for j in range(seg_start, seg_end):
                        local_j = j - seg_start_clamped
                        inpainted[j] = seg_inpainted[local_j]

        dt_infer = time.time() - t_infer_start
        fps = n_frames / max(dt_infer, 0.01)
        _log(f"[{engine}] 推理完成: {n_frames} 帧，耗时 {dt_infer:.1f}s (avg {fps:.1f} FPS)")
        _progress(f"推理完成 {n_frames} 帧 ({fps:.1f} FPS)", 90)

        # ---------- Step 4: raw pipe 写帧 + ffmpeg 合成（不落盘 PNG）----------
        # 旧版先把所有修复帧 imwrite 成 PNG，再让 ffmpeg 读 PNG 序列合成：又一次全量
        # PNG 编码 + 磁盘写 + 磁盘读 + PNG 解码。改为 rawvideo 管道直写 ffmpeg stdin，
        # 音频直接从原视频 map（trim 时用相同 trim_args 截取，音画对齐），省掉落盘往返。
        _progress("Step 4/4: 写帧 + 合成视频...", 92)
        _log("[sttn] Step 4/4: raw pipe 写帧 + ffmpeg 合成...")
        t0 = time.time()
        os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
        codec = _pick_encoder(ff)
        codec_args = ["-c:v", codec]
        if codec == "libx264":
            codec_args += ["-preset", "veryfast", "-crf", "20"]
        else:
            codec_args += ["-b:v", "4M"]
        # 视频流来自 pipe:0（修复后的 bgr24 帧序列），音频从原视频截取：
        # trim_args 放在第二个 -i 前，仅对原视频音频做 seek+截取，保证与抽帧的视频段对齐。
        cmd = [
            ff, "-y",
            "-f", "rawvideo", "-pix_fmt", "bgr24",
            "-s", f"{orig_w}x{orig_h}", "-r", f"{src_fps}",
            "-i", "pipe:0",
            *trim_args, "-i", video_path_str,
            "-map", "0:v", "-map", "1:a?",
            *codec_args,
            "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "192k",
            "-shortest", "-movflags", "+faststart",
            "-loglevel", "warning",
            out_path,
        ]
        _log(f"[sttn] 合成命令: {' '.join(cmd)}")
        mux_proc = subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
        try:
            for frame in inpainted:
                mux_proc.stdin.write(frame.tobytes())
        except (BrokenPipeError, OSError):
            pass  # ffmpeg 异常退出时写端报 BrokenPipe，真实错误从 stderr 读取
        mux_proc.stdin.close()
        mux_err = mux_proc.stderr.read().decode(errors='replace') if mux_proc.stderr else ""
        mux_proc.wait()
        if mux_proc.returncode != 0:
            _log(f"[sttn] ffmpeg 合成失败! STDERR: {mux_err[-1000:]}")
            return {"ok": False, "error": f"ffmpeg 合成失败: {mux_err[:500]}"}

        dt_mux = time.time() - t0
        dt_total = time.time() - t_total_start
        _log(f"[sttn] 合成 {dt_mux:.1f}s，总耗时 {dt_total:.1f}s")

        return {
            "ok": True,
            "frames": n_frames,
            "fps": round(fps, 1),
            "infer_sec": round(dt_infer, 1),
            "total_sec": round(dt_total, 1),
        }

    finally:
        try:
            import shutil
            shutil.rmtree(tmp_dir, ignore_errors=True)
        except Exception:
            pass


# ---------------------------------------------------------------------------
# NDJSON 命令分发
# ---------------------------------------------------------------------------

_OCR_ENGINE = None


def _get_ocr():
    """懒加载 RapidOCR（首次调用会加载 onnx 模型）"""
    global _OCR_ENGINE
    if _OCR_ENGINE is None:
        from rapidocr_onnxruntime import RapidOCR
        _OCR_ENGINE = RapidOCR()
    return _OCR_ENGINE


def _detect_subtitles(video_path_str: str, sample_fps: float = 1.0,
                      pad_x: int = 10, pad_y: int = 10, time_pad_frames: int = 1) -> dict:
    """OCR 自动识别字幕区域：
    1. 按 sample_fps 采样抽帧（最多 300 帧）
    2. 每帧跑 RapidOCR 收集文本框
    3. 跨帧聚类（重叠框合并），输出区域 + 出现时间段
    """
    import glob as _glob
    import shutil
    import tempfile
    import cv2

    ff = _ffmpeg_path()
    if not ff:
        return {"ok": False, "error": "未找到 ffmpeg"}

    sample_fps = max(0.5, min(sample_fps, 2.0))
    tmpdir = tempfile.mkdtemp(prefix="sttn_ocr_")
    t0 = time.time()
    try:
        # 1. 抽帧
        cmd = [
            ff, "-y", "-i", video_path_str,
            "-vf", f"fps={sample_fps}",
            "-frames:v", "300",
            "-q:v", "2",
            os.path.join(tmpdir, "f_%05d.jpg"),
            "-loglevel", "error",
        ]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        if r.returncode != 0:
            return {"ok": False, "error": "抽帧失败: " + (r.stderr or "")[-200:]}
        frames = sorted(_glob.glob(os.path.join(tmpdir, "f_*.jpg")))
        if not frames:
            return {"ok": False, "error": "未抽到帧"}
        _log(f"[sttn] OCR: 采样 {len(frames)} 帧 (fps={sample_fps})")

        # 2. 逐帧 OCR
        ocr = _get_ocr()
        # clusters: [{bboxes:[(x,y,w,h),...], times:[t...], hits:n}]
        # 经验教训（来自轨迹聚合踩坑）：
        #  对固定底部字幕，x 方向必须 union（覆盖最长句），
        #  y 方向绝不能取 min/max（检测框 y 抖动会被放大），
        #  改为聚合阶段用 median + 鲁棒范围压掉抖动极值。
        clusters: list = []
        for idx, fp in enumerate(frames):
            t = idx / sample_fps
            try:
                result, _ = ocr(fp)
            except Exception:
                continue
            if not result:
                continue
            for item in result:
                try:
                    box, text, score = item[0], str(item[1]), float(item[2])
                except Exception:
                    continue
                text = text.strip()
                if score < 0.55 or len(text) < 2:
                    continue
                xs = [p[0] for p in box]
                ys = [p[1] for p in box]
                bx, by = min(xs), min(ys)
                bw = max(xs) - min(xs)
                bh = max(ys) - min(ys)
                if bw < 20 or bh < 8:
                    continue
                # 聚类：与现有簇的 bbox 重叠率足够则合并
                merged = False
                for c in clusters:
                    # 用已有簇所有成员 bbox 的 x/y 统计量做聚类判定，更稳
                    cxs = [b[0] for b in c["bboxes"]]
                    cys = [b[1] for b in c["bboxes"]]
                    cx = min(cxs); cy = min(cys)
                    cw = max(cxs + [b[0] + b[2] for b in c["bboxes"]]) - cx
                    ch = max(cys + [b[1] + b[3] for b in c["bboxes"]]) - cy
                    ox = max(0, min(cx + cw, bx + bw) - max(cx, bx))
                    oy = max(0, min(cy + ch, by + bh) - max(cy, by))
                    inter = ox * oy
                    denom = min(cw * ch, bw * bh) or 1
                    if inter / denom > 0.45:
                        c["bboxes"].append((bx, by, bw, bh))
                        c["times"].append(t)
                        c["hits"] += 1
                        merged = True
                        break
                if not merged:
                    clusters.append({"bboxes": [(bx, by, bw, bh)],
                                     "times": [t], "hits": 1})

        # 3. 聚合：x 方向取 union（覆盖最长句），y 方向取 median + 10%P90（鲁棒压掉抖动）
        try:
            import numpy as _np
        except ImportError:
            _np = None
        for c in clusters:
            bboxes = c["bboxes"]
            if _np is None:
                # numpy 不可用时用纯 Python 近似（取均值 + ±2.5σ 替代 P10-P90）
                xs = [b[0] for b in bboxes]
                ys = [b[1] for b in bboxes]
                hs = [b[3] for b in bboxes]
                c["x"] = min(xs)
                c["w"] = max(b[0] + b[2] for b in bboxes) - c["x"]
                y_lo = sorted(ys)[len(ys) // 10] if len(ys) >= 10 else min(ys)
                y_hi = sorted([y + h for y, h in zip(ys, hs)])[-max(1, len(ys) // 10)] if len(ys) >= 10 else max(y + h for y, h in zip(ys, hs))
                c["y"] = y_lo
                c["h"] = max(10.0, y_hi - y_lo)
                continue
            xs_arr = _np.array([b[0] for b in bboxes], dtype=_np.float32)
            ys_arr = _np.array([b[1] for b in bboxes], dtype=_np.float32)
            hs_arr = _np.array([b[3] for b in bboxes], dtype=_np.float32)
            # x 保守 union
            c["x"] = float(xs_arr.min())
            c["w"] = float(max(b[0] + b[2] for b in bboxes) - c["x"])
            # y 鲁棒 median：上下各取 P10/P90，只保留稳定区间
            y_lo = float(_np.percentile(ys_arr, 10))
            y_hi = float(_np.percentile(ys_arr + hs_arr, 90))
            c["y"] = y_lo
            c["h"] = max(10.0, y_hi - y_lo)
        _log(f"[sttn] OCR: 完成，耗时 {time.time() - t0:.1f}s，候选簇 {len(clusters)}")

        # 3. 过滤 + 生成时间段（出现时间点相邻 gap<=3s 合并）
        span = 1.0 / sample_fps
        regions = []
        for c in clusters:
            if c["hits"] < max(2, len(frames) // 30):
                continue
            times = sorted(c["times"])
            segs = []
            s = e = times[0]
            for t in times[1:]:
                if t - e <= 3.0 + span:
                    e = t
                else:
                    segs.append((s, e))
                    s = e = t
            segs.append((s, e))
            for (s, e) in segs:
                # 时间轴前后扩展帧数（对应 VSR 字幕时间轴回退/前进帧数，处理淡入淡出延迟）
                tp = max(0, int(time_pad_frames)) / sample_fps
                regions.append({
                    # 外扩覆盖字幕描边/光晕，避免擦除后残留轮廓
                    "x": max(0, c["x"] - pad_x),
                    "y": max(0, c["y"] - pad_y),
                    "w": c["w"] + pad_x * 2,
                    "h": c["h"] + pad_y * 2,
                    "timeStart": round(max(0.0, s - span - tp), 2),
                    "timeEnd": round(e + span + tp, 2),
                    "hits": c["hits"],
                })
        regions.sort(key=lambda r: -r["hits"])
        _log(f"[sttn] OCR: 输出 {len(regions)} 个字幕时间段区域")
        return {"ok": True, "regions": regions, "frames": len(frames)}
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def _handle(cmd: dict) -> dict:
    op = cmd.get("op", "ping")

    try:
        if op == "ping":
            return {"ok": True, "pong": True}

        elif op == "info":
            import torch as _torch
            # 自动触发模型预加载（info 顺便 warmup）
            if not _engine._loaded:
                _log("[sttn] info 触发模型预加载...")
                try:
                    _engine.load()
                except Exception as e:
                    _log(f"[sttn] 预加载失败: {e}")
            return {
                "ok": True,
                "version": "0.1.0",
                "engine": "sttn",
                "model_name": "Spatial-Temporal Transformer (STTN)",
                "model_input_size": f"{_SttnEngine.MODEL_W}x{_SttnEngine.MODEL_H}",
                "torch_loaded": _engine._loaded,
                "loaded_model": str(_engine._model_path) if _engine._model_path else None,
                "device": _engine._device,
                "ffmpeg": _ffmpeg_path(),
                "user_data": str(_user_data_dir()) if _user_data_dir() else None,
                "cuda_available": bool(_torch.cuda.is_available()),
                "cuda_device": _torch.cuda.get_device_name(0) if _torch.cuda.is_available() else None,
            }

        elif op == "list_models":
            installed = _find_model() is not None
            lama_path = _find_lama_model()
            return {
                "ok": True,
                "models": [
                    {
                        "id": "sttn",
                        "name": "STTN (Spatial-Temporal Transformer)",
                        "path": str(_find_model()) if _find_model() else None,
                        "installed": installed,
                    },
                    {
                        "id": "lama",
                        "name": "LaMa (单图修复，逐帧推理)",
                        "path": str(lama_path) if lama_path else None,
                        "installed": lama_path is not None,
                    },
                ],
            }

        elif op == "inpaint_image":
            return {
                "ok": False,
                "error": "STTN 是视频修复模型，请使用 inpaint_video",
            }

        elif op == "inpaint_video":
            _INFERENCE_PARAMS.clear()
            for k in ("neighbor_stride", "ref_length", "max_ref", "clip_gap"):
                if cmd.get(k) is not None:
                    _INFERENCE_PARAMS[k] = cmd[k]
            return _inpaint_video(
                cmd["input"],
                cmd.get("mask") or cmd.get("mask_dir", ""),
                cmd["output"],
                float(cmd.get("start_time") or 0),
                float(cmd.get("end_time") or 0),
                cmd.get("keyframes") or None,
                cmd.get("engine") or "sttn",
                cmd.get("lama_params") or {},
            )

        elif op == "detect_subs":
            return _detect_subtitles(
                cmd["input"],
                float(cmd.get("sample_fps") or 1.0),
                max(0, min(int(cmd.get("pad_x", 10) or 10), 60)),
                max(0, min(int(cmd.get("pad_y", 10) or 10), 60)),
                max(0, min(int(cmd.get("time_pad_frames", 1) or 1), 10)),
            )

        elif op == "shutdown":
            _log("[sttn] shutdown")
            return {"ok": True}

        else:
            return {"ok": False, "error": f"未知 op: {op}"}

    except Exception as e:
        traceback.print_exc()
        return {"ok": False, "error": f"{e}"}


def _emit(resp: dict, cid=None):
    if cid is not None:
        resp["id"] = cid
    sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
    sys.stdout.flush()


# ---------------------------------------------------------------------------
# 主循环
# ---------------------------------------------------------------------------

def main():
    _emit({"ok": True, "op": "ready", "version": "0.1.0"})
    _log("[sttn] sidecar ready, waiting for commands")

    def _sig_handler(signum, frame):
        _log(f"[sttn] signal {signum}, exiting")
        os._exit(0)

    signal.signal(signal.SIGINT, _sig_handler)
    signal.signal(signal.SIGTERM, _sig_handler)

    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            cmd = json.loads(raw)
        except Exception:
            _emit({"ok": False, "error": f"JSON 解析失败: {raw[:80]}"})
            continue

        resp = _handle(cmd)
        _emit(resp, cmd.get("id"))

        if cmd.get("op") == "shutdown":
            break


if __name__ == "__main__":
    main()
