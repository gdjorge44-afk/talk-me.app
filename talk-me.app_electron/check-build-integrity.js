/**
 * 🛡️ Verificador de Integridad Pre-Build para Talk.me Desktop
 * talk-me.app_electron/check-build-integrity.js
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

console.log('🔍 [INTEGRITY-CHECK] Iniciando auditoría pre-empaquetado...');

let hasErrors = false;

const piperBin = fs.existsSync(path.join(__dirname, 'app_build', 'bin', 'tts', 'Release', 'piper.exe'))
    ? path.join(__dirname, 'app_build', 'bin', 'tts', 'Release', 'piper.exe')
    : path.join(__dirname, 'app_build', 'bin', 'tts', 'piper.exe');

// 1. Verificar existencia de binarios nativos indispensables según la plataforma
const isWin = process.platform === 'win32';
const requiredFiles = [
    path.join(__dirname, 'app_build', 'main.js'),
    path.join(__dirname, 'app_build', 'preload.js'),
    path.join(__dirname, 'app_build', 'server.js'),
    path.join(__dirname, 'app_build', 'wifi-detector.js'),
    path.join(__dirname, 'app_build', 'cert-manager.js'),
    path.join(__dirname, 'app_build', 'node_modules', 'vosk', 'package.json')
];

if (isWin) {
    requiredFiles.push(path.join(__dirname, 'app_build', 'bin', 'translate', 'Release', 'madlad-translator.exe'));
    requiredFiles.push(piperBin);
} else {
    // En macOS o Linux: obligatorios en CI (REQUIRE_NATIVE_BINS=1), aviso en dev local
    const requireNative = process.env.REQUIRE_NATIVE_BINS === '1';
    const posixBins = [
        path.join(__dirname, 'app_build', 'bin', 'translate', 'Release', 'madlad-translator'),
        path.join(__dirname, 'app_build', 'bin', 'tts', 'Release', 'piper'),
        path.join(__dirname, 'app_build', 'bin', 'whisper', 'Release', 'whisper-server')
    ];
    for (const binPath of posixBins) {
        if (!fs.existsSync(binPath)) {
            if (requireNative) {
                console.error(`❌ [ERROR] Binario nativo obligatorio ausente en CI: ${binPath}`);
                hasErrors = true;
            } else {
                console.warn(`ℹ️ [AVISO] Binario ${path.basename(binPath)} no presente para esta plataforma.`);
            }
        } else {
            console.log(`✔️ [OK] Archivo verificado: ${path.basename(binPath)}`);
        }
    }
}

// Verificar runtime PyInstaller completo (_internal/base_library.zip + smoke test --help) en staging (Windows, macOS y Linux)
const madladBin = path.join(__dirname, 'app_build', 'bin', 'translate', 'Release', isWin ? 'madlad-translator.exe' : 'madlad-translator');
const baseLibZip = path.join(__dirname, 'app_build', 'bin', 'translate', 'Release', '_internal', 'base_library.zip');
if (fs.existsSync(madladBin)) {
    let baseLibOk = false;
    try {
        baseLibOk = fs.existsSync(baseLibZip) && fs.statSync(baseLibZip).size > 0;
    } catch (_) {
        baseLibOk = false;
    }
    if (!baseLibOk) {
        console.error(`❌ [ERROR] Falta _internal/base_library.zip de PyInstaller en staging: ${baseLibZip}`);
        hasErrors = true;
    } else {
        try {
            execFileSync(madladBin, ['--help'], { timeout: 15000, stdio: 'pipe' });
            console.log('✔️ [OK] Runtime PyInstaller (base_library.zip + smoke test --help) verificado en staging.');
        } catch (smokeErr) {
            const detail = (smokeErr && smokeErr.stderr) ? smokeErr.stderr.toString().trim() : (smokeErr && smokeErr.message ? smokeErr.message : String(smokeErr));
            console.error(`❌ [ERROR] Smoke test de madlad-translator (--help) falló en staging: ${detail}`);
            hasErrors = true;
        }
    }
}

for (const file of requiredFiles) {
    if (!fs.existsSync(file)) {
        console.error(`❌ [ERROR] Archivo crítico ausente en staging: ${file}`);
        hasErrors = true;
    } else {
        console.log(`✔️ [OK] Archivo verificado: ${path.basename(file)}`);
    }
}

// 2. Verificar que el switch maestro de Hermes esté activo en overrides
const hermesFile = path.join(__dirname, 'app_build', 'public', 'js', 'utils', 'hermes-tts.js');
if (fs.existsSync(hermesFile)) {
    const content = fs.readFileSync(hermesFile, 'utf8');
    if (!content.includes('masterEnabled')) {
        console.error('❌ [ERROR] El switch maestro absoluto (masterEnabled) no está presente en hermes-tts.js de app_build.');
        hasErrors = true;
    } else {
        console.log('✔️ [OK] HermesTTS master switch verificado en staging.');
    }
}

// 3. Verificar que la soberanía de Master esté protegida en server.js
const serverFile = path.join(__dirname, 'app_build', 'server.js');
if (fs.existsSync(serverFile)) {
    const content = fs.readFileSync(serverFile, 'utf8');
    if (!content.includes('isElectronHost') || !content.includes('ELECTRON-SOVEREIGNTY')) {
        console.error('❌ [ERROR] La soberanía del Master de Electron no está presente en server.js de app_build.');
        hasErrors = true;
    } else {
        console.log('✔️ [OK] Soberanía incondicional de Master verificada en server.js.');
    }
}

// 4. Verificar presencia de modelos de Vosk
const voskEs = path.join(__dirname, 'app_build', 'vosk-model-small-es-0.42');
if (!fs.existsSync(voskEs)) {
    console.warn('⚠️ [AVISO] Modelo Vosk Español no encontrado en app_build.');
} else {
    console.log('✔️ [OK] Modelo Vosk Español verificado.');
}

// 5. Verificar empaquetado ligero (Descarga On-Demand de Traducción ~400 MB)
const translateModelBin = path.join(__dirname, 'app_build', 'storage', 'models', 'translate', 'madlad400-3b-int8', 'model.bin');
if (fs.existsSync(translateModelBin)) {
    console.warn('⚠️ [ALERTA DE TAMAÑO] El modelo de traducción MADLAD (2.8 GB) está presente en staging. El instalador superará 1.5 GB.');
} else {
    console.log('✔️ [OK] Modelo de traducción excluido correctamente (Instalador ligero ~400 MB confirmado).');
}

// 6. Verificar paridad SHA-256 obligatoria de madlad-daemon.js (Regla 9, multiplataforma Windows/macOS/Linux)
const sha256File = (filePath) => crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
const rootMadladDaemon = path.join(__dirname, '..', 'modules', 'ai', 'madlad-daemon.js');
const overrideMadladDaemon = path.join(__dirname, 'overrides', 'modules', 'ai', 'madlad-daemon.js');
const stagingMadladDaemon = path.join(__dirname, 'app_build', 'modules', 'ai', 'madlad-daemon.js');

if (!fs.existsSync(rootMadladDaemon) || !fs.existsSync(overrideMadladDaemon) || !fs.existsSync(stagingMadladDaemon)) {
    console.error('❌ [ERROR] Falta alguna copia de madlad-daemon.js (root / overrides / app_build).');
    hasErrors = true;
} else {
    const hRoot = sha256File(rootMadladDaemon);
    const hOver = sha256File(overrideMadladDaemon);
    const hStag = sha256File(stagingMadladDaemon);
    if (hRoot !== hOver || hRoot !== hStag) {
        console.error('❌ [ERROR] Desincronización SHA-256 en madlad-daemon.js (Regla 9):');
        console.error(`   - root     : ${hRoot}`);
        console.error(`   - overrides: ${hOver}`);
        console.error(`   - app_build: ${hStag}`);
        hasErrors = true;
    } else {
        console.log(`✔️ [OK] Paridad SHA-256 de madlad-daemon.js verificada (${hRoot.slice(0, 12)}...).`);
    }
}

// 7. Auditoría de Seguridad Pre-Empaquetado (prohibir scripts dev, .env, claves privadas y datos personales en app_build)
try {
    const securityAudit = require('./scripts/after-pack-security-audit.js');
    const appBuildDir = path.join(__dirname, 'app_build');
    const secViolations = securityAudit.scanAppDirectory(appBuildDir);
    if (secViolations.length > 0) {
        console.error(`❌ [ERROR SEGURIDAD] Se detectaron ${secViolations.length} archivo(s) prohibido(s) en app_build:`);
        for (const v of secViolations) {
            console.error(`   - ${v.file} (${v.reason})`);
        }
        hasErrors = true;
    } else {
        console.log('✔️ [OK] Auditoría de seguridad pre-empaquetado superada (0 archivos prohibidos en app_build).');
    }

    const requiredAssets = [
        'config/euskera_lexicon.json',
        'config/data/dictionaries',
        'config/data/global-settings.json',
        'config/data/categories.json',
        'config/data/triggers.json'
    ];
    for (const rel of requiredAssets) {
        if (!fs.existsSync(path.join(appBuildDir, rel))) {
            console.error(`❌ [ERROR] Recurso obligatorio ausente en app_build: ${rel}`);
            hasErrors = true;
        }
    }
} catch (secErr) {
    console.error('❌ [ERROR SEGURIDAD] Fallo ejecutando auditoría de seguridad:', secErr.message);
    hasErrors = true;
}

if (hasErrors) {
    console.error('🚨 [FALLO] Auditoría de integridad fallida. Abortando compilación para prevenir artefacto corrupto.');
    process.exit(1);
} else {
    console.log('🎉 [ÉXITO] Todos los puntos de control de integridad pasaron satisfactoriamente.');
    process.exit(0);
}
