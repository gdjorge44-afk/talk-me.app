/**
 * 🛡️ Hook afterPack de electron-builder + Auditoría de Seguridad de Empaquetado
 * Falla el build en Windows, macOS y Linux si detecta cualquier script de desarrollo,
 * archivo .env, clave privada, token local o dato sensible en el paquete de producción.
 */

const fs = require('fs');
const path = require('path');

const FORBIDDEN_EXTENSIONS = new Set([
    '.bat', '.cmd', '.ps1', '.sh', '.command',
    '.env', '.key', '.pem', '.crt', '.cert',
    '.tok', '.bak', '.map', '.sqlite', '.db', '.sql', '.php'
]);

const FORBIDDEN_EXACT_NAMES = new Set([
    '.ds_store',
    'wifi-config.json',
    'invoice-config.json',
    'cert_ips.json',
    'models-path.json',
    'telemetry-queue.json',
    'cache_licenses_master.json',
    'api-connector.js',
    'stripe-validator.js',
    'local_license.tok',
    'session.tok'
]);

const FORBIDDEN_PATH_FRAGMENTS = [
    'config/data/ca/',
    'config/data/ssl/',
    'config/backups/'
];

function isForbiddenFile(relPathPosix, baseName) {
    const lowerBase = baseName.toLowerCase();
    const lowerRel = relPathPosix.toLowerCase();
    const ext = path.extname(lowerBase);

    // .env* y archivos de licencia/sesión prohibidos en TODAS partes (incluso dentro de node_modules)
    if (lowerBase === '.env' || lowerBase.startsWith('.env.')) return 'archivo .env prohibido';
    if (lowerBase === 'local_license.tok' || lowerBase === 'session.tok') return 'token de licencia/sesión prohibido';

    // No aplicar filtros de extensión general sobre node_modules/ ni bin/ (evita falsos positivos en paquetes npm/PyInstaller)
    if (lowerRel.startsWith('node_modules/') || lowerRel.includes('/node_modules/')) return null;
    if (lowerRel.startsWith('bin/') || lowerRel.includes('/bin/')) {
        if (['.bat', '.cmd', '.ps1', '.sh', '.command', '.key', '.pem'].includes(ext)) {
            return `script o clave prohibida en bin/ (${ext})`;
        }
        return null;
    }

    if (lowerBase.startsWith('._')) return 'metadato AppleDouble (._*) prohibido';
    if (FORBIDDEN_EXACT_NAMES.has(lowerBase)) return `archivo sensible/dev prohibido (${baseName})`;
    if (lowerBase.startsWith('alerts_') && lowerBase.endsWith('.json')) return `archivo de alertas de desarrollo prohibido (${baseName})`;
    if (FORBIDDEN_EXTENSIONS.has(ext)) return `extensión prohibida en producción (${ext})`;

    for (const frag of FORBIDDEN_PATH_FRAGMENTS) {
        if (lowerRel.includes(frag)) return `carpeta interna/sensible prohibida (${frag})`;
    }

    return null;
}

function scanAppDirectory(appDir) {
    const violations = [];
    if (!fs.existsSync(appDir)) {
        throw new Error(`[SECURITY-AUDIT] Directorio de aplicación no encontrado: ${appDir}`);
    }

    function walk(currentDir) {
        const entries = fs.readdirSync(currentDir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(currentDir, entry.name);
            const relPosix = path.relative(appDir, fullPath).replace(/\\/g, '/');

            if (entry.isDirectory()) {
                // Evitar recorrer storage/models para velocidad, pero revisar todo lo demás
                if (relPosix === 'storage/models') continue;
                walk(fullPath);
            } else if (entry.isFile()) {
                const reason = isForbiddenFile(relPosix, entry.name);
                if (reason) {
                    violations.push({ file: relPosix, reason });
                }
            }
        }
    }

    walk(appDir);
    return violations;
}

function resolvePackedAppDir(context) {
    const { appOutDir, electronPlatformName, packager } = context;
    if (electronPlatformName === 'darwin') {
        const productName = (packager && packager.appInfo && packager.appInfo.productFilename) || 'Talk-me';
        const candidate = path.join(appOutDir, `${productName}.app`, 'Contents', 'Resources', 'app');
        if (fs.existsSync(candidate)) return candidate;
        const appBundle = fs.readdirSync(appOutDir).find((f) => f.endsWith('.app'));
        if (appBundle) {
            return path.join(appOutDir, appBundle, 'Contents', 'Resources', 'app');
        }
    }
    return path.join(appOutDir, 'resources', 'app');
}

async function afterPack(context) {
    const appDir = resolvePackedAppDir(context);
    console.log(`🛡️ [AFTER-PACK SECURITY AUDIT] Escaneando paquete final: ${appDir}`);

    const violations = scanAppDirectory(appDir);
    if (violations.length > 0) {
        console.error('🚨 [AFTER-PACK SECURITY AUDIT] FALLO CRÍTICO — Archivos prohibidos detectados en el paquete de producción:');
        for (const v of violations) {
            console.error(`   - ${v.file} (${v.reason})`);
        }
        throw new Error(`Build abortado por auditoría de seguridad: ${violations.length} archivo(s) prohibido(s) detectado(s).`);
    }

    // Verificar que los recursos legítimos clave siguen intactos
    const mustKeep = [
        'config/euskera_lexicon.json',
        'config/data/dictionaries',
        'config/data/global-settings.json',
        'config/data/categories.json',
        'config/data/triggers.json'
    ];
    for (const rel of mustKeep) {
        const full = path.join(appDir, rel);
        if (!fs.existsSync(full)) {
            throw new Error(`[AFTER-PACK SECURITY AUDIT] Recurso obligatorio ausente tras exclusiones: ${rel}`);
        }
    }

    console.log('✅ [AFTER-PACK SECURITY AUDIT] 0 archivos prohibidos y todos los recursos críticos intactos.');
}

afterPack.scanAppDirectory = scanAppDirectory;
module.exports = afterPack;
