# PyInstaller spec: lama-sidecar
# 实际运行的是 STTN 模型推理（Spatial-Temporal Transformer Networks）
# onedir 模式，随 resources/bin/lama/ 分发
# 模型权重（sttn.pth）由用户在设置→模型管理下载到 userData/models/sttn/
# sidecar 不打包模型，只包含推理运行时（torch CPU + opencv + numpy + STTN 模型定义）

from PyInstaller.utils.hooks import (
    collect_submodules,
    collect_data_files,
    collect_dynamic_libs,
)
import os
import sys
import pathlib

# ---------------------------------------------------------------------------
# venv site-packages 动态定位（PyInstaller spec 以 exec 加载，__file__ 不可用）
# 用 cwd 定位 project root：spec 通常由项目根或 sidecar 子目录触发
# ---------------------------------------------------------------------------
_SPEC_DIR = pathlib.Path.cwd().resolve()
# 兜底：如果 cwd 就是 sidecar/lama/，parent.parent 回到 project root
# 如果 cwd 已经是 project root，parent.parent 会越界，用 parents 里包含 sidecar 的层级
_ROOT = _SPEC_DIR
while not (_ROOT / "sidecar" / "sttn" / "sttn_sidecar.py").is_file() and _ROOT != _ROOT.parent:
    _ROOT = _ROOT.parent
_STTN_SIDECAR_DIR = _ROOT / "sidecar" / "sttn"

_VENV_CANDIDATES = [
    _ROOT / "sidecar" / "venv" / "Lib" / "site-packages",                # 开发态 venv
    _ROOT / "dist" / "lama-sidecar" / "win-x64" / "venv" / "Lib" / "site-packages",
]
VENV_SITE = next((str(p) for p in _VENV_CANDIDATES if p.is_dir()), "")
print(f"[spec] VENV_SITE = {VENV_SITE}")
print(f"[spec] _ROOT = {_ROOT}")
print(f"[spec] _STTN_SIDECAR_DIR = {_STTN_SIDECAR_DIR}")

block_cipher = None

# ---------------------------------------------------------------------------
# 收集需要的 packages（只收真正推理必需的）
# ---------------------------------------------------------------------------
PACKAGES = [
    "torch",            # TorchScript 核心 —— 必须保留
    "PIL",              # Pillow（图像 I/O）
    "cv2",              # opencv-python-headless
    "numpy",
    "rapidocr_onnxruntime",  # OCR 自动识别字幕（懒加载，spec 漏收 → 打包后 No module named）
    "onnxruntime",           # rapidocr 依赖的推理后端
]

datas = []
binaries = []
hiddenimports = []

for pkg in PACKAGES:
    # 关键：torch 有大量 include/ 头文件、share/ cmake 数据、torch/_C 的 stub 代码
    # 这些运行时完全不需要，collect_data_files 默认会收，显式排除
    if pkg == "torch":
        datas += collect_data_files(
            pkg,
            include_py_files=False,
            excludes=["**/include/**", "**/share/**", "**/*.pyi"],
        )
    else:
        datas += collect_data_files(pkg, include_py_files=False)
    binaries += collect_dynamic_libs(pkg)
    hiddenimports += collect_submodules(pkg)

# torchvision.transforms 是可选依赖（sidecar 内部自己写预处理），不需要
# 但 torch.jit / torch.serialization 可能需要额外 hidden import
hiddenimports += [
    "torch.jit",
    "torch.serialization",
    # STTN 用到的
    "torch.nn.functional",
    "math",             # InpaintGenerator 里 import math
]

# ---------------------------------------------------------------------------
# 🔥关键🔥 过滤 CUDA DLL —— GPU 版 sidecar 路线
# 走 CUDA GPU 加速，需要保留 cublas/cudnn/cudart/cufft/curand
# 只排除 STTN 不需要的 TensorRT / nvshmem / nvjitlink 等
# ---------------------------------------------------------------------------

# ========== 精确到文件名的黑名单（最大体积节省）==========
_CUDA_BLACKLIST_EXACT = [
    # ---- STTN 推理完全不用的 CUDA DLL（精确文件名匹配，大小写不敏感）----
    "cusolverMg64_11.dll",              # 73 MB — 多 GPU 通信 solver，单卡 STTN 不需要
    "cupti64_2023.1.1.dll",             # 4 MB  — NVIDIA 性能分析工具，推理不需要
    "cudnn_engines_runtime_compiled64_9.dll",  # 8 MB — 运行时引擎编译缓存（预编译版本已覆盖）
    "cudnn_heuristic64_9.dll",          # 82 MB — cuDNN heuristics（预编译 engines 已内置）
    "cusparse64_12.dll",                # 250 MB — STTN transformer 用 dense matmul，sparse 库完全不需要
]

# ========== 关键词黑名单 ==========
_CUDA_BLACKLIST_KEYWORDS = [
    # STTN / PyTorch inference 不用这些：
    "nvinfer",           # TensorRT 推理引擎（重量级，PyTorch 不用）
    "nvinfer_plugin",
    "tensorrt",
    "nvshmem",           # NVSHMEM 多机通信
    "nvjitlink",         # JIT linker 工具（推理时不需要）
    "nvrtc-builtins",    # NVRTC 内建库 7MB 但如果 nvrtc64 保留了就不需要 builtins
]

# ========== torch 运行时不需要的子目录 ==========
_TORCH_RUNTIME_EXCLUDES = [
    "torchvision",                      # STTN 用自己的 cv2 预处理，不需要 torchvision
    "torch/testing",                    # PyTorch 测试工具
    "torch/distributed",                # 多机训练通信
    "torch/_inductor",                  # torch.compile 编译器（STTN 用 inference_mode）
    "torch/_dynamo",                    # torch.compile 前端
    "torch/_functorch",                 # functorch functorch 编译
    "torch/ao",                         # quantization / autograd / optimization 包
    "torch/sparse",                     # 稀疏张量
    "torch/onnx",                       # ONNX 导出
    "torch/export",                     # 模型导出
]

# ========== 精确到文件名的黑名单（torch/bin 下运行时不需要）==========
_TORCH_BIN_BLACKLIST = [
    "protoc.exe",                       # protobuf 编译器
]

def _is_cuda_binary(path_tuple):
    """PyInstaller binaries/datas 是 (src, dest) tuple。"""
    src = str(path_tuple[0]).lower()
    # 1. 精确文件名匹配
    base = src.replace("\\", "/").split("/")[-1]
    if base in [n.lower() for n in _CUDA_BLACKLIST_EXACT]:
        return True
    # 2. 关键词匹配
    for kw in _CUDA_BLACKLIST_KEYWORDS:
        if kw.lower() in src:
            return True
    # 3. torchvision 整个目录砍掉
    if "/torchvision/" in src or "\\torchvision\\" in src:
        return True
    return False


def _is_static_lib(path_tuple):
    """.lib 静态链接库 / .a / .pdb 调试符号 —— 运行时完全不需要。"""
    src = str(path_tuple[0]).lower()
    return src.endswith(".lib") or src.endswith(".a") or src.endswith(".pdb")


def _is_torch_header(path_tuple):
    """torch/include 头文件目录 —— C++ 编译期用，运行时不需要。"""
    src = str(path_tuple[0]).lower()
    return "/include/" in src.replace("\\", "/")


def _is_runtime_unused(path_tuple):
    """torch 下运行时不需要的子目录 + torch/bin 下的 protoc 等工具。"""
    src = str(path_tuple[0]).lower()
    normalized = src.replace("\\", "/")
    for sub in _TORCH_RUNTIME_EXCLUDES:
        if f"/{sub.lower()}/" in normalized or normalized.endswith(f"/{sub.lower()}"):
            return True
    # torch/bin 里的 protoc
    base = normalized.split("/")[-1]
    if base in [n.lower() for n in _TORCH_BIN_BLACKLIST] and "/torch/lib/" not in normalized and "/torch/bin/" in normalized:
        return True
    return False


# 四重过滤：CUDA + 静态库 + torch/include + 运行时无关
def _should_exclude(path_tuple):
    if _is_cuda_binary(path_tuple): return True
    if _is_static_lib(path_tuple): return True
    if _is_torch_header(path_tuple): return True
    if _is_runtime_unused(path_tuple): return True
    return False


binaries_before = len(binaries)
datas_before = len(datas)
hidden_before = len(hiddenimports)

binaries = [b for b in binaries if not _should_exclude(b)]
datas = [d for d in datas if not _should_exclude(d)]

# 额外排除 onnxruntime CUDA provider + torchvision 子模块
hiddenimports = [
    h for h in hiddenimports
    if "cuda" not in h.lower()
    and "tensorrt" not in h.lower()
    and "torchvision" not in h.lower()
]

print(f"[spec] binaries: {binaries_before} → {len(binaries)} (after CUDA filter)")
print(f"[spec] datas:    {datas_before} → {len(datas)} (after CUDA filter)")
print(f"[spec] hidden:   {hidden_before} → {len(hiddenimports)} (after filter)")

# ---------------------------------------------------------------------------
# excludes：去掉 torch 训练/编译相关的重模块
# ---------------------------------------------------------------------------
EXCLUDES = [
    # torchvision 整个包（STTN 用 cv2 自己做预处理，完全不需要）
    "torchvision",
    # 其他大依赖（非 torch）
    "tensorflow",
    "jax",
    "matplotlib",
    "scipy",
    "sklearn",
    "librosa",
    "transformers",
    "huggingface_hub",
    "spacy",
    "en_core_web_sm",
    "PyQt5", "PyQt6", "PySide6", "tkinter",
    "pandas",
    # 注意：pydoc / doctest / unittest 不能排除 —— torch.export → torch.fx → torch._dispatch.python 硬依赖 unittest.mock
    "pip",
]

a = Analysis(
    [str(_STTN_SIDECAR_DIR / "sttn_sidecar.py")],
    pathex=([str(_STTN_SIDECAR_DIR)] + ([VENV_SITE] if VENV_SITE else [])),
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=EXCLUDES,
    noarchive=False,
    cipher=block_cipher,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="lama-sidecar",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.zipfiles,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name="lama-sidecar",
)
