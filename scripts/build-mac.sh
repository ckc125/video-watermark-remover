#!/usr/bin/env bash
# =============================================================================
# macOS 客户端打包脚本（必须在 macOS 上执行；dmg 依赖系统的 hdiutil）
#
# 用法：
#   chmod +x scripts/build-mac.sh
#   ./scripts/build-mac.sh
#
# 它会：
#   1. 创建 sidecar/venv（macOS 版，无 CUDA，torch 用官方 CPU/MPS wheel）
#   2. 用 PyInstaller 打出 sidecar：resources/bin/lama/lama/lama-sidecar
#   3. 选择对应架构的 ffmpeg 并放到 resources/ffmpeg
#      （优先用随项目拷贝过来的 resources/mac/ffmpeg-darwin-*，缺失时自动下载）
#   4. 构建 dmg + zip（x64 / arm64）
#
# 模型文件（resources/models/sttn/sttn.pth）未纳入 git：
#   - 从 Windows 构建机把 resources/models/ 整目录拷贝到 macOS 项目相同路径即可内置；
#   - 不拷贝也能打包，应用首次使用 AI 擦除时会提示下载模型。
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "==> 1/4 准备 Python 环境（Sidecar）"
if [ ! -d "sidecar/venv" ]; then
  python3 -m venv sidecar/venv
fi
# shellcheck disable=SC1091
source sidecar/venv/bin/activate
python -m pip install --upgrade pip wheel setuptools
# macOS 无 CUDA：使用 PyPI 官方 torch（CPU / Apple MPS）
python -m pip install \
  torch==2.4.1 torchvision==0.19.1 \
  opencv-python-headless==4.10.0.84 \
  Pillow==10.4.0 \
  numpy==1.26.4 \
  rapidocr_onnxruntime \
  onnxruntime \
  pyinstaller

echo "==> 2/4 打包 STTN sidecar（PyInstaller onedir）"
(
  cd sidecar/lama
  pyinstaller --clean --noconfirm lama-sidecar.spec
)
rm -rf resources/bin/lama/lama
mkdir -p resources/bin/lama
cp -R sidecar/lama/dist/lama-sidecar resources/bin/lama/lama
chmod +x resources/bin/lama/lama/lama-sidecar

echo "==> 3/4 准备 ffmpeg（macOS 可执行文件）"
ARCH="$(uname -m)"
if [ "$ARCH" = "arm64" ]; then
  FF_BIN="ffmpeg-darwin-arm64"
else
  FF_BIN="ffmpeg-darwin-x64"
fi
if [ -f "resources/mac/$FF_BIN" ]; then
  cp "resources/mac/$FF_BIN" resources/ffmpeg
elif command -v ffmpeg >/dev/null 2>&1; then
  echo "未找到 resources/mac/$FF_BIN，使用系统 ffmpeg"
  cp "$(command -v ffmpeg)" resources/ffmpeg
else
  echo "未找到 resources/mac/$FF_BIN，从 ffmpeg-static 下载..."
  curl -fL "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/$FF_BIN.gz" \
    | gunzip > resources/ffmpeg
fi
chmod +x resources/ffmpeg

echo "==> 4/4 校验资源目录"
mkdir -p resources/models/sttn resources/models/lama
if [ ! -f "resources/models/sttn/sttn.pth" ]; then
  echo "提示：未找到 resources/models/sttn/sttn.pth，应用首次使用 AI 擦除时会提示下载模型"
fi
if [ ! -f "resources/models/lama/big-lama.pt" ]; then
  echo "提示：未找到 resources/models/lama/big-lama.pt（LaMa 引擎将不可用）"
fi

echo "==> 构建 macOS 客户端（dmg + zip，x64 + arm64）"
# 未配置开发者证书时使用 ad-hoc 签名，避免签名步骤直接失败
export CSC_IDENTITY_AUTO_DISCOVERY="${CSC_IDENTITY_AUTO_DISCOVERY:-false}"
npm install
npm run dist:mac

echo "完成：产物位于 release/"
