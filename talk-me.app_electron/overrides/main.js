const { app, BrowserWindow, session, ipcMain, dialog, Menu, shell, systemPreferences, powerSaveBlocker } = require('electron');
const { spawn, fork } = require('child_process');
const path = require('path');
const net = require('net');
const fs = require('fs');
const crypto = require('crypto');

// Habilitar los atajos de teclado estándar de edición (copiar, pegar, etc.) de forma limpia
const template = [
    {
        label: 'Edit',
        submenu: [
            { role: 'undo', label: 'Deshacer' },
            { role: 'redo', label: 'Rehacer' },
            { type: 'separator' },
            { role: 'cut', label: 'Cortar' },
            { role: 'copy', label: 'Copiar' },
            { role: 'paste', label: 'Pegar' },
            { role: 'selectAll', label: 'Seleccionar todo' }
        ]
    }
];
const menu = Menu.buildFromTemplate(template);
Menu.setApplicationMenu(menu);

// CONTROL DE INSTANCIA ÚNICA
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
    console.warn("⚠️ Ya hay otra instancia de la aplicación ejecutándose. Cerrando...");
    app.quit();
    process.exit(0);
}

let launcherProcess = null;
let serverProcess = null;
let mainWindow = null;
let allocatedPort = 3000; // Se escaneará dinámicamente
let powerSaveBlockerId = null;
const electronHostToken = 'talkme_desktop_' + crypto.randomBytes(32).toString('hex');
const portableDir = process.env.PORTABLE_EXECUTABLE_DIR || (process.env.PORTABLE_DIR || '');

app.on('second-instance', (event, commandLine, workingDirectory) => {
    if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
    }
});

// Autodiagnóstico de permisos para evitar bloqueos silenciosos de Windows Defender/Antivirus
function testWritePermissions() {
    const userData = app.getPath('userData');
    const testFile = path.join(userData, '.write_test');
    try {
        fs.writeFileSync(testFile, 'test', 'utf8');
        fs.unlinkSync(testFile);
        return true;
    } catch (e) {
        dialog.showErrorBox(
            "Error de Permisos de Escritura",
            `Talk.me no puede escribir en su directorio de datos:\n${userData}\n\nDetalles: ${e.message}\n\nPor favor, añada esta aplicación a la lista de exclusiones de su Antivirus o desactive temporalmente el Control de Acceso a Carpetas de Windows Defender.`
        );
        app.quit();
        return false;
    }
}

// Helper experto para escanear y encontrar el primer puerto libre a partir del base
function findFreePort(basePort, callback) {
    const server = net.createServer();
    server.listen(basePort, () => {
        const port = server.address().port;
        server.close(() => {
            callback(port);
        });
    });
    server.on('error', () => {
        findFreePort(basePort + 1, callback);
    });
}

function loadUrlWhenReady(url, attempts = 0) {
    if (attempts > 30) {
        console.error(`[ELECTRON] Server failed to start after 30 attempts at ${url}`);
        return;
    }

    const client = url.startsWith('https:') ? require('https') : require('http');
    const options = url.startsWith('https:') ? { rejectUnauthorized: false } : {};
    
    client.get(url, options, (res) => {
        console.log(`[ELECTRON] Server is ready (status: ${res.statusCode}). Loading page...`);
        if (mainWindow) {
            mainWindow.loadURL(url);
            // Red de seguridad incondicional: forzar visualización si ready-to-show tarda
            setTimeout(() => {
                if (mainWindow && !mainWindow.isVisible()) {
                    console.log('[ELECTRON] Forzando visibilidad de ventana principal (Fallback de seguridad)...');
                    mainWindow.show();
                    mainWindow.focus();
                }
            }, 800);
        }
    }).on('error', (err) => {
        // Reintentar si falla la conexión
        setTimeout(() => loadUrlWhenReady(url, attempts + 1), 500);
    });
}

function getChildBinary() {
    // 0. Prioridad absoluta: Binario Node.js standalone empaquetado dentro del bundle (ABI 100% compatible con ffi-napi/vosk)
    const bundledNode = path.join(__dirname, 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
    try {
        if (fs.existsSync(bundledNode)) return bundledNode;
    } catch (_) {}

    // 1. Probar binario 'node' en el PATH del sistema
    try {
        const { execSync } = require('child_process');
        execSync('node -v', { stdio: 'ignore' });
        return 'node';
    } catch (e) {}

    // 2. En macOS, comprobar rutas canónicas de Homebrew e instaladores estándar
    if (process.platform === 'darwin') {
        const macNodePaths = [
            '/opt/homebrew/bin/node', // Apple Silicon M1/M2/M3/M4
            '/usr/local/bin/node',    // Intel x86_64 Mac
            '/usr/bin/node'
        ];
        for (const candidate of macNodePaths) {
            try {
                if (fs.existsSync(candidate)) return candidate;
            } catch (_) {}
        }
    }

    // 3. Fallback controlado a process.execPath (Electron) o 'node'
    return app.isPackaged ? process.execPath : 'node';
}

let processLogRotated = false;

/**
 * [v60.FASE4] Rotación defensiva de process_logs.txt al arrancar la app.
 * Si supera maxBytes (5 MB), rota hasta maxBackups (3 copias: .1, .2, .3) y limpia el activo.
 */
function rotateProcessLogIfNeeded(logPath, maxBytes = 5 * 1024 * 1024, maxBackups = 3) {
    if (processLogRotated || !logPath) return false;
    processLogRotated = true;
    try {
        if (!fs.existsSync(logPath)) return false;
        const stats = fs.statSync(logPath);
        if (!stats || stats.size < maxBytes) return false;

        const dir = path.dirname(logPath);
        const ext = path.extname(logPath);
        const base = path.basename(logPath, ext);
        const backupPath = (n) => path.join(dir, `${base}.${n}${ext}`);

        const oldest = backupPath(maxBackups);
        if (fs.existsSync(oldest)) {
            try { fs.unlinkSync(oldest); } catch (_) { }
        }
        for (let i = maxBackups - 1; i >= 1; i--) {
            const src = backupPath(i);
            const dst = backupPath(i + 1);
            if (fs.existsSync(src)) {
                try { fs.renameSync(src, dst); } catch (_) { }
            }
        }
        fs.renameSync(logPath, backupPath(1));
        return true;
    } catch (e) {
        // Regla 5 (Ley de Murphy): nunca bloquear el arranque por un fallo de rotación de logs
        return false;
    }
}

function startLauncher() {
    const logPath = path.join(app.getPath('userData'), 'process_logs.txt');
    rotateProcessLogIfNeeded(logPath);
    const logStream = fs.createWriteStream(logPath, { flags: 'a' });
    logStream.write(`\n=== START LAUNCHER AT ${new Date().toISOString()} ===\n`);

    const childBinary = getChildBinary();
    const isElectronFallback = (childBinary === process.execPath);
    const appNodeModules = path.join(__dirname, 'node_modules');
    const existingNodePath = process.env.NODE_PATH ? (appNodeModules + path.delimiter + process.env.NODE_PATH) : appNodeModules;

    launcherProcess = spawn(childBinary, [path.join(__dirname, 'pre-launch', 'launcher-server.js')], {
        env: {
            ...process.env,
            NODE_PATH: existingNodePath,
            ELECTRON_RUN_AS_NODE: '1',
            TALKME_NATIVE_AUDIO: process.env.TALKME_NATIVE_AUDIO || '1',
            IS_ELECTRON_FALLBACK: isElectronFallback ? '1' : '0',
            USER_DATA_PATH: app.getPath('userData'),
            PORT: allocatedPort,
            ELECTRON_HOST_TOKEN: electronHostToken,
            TALKME_PACKAGED: app.isPackaged ? '1' : '0',
            PORTABLE_DIR: portableDir,
            PORTABLE_EXECUTABLE_DIR: portableDir
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true
    });
 
    launcherProcess.stdout.on('data', (data) => {
        logStream.write(`[LAUNCHER OUT] ${data}`);
    });
    launcherProcess.stderr.on('data', (data) => {
        logStream.write(`[LAUNCHER ERR] ${data}`);
    });
 
    launcherProcess.on('message', (msg) => {
        if (msg && msg.event === 'license-validated') {
            // Verificación independiente de sello offline ECDSA-v2 antes de autorizar el arranque del servidor principal
            try {
                process.env.USER_DATA_PATH = app.getPath('userData');
                const { validateOfflineToken } = require('./pre-launch/license-manager');
                const { generateHardwareFingerprint } = require('./pre-launch/mac-fingerprint');
                const hwId = generateHardwareFingerprint();
                const offlineCheck = validateOfflineToken(hwId);
                if (!offlineCheck || !offlineCheck.success) {
                    logStream.write(`❌ [SECURITY] Arranque de server.js denegado en main.js: ${(offlineCheck && offlineCheck.error) || 'Licencia no válida'}\n`);
                    return;
                }
            } catch (secErr) {
                logStream.write(`❌ [SECURITY] Error validando licencia en main.js: ${secErr.message}\n`);
                return;
            }
            logStream.write('✅ Licencia validada. Deteniendo Launcher y levantando Chat Server...\n');
            cleanupSubprocesses(); // Saneamiento total antes de levantar el nuevo
            const targetLang = (msg && msg.lang) ? msg.lang : '';
            setTimeout(() => {
                startChatServer(targetLang);
            }, 1000); // Retardo de seguridad de 1 segundo para permitir al sistema operativo liberar el puerto 3000
        }
    });
}
 
function startChatServer(targetLang = '') {
    const logPath = path.join(app.getPath('userData'), 'process_logs.txt');
    rotateProcessLogIfNeeded(logPath);
    const logStream = fs.createWriteStream(logPath, { flags: 'a' });
    logStream.write(`\n=== START SERVER AT ${new Date().toISOString()} ===\n`);
 
    // Si no vino en el mensaje IPC, consultar models-path.json persistido en AppData como salvaguarda defensiva
    let selectedLang = (targetLang || '').trim().toLowerCase();
    if (!selectedLang) {
        try {
            const modelsPathFile = path.join(app.getPath('userData'), 'config', 'data', 'models-path.json');
            if (fs.existsSync(modelsPathFile)) {
                const conf = JSON.parse(fs.readFileSync(modelsPathFile, 'utf8'));
                if (conf && conf.defaultLang) selectedLang = conf.defaultLang.toLowerCase();
            }
        } catch (e) { }
    }
    if (!selectedLang) selectedLang = 'es';

    const childBinary = getChildBinary();
    const isElectronFallback = (childBinary === process.execPath);
    let spawnBin = childBinary;
    let spawnArgs = [path.join(__dirname, 'server.js')];
    const appNodeModules = path.join(__dirname, 'node_modules');
    const existingNodePath = process.env.NODE_PATH ? (appNodeModules + path.delimiter + process.env.NODE_PATH) : appNodeModules;
    const launchAuthToken = crypto.randomBytes(32).toString('hex');

    serverProcess = spawn(spawnBin, spawnArgs, {
        env: {
            ...process.env,
            NODE_PATH: existingNodePath,
            ELECTRON_RUN_AS_NODE: '1',
            TALKME_NATIVE_AUDIO: process.env.TALKME_NATIVE_AUDIO || '1',
            IS_ELECTRON_FALLBACK: isElectronFallback ? '1' : '0',
            USER_DATA_PATH: app.getPath('userData'),
            PORT: allocatedPort,
            ELECTRON_HOST_TOKEN: electronHostToken,
            TALKME_LAUNCH_TOKEN: launchAuthToken,
            TALKME_PACKAGED: app.isPackaged ? '1' : '0',
            PORTABLE_DIR: portableDir,
            PORTABLE_EXECUTABLE_DIR: portableDir
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true
    });

    const currentServerProc = serverProcess;
    currentServerProc.on('message', (msg) => {
        if (msg && msg.event === 'launch-handshake-challenge' && typeof msg.nonce === 'string' && msg.nonce.length >= 16) {
            try {
                const proof = crypto.createHmac('sha256', launchAuthToken).update(msg.nonce).digest('hex');
                if (currentServerProc && currentServerProc.connected) {
                    currentServerProc.send({ event: 'launch-handshake-response', nonce: msg.nonce, proof });
                }
            } catch (hsErr) {
                logStream.write(`[SECURITY] Error en handshake IPC con server.js: ${hsErr.message}\n`);
            }
        }
    });

    serverProcess.stdout.on('data', (data) => {
        logStream.write(`[SERVER OUT] ${data}`);
    });
    serverProcess.stderr.on('data', (data) => {
        logStream.write(`[SERVER ERR] ${data}`);
    });
    currentServerProc.on('exit', (code, signal) => {
        logStream.write(`[SERVER EXITED] code: ${code}, signal: ${signal}\n`);
        console.error(`⚠️ [ELECTRON] El proceso server.js finalizó (code: ${code}, signal: ${signal})`);
        if (code !== 0 && !app.isQuitting && !currentServerProc._intentionallyKilled) {
            dialog.showErrorBox(
                "Error en el Servidor de Chat",
                `El servidor principal de Talk.me se ha cerrado inesperadamente (código: ${code}, señal: ${signal || 'ninguna'}).\nConsulte el archivo process_logs.txt en su carpeta de datos para más detalles.`
            );
        }
    });

    // Esperar de forma dinámica y robusta a que el puerto responda conservando el idioma y hostToken
    loadUrlWhenReady(`https://localhost:${allocatedPort}/?lang=${encodeURIComponent(selectedLang)}&transitioning=true&hostToken=${encodeURIComponent(electronHostToken)}`);
}

function isWindowFullScreen(win) {
    if (!win || win.isDestroyed()) return false;
    return win.isFullScreen();
}

function setWindowFullScreen(win, flag) {
    if (!win || win.isDestroyed()) return;
    win.setFullScreen(Boolean(flag));
}

function createWindow() {
    // Abortar lanzamiento si el antivirus tiene bloqueada la carpeta AppData
    if (!testWritePermissions()) return;

    mainWindow = new BrowserWindow({
        width: 1280,
        height: 720,
        ...(process.platform === 'darwin'
            ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 12 } }
            : { frame: false }), // En Windows/Linux sin marcos nativos; en macOS semáforos nativos a la izquierda sobre fondo oscuro
        show: false, // Ocultar al iniciar hasta que el contenido esté listo
        icon: process.platform === 'win32' 
            ? path.join(__dirname, 'icon.ico') 
            : path.join(__dirname, 'public', 'favicon', 'favicon_2.png'), // Icono optimizado multi-resolución para barra de tareas
        backgroundColor: '#100e1e', // Evita el destello blanco
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            autoplayPolicy: 'no-user-gesture-required',
            backgroundThrottling: false
        }
    });

    const isLocalUrl = (url) => {
        const prefixes = [
            `https://localhost:${allocatedPort}`,
            `https://127.0.0.1:${allocatedPort}`,
            `http://localhost:${allocatedPort}`,
            `http://127.0.0.1:${allocatedPort}`
        ];
        return prefixes.some(prefix => url.startsWith(prefix));
    };

    const isTrustedSender = (event) => {
        const senderUrl = event && event.senderFrame ? event.senderFrame.url : '';
        return typeof senderUrl === 'string' && isLocalUrl(senderUrl);
    };

    // Interceptar apertura de nuevas ventanas (links con target="_blank" o Stripe checkout)
    // para forzar que se abran en el navegador web predeterminado del sistema operativo.
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (!isLocalUrl(url) && (url.startsWith('https://') || url.startsWith('http://'))) {
            shell.openExternal(url);
        }
        return { action: 'deny' };
    });

    // Interceptar navegaciones accidentales de links externos dentro de la ventana principal
    mainWindow.webContents.on('will-navigate', (event, url) => {
        if (!isLocalUrl(url) && url.startsWith('http')) {
            event.preventDefault();
            shell.openExternal(url);
        }
    });


    // Mostrar ventana de manera fluida y suave una vez que esté lista para presentarse
    mainWindow.once('ready-to-show', () => {
        mainWindow.maximize();
        mainWindow.show();
        mainWindow.focus();
    });

    mainWindow.on('enter-full-screen', () => {
        mainWindow.webContents.send('fullscreen-change', true);
    });

    mainWindow.on('leave-full-screen', () => {
        mainWindow.webContents.send('fullscreen-change', false);
        mainWindow.webContents.send('maximize-change', mainWindow.isMaximized());
    });

    mainWindow.webContents.on('did-finish-load', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('fullscreen-change', isWindowFullScreen(mainWindow));
            mainWindow.webContents.send('maximize-change', mainWindow.isMaximized());
        }
    });

    mainWindow.on('maximize', () => {
        mainWindow.webContents.send('maximize-change', true);
    });

    mainWindow.on('unmaximize', () => {
        mainWindow.webContents.send('maximize-change', false);
    });

    // Ignorar errores de certificados SSL auto-firmados en localhost
    app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
        if (url.startsWith('https://localhost:') || url.startsWith('https://127.0.0.1:')) {
            event.preventDefault();
            callback(true); // Permitido de forma segura para red interna local
        } else {
            callback(false);
        }
    });

    // Registro de listeners de la cabecera personalizada de ventana (IPC)
    ipcMain.on('window-minimize', (event) => {
        if (!isTrustedSender(event)) return;
        if (mainWindow) mainWindow.minimize();
    });
    ipcMain.on('window-maximize-cycle', (event) => {
        if (!isTrustedSender(event)) return;
        if (mainWindow) {
            if (isWindowFullScreen(mainWindow)) {
                setWindowFullScreen(mainWindow, false);
                mainWindow.unmaximize();
            } else if (mainWindow.isMaximized()) {
                setWindowFullScreen(mainWindow, true);
            } else {
                mainWindow.maximize();
            }
        }
    });
    ipcMain.on('window-fullscreen', (event) => {
        if (!isTrustedSender(event)) return;
        if (mainWindow) {
            setWindowFullScreen(mainWindow, !isWindowFullScreen(mainWindow));
        }
    });
    ipcMain.on('window-close', (event) => {
        if (!isTrustedSender(event)) return;
        if (mainWindow) mainWindow.close();
    });
    ipcMain.on('copy-clipboard', (event, text) => {
        if (!isTrustedSender(event) || typeof text !== 'string') return;
        require('electron').clipboard.writeText(text);
    });

    // Soporte para tecla F11 y Escape en pantalla completa
    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && input.key === 'F11') {
            setWindowFullScreen(mainWindow, !isWindowFullScreen(mainWindow));
            event.preventDefault();
        } else if (input.type === 'keyDown' && input.key === 'Escape' && isWindowFullScreen(mainWindow)) {
            setWindowFullScreen(mainWindow, false);
            event.preventDefault();
        }
    });

    // Sincronización nativa del silenciado de audio en Chromium
    ipcMain.on('set-audio-muted', (event, isMuted) => {
        if (!isTrustedSender(event)) return;
        if (mainWindow && mainWindow.webContents) {
            const mutedFlag = Boolean(isMuted);
            mainWindow.webContents.setAudioMuted(mutedFlag);
            console.log(`🔇 [ELECTRON] Silenciado de audio cambiado a: ${mutedFlag}`);
        }
    });


    ipcMain.handle('get-license-key', async (event) => {
        if (!isTrustedSender(event)) return '';
        try {
            const { validateOfflineToken } = require('./pre-launch/license-manager');
            const { generateHardwareFingerprint } = require('./pre-launch/mac-fingerprint');
            const hwId = generateHardwareFingerprint();
            const offlineCheck = validateOfflineToken(hwId);
            return offlineCheck.licenseKey || '';
        } catch (e) {
            console.error('Error in get-license-key IPC handler:', e);
            return '';
        }
    });

    ipcMain.handle('select-folder-dialog', async (event, requestedDefaultPath) => {
        if (!isTrustedSender(event)) return null;
        try {
            let resolvedDefault = '';
            if (requestedDefaultPath && typeof requestedDefaultPath === 'string') {
                const trimmed = requestedDefaultPath.trim();
                const isWinPathOnUnix = process.platform !== 'win32' && /^[a-zA-Z]:[\\/]/.test(trimmed);
                if (trimmed && !isWinPathOnUnix) {
                    if (fs.existsSync(trimmed)) {
                        resolvedDefault = trimmed;
                    } else {
                        let parent = path.dirname(trimmed);
                        while (parent && parent !== path.dirname(parent)) {
                            if (fs.existsSync(parent)) {
                                resolvedDefault = parent;
                                break;
                            }
                            parent = path.dirname(parent);
                        }
                    }
                }
            }
            if (!resolvedDefault) {
                const defaultModelsDir = path.join(app.getPath('userData'), 'models');
                try {
                    if (!fs.existsSync(defaultModelsDir)) {
                        fs.mkdirSync(defaultModelsDir, { recursive: true });
                    }
                    resolvedDefault = defaultModelsDir;
                } catch (_) {
                    resolvedDefault = app.getPath('home');
                }
            }

            const dialogOpts = {
                title: 'Selecciona la carpeta para guardar los modelos',
                defaultPath: resolvedDefault,
                properties: ['openDirectory', 'createDirectory']
            };
            const targetWin = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : undefined;
            const result = targetWin
                ? await dialog.showOpenDialog(targetWin, dialogOpts)
                : await dialog.showOpenDialog(dialogOpts);

            if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
                return null;
            }
            return result.filePaths[0];
        } catch (e) {
            console.error('Error in select-folder-dialog IPC handler:', e);
            return null;
        }
    });

    session.defaultSession.setCertificateVerifyProc((request, callback) => {
        if (request && (request.hostname === 'localhost' || request.hostname === '127.0.0.1')) {
            return callback(0); // Aceptar certificado local auto-firmado en todos los subrecursos (AudioWorklet, Worker, WS)
        }
        return callback(-3); // Verificación estándar de Chromium para hosts externos
    });

    const allowedPermissions = ['media', 'midi', 'midiSysex', 'notifications', 'pointerLock'];

    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
        const wcUrl = webContents ? webContents.getURL() : '';
        if (allowedPermissions.includes(permission) && isLocalUrl(wcUrl)) {
            return callback(true);
        }
        return callback(false);
    });

    session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
        const originToCheck = requestingOrigin || (webContents ? webContents.getURL() : '');
        return allowedPermissions.includes(permission) && isLocalUrl(originToCheck);
    });

    // Escaneo dinámico de puertos antes de levantar el Launcher
    findFreePort(3000, (freePort) => {
        allocatedPort = freePort;
        console.log(`📡 Puerto libre asignado al ecosistema Talk.me: ${allocatedPort}`);
        startLauncher();
        
        // Esperar de forma dinámica y robusta a que el launcher esté listo
        loadUrlWhenReady(`http://localhost:${allocatedPort}`);
    });
}

app.whenReady().then(async () => {
    // Fijar USER_DATA_PATH una sola vez antes de cualquier require de license-manager / storage
    process.env.USER_DATA_PATH = app.getPath('userData');
    // [v60.MAC-APPNAP] Evitar que macOS App Nap congele timers de audio, SMPTE o triggers OSC en segundo plano
    try {
        if (powerSaveBlocker && typeof powerSaveBlocker.start === 'function') {
            powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
        }
    } catch (_) { }
    // [v60.MAC-MIC] Solicitar permiso de micrófono a nivel de SO (TCC) en macOS
    if (process.platform === 'darwin' && systemPreferences && typeof systemPreferences.askForMediaAccess === 'function') {
        try {
            await systemPreferences.askForMediaAccess('microphone');
        } catch (_) { }
    }
    try {
        // [v60.HSTS-HEAL] Purgar estado HSTS persistido para evitar que Chromium fuerce HTTPS sobre el Launcher HTTP (localhost)
        const hstsFile = path.join(app.getPath('userData'), 'TransportSecurity');
        if (fs.existsSync(hstsFile)) {
            fs.unlinkSync(hstsFile);
            console.log('🧹 [ELECTRON] Archivo TransportSecurity (HSTS) purgado al arrancar.');
        }
    } catch (_) { }
    try {
        await session.defaultSession.clearCache();
        console.log('🧹 [ELECTRON] Caché HTTP de Chromium purgada al arrancar.');
    } catch (e) {
        console.warn('⚠️ [ELECTRON] No se pudo limpiar caché HTTP:', e.message);
    }
    createWindow();
});

function cleanupSubprocesses() {
    console.log('[ELECTRON] Cleaning up subprocesses...');
    if (launcherProcess) {
        launcherProcess._intentionallyKilled = true;
        try { launcherProcess.kill('SIGKILL'); } catch (e) {}
        launcherProcess = null;
    }
    if (serverProcess) {
        serverProcess._intentionallyKilled = true;
        try { serverProcess.kill('SIGKILL'); } catch (e) {}
        serverProcess = null;
    }
}

app.on('window-all-closed', () => {
    app.isQuitting = true;
    cleanupSubprocesses();
    app.quit();
});

app.on('will-quit', () => {
    app.isQuitting = true;
    cleanupSubprocesses();
});

app.on('before-quit', () => {
    app.isQuitting = true;
    cleanupSubprocesses();
});
