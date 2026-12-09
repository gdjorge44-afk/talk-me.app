#!/usr/bin/env bash
# ==============================================================================
# Talk.me - Compilación de Binarios Nativos Offline para macOS (arm64/x64) y Linux (x64)
# Licencias 100% permisivas (MIT / Apache 2.0) — Zero-GPL / Zero-NC (Regla 7)
#   1. madlad-translator (PyInstaller --onedir, CTranslate2 4.8.2 MIT + SentencePiece 0.2.2 Apache 2.0)
#   2. whisper-server    (whisper.cpp v1.7.4 MIT, enlace estático)
#   3. piper             (rhasspy/piper 2023.11.14-2 MIT — nunca piper1-gpl)
# ==============================================================================
set -euo pipefail

ROOT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )/.." && pwd )"
cd "$ROOT_DIR"

OS="$(uname -s)"
ARCH="$(uname -m)"
echo "========================================================"
echo " Talk.me Native CI Builder | OS=${OS} | ARCH=${ARCH}"
echo "========================================================"

# ------------------------------------------------------------------------------
# 1. MADLAD-400 Translator Daemon (PyInstaller --onedir, RP120_NG0)
# ------------------------------------------------------------------------------
echo ""
echo "[1/3] Compilando madlad-translator (Python 3.12 + PyInstaller + CTranslate2 4.8.2)..."
python3 -m pip install --upgrade pip
python3 -m pip install pyinstaller==6.12.0 ctranslate2==4.8.2 sentencepiece==0.2.2

rm -rf build_pyinstaller dist_pyinstaller
python3 -m PyInstaller \
  --noconfirm --clean --onedir \
  --name madlad-translator \
  --distpath dist_pyinstaller \
  --workpath build_pyinstaller \
  tools/madlad-daemon/madlad_daemon_src.py

rm -rf bin/translate/Release bin/translate/madlad-translator
mkdir -p bin/translate/Release
# Dereferenciar symlinks (-L) para evitar fallo ENOENT ensureSymlink de electron-builder (asar: false) con Python.framework en macOS
rsync -aL dist_pyinstaller/madlad-translator/ bin/translate/Release/
chmod +x bin/translate/Release/madlad-translator
rm -rf build_pyinstaller dist_pyinstaller

echo "  [OK] madlad-translator compilado:"
file bin/translate/Release/madlad-translator
bin/translate/Release/madlad-translator --help | head -n 5

# ------------------------------------------------------------------------------
# 2. Whisper-Server (ggml-org/whisper.cpp v1.7.4, MIT, estático)
# ------------------------------------------------------------------------------
echo ""
echo "[2/3] Compilando whisper-server (whisper.cpp v1.7.4, MIT)..."
rm -rf /tmp/whisper_cpp_build
git clone --depth 1 --branch v1.7.4 https://github.com/ggml-org/whisper.cpp.git /tmp/whisper_cpp_build
cmake -S /tmp/whisper_cpp_build -B /tmp/whisper_cpp_build/build \
  -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=OFF \
  -DWHISPER_BUILD_TESTS=OFF \
  -DWHISPER_BUILD_SERVER=ON \
  -DWHISPER_BUILD_EXAMPLES=ON \
  -DGGML_NATIVE=OFF
cmake --build /tmp/whisper_cpp_build/build --target whisper-server --config Release -j"$(nproc 2>/dev/null || sysctl -n hw.ncpu)"

rm -rf bin/whisper/Release
mkdir -p bin/whisper/Release
cp -f /tmp/whisper_cpp_build/build/bin/whisper-server bin/whisper/Release/whisper-server
chmod +x bin/whisper/Release/whisper-server
rm -rf /tmp/whisper_cpp_build

echo "  [OK] whisper-server compilado:"
file bin/whisper/Release/whisper-server
bin/whisper/Release/whisper-server --help | head -n 5 || true

# ------------------------------------------------------------------------------
# 3. Piper TTS (rhasspy/piper 2023.11.14-2, MIT — Zero-GPL)
# ------------------------------------------------------------------------------
echo ""
echo "[3/3] Descargando Piper TTS oficial MIT (rhasspy/piper 2023.11.14-2)..."
PIPER_TAG="2023.11.14-2"
if [ "$OS" = "Darwin" ]; then
  if [ "$ARCH" = "arm64" ]; then
    PIPER_ASSET="piper_macos_aarch64.tar.gz"
  else
    PIPER_ASSET="piper_macos_x64.tar.gz"
  fi
elif [ "$OS" = "Linux" ]; then
  PIPER_ASSET="piper_linux_x86_64.tar.gz"
else
  echo "ERROR: Plataforma no soportada en build-native-ci.sh: ${OS} ${ARCH}"
  exit 1
fi

PIPER_URL="https://github.com/rhasspy/piper/releases/download/${PIPER_TAG}/${PIPER_ASSET}"
rm -rf /tmp/piper_dl
mkdir -p /tmp/piper_dl
curl -fL --retry 3 "$PIPER_URL" -o "/tmp/piper_dl/${PIPER_ASSET}"
tar -xzf "/tmp/piper_dl/${PIPER_ASSET}" -C /tmp/piper_dl

rm -rf bin/tts/Release
mkdir -p bin/tts/Release
rsync -aL /tmp/piper_dl/piper/ bin/tts/Release/
chmod +x bin/tts/Release/piper
rm -rf /tmp/piper_dl

echo "  [OK] piper instalado:"
file bin/tts/Release/piper
bin/tts/Release/piper --help | head -n 5 || true

# ------------------------------------------------------------------------------
# 4. Firma ad-hoc en macOS para evitar bloqueo de Gatekeeper en subprocesos
# ------------------------------------------------------------------------------
if [ "$OS" = "Darwin" ]; then
  echo ""
  echo "[MACOS] Aplicando xattr -cr y codesign ad-hoc a binarios nativos..."
  xattr -cr bin/translate/Release bin/whisper/Release bin/tts/Release || true
  find bin/translate/Release bin/whisper/Release bin/tts/Release -type f \( -name "*.dylib" -o -name "*.so" -o -name "Python" \) -exec codesign --force --sign - {} \; 2>/dev/null || true
  codesign --force --sign - bin/translate/Release/madlad-translator
  codesign --force --sign - bin/whisper/Release/whisper-server
  codesign --force --sign - bin/tts/Release/piper
fi

echo ""
echo "========================================================"
echo " [OK] 3/3 Binarios nativos listos para ${OS} (${ARCH})"
echo "========================================================"
