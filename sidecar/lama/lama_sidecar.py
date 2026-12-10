"""
LaMa (Large Mask Inpainting) Sidecar — TorchScript 版
====================================================
Stdin NDJSON commands → stdout NDJSON responses.
所有日志走 **stderr**（绝对不能污染 stdout 的 NDJSON 协议流）。

Commands:
    ping               → {"ok": true, "pong": true}
    info               → {"ok": true, ... 环境信息 ...}
    list_models        → {"ok": true, "models": [...]}
    inpaint_image      → {"op": "inpaint_image", "input": "in.png", "mask": "mask.png",
                           "output": "out.png", "model": "big-lama"}
    inpaint_video      → {"op": "inpaint_video", "input": "in.mp4", "output": "out.mp4",
                           "model": "big-lama", "mask": "mask.png", "fps": 30}
    shutdown           → {"ok": true}

模型权重位置（枚举候选路径，找第一个存在的）：
    1. $LAMA_MODEL_PATH 环境变量
    2. $XPUZI_USER_DATA_DIR/models/lama/big-lama.pt
    3. sidecar/_models/big-lama.pt         (随 sidecar 打包，通常不存在)
    4. sidecar/../models/lama/big-lama.pt
"""

import json
import os
import sys
import locale
import traceback
import time
import signal

# ⚠️ PyInstaller 打包后 filesystem encoding 默认 cp936 (GBK)
# Path / subprocess 处理中文路径会乱码！
# 强制 UTF-8 模式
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
from typing import Optional

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


# ---------------------------------------------------------------------------
# 日志：所有 [lama] 日志统一走 stderr
# ---------------------------------------------------------------------------
def _log(msg: str) -> None:
    """所有 sidecar 日志走 stderr，**绝对不能**污染 stdout 的 NDJSON 协议流。"""
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()


# ---------------------------------------------------------------------------
# 基础路径解析
# ---------------------------------------------------------------------------

def _base_dir() -> Path:
    """sidecar 可执行文件或脚本所在目录。"""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).parent
    return Path(__file__).resolve().parent


def _ffmpeg_path() -> Optional[str]:
    """定位 ffmpeg.exe。"""
    base = _base_dir()
    # release/win-unpacked/resources/bin/lama/ → 上级是 resources/bin/ → ffmpeg.exe 也在那
    candidate = base.parent / "ffmpeg.exe"
    if candidate.exists():
        return str(candidate)
    # PyInstaller _internal 里可能也有
    internal = base / "_internal" / "ffmpeg.exe"
    if internal.exists():
        return str(internal)
    import shutil
    return shutil.which("ffmpeg")


def _user_data_dir() -> Optional[Path]:
    """Electron userData 目录（环境变量，由 TypeScript 启动 sidecar 时注入）。"""
    raw = os.environ.get("XPUZI_USER_DATA_DIR", "").strip()
    if raw:
        return Path(raw)
    # 兜底：Windows 默认 Electron userData
    if sys.platform == "win32":
        localappdata = os.environ.get("LOCALAPPDATA", "")
        if localappdata:
            return Path(localappdata) / "X-Translate"
    return None


# ---------------------------------------------------------------------------
# 模型定位器
# ---------------------------------------------------------------------------

# LaMa TorchScript 模型的文件名映射
_MODEL_FILES = {
    "big-lama": "big-lama.pt",
    "small-lama": "small-lama.pt",
}

# 候选路径（按优先级）
def _model_candidates(model_id: str) -> list[Path]:
    fname = _MODEL_FILES.get(model_id, model_id + ".pt")
    base = _base_dir()
    cands = []

    # 1. 环境变量直接指定
    env = os.environ.get("LAMA_MODEL_PATH", "").strip()
    if env:
        cands.append(Path(env))

    # 2. Electron userData/models/lama/
    ud = _user_data_dir()
    if ud:
        cands.append(ud / "models" / "lama" / fname)

    # 3. sidecar/_models/（随包）
    cands.append(base / "_models" / fname)

    # 4. sidecar/../models/lama/
    cands.append(base.parent / "models" / "lama" / fname)

    return cands


def _find_model(model_id: str = "big-lama") -> Optional[Path]:
    for p in _model_candidates(model_id):
        if p.exists():
            return p
    return None


# ---------------------------------------------------------------------------
# 模型加载（延迟加载 + 单例）
# ---------------------------------------------------------------------------

class _LamaEngine:
    """懒加载的 LaMa TorchScript 引擎。"""

    def __init__(self):
        self._model = None       # torch.jit.ScriptModule
        self._model_path = None  # Path
        self._loaded_id = None   # str
        self._device = "cpu"     # "cpu" 或 "cuda:0"

    def load(self, model_id: str = "big-lama") -> dict:
        """加载模型，自动选择 GPU (CUDA) 或 CPU。"""
        global torch
        if self._model is not None and self._loaded_id == model_id:
            return {"ok": True, "cached": True, "device": self._device}

        model_path = _find_model(model_id)
        if model_path is None:
            return {
                "ok": False,
                "error": f"模型未找到: {model_id}.pt 不在任何候选路径下。请先在设置→模型管理下载 LaMa 模型。",
            }

        _log(f"[lama] 加载模型 {model_id} from {model_path}")
        t0 = time.time()
        try:
            import torch
            # 自动检测 CUDA
            device = "cuda:0" if torch.cuda.is_available() else "cpu"
            self._device = device
            self._model = torch.jit.load(str(model_path), map_location=device).eval()
            if device.startswith("cuda"):
                _log(f"[lama] 使用 GPU: {torch.cuda.get_device_name(0)} (VRAM {torch.cuda.get_device_properties(0).total_mem / 1024**3:.1f} GB)")
            else:
                _log("[lama] CUDA 不可用，使用 CPU")
            self._model_path = model_path
            self._loaded_id = model_id
            dt = time.time() - t0
            _log(f"[lama] 模型加载完成，耗时 {dt:.1f}s (device={device})")
            return {"ok": True, "cached": False, "load_sec": round(dt, 2), "device": device}
        except Exception as e:
            traceback.print_exc()
            return {"ok": False, "error": f"模型加载失败: {e}"}

    @property
    def is_loaded(self) -> bool:
        return self._model is not None

    @property
    def loaded_id(self) -> Optional[str]:
        return self._loaded_id


_engine = _LamaEngine()


# ---------------------------------------------------------------------------
# 图像预处理 / 后处理
# ---------------------------------------------------------------------------

def _inpaint_one(img_path: str, mask_path: str, out_path: str) -> dict:
    """单张图像修复。"""
    import torch
    import numpy as np
    from PIL import Image

    if not _engine.is_loaded:
        r = _engine.load()
        if not r.get("ok"):
            return r

    # 读入图像（强制 RGB）
    img = Image.open(img_path).convert("RGB")
    w, h = img.size
    img_np = np.array(img).astype(np.float32) / 255.0          # (H, W, 3) ∈ [0,1]

    # 读入 mask（二值化：非零 → 1）
    mask_pil = Image.open(mask_path).convert("L").resize((w, h), Image.NEAREST)
    mask_np = np.array(mask_pil).astype(np.float32)
    mask_np = (mask_np > 0).astype(np.float32)                  # (H, W) 二值 0/1

    # HWC → CHW
    img_t = torch.from_numpy(img_np).permute(2, 0, 1).unsqueeze(0)   # (1, 3, H, W)
    mask_t = torch.from_numpy(mask_np).unsqueeze(0).unsqueeze(0)     # (1, 1, H, W)

    _log(f"[lama] 推理中 {img_path} ({w}x{h}, mask_ratio={mask_np.mean():.2%})")

    with torch.no_grad():
        out_t = _engine._model(img_t, mask_t)          # (1, 3, H, W)

    # 后处理：chw → hwc → [0,255] → PIL
    out_np = out_t.squeeze(0).permute(1, 2, 0).cpu().numpy()
    out_np = np.clip(out_np * 255.0, 0, 255).astype(np.uint8)
    out_pil = Image.fromarray(out_np, mode="RGB")
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    out_pil.save(out_path)

    return {"ok": True, "width": w, "height": h}


# ---------------------------------------------------------------------------
# 视频修复（ffmpeg 抽帧 → 批量推理 → ffmpeg 合成）
# ---------------------------------------------------------------------------

def _inpaint_video(video_path: str, mask_path: str, out_path: str,
                   model_id: str = "big-lama", batch_size: int = 4) -> dict:
    """视频逐帧修复。

    自动降采样策略：当帧最长边 > 720px 时，缩放到 model_res_max（默认 512px）
    后推理，推理结果再放大回原尺寸。同时根据推理分辨率自适应 batch_size，
    避免高分辨率 × 大 batch 导致的内存压力和 OOM。
    """
    import subprocess
    import torch
    import numpy as np
    from PIL import Image

    if not _engine.is_loaded or _engine.loaded_id != model_id:
        r = _engine.load(model_id)
        if not r.get("ok"):
            return r

    ff = _ffmpeg_path()
    if ff is None:
        return {"ok": False, "error": "未找到 ffmpeg"}

    video_path_str = str(Path(video_path))
    mask_path_str = str(Path(mask_path))

    # 创建临时工作目录
    tmp_dir = Path(os.environ.get("TEMP", "/tmp")) / ("lama_vid_" + str(os.getpid()))
    tmp_dir.mkdir(parents=True, exist_ok=True)
    frames_dir = tmp_dir / "frames"
    out_frames_dir = tmp_dir / "out_frames"
    frames_dir.mkdir()
    out_frames_dir.mkdir()
    audio_path = tmp_dir / "audio.mkv"

    # 推理分辨率上限（最长边）：根据 device 自适应
    # GPU 上显存充足，720px 质量更好且速度仍快（RTX 4070 ~0.5s/帧）
    # CPU 上速度是瓶颈，512px 是精度/速度最佳折中
    IS_GPU = _engine._device.startswith("cuda")
    MODEL_RES_MAX = 720 if IS_GPU else 512
    # 自适应 batch_size（GPU 显存充足可加大 batch 进一步提速）
    AREA_HIGH = 1280 * 720
    AREA_VERY_HIGH = 1920 * 1080

    t_total_start = time.time()

    try:
        # ---------- Step 1: 抽帧 ----------
        _log("[lama] Step 1/4: ffmpeg 抽帧...")
        _log(f"[lama] 输入视频: {video_path_str} (exists={Path(video_path_str).exists()})")
        t0 = time.time()
        result = subprocess.run(
            [ff, "-y", "-i", video_path_str, str(frames_dir / "frame_%06d.png"),
             "-loglevel", "error"],
            capture_output=True, timeout=3600,
        )
        if result.returncode != 0:
            return {"ok": False, "error": f"ffmpeg 抽帧失败: {result.stderr.decode(errors='replace')}"}
        frame_files = sorted(frames_dir.glob("frame_*.png"))
        if not frame_files:
            return {"ok": False, "error": "ffmpeg 抽帧失败：无帧输出"}
        n_frames = len(frame_files)

        # 抽音频（保留音轨）
        subprocess.run(
            [ff, "-y", "-i", video_path_str, "-vn", "-c:a", "copy", str(audio_path),
             "-loglevel", "error"],
            capture_output=True, timeout=300,
        )
        dt = time.time() - t0
        _log(f"[lama] 抽帧完成: {n_frames} 帧，耗时 {dt:.1f}s")

        # 读第一张帧确定尺寸
        first_img = Image.open(frame_files[0]).convert("RGB")
        orig_w, orig_h = first_img.size
        orig_area = orig_w * orig_h
        orig_long_edge = max(orig_w, orig_h)
        _log(f"[lama] 原分辨率: {orig_w}x{orig_h} (长边 {orig_long_edge}px, {orig_area/1e6:.2f} MP)")

        # 自动决定推理分辨率
        infer_scale = 1.0  # 推理分辨率 / 原分辨率
        infer_w, infer_h = orig_w, orig_h
        if orig_long_edge > MODEL_RES_MAX:
            infer_scale = MODEL_RES_MAX / orig_long_edge
            infer_w = max(1, round(orig_w * infer_scale))
            infer_h = max(1, round(orig_h * infer_scale))
            # 对齐到 2 的倍数（LaMa 对奇数尺寸不友好）
            infer_w = max(1, infer_w - infer_w % 2)
            infer_h = max(1, infer_h - infer_h % 2)
            _log(f"[lama] 自动降采样推理: {infer_w}x{infer_h} (scale={infer_scale:.3f})")

        # 自适应 batch_size
        # GPU 显存充足（12GB），512² 分辨率 batch=16 都不爆，这里保守用 8
        infer_area = infer_w * infer_h
        if IS_GPU:
            batch_size = min(batch_size, 8)
        elif infer_area >= AREA_VERY_HIGH:
            batch_size = min(batch_size, 1)
        elif infer_area >= AREA_HIGH:
            batch_size = min(batch_size, 2)
        else:
            batch_size = min(batch_size, 4)
        _log(f"[lama] 推理参数: batch={batch_size}")

        # ---------- Step 2: 批量推理 ----------
        _log(f"[lama] Step 2/4: LaMa 批量推理 ({n_frames} 帧)...")
        mask_pil = Image.open(mask_path_str).convert("L")

        t_infer_start = time.time()
        fps = 0.0
        frames_done = 0

        for i in range(0, n_frames, batch_size):
            batch_paths = frame_files[i : i + batch_size]
            batch = []
            masks = []

            for fp in batch_paths:
                img = Image.open(fp).convert("RGB")
                w, h = img.size

                # 先缩放到推理分辨率
                if (w, h) != (infer_w, infer_h):
                    img = img.resize((infer_w, infer_h), Image.BILINEAR)
                img_np = np.array(img).astype(np.float32) / 255.0
                batch.append(torch.from_numpy(img_np).permute(2, 0, 1))

                # mask 缩放到推理分辨率
                m = mask_pil.resize((infer_w, infer_h), Image.NEAREST)
                m_np = (np.array(m).astype(np.float32) > 0).astype(np.float32)
                masks.append(torch.from_numpy(m_np).unsqueeze(0))

            batch_t = torch.stack(batch).to(_engine._device)        # (B, 3, H, W)
            mask_t = torch.stack(masks).to(_engine._device)         # (B, 1, H, W)
            with torch.no_grad():
                out_t = _engine._model(batch_t, mask_t)            # (B, 3, H, W)

            out_np = out_t.cpu().numpy()
            # GPU 上清空缓存，防止显存泄漏
            if IS_GPU:
                del batch_t, mask_t, out_t
                torch.cuda.empty_cache()
            for j, fp in enumerate(batch_paths):
                frame_out = (np.clip(out_np[j].transpose(1, 2, 0) * 255, 0, 255)).astype(np.uint8)
                out_pil = Image.fromarray(frame_out, mode="RGB")
                # 如果做了降采样，放大回原尺寸
                if infer_scale != 1.0:
                    out_pil = out_pil.resize((orig_w, orig_h), Image.BILINEAR)
                out_pil.save(out_frames_dir / fp.name)

            frames_done += len(batch_paths)
            # 每个 batch 后都打印进度（batch 可能很小）
            elapsed = time.time() - t_infer_start
            fps = frames_done / elapsed if elapsed > 0 else 0
            eta = (n_frames - frames_done) / fps if fps > 0 else 0
            _log(f"[lama] 进度 {frames_done}/{n_frames} 帧 ({fps:.1f} FPS, ETA {eta:.0f}s)")

        dt_infer = time.time() - t_infer_start
        _log(f"[lama] 推理完成: {n_frames} 帧，耗时 {dt_infer:.1f}s (avg {fps:.1f} FPS)")

        # ---------- Step 3: ffmpeg 合成 ----------
        _log("[lama] Step 3/4: ffmpeg 合成视频...")
        t0 = time.time()

        probe = subprocess.run(
            [ff, "-i", video_path_str, "-f", "null", "-"],
            capture_output=True, text=True, timeout=30,
        )
        import re
        fps_match = re.search(r"(\d+(?:\.\d+)?)\s+fps", probe.stderr)
        src_fps = float(fps_match.group(1)) if fps_match else 30.0

        os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)

        cmd = [
            ff, "-y",
            "-framerate", f"{src_fps}",
            "-i", str(out_frames_dir / "frame_%06d.png"),
        ]
        if audio_path.exists():
            cmd += ["-i", str(audio_path), "-c:a", "aac", "-b:a", "192k"]
        cmd += [
            # libopenh264 —— 本项目 bundled 的 ffmpeg 没编译 libx264，有 openh264
            "-c:v", "libopenh264", "-preset", "medium",
            "-pix_fmt", "yuv420p",
            "-shortest", "-movflags", "+faststart",
            "-loglevel", "warning",
            out_path,
        ]
        _log(f"[lama] 合成命令: {' '.join(cmd)}")
        result = subprocess.run(cmd, capture_output=True, timeout=3600)
        if result.returncode != 0:
            err_text = result.stderr.decode(errors='replace').strip()
            _log(f"[lama] ffmpeg 合成失败!\nSTDOUT: {result.stdout.decode(errors='replace')[-500:]}\nSTDERR: {err_text[-1000:]}")
            return {"ok": False, "error": f"ffmpeg 合成失败: {err_text[:500]}"}

        dt_mux = time.time() - t0
        dt_total = time.time() - t_total_start
        _log(f"[lama] 合成完成，耗时 {dt_mux:.1f}s；总耗时 {dt_total:.1f}s")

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

def _handle(cmd: dict) -> dict:
    op = cmd.get("op", "ping")
    cid = cmd.get("id")

    try:
        if op == "ping":
            return {"ok": True, "pong": True}

        elif op == "info":
            return {
                "ok": True,
                "version": "0.1.0",
                "engine": "torchscript",
                "torch_loaded": _engine.is_loaded,
                "loaded_model": _engine.loaded_id,
                "ffmpeg": _ffmpeg_path(),
                "user_data": str(_user_data_dir()) if _user_data_dir() else None,
            }

        elif op == "list_models":
            models = []
            for mid in _MODEL_FILES:
                p = _find_model(mid)
                models.append({
                    "id": mid,
                    "name": mid.replace("-", " ").title(),
                    "path": str(p) if p else None,
                    "installed": p is not None,
                })
            return {"ok": True, "models": models}

        elif op == "inpaint_image":
            r = _engine.load(cmd.get("model", "big-lama"))
            if not r.get("ok"):
                return r
            return _inpaint_one(
                cmd["input"], cmd["mask"], cmd["output"],
            )

        elif op == "inpaint_video":
            return _inpaint_video(
                cmd["input"],
                cmd.get("mask") or cmd.get("mask_dir", ""),
                cmd["output"],
                model_id=cmd.get("model", "big-lama"),
                batch_size=cmd.get("batch_size", 4),
            )

        elif op == "shutdown":
            _log("[lama] shutdown")
            return {"ok": True}

        else:
            return {"ok": False, "error": f"未知 op: {op}"}

    except Exception as e:
        traceback.print_exc()
        return {"ok": False, "error": f"{e}"}


def _emit(resp: dict, cid=None):
    """所有协议响应都走 stdout，格式 NDJSON。"""
    if cid is not None:
        resp["id"] = cid
    sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
    sys.stdout.flush()


# ---------------------------------------------------------------------------
# 主循环
# ---------------------------------------------------------------------------

def main():
    # ⚠️ 关键：启动信号必须用 NDJSON 格式写 **stdout**（让 TS 端能 parse + 识别）
    # 普通日志一律走 stderr（_log），绝对不能污染 stdout 的协议流！
    _emit({"ok": True, "op": "ready", "version": "0.1.0"})
    _log("[lama] sidecar ready, waiting for commands")

    def _sig_handler(signum, frame):
        _log(f"[lama] signal {signum}, exiting")
        os._exit(0)

    signal.signal(signal.SIGINT, _sig_handler)
    signal.signal(signal.SIGTERM, _sig_handler)

    reader = sys.stdin
    for raw in reader:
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
