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
#   3. 复制 ffmpeg 到 resources/ffmpeg
#   4. 构建 dmg + zip（x64 / arm64）
#
# 注意：模型文件（resources/models/sttn/sttn.pth 等）体积较大且未纳入 git，
#       需要从 Windows 构建机拷贝到 macOS 项目的相同路径后再执行本脚本。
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
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "未检测到 ffmpeg，尝试通过 Homebrew 安装..."
  brew install ffmpeg
fi
cp "$(command -v ffmpeg)" resources/ffmpeg
chmod +x resources/ffmpeg

echo "==> 4/4 校验模型文件"
missing=0
for f in resources/models/sttn/sttn.pth; do
  if [ ! -f "$f" ]; then
    echo "缺少模型文件：$f"
    missing=1
  fi
done
if [ ! -f "resources/models/lama/big-lama.pt" ]; then
  echo "提示：未找到 resources/models/lama/big-lama.pt（LaMa 引擎将不可用）"
fi
if [ "$missing" -ne 0 ]; then
  echo "请把 Windows 构建目录中的 resources/models/ 拷贝到 macOS 项目同路径下。"
  exit 1
fi

echo "==> 构建 macOS 客户端（dmg + zip，x64 + arm64）"
# 未配置开发者证书时使用 ad-hoc 签名，避免签名步骤直接失败
export CSC_IDENTITY_AUTO_DISCOVERY="${CSC_IDENTITY_AUTO_DISCOVERY:-false}"
npm install
npm run dist:mac

echo "完成：产物位于 release/"
