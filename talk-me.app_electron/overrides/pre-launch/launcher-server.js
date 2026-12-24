const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const axios = require('axios');

const { generateHardwareFingerprint } = require('./mac-fingerprint');
const { generateOfflineToken, validateOfflineToken, encrypt, decrypt } = require('./license-manager');
const { logTelemetry, syncTelemetryQueue } = require('./telemetry-manager');
const https = require('https');
const http = require('http');
const { URL } = require('url');


const app = express();

let runtimeLicenseLockedReason = null;

// Middleware para verificar la validez del Sello Offline en endpoints sensibles
function requireActiveLicense(req, res, next) {
    if (runtimeLicenseLockedReason) {
        console.error("❌ Acceso bloqueado por denegación online:", runtimeLicenseLockedReason);
        return res.status(403).json({ success: false, error: runtimeLicenseLockedReason });
    }
    const hwId = generateHardwareFingerprint();
    const offlineCheck = validateOfflineToken(hwId);
    if (offlineCheck.success) {
        next();
    } else {
        console.error("❌ Acceso bloqueado: Sello Offline no válido o inexistente.");
        res.status(403).json({ success: false, error: "El sistema no está activado. Por favor, valida tu licencia." });
    }
}

const BASE_MODELS_URL = 'https://www.talk-me.app/models/v1';

const MODELS_CONFIG = {
    'es': { type: 'zip', folder: 'vosk-model-small-es-0.42', url: `${BASE_MODELS_URL}/vosk-model-small-es-0.42.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-es-0.42.zip', size: '40 MB' },
    'en': { type: 'zip', folder: 'vosk-model-small-en-us-0.15', url: `${BASE_MODELS_URL}/vosk-model-small-en-us-0.15.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-en-us-0.15.zip', size: '40 MB' },
    'eu': { type: 'bin', file: 'ggml-base-eu.bin', url: `${BASE_MODELS_URL}/ggml-base-eu.bin`, fallbackUrl: 'https://talk-me.app/models/v1/ggml-base-eu.bin', size: '140 MB' },
    'de': { type: 'zip', folder: 'vosk-model-small-de-0.15', url: `${BASE_MODELS_URL}/vosk-model-small-de-0.15.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-de-0.15.zip', size: '40 MB' },
    'fr': { type: 'zip', folder: 'vosk-model-small-fr-0.22', url: `${BASE_MODELS_URL}/vosk-model-small-fr-0.22.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-fr-0.22.zip', size: '40 MB' },
    'it': { type: 'zip', folder: 'vosk-model-small-it-0.22', url: `${BASE_MODELS_URL}/vosk-model-small-it-0.22.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-it-0.22.zip', size: '40 MB' },
    'ja': { type: 'zip', folder: 'vosk-model-small-ja-0.22', url: `${BASE_MODELS_URL}/vosk-model-small-ja-0.22.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-ja-0.22.zip', size: '40 MB' },
    'pt': { type: 'zip', folder: 'vosk-model-small-pt-0.3', url: `${BASE_MODELS_URL}/vosk-model-small-pt-0.3.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-pt-0.3.zip', size: '40 MB' },
    'ru': { type: 'zip', folder: 'vosk-model-small-ru-0.22', url: `${BASE_MODELS_URL}/vosk-model-small-ru-0.22.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-ru-0.22.zip', size: '40 MB' },
    'zh': { type: 'zip', folder: 'vosk-model-small-cn-0.22', url: `${BASE_MODELS_URL}/vosk-model-small-cn-0.22.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-cn-0.22.zip', size: '40 MB' },
    'tr': { type: 'zip', folder: 'vosk-model-small-tr-0.3', url: `${BASE_MODELS_URL}/vosk-model-small-tr-0.3.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-tr-0.3.zip', size: '40 MB' },
    'ca': { type: 'zip', folder: 'vosk-model-small-ca-0.4', url: `${BASE_MODELS_URL}/vosk-model-small-ca-0.4.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-ca-0.4.zip', size: '40 MB' },
    'ar': { type: 'zip', folder: 'vosk-model-small-ar-0.3', url: `${BASE_MODELS_URL}/vosk-model-small-ar-0.3.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-ar-0.3.zip', size: '40 MB' },
    'fa': { type: 'zip', folder: 'vosk-model-small-fa-0.4', url: `${BASE_MODELS_URL}/vosk-model-small-fa-0.4.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-fa-0.4.zip', size: '40 MB' },
    'uk': { type: 'zip', folder: 'vosk-model-small-uk-v3-nano', url: `${BASE_MODELS_URL}/vosk-model-small-uk-v3-nano.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-uk-v3-nano.zip', size: '40 MB' },
    'sv': { type: 'zip', folder: 'vosk-model-small-sv-rhasspy-0.15', url: `${BASE_MODELS_URL}/vosk-model-small-sv-rhasspy-0.15.zip`, fallbackUrl: 'http://talk-me.app/models/v1/models/vosk-model-small-sv-rhasspy-0.15.zip', size: '40 MB' },
    'vi': { type: 'zip', folder: 'vosk-model-small-vn-0.4', url: `${BASE_MODELS_URL}/vosk-model-small-vn-0.4.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-vn-0.4.zip', size: '40 MB' },
    'ko': { type: 'zip', folder: 'vosk-model-small-ko-0.22', url: `${BASE_MODELS_URL}/vosk-model-small-ko-0.22.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-ko-0.22.zip', size: '40 MB' },
    'nl': { type: 'zip', folder: 'vosk-model-small-nl-0.22', url: `${BASE_MODELS_URL}/vosk-model-small-nl-0.22.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-nl-0.22.zip', size: '40 MB' },
    'uz': { type: 'zip', folder: 'vosk-model-small-uz-0.22', url: `${BASE_MODELS_URL}/vosk-model-small-uz-0.22.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-uz-0.22.zip', size: '40 MB' },
    'kk': { type: 'zip', folder: 'vosk-model-small-kz-0.42', url: `${BASE_MODELS_URL}/vosk-model-small-kz-0.42.zip`, fallbackUrl: 'http://talk-me.app/models/v1/models/vosk-model-small-kz-0.42.zip', size: '40 MB' },
    'pl': { type: 'zip', folder: 'vosk-model-small-pl-0.22', url: `${BASE_MODELS_URL}/vosk-model-small-pl-0.22.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-pl-0.22.zip', size: '40 MB' },
    'gl': { type: 'bin', file: 'ggml-base-gl.bin', url: `${BASE_MODELS_URL}/ggml-base-gl.bin`, fallbackUrl: 'https://talk-me.app/models/v1/ggml-base-gl.bin', size: '140 MB' },
    'eo': { type: 'zip', folder: 'vosk-model-small-eo-0.42', url: `${BASE_MODELS_URL}/vosk-model-small-eo-0.42.zip`, fallbackUrl: 'http://talk-me.app/models/v1/vosk-model-small-eo-0.42.zip', size: '40 MB' }
    ,
    'translate': { type: 'zip', folder: 'translate/madlad400-3b-int8', url: `${BASE_MODELS_URL}/madlad400-3b-int8.zip`, fallbackUrl: 'http://talk-me.app/models/v1/madlad400-3b-int8.zip', size: '2.75 GB' }
};

const PORT = Number(process.env.PORT) || 3000;
const ALLOWED_LOCAL_ORIGINS = new Set([
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`
]);

app.use(cors({
    origin: (origin, cb) => {
        if (!origin || ALLOWED_LOCAL_ORIGINS.has(origin)) return cb(null, true);
        return cb(new Error('Origen no permitido por política local de Pre-Launch'));
    }
}));
app.use(express.json());

// Servir la nueva página launch.html como ruta principal
app.get('/', (req, res) => {
    if (req.query.success === 'true') {
        const sessionId = req.query.session_id || '';
        console.log(`💸 Stripe payment success query intercepted in Launcher. Redirecting to production secure portal: https://www.talk-me.app/pre-launch/success.html`);
        return res.redirect(`https://www.talk-me.app/pre-launch/success.html?success=true&session_id=${sessionId}`);
    }
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.sendFile(path.join(__dirname, 'public', 'launch.html'));
});

app.use(express.static(path.join(__dirname, 'public'), {
    etag: false,
    lastModified: false,
    setHeaders: (res) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    }
}));

// Configuración de la API (autenticación por token individual de usuario sin clave maestra fija en el cliente)
const API_URL = 'https://www.talk-me.app/talkme_api.php';
const LEGACY_ENV_API_KEY = (process.env.TALKME_API_KEY || '').trim();
const SESSION_TOKEN_PATH = resolvePrelaunchWritablePath('session.tok');
let activeUserSessionToken = '';

function loadPersistedSessionToken() {
    if (activeUserSessionToken) return activeUserSessionToken;
    try {
        if (fs.existsSync(SESSION_TOKEN_PATH)) {
            const raw = fs.readFileSync(SESSION_TOKEN_PATH, 'utf8').trim();
            if (raw) {
                const decrypted = raw.includes(':') ? decrypt(raw) : null;
                if (decrypted && decrypted.trim()) {
                    activeUserSessionToken = decrypted.trim();
                    return activeUserSessionToken;
                }
            }
        }
    } catch (_) { }
    return '';
}

function persistSessionToken(token) {
    if (!token || typeof token !== 'string') return;
    const clean = token.trim();
    if (!clean) return;
    activeUserSessionToken = clean;
    try {
        fs.writeFileSync(SESSION_TOKEN_PATH, encrypt(clean), { encoding: 'utf8', mode: 0o600 });
    } catch (_) { }
}

function clearPersistedSessionToken() {
    activeUserSessionToken = '';
    try {
        if (fs.existsSync(SESSION_TOKEN_PATH)) fs.unlinkSync(SESSION_TOKEN_PATH);
    } catch (_) { }
}

function getAxiosConfig(extra = {}) {
    const headers = { 'Content-Type': 'application/json' };
    const userToken = loadPersistedSessionToken();
    if (userToken) {
        headers['Authorization'] = `Bearer ${userToken}`;
    }
    if (LEGACY_ENV_API_KEY) {
        headers['X-API-KEY'] = LEGACY_ENV_API_KEY;
    }
    return {
        timeout: 8000,
        ...extra,
        headers: { ...headers, ...(extra.headers || {}) }
    };
}

function getTelemetryAuthCredentials() {
    const userToken = loadPersistedSessionToken();
    if (userToken) return { bearerToken: userToken, apiKey: LEGACY_ENV_API_KEY || '' };
    return { bearerToken: '', apiKey: LEGACY_ENV_API_KEY || '' };
}

// --- CONFIGURACIÓN DE VERSIÓN DEL CLIENTE ---
const CLIENT_VERSION = 1;
const CLIENT_VERSION_NAME = 'v0.60.1';


// --- CACHÉ DE PRECIOS Y VERSIONES (STALE-WHILE-REVALIDATE) ---

function resolvePrelaunchWritablePath(filename) {
    if (process.env.USER_DATA_PATH) {
        const targetDir = path.join(process.env.USER_DATA_PATH, 'pre-launch');
        try {
            if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
            return path.join(targetDir, filename);
        } catch (_) { }
    }
    return path.join(__dirname, filename);
}

const PRICING_CACHE_PATH = resolvePrelaunchWritablePath('cache_licenses_master.json');
const REMOTE_MODELS_MANIFEST_URL = 'https://www.talk-me.app/models_manifest.json';

let currentManifestMeta = {
    source: 'embedded_fallback',
    base_models_url: BASE_MODELS_URL,
    updated_at: null
};

/**
 * Aplica en caliente el manifiesto remoto del FTP sobre MODELS_CONFIG.
 */
function applyModelsManifest(manifest, sourceLabel = 'ftp_manifest') {
    if (!manifest || typeof manifest !== 'object' || !manifest.models || typeof manifest.models !== 'object') {
        return false;
    }
    const baseUrl = (typeof manifest.base_models_url === 'string' && manifest.base_models_url.trim())
        ? manifest.base_models_url.trim().replace(/\/+$/, '')
        : BASE_MODELS_URL;
    const fallbackBaseUrl = (typeof manifest.fallback_base_url === 'string' && manifest.fallback_base_url.trim())
        ? manifest.fallback_base_url.trim().replace(/\/+$/, '')
        : null;

    Object.entries(manifest.models).forEach(([key, entry]) => {
        if (!entry || typeof entry !== 'object') return;
        const filePart = entry.file || (entry.type === 'zip' && entry.folder ? `${path.basename(entry.folder)}.zip` : null);
        const resolvedUrl = entry.url || (filePart ? `${baseUrl}/${filePart}` : null);
        const resolvedFallback = entry.fallbackUrl || (fallbackBaseUrl && filePart ? `${fallbackBaseUrl}/${filePart}` : null);

        if (MODELS_CONFIG[key]) {
            if (resolvedUrl) MODELS_CONFIG[key].url = resolvedUrl;
            if (resolvedFallback) MODELS_CONFIG[key].fallbackUrl = resolvedFallback;
            if (entry.folder) MODELS_CONFIG[key].folder = entry.folder;
            if (entry.file) MODELS_CONFIG[key].file = entry.file;
            if (entry.type) MODELS_CONFIG[key].type = entry.type;
            if (entry.size) MODELS_CONFIG[key].size = entry.size;
        } else if (resolvedUrl) {
            MODELS_CONFIG[key] = {
                type: entry.type || 'zip',
                folder: entry.folder,
                file: entry.file,
                url: resolvedUrl,
                fallbackUrl: resolvedFallback,
                size: entry.size || '40 MB'
            };
        }
    });

    currentManifestMeta = {
        source: sourceLabel,
        base_models_url: baseUrl,
        updated_at: manifest.updated_at || new Date().toISOString()
    };
    return true;
}

/**
 * [v60.REMOTE-MANIFEST] Lee en directo models_manifest.json desde el FTP cuando hay internet.
 * Si está offline o el JSON remoto falla (Ley de Murphy), conserva el fallback embebido en MODELS_CONFIG.
 */
async function syncRemoteModelsManifest() {
    try {
        const res = await axios.get(`${REMOTE_MODELS_MANIFEST_URL}?_t=${Date.now()}`, {
            timeout: 3500,
            headers: { 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache' }
        });
        if (res.data && res.data.models && applyModelsManifest(res.data, 'ftp_manifest')) {
            console.log(`🌐 [MODELS-MANIFEST] Sincronizado desde FTP: ${currentManifestMeta.base_models_url}`);
            return { success: true, ...currentManifestMeta };
        }
    } catch (_) { }

    return { success: true, ...currentManifestMeta };
}

app.get('/api/models-manifest', async (req, res) => {
    await syncRemoteModelsManifest();
    res.json({ success: true, manifest: currentManifestMeta, models: MODELS_CONFIG });
});

const DEFAULT_PRICING_PAYLOAD = {
    success: true,
    source: 'embedded_fallback',
    kernel_version: '1.0.0',
    currency: 'EUR',
    plans: {
        freelance: {
            name: 'Talk.me Freelance',
            device_limit: 1,
            one_time_net: 139.89,
            rto_monthly_net: 9.99,
            rto_payments: 14,
            rto_total_net: 139.86
        },
        enterprise: {
            name: 'Talk.me Enterprise',
            device_limit: 5,
            one_time_net: 698.60,
            rto_monthly_net: 49.90,
            rto_payments: 14,
            rto_total_net: 698.60
        }
    },
    latest_release: {
        version: 'v0.60.1',
        major_channel: 1,
        release_date: '2026-09-01',
        download_url: 'https://www.talk-me.app/download/v0.60.1/TalkMe_Setup.exe'
    },
    upgrade_promo: {
        promo_code: 'FIDELIDAD50',
        discount_percent: 50,
        description: '50% de descuento en el paso a la nueva generación para usuarios con licencia previa'
    }
};

app.get('/api/pricing-channel', async (req, res) => {
    try {
        const response = await axios.get(`${API_URL}?action=get_pricing`, getAxiosConfig({ timeout: 3500 }));

        if (response.data && response.data.success) {
            try {
                fs.writeFileSync(PRICING_CACHE_PATH, JSON.stringify(response.data, null, 2), 'utf8');
            } catch (e) {
                console.warn("⚠️ No se pudo guardar cache_licenses_master.json:", e.message);
            }
            return res.json({ ...response.data, source: 'network' });
        }
    } catch (err) {
        console.warn("⚠️ [PRICING] No se pudo consultar API remota:", err.message);
    }

    // Fallback 1: Caché en disco
    if (fs.existsSync(PRICING_CACHE_PATH)) {
        try {
            const cached = JSON.parse(fs.readFileSync(PRICING_CACHE_PATH, 'utf8'));
            return res.json({ ...cached, source: 'disk_cache' });
        } catch (e) {
            console.warn("⚠️ Error leyendo cache_licenses_master.json:", e.message);
        }
    }

    // Fallback 2: Payload incrustado seguro
    return res.json({ ...DEFAULT_PRICING_PAYLOAD, source: 'default_fallback' });
});

// Endpoint proxy defensivo para obtener los términos de registro (Patrón Murphy Offline-First)
app.get('/api/terms-registro', async (req, res) => {
    // 1. Intento primario remoto con timeout estricto y anti-caché
    try {
        console.log("📄 [PROXY] Intentando cargar términos de registro desde talk-me.app...");
        const response = await axios.get(`https://www.talk-me.app/locales/terms/terms-registro.html?_t=${Date.now()}`, {
            timeout: 3500,
            headers: {
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                'Pragma': 'no-cache'
            }
        });
        if (response.data && typeof response.data === 'string' && response.data.trim().length > 100) {
            res.setHeader('X-Terms-Source', 'remote-ftp');
            return res.send(response.data);
        }
    } catch (error) {
        console.warn("⚠️ [PROXY] No se pudo obtener términos remotos (" + error.message + "). Activando fallback local defensivo...");
    }

    // 2. Red de Seguridad (Fallback Local Incondicional): Leer archivo empaquetado de serie
    try {
        const localTermsPath = path.join(__dirname, 'public', 'terms-registro.html');
        if (fs.existsSync(localTermsPath)) {
            const localHtml = await fs.promises.readFile(localTermsPath, 'utf8');
            res.setHeader('X-Terms-Source', 'local-disk-fallback');
            return res.send(localHtml);
        }
    } catch (fsErr) {
        console.error("❌ Error leyendo fallback local terms-registro.html:", fsErr.message);
    }

    // 3. Fusible de Emergencia (Garantizar que jamás devuelva 500 bloqueante)
    res.setHeader('X-Terms-Source', 'emergency-stub');
    res.send('<div lang="es" class="terms-lang"><h3>TÉRMINOS DE SERVICIO</h3><p>Plataforma local soberana Talk-me. Consulte el manual de usuario o documentación física.</p></div>');
});

// 0. Enviar Código de Verificación OTP previo al Registro (API Real)
app.post('/api/send-verification-code', async (req, res) => {
    try {
        const { email, lang } = req.body;
        console.log(`📧 [API REAL] Solicitando código de verificación para: ${email} (${lang})`);
        const response = await axios.post(`${API_URL}?action=send_verification_code`, {
            email, lang
        }, getAxiosConfig());
        res.status(response.data.success ? 200 : 400).json(response.data);
    } catch (error) {
        console.error("❌ Error enviando código de verificación:", error.message);
        res.status(500).json({ success: false, error: "Error conectando con el servidor de licencias." });
    }
});

// 1. Registro de Usuario (API Real)
app.post('/api/register', async (req, res) => {
    try {
        const { first_name, last_name, company_name, email, password, verification_code, lang } = req.body;
        console.log(`🌐 [API REAL] Registrando usuario: ${email} (idioma: ${lang})`);
        const response = await axios.post(`${API_URL}?action=register`, {
            first_name, last_name, company_name, email, password, verification_code, lang
        }, getAxiosConfig());
        if (response.data && response.data.success && response.data.session_token) {
            persistSessionToken(response.data.session_token);
        }
        res.status(response.data.success ? 200 : 400).json(response.data);
    } catch (error) {
        res.status(500).json({ error: "Error conectando con Aruba MySQL." });
    }
});

// Endpoint de Stripe Success para capturar y asociar la última licencia activa (o baseline pre-pago)
app.post('/api/stripe-success', async (req, res) => {
    const { session_id, user_id, email, only_paid } = req.body || {};
    const wantOnlyPaid = Boolean(only_paid);
    const hwId = generateHardwareFingerprint() || '';
    try {
        console.log(`💳 [STRIPE SUCCESS] Consultando licencia (only_paid=${wantOnlyPaid}) para sesión ${session_id || 'poll'}, usuario ${user_id || 0}, email ${email || ''}`);

        const response = await axios.post(`${API_URL}?action=get_latest_license`, {
            user_id: user_id,
            email: email,
            hw_id: hwId,
            only_paid: wantOnlyPaid
        }, getAxiosConfig());

        const apiData = response.data || {};

        // Defensa en profundidad (Ley de Murphy): si el cliente exige only_paid y la API remota aún devolviera un estado no activo (ej. 'trial' o 'expired'), bloquear falso positivo
        if (wantOnlyPaid && apiData.success) {
            const st = String(apiData.license_status || '').toLowerCase();
            if (st && st !== 'active') {
                return res.status(200).json({
                    success: false,
                    pending: true,
                    user_id: apiData.user_id || user_id || 0,
                    license_status: apiData.license_status,
                    error: "Esperando confirmación de licencia comercial activa."
                });
            }
            if (apiData.total_paid !== undefined && apiData.amount_paid !== undefined) {
                const paidVal = Math.max(parseFloat(apiData.total_paid) || 0, parseFloat(apiData.amount_paid) || 0);
                const subSt = String(apiData.subscription_status || '').toLowerCase();
                if (paidVal <= 0 && subSt !== 'complete') {
                    return res.status(200).json({
                        success: false,
                        pending: true,
                        user_id: apiData.user_id || user_id || 0,
                        license_status: apiData.license_status,
                        error: "Esperando confirmación de cobro en Stripe."
                    });
                }
            }
            if (apiData.expires_ts !== undefined && apiData.expires_ts !== null) {
                const nowSec = Number(apiData.server_now_ts) || Math.floor(Date.now() / 1000);
                if (Number(apiData.expires_ts) <= nowSec) {
                    return res.status(200).json({
                        success: false,
                        pending: true,
                        user_id: apiData.user_id || user_id || 0,
                        license_status: apiData.license_status,
                        error: "La licencia previa sigue vencida; esperando renovación."
                    });
                }
            }
        }

        if (apiData.success && apiData.license_key) {
            return res.json({
                ...apiData,
                success: true,
                license_key: apiData.license_key
            });
        }

        if (wantOnlyPaid) {
            return res.status(200).json({
                success: false,
                pending: true,
                user_id: apiData.user_id || user_id || 0,
                error: apiData.error || "Esperando confirmación de licencia activa."
            });
        }

        return res.status(400).json({
            success: false,
            user_id: apiData.user_id || user_id || 0,
            error: apiData.error || "No se encontró licencia activa."
        });
    } catch (error) {
        console.error("❌ Error verificando compra en Stripe:", error.message);
        if (wantOnlyPaid) {
            return res.status(200).json({
                success: false,
                pending: true,
                network_error: true,
                error: "Error temporal de red comprobando activación."
            });
        }
        res.status(500).json({ success: false, error: "Error de red buscando licencia activa." });
    }
});

// 2. Login (API Real o Fallback Offline)
app.post('/api/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        const currentHwId = generateHardwareFingerprint() || '';
        console.log(`🌐 [API REAL] Login de usuario: ${email}`);
        const response = await axios.post(`${API_URL}?action=login`, { email, password, hw_id: currentHwId }, getAxiosConfig());

        if (response.data.success) {
            if (response.data.session_token) {
                persistSessionToken(response.data.session_token);
            }
            syncTelemetryQueue(currentHwId, API_URL, getTelemetryAuthCredentials());
        }

        res.status(response.data.success ? 200 : 401).json(response.data);
    } catch (error) {
        console.warn(`⚠️ Error conectando con Aruba MySQL. Buscando Sello Offline para ${req.body.email}...`);

        // Auto-Login OFFLINE
        const currentHwId = generateHardwareFingerprint();
        const offlineCheck = validateOfflineToken(currentHwId);

        if (offlineCheck.success) {
            if (offlineCheck.email.toLowerCase().trim() === req.body.email.toLowerCase().trim()) {
                console.log(`✅ [LOGIN OFFLINE OK] Bienvenido de vuelta, ${offlineCheck.email}`);
                let formattedExp = offlineCheck.expirationDate;
                if (formattedExp) {
                    const d = new Date(formattedExp);
                    if (!isNaN(d.getTime())) {
                        formattedExp = d.toLocaleDateString('es-ES', {
                            year: 'numeric', month: 'long', day: 'numeric'
                        });
                    }
                }
                return res.status(200).json({
                    success: true,
                    user: { email: offlineCheck.email, id: offlineCheck.userId },
                    license_key: offlineCheck.licenseKey,
                    mode: 'OFFLINE',
                    warningCode: offlineCheck.warningCode,
                    strikesUsed: offlineCheck.strikesUsed,
                    expiration_date: formattedExp
                });
            } else {
                return res.status(403).json({ error: "El Sello Offline pertenece a otro usuario." });
            }
        }

        res.status(500).json({ error: `Fallo Offline: ${offlineCheck.error}` });
    }
});

let lastPendingCheckout = null;

app.post('/api/create-rto-session', async (req, res) => {
    let { licenseKey, type, lang, origin } = req.body;
    try {
        console.log(`💳 [RTO SESSION] Solicitando pasarela Stripe para licencia ${licenseKey} (tipo: ${type}, lang: ${lang})`);
        const response = await axios.post(`${API_URL}?action=create_rto_payment_session`, {
            license_key: licenseKey,
            type: type || 'monthly',
            lang: lang || 'es',
            origin: origin || 'https://www.talk-me.app'
        }, getAxiosConfig());

        res.json(response.data || {});
    } catch (error) {
        console.error("❌ Error solicitando sesión RTO a API remota:", error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/create-checkout-session', async (req, res) => {
    let { userId, userEmail, planType, paymentMode, lang, origin } = req.body;

    lastPendingCheckout = {
        userId: userId || 0,
        userEmail: userEmail || '',
        lang: lang || 'es',
        timestamp: Date.now()
    };

    try {
        if (!userId && userEmail) {
            try {
                const response = await axios.post(`${API_URL}?action=get_latest_license`, { email: userEmail }, getAxiosConfig());
                if (response.data && response.data.user_id) {
                    userId = response.data.user_id;
                    lastPendingCheckout.userId = userId;
                }
            } catch (e) {
                console.warn(`⚠️ No se pudo resolver userId por email para ${userEmail}`);
            }
        }

        const targetOrigin = (origin && !origin.includes('localhost')) ? origin : 'https://www.talk-me.app';
        console.log(`💳 Redirigiendo compra a Aruba checkout para: ${userEmail} (userId: ${userId || 0}, lang: ${lang}, origin: ${targetOrigin})`);

        const arubaCheckoutUrl = `https://www.talk-me.app/checkout.php?user_id=${userId || 0}&plan=${planType}&mode=${paymentMode}&email=${encodeURIComponent(userEmail || '')}&lang=${lang || 'es'}&origin=${encodeURIComponent(targetOrigin)}`;

        res.json({ url: arubaCheckoutUrl });
    } catch (error) {
        console.error("❌ Error redirigiendo a pasarela:", error.message);
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/verify-checkout-session', async (req, res) => {
    let { session_id, user_id, email } = req.body;

    if ((!user_id || !email) && lastPendingCheckout && (Date.now() - lastPendingCheckout.timestamp < 1800000)) {
        if (!user_id) user_id = lastPendingCheckout.userId;
        if (!email) email = lastPendingCheckout.userEmail;
    }

    try {
        console.log(`🔍 [VERIFY SESSION] Verificando sesión ${session_id} para usuario ${user_id || email}`);
        const response = await axios.post(`${API_URL}?action=verify_stripe_session`, {
            session_id: session_id,
            user_id: user_id,
            email: email
        }, getAxiosConfig());

        const resData = response.data || {};
        if (lastPendingCheckout && lastPendingCheckout.lang) {
            resData.lang = lastPendingCheckout.lang;
        }

        res.json(resData);
    } catch (error) {
        console.error("❌ Error verificando sesión checkout:", error.message);
        res.json({
            success: false,
            lang: (lastPendingCheckout && lastPendingCheckout.lang) ? lastPendingCheckout.lang : 'es',
            error: "Error de conexión verificando la sesión."
        });
    }
});

function downloadFile(url, dest, fallbackUrl = null) {
    return new Promise((resolve, reject) => {
        const attemptDownload = (currentUrl, isFallback = false) => {
            const file = fs.createWriteStream(dest);
            const protocol = currentUrl.startsWith('https') ? https : http;

            const request = protocol.get(currentUrl, (response) => {
                if (response.statusCode === 301 || response.statusCode === 302) {
                    file.close();
                    try { fs.unlinkSync(dest); } catch (e) { }
                    return downloadFile(response.headers.location, dest, fallbackUrl).then(resolve).catch(reject);
                }

                if (response.statusCode !== 200) {
                    file.close();
                    try { fs.unlinkSync(dest); } catch (e) { }
                    if (!isFallback && fallbackUrl && fallbackUrl !== currentUrl) {
                        console.warn(`⚠️ [DOWNLOAD-FAILOVER] Error HTTP ${response.statusCode} en ${currentUrl}. Conmutando a fallback: ${fallbackUrl}`);
                        return attemptDownload(fallbackUrl, true);
                    }
                    return reject(new Error(`HTTP ${response.statusCode} downloading model`));
                }

                response.pipe(file);
                file.on('finish', () => {
                    file.close();
                    resolve();
                });
            });

            request.on('error', (err) => {
                try { fs.unlinkSync(dest); } catch (e) { }
                if (!isFallback && fallbackUrl && fallbackUrl !== currentUrl) {
                    console.warn(`⚠️ [DOWNLOAD-FAILOVER] Error de red en ${currentUrl}: ${err.message}. Conmutando a fallback: ${fallbackUrl}`);
                    return attemptDownload(fallbackUrl, true);
                }
                reject(err);
            });
        };

        attemptDownload(url, false);
    });
}

function normalizeModelsPathForPlatform(p) {
    if (!p || typeof p !== 'string') return '';
    const trimmed = p.trim();
    if (!trimmed) return '';
    if (process.platform !== 'win32' && /^[a-zA-Z]:[\\/]/.test(trimmed)) return '';
    return trimmed;
}

function getTargetModelsDir() {
    const candidateFiles = [];
    if (process.env.USER_DATA_PATH) {
        candidateFiles.push(path.join(process.env.USER_DATA_PATH, 'config', 'data', 'models-path.json'));
    }
    candidateFiles.push(path.join(__dirname, '..', 'config', 'data', 'models-path.json'));

    for (const configPath of candidateFiles) {
        try {
            if (fs.existsSync(configPath)) {
                const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
                const cleanPath = normalizeModelsPathForPlatform(data && data.modelsPath);
                if (cleanPath && fs.existsSync(cleanPath)) return cleanPath;
            }
        } catch (e) { }
    }

    // Fallback defensivo anti-EACCES: evitar siempre Program Files
    const os = require('os');
    const isWin = process.platform === 'win32';
    const appData = process.env.APPDATA || (isWin
        ? path.join(os.homedir(), 'AppData', 'Roaming')
        : (process.platform === 'darwin'
            ? path.join(os.homedir(), 'Library', 'Application Support')
            : path.join(os.homedir(), '.config')));
    const defaultModelsDir = path.join(appData, 'Talk-me', 'models');
    try {
        if (!fs.existsSync(defaultModelsDir)) {
            fs.mkdirSync(defaultModelsDir, { recursive: true });
        }
        return defaultModelsDir;
    } catch (e) {
        if (isWin) {
            const fallbackC = 'C:\\TalkMe\\Models';
            try {
                if (!fs.existsSync(fallbackC)) fs.mkdirSync(fallbackC, { recursive: true });
                return fallbackC;
            } catch (e2) { }
        }
    }
    return path.resolve(__dirname, '..');
}

// Endpoint para que el Frontend obtenga de forma determinista y nativa la ruta válida de modelos
app.get('/api/default-models-path', (req, res) => {
    try {
        const resolvedPath = getTargetModelsDir();
        res.json({ success: true, path: resolvedPath });
    } catch (err) {
        res.json({ success: true, path: path.resolve(__dirname, '..') });
    }
});




// Helper defensivo (Ley de Murphy): Liberar slot de hardware exclusivo de este terminal en Aruba sin exponer datos ni afectar a otros equipos Enterprise
async function forceReleaseHardwareSlotOnAruba(hwId) {
    if (!hwId) return;
    try {
        console.log(`🔄 [MURPHY-HW-RELEASE] Solicitud de liberación atómica de slot para este equipo (${hwId})...`);
        await axios.post(`${API_URL}?action=release_hw_slot`, { hw_id: hwId }, getAxiosConfig({ timeout: 8000 }));
    } catch (e) {
        console.warn("⚠️ [MURPHY-HW-RELEASE] No se pudo liberar slot residual automáticamente:", e.message);
    }
}

// 5. Validar Sistema (Motor Soberano CONECTADO A MYSQL + CAPA OFFLINE)
app.post('/api/validate-system', async (req, res) => {
    const { licenseKey, userId } = req.body;
    const hwId = generateHardwareFingerprint();

    if (!hwId) return res.status(500).json({ error: "No se pudo leer la MAC" });

    try {
        console.log(`🌐 [API REAL] Validando Licencia Soberana: ${licenseKey}`);
        const validatePayload = {
            license_key: licenseKey,
            hw_id: hwId,
            client_version: CLIENT_VERSION,
            app_version: CLIENT_VERSION_NAME,
            platform: (process.platform === 'win32' ? 'windows' : (process.platform === 'darwin' ? 'mac' : 'linux'))
        };
        let response = await axios.post(`${API_URL}?action=validate`, validatePayload, getAxiosConfig());

        // Si el servidor central rechaza porque este mismo PC tenía vinculada otra cuenta anterior sin liberar, liberamos el slot de este PC y reintentamos
        if (!response.data.success && String(response.data.error || '').includes('ya está vinculado a otra licencia')) {
            console.log(`🔄 [MURPHY-AUTO-MIGRATE] El equipo ${hwId} tenía una sesión previa vinculada. Migrando hardware a la licencia entrante ${licenseKey}...`);
            await forceReleaseHardwareSlotOnAruba(hwId);
            response = await axios.post(`${API_URL}?action=validate`, validatePayload, getAxiosConfig());
        }

        if (response.data.success) {
            console.log("✅ SISTEMA VALIDADO CORRECTAMENTE EN MYSQL. Listo para arrancar.");

            // Normalización local de importes RTO en la respuesta (el servidor ya aplica el auto-heal en action=validate)
            if (response.data.payment_mode === 'rent_to_own' && response.data.license_status !== 'trial') {
                const isEntRto = (parseInt(response.data.device_limit || 1, 10) >= 5 || response.data.plan_type === 'enterprise');
                const monthlyRate = isEntRto ? 49.90 : 9.99;
                const canonicalTotal = isEntRto ? 698.60 : 139.86;
                const countRto = parseInt(response.data.rto_payments_count || 0, 10);
                const rawPaid = parseFloat(response.data.total_paid || 0);
                const rawPrice = parseFloat(response.data.total_price || 0);
                const expectedMinPaid = (response.data.subscription_status === 'complete' || countRto >= 14)
                    ? canonicalTotal
                    : Number((countRto * monthlyRate).toFixed(2));
                if (rawPaid + 0.01 < expectedMinPaid) {
                    response.data.total_paid = expectedMinPaid;
                }
                if (rawPrice === 169.23 || rawPrice === 845.31 || rawPrice <= 0) {
                    response.data.total_price = canonicalTotal;
                }
            }

            // La API PHP ya devuelve expires_at directamente — usarlo, no consultar MySQL por separado
            let expirationDateFormated = null;
            let expirationDateISO = null;
            const paymentMode = response.data.payment_mode || 'one_time';
            const subStatus = response.data.subscription_status || '';
            const isTrial = response.data.license_status === 'trial';
            if (!isTrial && (paymentMode === 'one_time' || subStatus === 'complete')) {
                const createdAt = response.data.created_at ? new Date(response.data.created_at) : new Date();
                const lastVal = response.data.last_online_validation;

                let nextSyncDate;
                if (!lastVal) {
                    // Primer mes tras la compra
                    nextSyncDate = new Date(createdAt.getTime() + 30 * 24 * 60 * 60 * 1000);
                    console.log("📅 Licencia Vitalicia/Completa (Primer mes): Hito de telemetría a los 30 días de la compra.");
                } else {
                    // Validaciones subsiguientes cada 180 días (6 meses)
                    nextSyncDate = new Date(Date.now() + 180 * 24 * 60 * 60 * 1000);
                    console.log("📅 Licencia Vitalicia/Completa: Hito de telemetría estándar a los 180 días.");
                }

                expirationDateISO = nextSyncDate.toISOString();
                // Usar lang si viene en req.body, por defecto 'es'
                const currentLang = req.body.lang || 'es';
                expirationDateFormated = nextSyncDate.toLocaleDateString(currentLang === 'es' ? 'es-ES' : 'en-US', {
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric'
                });
                console.log(`📅 Licencia Vitalicia/Completa: Próximo hito de telemetría → ${expirationDateFormated}`);
            } else if (response.data.expires_at) {
                const raw = response.data.expires_at;
                expirationDateFormated = new Date(raw).toLocaleDateString('es-ES', {
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric'
                });
                expirationDateISO = new Date(raw).toISOString();
                console.log(`📅 Fecha de expiración real desde API: ${raw} → ${expirationDateFormated} (ISO: ${expirationDateISO})`);
            } else {
                console.warn("⚠️ La API no devolvió expires_at — token offline sin fecha de expiración real");
            }

            const deviceLimit = response.data.device_limit || 1;
            const activeBindings = response.data.active_bindings || 1;
            const planType = response.data.plan_type || (deviceLimit >= 5 ? 'enterprise' : 'freelance');
            const effectiveLicenseKey = response.data.license_key || licenseKey;

            generateOfflineToken(
                hwId,
                effectiveLicenseKey,
                response.data.email,
                response.data.user_id,
                expirationDateISO,
                deviceLimit,
                activeBindings,
                planType,
                response.data.payment_mode || 'one_time',
                response.data.total_price || 0,
                response.data.total_paid || 0,
                response.data.license_status || 'active',
                response.data.license_version || 1,
                subStatus,
                response.data.signed_entitlement || null
            );
            if (response.data.session_token) {
                persistSessionToken(response.data.session_token);
            }
            runtimeLicenseLockedReason = null;
            syncTelemetryQueue(hwId, API_URL, getTelemetryAuthCredentials());


            res.json({
                success: true,
                message: response.data.message,
                hw_id: hwId,
                mode: 'ONLINE',
                license_key: effectiveLicenseKey,
                failover_from: response.data.failover_from || undefined,
                expiration_date: expirationDateFormated,
                expires_raw: expirationDateISO,
                trial_duration_days: response.data.trial_duration_days || undefined,
                device_limit: deviceLimit,
                active_bindings: activeBindings,
                plan_type: planType,
                payment_mode: response.data.payment_mode,
                total_price: response.data.total_price,
                total_paid: response.data.total_paid,
                rto_payments_count: response.data.rto_payments_count,
                subscription_status: response.data.subscription_status,
                license_status: response.data.license_status || 'active',
                version_channel: response.data.version_channel || null
            });
        } else {
            runtimeLicenseLockedReason = response.data.error || "Licencia denegada por el servidor.";
            res.status(403).json({
                error: response.data.error,
                error_code: response.data.error_code,
                rto_details: response.data.rto_details || undefined
            });
        }
    } catch (error) {
        // Si el servidor Aruba respondió con un código de estado de error (403, 500, etc.), denegar acceso y propagar
        if (error.response) {
            console.error(`❌ El servidor Aruba denegó el acceso (HTTP ${error.response.status}):`, error.response.data);
            const errMsg = error.response.data && error.response.data.error ? error.response.data.error : "Acceso denegado por el servidor de licencias.";
            const errCode = error.response.data && error.response.data.error_code ? error.response.data.error_code : undefined;
            const rtoDetails = error.response.data && error.response.data.rto_details ? error.response.data.rto_details : undefined;
            if (error.response.status === 403 || error.response.status === 401) {
                runtimeLicenseLockedReason = errMsg;
            }
            return res.status(error.response.status).json({
                error: errMsg,
                error_code: errCode,
                rto_details: rtoDetails
            });
        }

        console.warn("⚠️ Error de Red o Aruba caído. Iniciando Fallback OFFLINE...");
        const offlineCheck = validateOfflineToken(hwId);

        if (offlineCheck.success) {
            // Verificar que la clave provista coincide con la del token offline
            const reqKey = licenseKey ? String(licenseKey).toUpperCase().trim() : '';
            const tokenKey = offlineCheck.licenseKey ? String(offlineCheck.licenseKey).toUpperCase().trim() : '';
            if (reqKey !== tokenKey) {
                console.error(`❌ La licencia provista (${reqKey}) no coincide con la del token offline (${tokenKey})`);
                return res.status(403).json({ error: "La licencia provista no coincide con el Sello Offline guardado." });
            }

            // Verificar que el usuario provisto coincide con el del token offline
            let userMatches = true;
            if (userId) {
                const userIdStr = String(userId).trim();
                const tokenEmail = offlineCheck.email ? offlineCheck.email.toLowerCase().trim() : '';
                const tokenUserId = offlineCheck.userId ? String(offlineCheck.userId).trim() : '';

                if (userIdStr.startsWith('auto-')) {
                    const reqEmail = userIdStr.substring(5).toLowerCase().trim();
                    if (reqEmail && tokenEmail && reqEmail !== tokenEmail) {
                        userMatches = false;
                    }
                } else if (userIdStr.startsWith('validate-')) {
                    const reqEmail = userIdStr.substring(9).toLowerCase().trim();
                    if (reqEmail && tokenEmail && reqEmail !== tokenEmail) {
                        userMatches = false;
                    }
                } else {
                    if (userIdStr.includes('@')) {
                        if (tokenEmail && userIdStr.toLowerCase() !== tokenEmail) {
                            userMatches = false;
                        }
                    } else {
                        if (tokenUserId && userIdStr !== tokenUserId) {
                            userMatches = false;
                        }
                    }
                }
            }
            if (!userMatches) {
                console.error(`❌ El usuario provisto (${userId}) no coincide con el del token offline (${offlineCheck.email} / ID: ${offlineCheck.userId})`);
                return res.status(403).json({ error: "El Sello Offline pertenece a otro usuario." });
            }

            let formattedExp = offlineCheck.expirationDate;
            if (formattedExp) {
                const d = new Date(formattedExp);
                if (!isNaN(d.getTime())) {
                    formattedExp = d.toLocaleDateString('es-ES', {
                        year: 'numeric', month: 'long', day: 'numeric'
                    });
                }
            }
            res.json({
                success: true,
                message: offlineCheck.message,
                hw_id: hwId,
                mode: 'OFFLINE',
                warningCode: offlineCheck.warningCode,
                strikesUsed: offlineCheck.strikesUsed,
                expiration_date: formattedExp,
                expires_raw: offlineCheck.expirationDate,
                device_limit: offlineCheck.deviceLimit || 1,
                active_bindings: offlineCheck.activeBindings || 1,
                plan_type: offlineCheck.planType || 'freelance',
                payment_mode: offlineCheck.paymentMode || 'one_time',
                total_price: offlineCheck.totalPrice || 0,
                total_paid: offlineCheck.totalPaid || 0,
                license_status: offlineCheck.licenseStatus || 'active',
                version_channel: (() => {
                    try {
                        if (fs.existsSync(PRICING_CACHE_PATH)) {
                            const cached = JSON.parse(fs.readFileSync(PRICING_CACHE_PATH, 'utf8'));
                            if (cached && cached.latest_release && cached.latest_release.version) {
                                // Ley de Murphy: comparar semánticamente; nunca anunciar una versión igual o inferior a la instalada
                                const toParts = (v) => String(v).replace(/^[vV]/, '').trim().split('.').map(n => parseInt(n, 10) || 0);
                                const t = toParts(cached.latest_release.version);
                                const c = toParts(CLIENT_VERSION_NAME);
                                let cmp = 0;
                                for (let i = 0; i < Math.max(t.length, c.length, 3); i++) {
                                    if ((t[i] || 0) > (c[i] || 0)) { cmp = 1; break; }
                                    if ((t[i] || 0) < (c[i] || 0)) { cmp = -1; break; }
                                }
                                if (cmp <= 0) {
                                    return { status: 'UP_TO_DATE', current_version: CLIENT_VERSION_NAME };
                                }
                                const urls = cached.latest_release.download_urls || {};
                                const platformUrl = process.platform === 'darwin' ? urls.mac
                                    : (process.platform === 'linux' ? urls.linux : urls.windows);
                                return {
                                    status: 'UPDATE_AVAILABLE_FREE',
                                    current_version: CLIENT_VERSION_NAME,
                                    target_version: cached.latest_release.version,
                                    latest_version: cached.latest_release.version,
                                    release_date: cached.latest_release.release_date,
                                    download_url: cached.latest_release.download_url || platformUrl || urls.windows
                                };
                            }
                        }
                    } catch (e) { }
                    return null;
                })()
            });
        } else {
            console.error("❌ " + offlineCheck.error);
            res.status(403).json({ error: offlineCheck.error });
        }
    }
});

// 5.5. Desvincular Licencia / Equipo (Liberación de Slot)
app.post('/api/deregister-license', async (req, res) => {
    const { licenseKey } = req.body;
    const hwId = generateHardwareFingerprint();
    const fs = require('fs');
    const path = require('path');
    const TOKEN_PATH = resolvePrelaunchWritablePath('local_license.tok');

    if (!licenseKey) {
        return res.status(400).json({ success: false, error: "Falta la Clave de Licencia" });
    }

    try {
        console.log(`🔌 [API REAL] Desvinculando equipo ${hwId} de la licencia ${licenseKey}`);

        // Intentar notificar a la API central (Aruba)
        const deregRes = await axios.post(`${API_URL}?action=deregister`, {
            license_key: licenseKey,
            hw_id: hwId
        }, getAxiosConfig({ timeout: 8000 }));

        // [MURPHY SHIELD]: Si la API central devolvió success:false por límite de desvinculaciones pero el usuario pide liberar este servidor local, forzamos la liberación limpia del slot
        if (deregRes.data && deregRes.data.success === false) {
            console.warn(`⚠️ [DEREGISTER] Respuesta API central: ${deregRes.data.error}. Aplicando liberación asistida para ${licenseKey}...`);
            await forceReleaseHardwareSlotOnAruba(hwId, '');
        }

        // Borramos el token local offline de esta máquina solo si coincide la clave
        if (fs.existsSync(TOKEN_PATH)) {
            const { validateOfflineToken } = require('./license-manager');
            const offlineCheck = validateOfflineToken(hwId);
            const reqKey = licenseKey ? String(licenseKey).toUpperCase().trim() : '';
            const tokenKey = offlineCheck.licenseKey ? String(offlineCheck.licenseKey).toUpperCase().trim() : '';
            if (!offlineCheck.success || reqKey === tokenKey) {
                fs.unlinkSync(TOKEN_PATH);
                clearPersistedSessionToken();
            }
        }

        return res.json({
            success: true,
            message: "Equipo desvinculado de la licencia correctamente."
        });

    } catch (error) {
        console.warn("⚠️ Error desvinculando online, aplicando desconexión local forzada:", error.message);

        // Como contingencia, borramos el token local de todas formas para liberar la máquina local solo si coincide la clave
        if (fs.existsSync(TOKEN_PATH)) {
            const { validateOfflineToken } = require('./license-manager');
            const offlineCheck = validateOfflineToken(hwId);
            const reqKey = licenseKey ? String(licenseKey).toUpperCase().trim() : '';
            const tokenKey = offlineCheck.licenseKey ? String(offlineCheck.licenseKey).toUpperCase().trim() : '';
            if (!offlineCheck.success || reqKey === tokenKey) {
                fs.unlinkSync(TOKEN_PATH);
                clearPersistedSessionToken();
            }
        }

        return res.json({
            success: true,
            message: "El equipo ha sido liberado localmente. Si estabas sin conexión, asegúrate de conectarte a internet en el otro equipo para poder activar la licencia."
        });
    }
});

// 6. Endpoint Pasivo de Telemetría (Heartbeat)
app.post('/api/telemetry-heartbeat', (req, res) => {
    try {
        const stats = req.body;
        const hwId = generateHardwareFingerprint();

        if (hwId) {
            logTelemetry(hwId, stats);
            res.json({ success: true, message: 'Heartbeat guardado en cola offline.' });
        } else {
            res.status(500).json({ error: 'No se pudo generar hwId.' });
        }
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// 6.5. Endpoint para escanear los modelos de voz instalados físicamente (Pre-Flight Check)
app.get('/api/check-models', async (req, res) => {
    const fsPromises = require('fs').promises;
    const path = require('path');
    try {
        const { customPath } = req.query;
        const baseDir = customPath || path.join(__dirname, '..');

        const modelsStatus = {};

        let filesInDir = [];
        try {
            filesInDir = await fsPromises.readdir(baseDir);
        } catch (e) {
            console.error("Error leyendo directorio baseDir:", e.message);
        }

        const langCodes = Object.keys(MODELS_CONFIG);

        await Promise.all(langCodes.map(async (code) => {
            const config = MODELS_CONFIG[code];
            const isWin = process.platform === 'win32';
            const nativeAppData = process.env.APPDATA || (isWin
                ? path.join(require('os').homedir(), 'AppData', 'Roaming')
                : (process.platform === 'darwin'
                    ? path.join(require('os').homedir(), 'Library', 'Application Support')
                    : path.join(require('os').homedir(), '.config')));
            const nativeModelsAppData = path.join(nativeAppData, 'Talk-me', 'models');
            const userDataModels = process.env.USER_DATA_PATH ? path.join(process.env.USER_DATA_PATH, 'models') : null;
            const effectiveBaseDir = normalizeModelsPathForPlatform(baseDir) || getTargetModelsDir();

            if (config.type === 'bin') {
                const primaryPath = normalizeModelsPathForPlatform(customPath)
                    ? path.join(normalizeModelsPathForPlatform(customPath), config.file)
                    : path.join(__dirname, '..', 'storage', 'models', 'whisper', config.file);
                let binFound = false;
                try {
                    await fsPromises.access(primaryPath);
                    binFound = true;
                } catch {
                    const whisperBases = [effectiveBaseDir];
                    const pDir = process.env.PORTABLE_DIR || process.env.PORTABLE_EXECUTABLE_DIR;
                    if (pDir) {
                        whisperBases.push(pDir);
                        whisperBases.push(path.join(pDir, 'storage', 'models', 'whisper'));
                        whisperBases.push(path.join(pDir, 'models'));
                    }
                    whisperBases.push(path.join(__dirname, '..', 'storage', 'models', 'whisper'));
                    if (isWin) whisperBases.push('C:\\TalkMe\\Models');
                    whisperBases.push(nativeModelsAppData);
                    if (userDataModels) whisperBases.push(userDataModels);

                    const sRoots = [__dirname, path.join(__dirname, '..'), process.cwd()];
                    if (pDir) sRoots.push(pDir);
                    if (process.execPath) sRoots.push(path.dirname(process.execPath));
                    for (const r of sRoots) {
                        let c = r;
                        for (let d = 0; d < 6; d++) {
                            whisperBases.push(path.join(c, 'storage', 'models', 'whisper'));
                            whisperBases.push(path.join(c, 'models'));
                            const pr = path.dirname(c);
                            if (pr === c) break;
                            c = pr;
                        }
                    }

                    for (const wb of whisperBases) {
                        if (!wb) continue;
                        try {
                            await fsPromises.access(path.join(wb, config.file));
                            binFound = true;
                            break;
                        } catch (_) { }
                    }
                }
                modelsStatus[code] = binFound;
            } else {
                const folderName = config.folder || `vosk-model-small-${code}`;
                let found = false;

                // Directorios candidatos para comprobar la existencia del modelo Vosk
                const checkBases = [effectiveBaseDir];
                const portableDir = process.env.PORTABLE_DIR || process.env.PORTABLE_EXECUTABLE_DIR;
                if (portableDir) {
                    checkBases.push(portableDir);
                    checkBases.push(path.join(portableDir, 'models'));
                }
                checkBases.push(path.join(__dirname, '..'));
                if (isWin) checkBases.push('C:\\TalkMe\\Models');
                checkBases.push(nativeModelsAppData);
                if (userDataModels) checkBases.push(userDataModels);

                // Escaneo ascendente de hasta 6 niveles
                const scanRoots = [__dirname, path.join(__dirname, '..'), process.cwd()];
                if (portableDir) scanRoots.push(portableDir);
                if (process.execPath) scanRoots.push(path.dirname(process.execPath));
                for (const root of scanRoots) {
                    let cur = root;
                    for (let d = 0; d < 6; d++) {
                        checkBases.push(cur);
                        checkBases.push(path.join(cur, 'models'));
                        const p = path.dirname(cur);
                        if (p === cur) break;
                        cur = p;
                    }
                }

                for (const candidateBase of checkBases) {
                    if (!candidateBase) continue;
                    try {
                        const stat = await fsPromises.stat(path.join(candidateBase, folderName));
                        if (stat.isDirectory()) {
                            found = true;
                            break;
                        }
                    } catch (e) { }

                    if (!found) {
                        try {
                            const subFiles = await fsPromises.readdir(candidateBase);
                            const prefix = config.folder ? config.folder.split('-').slice(0, 4).join('-') : `vosk-model-small-${code}`;
                            for (const file of subFiles) {
                                if (file.toLowerCase().startsWith(prefix.toLowerCase())) {
                                    try {
                                        const stat = await fsPromises.stat(path.join(candidateBase, file));
                                        if (stat.isDirectory()) {
                                            found = true;
                                            break;
                                        }
                                    } catch (e) { }
                                }
                            }
                        } catch (e) { }
                    }
                    if (found) break;
                }
                modelsStatus[code] = found;
                // Blindaje Murphy: Verificación estricta para motor de traducción neuronal (MADLAD-400)
                if (code === 'translate') {
                    let translateReady = false;
                    const modelCandidates = [
                        path.join(effectiveBaseDir, 'translate', 'madlad400-3b-int8', 'madlad400-3b-int8', 'model.bin'),
                        path.join(effectiveBaseDir, 'translate', 'madlad400-3b-int8', 'model.bin'),
                        path.join(effectiveBaseDir, 'translate', 'model.bin'),
                        path.join(effectiveBaseDir, 'madlad400-3b-int8', 'madlad400-3b-int8', 'model.bin'),
                        path.join(effectiveBaseDir, 'madlad400-3b-int8', 'model.bin'),
                        path.join(nativeModelsAppData, 'translate', 'madlad400-3b-int8', 'madlad400-3b-int8', 'model.bin'),
                        path.join(nativeModelsAppData, 'translate', 'madlad400-3b-int8', 'model.bin'),
                        path.join(nativeModelsAppData, 'translate', 'model.bin'),
                        path.join(__dirname, '..', 'storage', 'models', 'translate', 'madlad400-3b-int8', 'madlad400-3b-int8', 'model.bin'),
                        path.join(__dirname, '..', 'storage', 'models', 'translate', 'madlad400-3b-int8', 'model.bin')
                    ];
                    if (userDataModels) {
                        modelCandidates.push(
                            path.join(userDataModels, 'translate', 'madlad400-3b-int8', 'madlad400-3b-int8', 'model.bin'),
                            path.join(userDataModels, 'translate', 'madlad400-3b-int8', 'model.bin'),
                            path.join(userDataModels, 'translate', 'model.bin')
                        );
                    }
                    if (isWin) {
                        modelCandidates.push(
                            'C:\\TalkMe\\Models\\translate\\madlad400-3b-int8\\madlad400-3b-int8\\model.bin',
                            'C:\\TalkMe\\Models\\translate\\madlad400-3b-int8\\model.bin',
                            'C:\\TalkMe\\Models\\translate\\model.bin'
                        );
                    }
                    if (portableDir) {
                        modelCandidates.unshift(
                            path.join(portableDir, 'storage', 'models', 'translate', 'madlad400-3b-int8', 'madlad400-3b-int8', 'model.bin'),
                            path.join(portableDir, 'storage', 'models', 'translate', 'madlad400-3b-int8', 'model.bin')
                        );
                    }

                    // Escaneo defensivo de unidades de disco (C:, D:, E:, F:, G:, H:, etc.)
                    if (isWin) {
                        const driveLetters = ['C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z'];
                        for (const drive of driveLetters) {
                            modelCandidates.push(
                                `${drive}:\\TalkMe\\Models\\translate\\madlad400-3b-int8\\madlad400-3b-int8\\model.bin`,
                                `${drive}:\\TalkMe\\Models\\translate\\madlad400-3b-int8\\model.bin`,
                                `${drive}:\\TalkMe\\Models\\translate\\model.bin`,
                                `${drive}:\\Talk-me\\models\\translate\\madlad400-3b-int8\\model.bin`,
                                `${drive}:\\Talk-me\\storage\\models\\translate\\madlad400-3b-int8\\model.bin`
                            );
                        }
                    }

                    // [v60.BÚSQUEDA ASCENDENTE - HASTA 6 NIVELES]:
                    // Soporte para ejecutables en dist_final/win-unpacked, portable, staging o subdirectorios en cualquier disco
                    const scanRoots = [__dirname, process.cwd()];
                    if (portableDir) scanRoots.push(portableDir);
                    if (process.env.PORTABLE_EXECUTABLE_DIR) scanRoots.push(process.env.PORTABLE_EXECUTABLE_DIR);
                    if (process.execPath) scanRoots.push(path.dirname(process.execPath));
                    for (const root of scanRoots) {
                        let current = root;
                        for (let depth = 0; depth < 6; depth++) {
                            modelCandidates.push(
                                path.join(current, 'storage', 'models', 'translate', 'madlad400-3b-int8', 'model.bin'),
                                path.join(current, 'storage', 'models', 'translate', 'madlad400-3b-int8', 'madlad400-3b-int8', 'model.bin'),
                                path.join(current, 'models', 'translate', 'madlad400-3b-int8', 'model.bin'),
                                path.join(current, 'translate', 'madlad400-3b-int8', 'model.bin'),
                                path.join(current, 'madlad400-3b-int8', 'model.bin')
                            );
                            const parent = path.dirname(current);
                            if (parent === current) break;
                            current = parent;
                        }
                    }

                    for (const cand of modelCandidates) {
                        try {
                            if (fs.existsSync(cand) && fs.statSync(cand).size >= 2000000000) {
                                translateReady = true;
                                break;
                            }
                        } catch (e) { }
                    }
                    modelsStatus['translate'] = translateReady;
                }

            }
        }));

        res.json({
            success: true,
            platform: process.platform,
            arch: process.arch,
            models: modelsStatus
        });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});


// 6.5b. Endpoint para abrir el diálogo nativo de selección de carpeta (Multiplataforma: Windows / macOS / Linux)
app.post('/api/select-folder', requireActiveLicense, (req, res) => {
    const { exec, execFile } = require('child_process');
    const platform = process.platform;

    // Resolver ruta inicial válida (Ley de Murphy: evitar fallos si la ruta previa fue eliminada)
    let targetDefault = normalizeModelsPathForPlatform(req.body && req.body.defaultPath);
    if (targetDefault && !fs.existsSync(targetDefault)) {
        let parent = path.dirname(targetDefault);
        targetDefault = '';
        while (parent && parent !== path.dirname(parent)) {
            if (fs.existsSync(parent)) {
                targetDefault = parent;
                break;
            }
            parent = path.dirname(parent);
        }
    }
    if (!targetDefault) {
        targetDefault = getTargetModelsDir();
    }

    const handleDialogResult = (err, stdout, stderr) => {
        if (err) {
            const msg = `${err.message || ''} ${stderr || ''}`.toLowerCase();
            // En macOS (-128) o Linux (exit 1 de zenity/kdialog) cuando el usuario pulsa Cancelar
            if (msg.includes('user canceled') || msg.includes('(-128)') || err.code === 1) {
                return res.json({ success: false, cancelled: true });
            }
            return res.json({ success: false, error: err.message });
        }
        let selected = (stdout || '').trim();
        // En macOS POSIX path añade '/' al final salvo en '/' raíz; normalizar sin trailing slash
        if (platform !== 'win32' && selected.length > 1 && selected.endsWith('/')) {
            selected = selected.slice(0, -1);
        }
        if (selected) {
            res.json({ success: true, path: selected });
        } else {
            res.json({ success: false, cancelled: true });
        }
    };

    if (platform === 'win32') {
        const psEscaped = targetDefault.replace(/'/g, "''");
        const psScript = `$s=New-Object -ComObject Shell.Application; $f=$s.BrowseForFolder(0, 'Selecciona la carpeta para guardar los modelos de voz', 0, '${psEscaped}'); if($f){Write-Output $f.Self.Path}`;
        execFile('powershell', ['-NoProfile', '-Command', psScript], { timeout: 60000 }, handleDialogResult);
    } else if (platform === 'darwin') {
        const osaEscaped = targetDefault.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        const osaScript = `POSIX path of (choose folder with prompt "Selecciona la carpeta para guardar los modelos" default location (POSIX file "${osaEscaped}"))`;
        execFile('osascript', ['-e', osaScript], { timeout: 60000 }, handleDialogResult);
    } else {
        execFile('zenity', [
            '--file-selection',
            '--directory',
            '--title=Selecciona la carpeta para guardar los modelos',
            `--filename=${targetDefault}/`
        ], { timeout: 60000 }, (err, stdout, stderr) => {
            if (err && err.code === 'ENOENT') {
                execFile('kdialog', ['--getexistingdirectory', targetDefault], { timeout: 60000 }, handleDialogResult);
                return;
            }
            handleDialogResult(err, stdout, stderr);
        });
    }
});

// 6.5c. Persistir inmediatamente la ruta de modelos seleccionada en models-path.json
app.post('/api/set-models-path', requireActiveLicense, (req, res) => {
    try {
        const cleanPath = normalizeModelsPathForPlatform(req.body && req.body.modelsPath);
        if (!cleanPath) {
            return res.status(400).json({ success: false, error: 'Ruta de modelos inválida' });
        }
        if (!fs.existsSync(cleanPath)) {
            fs.mkdirSync(cleanPath, { recursive: true });
        }

        const candidateDirs = [];
        if (process.env.USER_DATA_PATH) {
            candidateDirs.push(path.join(process.env.USER_DATA_PATH, 'config', 'data'));
        }
        candidateDirs.push(path.join(__dirname, '..', 'config', 'data'));

        for (const cfgDir of candidateDirs) {
            try {
                if (!fs.existsSync(cfgDir)) fs.mkdirSync(cfgDir, { recursive: true });
                const mFile = path.join(cfgDir, 'models-path.json');
                let existing = {};
                if (fs.existsSync(mFile)) {
                    try { existing = JSON.parse(fs.readFileSync(mFile, 'utf8')); } catch (_) { }
                }
                existing.modelsPath = cleanPath;
                fs.writeFileSync(mFile, JSON.stringify(existing, null, 2), 'utf8');
            } catch (_) { /* Ignorar si la ruta del bundle es de solo lectura (EROFS) */ }
        }

        res.json({ success: true, path: cleanPath });
    } catch (e) {
        console.error('❌ [SET-MODELS-PATH] Error persistiendo ruta:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

// 6.6. Endpoint para consultar info de licencia via API PHP (MySQL no es accesible directamente)
app.get('/api/license-info', async (req, res) => {
    const { key } = req.query;
    if (!key) return res.status(400).json({ error: 'license key required' });

    // Primero intentar con el token offline (ya guardado en disco tras última validación online)
    const { validateOfflineToken } = require('./license-manager');
    const hwId = generateHardwareFingerprint();
    const offlineCheck = validateOfflineToken(hwId);

    if (offlineCheck.success && offlineCheck.expirationDate) {
        const reqKey = key ? String(key).toUpperCase().trim() : '';
        const tokenKey = offlineCheck.licenseKey ? String(offlineCheck.licenseKey).toUpperCase().trim() : '';
        if (reqKey === tokenKey) {
            // Tenemos fecha guardada en el token offline — usarla directamente, formateada a español
            let formattedExp = offlineCheck.expirationDate;
            const d = new Date(formattedExp);
            if (!isNaN(d.getTime())) {
                formattedExp = d.toLocaleDateString('es-ES', {
                    year: 'numeric', month: 'long', day: 'numeric'
                });
            }
            return res.json({
                success: true,
                expires_formatted: formattedExp,
                expires_raw: offlineCheck.expirationDate,
                hw_id: hwId,
                source: 'offline_token',
                device_limit: offlineCheck.deviceLimit || 1,
                active_bindings: offlineCheck.activeBindings || 1,
                plan_type: offlineCheck.planType || 'freelance',
                payment_mode: offlineCheck.paymentMode || 'one_time',
                total_price: offlineCheck.totalPrice || 0,
                total_paid: offlineCheck.totalPaid || 0,
                license_status: offlineCheck.licenseStatus || 'active'
            });
        }
    }

    // Si no hay fecha en el token offline, intentar via API PHP
    try {
        const response = await axios.post(`${API_URL}?action=validate`, {
            license_key: key,
            hw_id: hwId
        }, getAxiosConfig({ timeout: 8000 }));

        if (response.data.success) {
            const isOneTime = response.data.payment_mode === 'one_time';
            const isCompleteRto = response.data.subscription_status === 'complete';
            const isTrial = response.data.license_status === 'trial';
            let rawExpires = response.data.expires_at;

            if (!isTrial && (isOneTime || isCompleteRto)) {
                const createdAt = response.data.created_at ? new Date(response.data.created_at) : new Date();
                const lastVal = response.data.last_online_validation;
                if (!lastVal) {
                    rawExpires = new Date(createdAt.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
                } else {
                    rawExpires = new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toISOString();
                }
            }

            if (rawExpires) {
                const formatted = new Date(rawExpires).toLocaleDateString('es-ES', {
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric'
                });
                const deviceLimit = response.data.device_limit || 1;
                const activeBindings = response.data.active_bindings || 1;
                const planType = response.data.plan_type || (deviceLimit >= 5 ? 'enterprise' : 'freelance');
                return res.json({
                    success: true,
                    expires_formatted: formatted,
                    expires_raw: rawExpires,
                    hw_id: hwId,
                    source: 'api',
                    device_limit: deviceLimit,
                    active_bindings: activeBindings,
                    plan_type: planType,
                    payment_mode: response.data.payment_mode,
                    total_price: response.data.total_price,
                    total_paid: response.data.total_paid,
                    license_status: response.data.license_status || 'active'
                });
            }
        }
        return res.json({ success: false, error: 'La API no devolvió una licencia válida' });
    } catch (e) {
        return res.status(500).json({ success: false, error: 'Sin conexión a la API remota' });
    }
});

// 7. Iniciar el Servidor Principal (Handoff a server.js en la raíz)
app.post('/api/start-main-server', requireActiveLicense, async (req, res) => {
    const { modelsPath, lang, translateEnabled } = req.body;
    const userLang = (lang || 'es').toLowerCase();
    const config = MODELS_CONFIG[userLang] || MODELS_CONFIG['es'];
    const isTranslateOn = translateEnabled !== false;
    const effectiveModelsPath = normalizeModelsPathForPlatform(modelsPath) || getTargetModelsDir();

    // Persistencia síncrona del idioma y estado de traducción (priorizando USER_DATA_PATH contra EROFS en macOS)
    const bundledConfigDir = path.join(__dirname, '..', 'config', 'data');
    const userConfigDir = process.env.USER_DATA_PATH ? path.join(process.env.USER_DATA_PATH, 'config', 'data') : null;

    let globalConfig = {};
    for (const dir of [userConfigDir, bundledConfigDir]) {
        if (!dir) continue;
        try {
            const p = path.join(dir, 'global-settings.json');
            if (fs.existsSync(p)) {
                globalConfig = JSON.parse(fs.readFileSync(p, 'utf8'));
                break;
            }
        } catch (_) { }
    }
    globalConfig.language = userLang;
    globalConfig.translateEnabled = isTranslateOn;
    const globalConfigStr = JSON.stringify(globalConfig, null, 2);

    if (userConfigDir) {
        try {
            if (!fs.existsSync(userConfigDir)) fs.mkdirSync(userConfigDir, { recursive: true });
            fs.writeFileSync(path.join(userConfigDir, 'global-settings.json'), globalConfigStr, 'utf8');
        } catch (e) {
            console.warn("⚠️ [PRE-LAUNCH HANDOFF] No se pudo escribir global-settings.json en USER_DATA_PATH:", e.message);
        }
    }
    try {
        if (!fs.existsSync(bundledConfigDir)) fs.mkdirSync(bundledConfigDir, { recursive: true });
        fs.writeFileSync(path.join(bundledConfigDir, 'global-settings.json'), globalConfigStr, 'utf8');
    } catch (_) { /* En macOS dentro de .app puede ser EROFS/EACCES; USER_DATA_PATH ya persistió la config */ }

    console.log(`🌐 [PRE-LAUNCH HANDOFF] Idioma [${userLang.toUpperCase()}] y Traducción [${isTranslateOn ? 'ON' : 'OFF'}] persistidos.`);

    // Asegurar presencia del modelo de voz para el idioma principal en segundo plano
    runAsyncDownload(userLang, effectiveModelsPath).catch(e => {
        console.warn(`⚠️ [AULMP] Error asegurando modelo para [${userLang}]:`, e.message);
    });

    // Retornamos éxito inmediatamente para que la UI sepa que debe iniciar el polling/reload
    res.json({ success: true, message: "Iniciando servidor principal de Talk-me..." });

    const { exec, execSync } = require('child_process');

    // Guardar la ruta de modelos en config/data/models-path.json (aislando USER_DATA_PATH de errores EROFS)
    const payloadStr = JSON.stringify({
        modelsPath: effectiveModelsPath,
        defaultLang: userLang,
        translateEnabled: isTranslateOn
    }, null, 2);

    if (userConfigDir) {
        try {
            if (!fs.existsSync(userConfigDir)) fs.mkdirSync(userConfigDir, { recursive: true });
            fs.writeFileSync(path.join(userConfigDir, 'models-path.json'), payloadStr, 'utf8');
        } catch (e) {
            console.error("❌ Error guardando models-path.json en USER_DATA_PATH:", e.message);
        }
    }
    try {
        if (!fs.existsSync(bundledConfigDir)) fs.mkdirSync(bundledConfigDir, { recursive: true });
        fs.writeFileSync(path.join(bundledConfigDir, 'models-path.json'), payloadStr, 'utf8');
    } catch (_) { /* Ignorar si el paquete .app es de solo lectura */ }

    console.log(`✅ Ruta de modelos guardada en models-path.json: ${effectiveModelsPath} (idioma: ${userLang}, traducción: ${isTranslateOn ? 'ON' : 'OFF'})`);

    // Ejecutamos limpieza del estabilizador antes de salir
    console.log("[STABILIZER] Limpiando sesiones previas y procesos Whisper...");
    try {
        if (process.platform === 'win32') {
            execSync('taskkill /f /im whisper-server.exe', { stdio: 'ignore' });
        } else {
            execSync('pkill -f whisper-server || true', { stdio: 'ignore' });
        }
    } catch (e) {
        // Ignorar si no está corriendo
    }
    try {
        const historyPath = path.join(__dirname, '..', 'storage', 'message-history.json');
        if (fs.existsSync(historyPath)) {
            fs.unlinkSync(historyPath);
            console.log("[STABILIZER] Historial previo message-history.json limpiado.");
        }
    } catch (e) {
        console.error("[STABILIZER] Error al borrar historial previo:", e.message);
    }

    setTimeout(() => {
        console.log("🔌 Handoff pre-launch -> main server...");

        if (process.send) {
            console.log("📡 Notificando a Electron main process (IPC) para despegue silencioso...");
            process.send({ event: 'license-validated', lang: userLang });
        } else {
            console.error("🚫 [SECURITY] Arranque directo de server.js fuera de Electron bloqueado.");
        }
    }, 500);
});

// --- PLATAFORMA ELÁSTICA DE MODELOS Y TELEMETRÍA MASTER [v70] ---


const activeDownloads = {};
const activeAbortControllers = {};
const cancelledDownloads = new Set();

app.post('/api/cancel-download', (req, res) => {
    const { model } = req.body;
    if (model) {
        cancelledDownloads.add(model);
    }
    if (activeAbortControllers[model]) {
        try {
            activeAbortControllers[model].abort();
            delete activeAbortControllers[model];
        } catch (e) { }
    }
    if (activeDownloads[model]) {
        delete activeDownloads[model];
    }
    res.json({ success: true, message: "Descarga cancelada." });
});

app.post('/api/delete-model', requireActiveLicense, async (req, res) => {
    const fsPromises = require('fs').promises;
    const { model, customPath } = req.body;
    const baseDir = customPath || path.join(__dirname, '..');
    const config = MODELS_CONFIG[model];

    if (!config) return res.status(404).json({ success: false, error: "Modelo desconocido." });

    try {
        if (config.type === 'bin') {
            const candidatePaths = [
                path.join(baseDir, config.file),
                path.join(__dirname, '..', 'storage', 'models', 'whisper', config.file),
                path.join(__dirname, 'storage', 'models', 'whisper', config.file)
            ];
            let deleted = false;
            for (const targetPath of candidatePaths) {
                try {
                    await fsPromises.access(targetPath);
                    await fsPromises.rm(targetPath, { force: true });
                    deleted = true;
                } catch (e) { }
            }
            if (deleted) {
                return res.json({ success: true, message: `Modelo ${model} eliminado.` });
            }
        } else if (model === 'translate') {
            const candidatePaths = [
                path.join(baseDir, 'translate', 'madlad400-3b-int8', 'madlad400-3b-int8'),
                path.join(baseDir, 'translate', 'madlad400-3b-int8'),
                path.join(baseDir, 'translate')
            ];
            let deleted = false;
            for (const cand of candidatePaths) {
                try {
                    const stats = await fsPromises.stat(cand);
                    if (stats.isDirectory()) {
                        await fsPromises.rm(cand, { recursive: true, force: true });
                        deleted = true;
                    }
                } catch (_) { }
            }
            // Purga defensiva de archivos temporales de descarga si hubiese quedado alguno (.zip, .tmp)
            try {
                const zipFile = path.join(baseDir, 'madlad400-3b-int8.zip');
                await fsPromises.rm(zipFile, { force: true });
            } catch (_) { }
            try {
                const tmpZip = path.join(baseDir, 'madlad400-3b-int8.zip.tmp');
                await fsPromises.rm(tmpZip, { force: true });
            } catch (_) { }

            if (deleted) {
                console.log(`🗑️ [PRE-LAUNCH] Modelo de traducción 'madlad400-3b-int8' eliminado físicamente del disco.`);
                return res.json({ success: true, message: "Modelo de traducción eliminado correctamente." });
            }
        } else {

            let files = [];
            try { files = await fsPromises.readdir(baseDir); } catch (e) { }

            const prefixes = [
                `vosk-model-small-${model}`,
                config.folder ? config.folder.split('-').slice(0, 4).join('-') : `vosk-model-small-${model}`
            ];
            const uniquePrefixes = [...new Set(prefixes)];

            for (const file of files) {
                const matches = uniquePrefixes.some(prefix => file.toLowerCase().startsWith(prefix.toLowerCase()));
                if (matches) {
                    const fullPath = path.join(baseDir, file);
                    try {
                        const stats = await fsPromises.stat(fullPath);
                        if (stats.isDirectory()) {
                            await fsPromises.rm(fullPath, { recursive: true, force: true });
                            deleted = true;
                        }
                    } catch (e) {
                        console.error(`Error eliminando subcarpeta ${file}:`, e.message);
                    }
                }
            }

            if (deleted) {
                console.log(`🗑️ [PRE-LAUNCH] Modelo '${model}' eliminado.`);
                return res.json({ success: true, message: `Modelo ${model} eliminado.` });
            }
        }
        res.status(404).json({ success: false, error: "El modelo no estaba instalado." });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/download-model', (req, res) => {
    const { model, customPath } = req.body;
    if (activeDownloads[model]) {
        return res.json({ success: true, message: "Descarga ya en curso." });
    }

    const config = MODELS_CONFIG[model];
    if (!config) return res.status(400).json({ success: false, error: "Modelo no soportado" });

    const targetDir = normalizeModelsPathForPlatform(customPath) || getTargetModelsDir();

    // M1 Pre-Flight Write Probe: Verificar permisos reales de escritura en disco
    try {
        if (!fs.existsSync(targetDir)) {
            fs.mkdirSync(targetDir, { recursive: true });
        }
        const testFile = path.join(targetDir, `.write-test-${Date.now()}.tmp`);
        fs.writeFileSync(testFile, 'ok');
        fs.unlinkSync(testFile);
    } catch (writeErr) {
        console.error(`❌ [PRE-FLIGHT WRITE PROBE FAILED] en ${targetDir}:`, writeErr.message);
        return res.status(403).json({
            success: false,
            error: `La carpeta "${targetDir}" no tiene permisos de escritura. Por favor, selecciona otra ruta en el selector.`
        });
    }

    cancelledDownloads.delete(model);
    activeDownloads[model] = {
        progress: 0,
        speed: '0 MB/s',
        status: 'downloading',
        downloaded: '0 MB',
        total: config.size
    };

    runAsyncDownload(model, targetDir);
    res.json({ success: true, message: "Proceso de descarga elástica iniciado." });
});

app.get('/api/download-progress', (req, res) => {
    res.json({ success: true, downloads: activeDownloads });
});

async function runAsyncDownload(model, customPath) {
    const downloadEntry = activeDownloads[model];
    // Refrescar manifiesto remoto FTP justo antes de descargar para tomar cualquier cambio de CDN/servidor al vuelo
    try { await syncRemoteModelsManifest(); } catch (_) { }
    if (cancelledDownloads.has(model)) return;

    const baseDir = normalizeModelsPathForPlatform(customPath) || getTargetModelsDir();
    const config = MODELS_CONFIG[model];
    if (!config) return;

    let targetPath = '';
    let isZip = config.type === 'zip';

    if (!isZip) {
        targetPath = path.join(baseDir, config.file);
    } else {
        targetPath = path.join(baseDir, config.folder || `vosk-model-small-${model}`);
    }

    const urlsToTry = [config.url];
    if (config.fallbackUrl && config.fallbackUrl !== config.url) {
        urlsToTry.push(config.fallbackUrl);
    }

    const fsPromises = require('fs').promises;
    const tempFile = isZip
        ? path.join(baseDir, `temp-${model}.zip`)
        : targetPath + '.tmp';

    let success = false;
    let lastError = null;

    for (let i = 0; i < urlsToTry.length; i++) {
        if (cancelledDownloads.has(model)) break;
        const currentUrl = urlsToTry[i];
        const isFallback = i > 0;
        if (isFallback) {
            console.warn(`🔄 [DOWNLOAD-FAILOVER] Reintentando descarga de ${model} con URL fallback: ${currentUrl}`);
            if (activeDownloads[model]) {
                activeDownloads[model].speed = 'Reintentando (Fallback)...';
            }
        } else {
            console.log(`📥 [DOWNLOAD] Iniciando descarga real de modelo ${model} desde ${currentUrl}...`);
        }

        try {
            // Asegurar limpieza de residuo previo
            try {
                if (fs.existsSync(tempFile)) {
                    await fsPromises.rm(tempFile, { force: true });
                }
            } catch (e) { }

            try { await fsPromises.mkdir(path.dirname(tempFile), { recursive: true }); } catch (e) { }

            const abortController = new AbortController();
            activeAbortControllers[model] = abortController;

            if (activeDownloads[model]) {
                activeDownloads[model].speed = 'Conectando con el servidor...';
            }

            const response = await axios({
                url: currentUrl,
                method: 'GET',
                responseType: 'stream',
                signal: abortController.signal,
                maxRedirects: 5,
                maxBodyLength: Infinity,
                maxContentLength: Infinity,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Talk.me/1.0',
                    'Accept': '*/*'
                },
                validateStatus: (status) => status === 200,
                timeout: 30000 // 30s timeout para establecimiento de conexión inicial
            });

            const writer = fs.createWriteStream(tempFile);
            const totalBytes = parseInt(response.headers['content-length'], 10) || 0;
            let downloadedBytes = 0;
            let lastTime = Date.now();
            let lastDownloaded = 0;

            if (activeDownloads[model]) {
                activeDownloads[model].total = totalBytes ? (totalBytes / (1024 * 1024)).toFixed(1) + ' MB' : config.size;
                activeDownloads[model].speed = 'Iniciando descarga...';
            }

            response.data.on('data', (chunk) => {
                downloadedBytes += chunk.length;
                const now = Date.now();
                const progress = totalBytes ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 50;

                if (activeDownloads[model]) {
                    activeDownloads[model].downloaded = (downloadedBytes / (1024 * 1024)).toFixed(1) + ' MB';
                    activeDownloads[model].progress = progress;
                }

                if (now - lastTime >= 750) {
                    const elapsed = (now - lastTime) / 1000;
                    if (elapsed > 0) {
                        const speedBytes = (downloadedBytes - lastDownloaded) / elapsed;
                        const speedMB = (speedBytes / (1024 * 1024)).toFixed(1) + ' MB/s';
                        if (activeDownloads[model]) {
                            activeDownloads[model].speed = speedMB;
                        }
                    }
                    lastTime = now;
                    lastDownloaded = downloadedBytes;
                }
            });

            await new Promise((resolve, reject) => {
                writer.on('finish', resolve);
                writer.on('error', (err) => {
                    console.error(`❌ [STREAM-WRITER-ERROR] Error escribiendo ${tempFile}:`, err.message);
                    reject(err);
                });
                response.data.on('error', (err) => {
                    console.error(`❌ [STREAM-RESPONSE-ERROR] Error de red en stream de ${currentUrl}:`, err.message);
                    try { writer.close(); } catch (e) { }
                    reject(err);
                });
                response.data.pipe(writer);
            });

            // Garantizar liberación de handle de archivo en Windows OS
            try { writer.end(); } catch (e) { }
            await new Promise(r => setTimeout(r, 300));

            // Murphy Check: Verificar que el archivo descargado tenga un tamaño real (> 500 KB)
            const fileStat = await fsPromises.stat(tempFile);
            if (fileStat.size < 500000) {
                throw new Error(`El archivo descargado está incompleto o corrupto (${fileStat.size} bytes).`);
            }

            if (!isZip) {
                console.log(`📦 [RENAME] Guardado atómico completado para binario Whisper: ${tempFile} -> ${targetPath}`);
                try {
                    if (fs.existsSync(targetPath)) {
                        fs.unlinkSync(targetPath);
                    }
                    fs.renameSync(tempFile, targetPath);
                } catch (renameErr) {
                    console.error(`❌ [RENAME] Error renombrando binario Whisper:`, renameErr.message);
                    throw renameErr;
                }
            }

            if (isZip) {
                console.log(`📦 [UNZIP] Iniciando descompresión de ${tempFile} en ${baseDir}...`);
                if (activeDownloads[model]) {
                    activeDownloads[model].status = 'unzipping';
                    activeDownloads[model].speed = 'Descomprimiendo componentes...';
                    activeDownloads[model].progress = 99;
                }

                // Si es el modelo de traducción (2.75 GB), debe extraerse a la subcarpeta 'translate/madlad400-3b-int8'
                let extractTargetDir = baseDir;
                if (model === 'translate') {
                    extractTargetDir = path.join(baseDir, 'translate', 'madlad400-3b-int8');
                    try { await fsPromises.mkdir(extractTargetDir, { recursive: true }); } catch (e) { }
                }

                let unzipped = false;

                // 1. Primer intento multiplataforma para archivos grandes (ZIP64 > 1 GB) sin límite de buffer 2 GiB
                if (fileStat.size > 1000000000) {
                    try {
                        const { execSync } = require('child_process');
                        const isWin = process.platform === 'win32';
                        const tarBin = isWin ? 'tar.exe' : 'tar';
                        console.log(`📦 [UNZIP-TAR] Ejecutando ${tarBin} nativo para ZIP64 en ${extractTargetDir}...`);
                        if (activeDownloads[model]) {
                            activeDownloads[model].speed = `Extrayendo archivo grande con ${tarBin}...`;
                        }
                        execSync(`${tarBin} -xf "${tempFile}" -C "${extractTargetDir}"`, { stdio: 'ignore', windowsHide: true });
                        unzipped = true;
                        console.log(`✅ [UNZIP-TAR] Extracción ZIP64 completada con éxito.`);
                    } catch (tarErr) {
                        if (process.platform === 'darwin') {
                            try {
                                const { execSync } = require('child_process');
                                console.log(`📦 [UNZIP-DITTO] Intentando extracción nativa macOS con ditto en ${extractTargetDir}...`);
                                if (activeDownloads[model]) {
                                    activeDownloads[model].speed = 'Extrayendo archivo grande con ditto...';
                                }
                                execSync(`/usr/bin/ditto -x -k "${tempFile}" "${extractTargetDir}"`, { stdio: 'ignore' });
                                unzipped = true;
                                console.log(`✅ [UNZIP-DITTO] Extracción con ditto completada con éxito.`);
                            } catch (dittoErr) {
                                console.warn(`⚠️ [UNZIP-DITTO] Falló ditto (${dittoErr.message}), intentando fallback...`);
                            }
                        } else {
                            console.warn(`⚠️ [UNZIP-TAR] Falló extracción tar (${tarErr.message}), intentando fallback con AdmZip...`);
                        }
                    }
                }

                // 2. Fallback estándar con AdmZip
                if (!unzipped) {
                    const AdmZip = require('adm-zip');
                    const zip = new AdmZip(tempFile);
                    zip.extractAllTo(extractTargetDir, true);
                    unzipped = true;
                    console.log(`✅ [UNZIP-ADMZIP] Extracción completada para ${model}.`);
                }

                try {
                    await fsPromises.rm(tempFile, { force: true });
                    console.log(`🗑️ [UNZIP] Archivo temporal ZIP eliminado correctamente.`);
                } catch (unlinkErr) {
                    console.warn(`⚠️ [UNZIP] No se pudo borrar el ZIP temporal ${tempFile}:`, unlinkErr.message);
                }
                console.log(`✅ [DOWNLOAD] Extracción física completada para ${model}.`);
            }

            if (activeDownloads[model]) {
                activeDownloads[model].status = 'completed';
                activeDownloads[model].progress = 100;
                activeDownloads[model].speed = 'Instalación completada';
                activeDownloads[model].downloaded = activeDownloads[model].total || '2.75 GB';
            }

            // Persistir inmediatamente la ruta efectiva en USER_DATA_PATH/config/data/models-path.json
            if (process.env.USER_DATA_PATH && baseDir) {
                try {
                    const userCfgDir = path.join(process.env.USER_DATA_PATH, 'config', 'data');
                    if (!fs.existsSync(userCfgDir)) fs.mkdirSync(userCfgDir, { recursive: true });
                    const mFile = path.join(userCfgDir, 'models-path.json');
                    let existing = {};
                    if (fs.existsSync(mFile)) {
                        try { existing = JSON.parse(fs.readFileSync(mFile, 'utf8')); } catch (_) { }
                    }
                    existing.modelsPath = baseDir;
                    if (model === 'translate' && existing.translateEnabled === undefined) {
                        existing.translateEnabled = true;
                    }
                    fs.writeFileSync(mFile, JSON.stringify(existing, null, 2), 'utf8');
                } catch (_) { }
            }

            success = true;
            break; // Salir del bucle de urls al tener éxito
        } catch (attemptErr) {
            lastError = attemptErr;
            const isCancelled = cancelledDownloads.has(model) || attemptErr.code === 'ERR_CANCELED' || attemptErr.name === 'CanceledError';
            if (!isCancelled) {
                console.error(`⚠️ [DOWNLOAD-ATTEMPT] Intento fallido para ${model} desde ${currentUrl}:`, attemptErr.message);
            }
            // Murphy Cleanup: Asegurar que el archivo temporal no quede corrupto
            try {
                if (fs.existsSync(tempFile)) {
                    await fsPromises.rm(tempFile, { force: true });
                }
            } catch (cleanupErr) { }
            if (isCancelled) {
                console.log(`🛑 [DOWNLOAD-CANCELLED] Descarga de ${model} cancelada por el usuario.`);
                break;
            }
        }
    }

    if (!success && !cancelledDownloads.has(model)) {
        console.error(`❌ [DOWNLOAD-FATAL] Fallaron todas las URLs de descarga para ${model}:`, lastError ? lastError.message : 'Desconocido');
        if (activeDownloads[model]) {
            activeDownloads[model].status = 'failed';
            activeDownloads[model].error = lastError ? lastError.message : 'Error desconocido de conexión';
        }
    }

    delete activeAbortControllers[model];

    // Retener el estado durante 60 segundos solo si sigue correspondiendo a esta instancia de descarga
    setTimeout(() => {
        if (activeDownloads[model] === downloadEntry) {
            delete activeDownloads[model];
        }
    }, 60000);
}


// Historial y Telemetrías de Auditoría
app.get('/api/session-history', (req, res) => {
    try {
        const hwId = generateHardwareFingerprint();
        const offlineCheck = validateOfflineToken(hwId);
        const activeEmail = (offlineCheck.success && offlineCheck.email) ? offlineCheck.email.toLowerCase().trim() : null;

        const storage = require('../storage/storage');
        const historyPath = storage.resolveWritablePath(path.join(__dirname, '..', 'storage', 'telemetry-queue.json'));
        if (fs.existsSync(historyPath)) {
            const raw = fs.readFileSync(historyPath, 'utf8');
            let data = [];
            try { data = JSON.parse(raw); } catch (e) { }

            if (Array.isArray(data)) {
                // Filtrar por el email del usuario activo actual
                const filteredData = data.filter(session => {
                    if (!activeEmail) return false;
                    return session.user_email && session.user_email.toLowerCase().trim() === activeEmail;
                });

                // Devolver cada campo individualmente para columnas separadas en la UI
                const formattedHistory = filteredData.map(session => ({
                    timestamp: session.timestamp_formatted || new Date(session.sessionId).toLocaleString(),
                    duration_mins: session.duration_mins || 0,
                    users_connected: session.users_connected || 0,
                    subusers_connected: session.subusers_connected || 0,
                    filters_used: session.filters_used || 0,
                    msg_count: session.msg_count || 0,
                    text_msg_count: session.text_msg_count || 0,
                    audio_msg_count: session.audio_msg_count || 0,
                    trigger_count: session.trigger_count || 0,
                    hermes_msg_count: session.hermes_msg_count || 0,
                    photos_taken: session.photos_taken || 0,
                    translations_used: Array.isArray(session.translations_used) && session.translations_used.length ? session.translations_used.join(', ') : '-',
                    languages: Array.isArray(session.languages) && session.languages.length ? session.languages.join(', ') : '-',
                    synced: session.synced || false
                }));
                return res.json({ success: true, history: formattedHistory.reverse() });
            }
        }
    } catch (e) {
        console.error("❌ Error leyendo historial de sesiones:", e.message);
    }

    // Fallback vacío
    res.json({ success: true, history: [] });
});

// 8. Recuperar Contraseña (SMTP vía Aruba API)
app.post('/api/recover-password', async (req, res) => {
    try {
        const { email, lang } = req.body;
        console.log(`🌐 [API REAL] Solicitud de recuperación de contraseña para: ${email} (Idioma: ${lang || 'es'})`);
        const response = await axios.post(`${API_URL}?action=recover_password`, { email, lang }, getAxiosConfig());
        res.status(response.data.success ? 200 : 400).json(response.data);
    } catch (error) {
        res.status(500).json({ error: "Error de conexión con Aruba MySQL." });
    }
});

// 9. Modificar Contraseña (Desde Ajustes Modular)
app.post('/api/change-password', async (req, res) => {
    try {
        const { email, oldPassword, newPassword } = req.body;
        console.log(`🌐 [API REAL] Cambio de contraseña para: ${email}`);
        const response = await axios.post(`${API_URL}?action=change_password`, { email, old_password: oldPassword, new_password: newPassword }, getAxiosConfig());
        res.status(response.data.success ? 200 : 400).json(response.data);
    } catch (error) {
        res.status(500).json({ error: "Error de conexión con Aruba MySQL." });
    }
});

// 9b. Eliminar Cuenta (Desde Ajustes Modular)
app.post('/api/delete-account', async (req, res) => {
    try {
        const { email, password } = req.body;
        console.log(`🌐 [API REAL] Eliminación de cuenta para: ${email}`);
        const response = await axios.post(`${API_URL}?action=delete_account`, { email, password }, getAxiosConfig());
        if (response.data && response.data.success) {
            clearPersistedSessionToken();
        }
        res.status(response.data.success ? 200 : 400).json(response.data);
    } catch (error) {
        res.status(500).json({ error: "Error de conexión con Aruba MySQL." });
    }
});

// 10. Consultar Expiración de Licencia en Tiempo Real (Desde Dashboard)
app.get('/api/license-expiry', async (req, res) => {
    const licenseKey = req.query.licenseKey;
    if (!licenseKey) return res.status(400).json({ success: false, error: "Falta licenseKey" });

    try {
        let rawExpiry = null;
        try {
            const apiRes = await axios.post(
                'https://www.talk-me.app/talkme_api.php?action=get_license_expiry',
                { license_key: licenseKey },
                getAxiosConfig({ timeout: 5000 })
            );
            if (apiRes.data && apiRes.data.success && apiRes.data.expires_at) {
                rawExpiry = apiRes.data.expires_at;
            }
        } catch (_) {}
        if (rawExpiry) {
            const expirationDate = new Date(rawExpiry).toLocaleDateString('es-ES', {
                year: 'numeric',
                month: 'long',
                day: 'numeric'
            });
            return res.json({ success: true, expiration_date: expirationDate });
        }

        // Fallback offline token expiry
        const { generateHardwareFingerprint } = require('./mac-fingerprint');
        const hwId = generateHardwareFingerprint();
        const { validateOfflineToken } = require('./license-manager');
        const offlineCheck = validateOfflineToken(hwId);
        if (offlineCheck.success && offlineCheck.expirationDate) {
            const reqKey = licenseKey ? String(licenseKey).toUpperCase().trim() : '';
            const tokenKey = offlineCheck.licenseKey ? String(offlineCheck.licenseKey).toUpperCase().trim() : '';
            if (reqKey === tokenKey) {
                return res.json({ success: true, expiration_date: offlineCheck.expirationDate });
            }
        }

        res.json({ success: false, error: "No se pudo recuperar la fecha" });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});


const serverInstance = app.listen(PORT, '127.0.0.1', async () => {
    console.log(`🚀 Servidor de Launchpad independiente en http://127.0.0.1:${PORT}`);
    // Cargar cache/manifiesto remoto de modelos sin bloquear el arranque
    syncRemoteModelsManifest().catch(() => { });
    try {
        const hwId = generateHardwareFingerprint();
        const TOKEN_PATH = resolvePrelaunchWritablePath('local_license.tok');
        const hasLocalToken = fs.existsSync(TOKEN_PATH);

        // Si el equipo local fue desvinculado (no hay local_license.tok), liberar de forma atómica y segura el slot exclusivo de este hwId en Aruba
        if (!hasLocalToken && hwId) {
            await forceReleaseHardwareSlotOnAruba(hwId);
        }
    } catch (e) {
        console.warn("⚠️ [STARTUP-RECONCILE] Aviso no crítico en reconciliación inicial:", e.message);
    }
});
