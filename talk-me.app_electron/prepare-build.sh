#!/usr/bin/env bash
# ==============================================================================
# Talk.me Electron - Script de Preparación de Staging para macOS (app_build)
# Cumple con la Ley de Murphy e Ingeniería Defensiva Multiplataforma
# ==============================================================================
set -e

DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
cd "$DIR"

echo "========================================================"
echo " [1/6] Diagnosticando entorno C++ y Node..."
echo "========================================================"
node check-build-env.js

echo ""
echo "========================================================"
echo " [2/6] Limpiando procesos previos y carpetas..."
echo "========================================================"
killall "Talk-me" 2>/dev/null || true
killall "electron" 2>/dev/null || true
rm -rf dist_final 2>/dev/null || true
rm -rf app_build 2>/dev/null || true
mkdir -p app_build

echo ""
echo "========================================================"
echo " [3/6] Copiando archivos base del proyecto original..."
echo "========================================================"

# Lista de exclusión para rsync
EXCLUDE_ARGS=(
    --exclude="node_modules"
    --exclude=".git"
    --exclude="00dev-backups"
    --exclude="00 DOCS"
    --exclude="backups"
    --exclude="scratch"
    --exclude="storage/models"
    --exclude="storage/media"
    --exclude="storage/temp"
    --exclude="storage/recordings"
    --exclude="*.tmp"
    --exclude="*.zip"
    --exclude="*.bak"
    --exclude="*.bat"
    --exclude="*.cmd"
    --exclude="*.ps1"
    --exclude="*.sh"
    --exclude="*.command"
    --exclude=".env"
    --exclude=".env.*"
    --exclude="*.key"
    --exclude="*.pem"
    --exclude="*.crt"
    --exclude="*.cert"
    --exclude="*.tok"
    --exclude="*.map"
    --exclude="*.sqlite"
    --exclude="*.db"
    --exclude="*.sql"
    --exclude="*.php"
    --exclude="wifi-config.json"
    --exclude="invoice-config.json"
    --exclude="cert_ips.json"
    --exclude="models-path.json"
    --exclude="telemetry-queue.json"
    --exclude="cache_licenses_master.json"
    --exclude="api-connector.js"
    --exclude="stripe-validator.js"
    --exclude="alerts_*.json"
    --exclude="config/data/ca"
    --exclude="config/data/ssl"
    --exclude="config/backups"
    --exclude=".DS_Store"
    --exclude="._*"
)

rsync -a "${EXCLUDE_ARGS[@]}" ../config app_build/
rsync -a "${EXCLUDE_ARGS[@]}" ../modules app_build/
rsync -a "${EXCLUDE_ARGS[@]}" ../pre-launch app_build/
rsync -a "${EXCLUDE_ARGS[@]}" ../public app_build/
rsync -a "${EXCLUDE_ARGS[@]}" ../storage app_build/
rsync -a "${EXCLUDE_ARGS[@]}" ../views app_build/
if [ -d "../triggers" ]; then
    rsync -a "${EXCLUDE_ARGS[@]}" ../triggers app_build/
fi

cp -f ../server.js app_build/
[ -f ../wifi-detector.js ] && cp -f ../wifi-detector.js app_build/ || true
[ -f ../cert-manager.js ] && cp -f ../cert-manager.js app_build/ || true
cp -f ../package.json app_build/
cp -f ../package-lock.json app_build/

# Modelos Vosk si están en la raíz
if [ -d "../vosk-model-small-es-0.42" ]; then
    echo "  -> Copiando modelo Vosk Español..."
    rsync -a ../vosk-model-small-es-0.42 app_build/
fi
if [ -d "../vosk-model-small-en-us-0.15" ]; then
    echo "  -> Copiando modelo Vosk Inglés..."
    rsync -a ../vosk-model-small-en-us-0.15 app_build/
fi

# Binarios nativos multiplataforma (en macOS/Linux se excluyen estrictamente .exe y .dll de Windows)
IS_WIN=false
case "$(uname -s)" in
    CYGWIN*|MINGW*|MSYS*) IS_WIN=true ;;
esac

# Exclusiones específicas para bin/ (NO heredar --exclude="*.zip": PyInstaller requiere _internal/base_library.zip)
BIN_EXCLUDE=(
    --exclude=".DS_Store"
    --exclude="._*"
    --exclude="*.tmp"
    --exclude="*.bak"
)
if [ "$IS_WIN" = false ]; then
    BIN_EXCLUDE+=(--exclude="*.exe" --exclude="*.dll" --exclude="*.pdb" --exclude="*.lib" --exclude="*.exp")
fi

mkdir -p app_build/bin
if [ -d "../bin/translate/Release" ]; then
    mkdir -p app_build/bin/translate
    rsync -a "${BIN_EXCLUDE[@]}" ../bin/translate/Release app_build/bin/translate/
fi
if [ -d "../bin/tts/Release" ]; then
    mkdir -p app_build/bin/tts
    rsync -a "${BIN_EXCLUDE[@]}" ../bin/tts/Release app_build/bin/tts/
fi
if [ -d "../bin/whisper/Release" ]; then
    mkdir -p app_build/bin/whisper
    rsync -a "${BIN_EXCLUDE[@]}" ../bin/whisper/Release app_build/bin/whisper/
fi
if [ -d "../bin/audio" ]; then
    mkdir -p app_build/bin/audio
    rsync -a "${BIN_EXCLUDE[@]}" ../bin/audio/ app_build/bin/audio/
fi

if [ "$IS_WIN" = false ]; then
    [ -f "app_build/bin/translate/Release/madlad-translator" ] && chmod +x app_build/bin/translate/Release/madlad-translator
    [ -f "app_build/bin/tts/Release/piper" ] && chmod +x app_build/bin/tts/Release/piper
    [ -f "app_build/bin/whisper/Release/whisper-server" ] && chmod +x app_build/bin/whisper/Release/whisper-server
[ -f "app_build/bin/audio/talkme-audio-daemon" ] && chmod +x app_build/bin/audio/talkme-audio-daemon
    if [ "$(uname -s)" = "Darwin" ]; then
        xattr -cr app_build/bin 2>/dev/null || true
        SIGN_ID="${APPLE_SIGNING_IDENTITY:-${CSC_NAME:--}}"
        DAEMON_ENTITLEMENTS="build/entitlements.audio-daemon.plist"
        if [ "$SIGN_ID" != "-" ]; then
            find app_build/bin -type f \( -name "*.dylib" -o -name "*.so" -o -name "Python" \) -exec codesign --force --timestamp --options runtime --sign "$SIGN_ID" {} \;
            [ -f "app_build/bin/translate/Release/madlad-translator" ] && codesign --force --timestamp --options runtime --sign "$SIGN_ID" app_build/bin/translate/Release/madlad-translator || true
            [ -f "app_build/bin/tts/Release/piper" ] && codesign --force --timestamp --options runtime --sign "$SIGN_ID" app_build/bin/tts/Release/piper || true
            [ -f "app_build/bin/whisper/Release/whisper-server" ] && codesign --force --timestamp --options runtime --sign "$SIGN_ID" app_build/bin/whisper/Release/whisper-server || true
            [ -f "app_build/bin/audio/talkme-audio-daemon" ] && codesign --force --timestamp --options runtime --entitlements "$DAEMON_ENTITLEMENTS" --sign "$SIGN_ID" app_build/bin/audio/talkme-audio-daemon || true
        else
            find app_build/bin -type f \( -name "*.dylib" -o -name "*.so" -o -name "Python" \) -exec codesign --force --sign - {} \; 2>/dev/null || true
            [ -f "app_build/bin/translate/Release/madlad-translator" ] && codesign --force --sign - app_build/bin/translate/Release/madlad-translator || true
            [ -f "app_build/bin/tts/Release/piper" ] && codesign --force --sign - app_build/bin/tts/Release/piper || true
            [ -f "app_build/bin/whisper/Release/whisper-server" ] && codesign --force --sign - app_build/bin/whisper/Release/whisper-server || true
            [ -f "app_build/bin/audio/talkme-audio-daemon" ] && codesign --force --sign - app_build/bin/audio/talkme-audio-daemon || true
        fi
    fi
fi
if [ -d "../storage/models/tts" ]; then
    rsync -a "${EXCLUDE_ARGS[@]}" ../storage/models/tts app_build/storage/models/
fi

echo ""
echo "========================================================"
echo " [3.5/6] Purgando artefactos intermedios y temporales..."
echo "========================================================"
find app_build/bin -name "*.pdb" -delete 2>/dev/null || true
find app_build/bin -name "*.lib" -delete 2>/dev/null || true
find app_build/bin -name "*.exp" -delete 2>/dev/null || true
find app_build/bin -name "*.obj" -delete 2>/dev/null || true
find app_build -name ".DS_Store" -delete 2>/dev/null || true
find app_build -name "._*" -delete 2>/dev/null || true

echo ""
echo "========================================================"
echo " [4/6] Aplicando overrides de escritorio y fusionando dependencias..."
echo "========================================================"
if [ -d "overrides" ]; then
    rsync -a "${EXCLUDE_ARGS[@]}" overrides/ app_build/
fi
cp -f main.js app_build/
cp -f preload.js app_build/

echo "  -> Purgando scripts dev, claves privadas y archivos prohibidos de app_build..."
node -e "const fs=require('fs'),path=require('path');const audit=require('./scripts/after-pack-security-audit.js');const base=path.resolve('app_build');const found=audit.scanAppDirectory(base);for(const v of found){try{fs.unlinkSync(path.join(base,v.file));console.log('  [PURGE]',v.file);}catch(_){}}for(const d of ['config/data/ca','config/data/ssl','config/backups']){const p=path.join(base,d);if(fs.existsSync(p))fs.rmSync(p,{recursive:true,force:true});}"

node -e "
const fs = require('fs');
const p1 = JSON.parse(fs.readFileSync('./app_build/package.json', 'utf8'));
const p2 = JSON.parse(fs.readFileSync('./app_build/pre-launch/package.json', 'utf8'));
p1.dependencies = { ...p1.dependencies, ...p2.dependencies };
p1.main = 'main.js';
p1.author = 'Jorge González Domínguez / Jorge.Lighting <info@talk-me.app>';
p1.homepage = 'https://www.talk-me.app';
fs.writeFileSync('./app_build/package.json', JSON.stringify(p1, null, 2), 'utf8');
"

echo ""
echo "========================================================"
echo " [5/6] Instalando dependencias limpias de producción en staging..."
echo "========================================================"
cd app_build
npm install --omit=dev
if [ ! -d "node_modules/vosk" ]; then
    echo "  ⚠️ vosk no quedó instalado tras optionalDependencies; instalando y parcheando ffi-napi para Node 22..."
    npm install vosk@0.3.39 --no-save --ignore-scripts
    node -e "
      const fs = require('fs');
      const g = 'node_modules/get-uv-event-loop-napi-h/include/get-uv-event-loop-napi.h';
      if (fs.existsSync(g)) {
        fs.writeFileSync(g, fs.readFileSync(g, 'utf8').replace('= &napi_get_uv_event_loop;', '= (get_uv_event_loop_fn)&napi_get_uv_event_loop;'));
      }
      for (const p of [
        'node_modules/ffi-napi/node_modules/node-addon-api/napi-inl.h',
        'node_modules/node-addon-api/napi-inl.h'
      ]) {
        if (fs.existsSync(p)) {
          fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/napi_add_finalizer\\(env,\\s*obj,\\s*data,\\s*finalizer,/g, 'napi_add_finalizer(env, obj, data, (node_api_basic_finalize)finalizer,'));
        }
      }
    "
    npm rebuild ffi-napi ref-napi --foreground-scripts
fi
if [ ! -f "node_modules/vosk/package.json" ]; then
    echo "❌ ERROR: vosk@0.3.39 no se instaló en app_build/node_modules/vosk"
    exit 1
fi
cd ..
echo "  [OK] Dependencias limpias de producción listas en staging."

echo ""
echo "========================================================"
echo " [5.5/6] Empaquetando binario standalone Node.js (Zero-Dependency ABI)..."
echo "========================================================"
mkdir -p app_build/bin
node -e "const fs=require('fs'),path=require('path');const dest=path.join('app_build','bin','node');fs.copyFileSync(process.execPath,dest);fs.chmodSync(dest,0o755);console.log('  [OK] Binario standalone Node empaquetado:',process.execPath,'->',dest);"

echo ""
echo "========================================================"
echo " [6/6] Estructura app_build lista. Auditando integridad..."
echo "========================================================"
node check-build-integrity.js

echo ""
echo "✅ [OK] Compilación lista para ejecutar electron-builder."

