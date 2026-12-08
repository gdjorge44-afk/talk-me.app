/**
 * 🌍 Babel Translation Daemon - Resiliencia Fase 1 (v60.910)
 *
 * Basado en CTranslate2 C++ nativo (Google MADLAD-400-3B cuantizado INT8).
 * Contrato técnico cerrado (26-11-19):
 * 1. Resolución elástica de modelo/binario sin caché de disponibilidad (_hasAvailableBinaryAndModel).
 * 2. Máquina de estados de 12 estados con serialización estricta inFlightTask y drenaje de stdout tardío.
 * 3. TTL de cola activo (Opción A desde enqueuedAt, descontando tiempo de init()).
 * 4. Separación estricta settleOnce (respuesta al llamador) vs _releaseInFlight (slot y hardKillTimer).
 * 5. Hard-kill breaker acotado [18s..28s], rate limit 3/h en ventana deslizante y circuit breaker manual/reinicio.
 * 6. Apagado simétrico Windows/POSIX (QUIT -> 3s grace -> SIGKILL/TerminateProcess) con 0 zombis.
 * 7. Contrato estructurado translateWithMeta() + wrapper retrocompatible translate().
 */

const { spawn } = require('child_process');
const path = require('path');
const readline = require('readline');
const os = require('os');
const fs = require('fs');

function sanitizePreview(text) {
    return String(text || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 40);
}

function parsePositiveIntEnv(envValue, fallback) {
    const parsed = parseInt(envValue, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function isValidModelDir(dirPath) {
    if (!dirPath || !fs.existsSync(dirPath)) return false;
    const modelBin = path.join(dirPath, 'model.bin');
    try {
        if (fs.existsSync(modelBin)) {
            const stat = fs.statSync(modelBin);
            return stat.isFile() && stat.size > 100000000; // >100 MB garantiza que no es un stub o archivo corrupto
        }
    } catch (_) { }
    return false;
}

function resolveModelDir() {
    const candidateDirs = [];
    const isWin = process.platform === 'win32';
    const isValidNativePath = (p) => p && typeof p === 'string' && (isWin || !/^[a-zA-Z]:[\\/]/.test(p));

    // 0. Entorno Portable (PORTABLE_DIR inyectado por Electron o PORTABLE_EXECUTABLE_DIR de electron-builder)
    const portableDir = process.env.PORTABLE_DIR || process.env.PORTABLE_EXECUTABLE_DIR;
    if (portableDir) {
        candidateDirs.push(path.join(portableDir, 'storage', 'models', 'translate', 'madlad400-3b-int8', 'madlad400-3b-int8'));
        candidateDirs.push(path.join(portableDir, 'storage', 'models', 'translate', 'madlad400-3b-int8'));
        candidateDirs.push(path.join(portableDir, 'models', 'translate', 'madlad400-3b-int8'));
    }

    // 1. models-path.json en USER_DATA_PATH y en la raíz del proyecto (configurado por usuario)
    const pathFiles = [];
    if (process.env.USER_DATA_PATH) {
        pathFiles.push(path.join(process.env.USER_DATA_PATH, 'config', 'data', 'models-path.json'));
    }
    pathFiles.push(path.join(__dirname, '..', '..', 'config', 'data', 'models-path.json'));

    for (const pathFile of pathFiles) {
        try {
            if (fs.existsSync(pathFile)) {
                const data = JSON.parse(fs.readFileSync(pathFile, 'utf8'));
                if (data && isValidNativePath(data.modelsPath)) {
                    candidateDirs.push(path.join(data.modelsPath, 'translate', 'madlad400-3b-int8', 'madlad400-3b-int8'));
                    candidateDirs.push(path.join(data.modelsPath, 'translate', 'madlad400-3b-int8'));
                    candidateDirs.push(path.join(data.modelsPath, 'translate'));
                    candidateDirs.push(path.join(data.modelsPath, 'madlad400-3b-int8', 'madlad400-3b-int8'));
                    candidateDirs.push(path.join(data.modelsPath, 'madlad400-3b-int8'));
                }
            }
        } catch (_) { }
    }

    // 2. Ruta estándar de instalación multiplataforma (AppData / macOS Application Support / Linux .config + USER_DATA_PATH)
    if (isWin) {
        candidateDirs.push('C:\\TalkMe\\Models\\translate\\madlad400-3b-int8\\madlad400-3b-int8');
        candidateDirs.push('C:\\TalkMe\\Models\\translate\\madlad400-3b-int8');
    }
    const appData = process.env.APPDATA || (isWin
        ? path.join(os.homedir(), 'AppData', 'Roaming')
        : (process.platform === 'darwin'
            ? path.join(os.homedir(), 'Library', 'Application Support')
            : path.join(os.homedir(), '.config')));
    candidateDirs.push(path.join(appData, 'Talk-me', 'models', 'translate', 'madlad400-3b-int8', 'madlad400-3b-int8'));
    candidateDirs.push(path.join(appData, 'Talk-me', 'models', 'translate', 'madlad400-3b-int8'));
    candidateDirs.push(path.join(appData, 'Talk-me', 'models', 'translate'));

    if (process.env.USER_DATA_PATH) {
        candidateDirs.push(path.join(process.env.USER_DATA_PATH, 'models', 'translate', 'madlad400-3b-int8', 'madlad400-3b-int8'));
        candidateDirs.push(path.join(process.env.USER_DATA_PATH, 'models', 'translate', 'madlad400-3b-int8'));
        candidateDirs.push(path.join(process.env.USER_DATA_PATH, 'models', 'translate'));
    }

    // 3. Ruta relativa interna local (con y sin anidación)
    candidateDirs.push(path.resolve(__dirname, '..', '..', 'storage', 'models', 'translate', 'madlad400-3b-int8', 'madlad400-3b-int8'));
    candidateDirs.push(path.resolve(__dirname, '..', '..', 'storage', 'models', 'translate', 'madlad400-3b-int8'));

    // 4. Escaneo ascendente defensivo (hasta 6 niveles) para staging o empaquetado
    let checkDir = path.resolve(__dirname, '..', '..');
    for (let i = 0; i < 6; i++) {
        candidateDirs.push(path.join(checkDir, 'storage', 'models', 'translate', 'madlad400-3b-int8', 'madlad400-3b-int8'));
        candidateDirs.push(path.join(checkDir, 'storage', 'models', 'translate', 'madlad400-3b-int8'));
        const parentDir = path.dirname(checkDir);
        if (parentDir === checkDir) break;
        checkDir = parentDir;
    }

    for (const cand of candidateDirs) {
        if (isValidModelDir(cand)) {
            return cand;
        }
    }

    return path.resolve(__dirname, '..', '..', 'storage', 'models', 'translate', 'madlad400-3b-int8');
}

function resolveBinaryPath() {
    const isWin = process.platform === 'win32';
    const binName = isWin ? 'madlad-translator.exe' : 'madlad-translator';
    const defaultBin = path.resolve(__dirname, '..', '..', 'bin', 'translate', 'Release', binName);
    if (fs.existsSync(defaultBin)) return defaultBin;

    let checkDir = path.resolve(__dirname, '..', '..');
    for (let i = 0; i < 6; i++) {
        const candidate = path.join(checkDir, 'bin', 'translate', 'Release', binName);
        if (fs.existsSync(candidate)) {
            return candidate;
        }
        const parentDir = path.dirname(checkDir);
        if (parentDir === checkDir) break;
        checkDir = parentDir;
    }

    return defaultBin;
}

class MadladDaemon {
    constructor(options = {}) {
        this.process = null;
        this.rl = null;
        this.isReady = false;
        this.isInitializing = false;
        this.isRespawning = false;
        this.circuitOpen = false;
        this._initPromise = null;

        // Serialización estricta: como máximo 1 tarea en vuelo + MAX_QUEUE_SIZE en PENDING
        this.inFlightTask = null;
        this.queue = [];
        this.requestId = 0;

        // Constantes contractuales (sobreescribibles por env o constructor para tests)
        this.MAX_QUEUE_SIZE = options.maxQueueSize || parsePositiveIntEnv(process.env.TALKME_MADLAD_MAX_QUEUE_SIZE, 3);
        this.MAX_QUEUE_WAIT_MS = options.maxQueueWaitMs || parsePositiveIntEnv(process.env.TALKME_MADLAD_QUEUE_TTL_MS, 12000);
        this.INIT_TIMEOUT_MS = options.initTimeoutMs || 30000;
        this.MAX_RESPAWNS_PER_HOUR = options.maxRespawnsPerHour || parsePositiveIntEnv(process.env.TALKME_MADLAD_MAX_RESPAWNS_HOUR, 3);
        this.SHUTDOWN_GRACE_MS = options.shutdownGraceMs || 3000;
        this._respawnDelayMs = options.respawnDelayMs !== undefined ? options.respawnDelayMs : 500;
        this._failureWindowMs = options.failureWindowMs || 3600000;

        // Hooks inyectables para suite unitaria determinista (nulos en producción)
        this._spawnFn = options.spawnFn || spawn;
        this._availabilityChecker = options.availabilityChecker || null;
        this._dynamicTimeoutFn = options.dynamicTimeoutFn || null;
        this._hardKillMsFn = options.hardKillMsFn || null;

        // Tracking de rate limit, reinicio y procesos en apagado controlado
        this._failureTimestamps = [];
        this.lastRespawnAt = null;
        this._respawnTimer = null;
        this._shuttingDownProcs = new Set();
        this._intentionalShutdownProcs = new WeakSet();

        this.binaryPath = options.binaryPath || resolveBinaryPath();
        this.modelDir = options.modelDir || resolveModelDir();

        // Blindaje Anti-Zombies: kill síncrono en exit (event loop detenido) y grace en SIGINT/SIGTERM
        if (options.registerProcessHooks !== false) {
            this._onProcessExit = () => {
                this.terminate({ force: true });
            };
            this._onProcessSignal = () => {
                this.terminate({ force: false, graceMs: this.SHUTDOWN_GRACE_MS });
            };
            process.on('exit', this._onProcessExit);
            process.on('SIGINT', this._onProcessSignal);
            process.on('SIGTERM', this._onProcessSignal);
        }
    }

    /**
     * Comprueba si el proceso hijo actual y su stdin siguen vivos y escribibles.
     */
    _isProcessAlive() {
        const p = this.process;
        return !!(p && !p.killed && p.exitCode === null && p.signalCode === null && p.stdin && !p.stdin.destroyed && p.stdin.writable);
    }

    /**
     * Verifica disponibilidad real de binario y modelo en disco SIN cachear.
     */
    _hasAvailableBinaryAndModel() {
        if (typeof this._availabilityChecker === 'function') {
            try {
                return !!this._availabilityChecker();
            } catch (_) {
                return false;
            }
        }

        try {
            if (!this.binaryPath || !fs.existsSync(this.binaryPath)) {
                this.binaryPath = resolveBinaryPath();
            }
            if (!isValidModelDir(this.modelDir)) {
                this.modelDir = resolveModelDir();
            }
            if (!this.binaryPath || !fs.existsSync(this.binaryPath)) return false;
            const binStat = fs.statSync(this.binaryPath);
            if (!binStat.isFile() || binStat.size <= 0) return false;
            if (!isValidModelDir(this.modelDir)) return false;
            return true;
        } catch (_) {
            return false;
        }
    }

    _computeDynamicTimeout(text) {
        if (typeof this._dynamicTimeoutFn === 'function') {
            return this._dynamicTimeoutFn(text);
        }
        const isCJK = /[\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7af]/.test(text || '');
        const units = isCJK ? (text || '').length : (text || '').trim().split(/\s+/).filter(Boolean).length;
        return Math.min(16000, 4000 + (units * 200));
    }

    _computeHardKillMs(dynamicTimeout) {
        if (typeof this._hardKillMsFn === 'function') {
            return this._hardKillMsFn(dynamicTimeout);
        }
        return Math.max(18000, dynamicTimeout + 12000);
    }

    _pruneFailures(now = Date.now()) {
        this._failureTimestamps = this._failureTimestamps.filter((ts) => (now - ts) < this._failureWindowMs);
    }

    _openCircuit(reason) {
        this.circuitOpen = true;
        this.isRespawning = false;
        if (this._respawnTimer) {
            clearTimeout(this._respawnTimer);
            this._respawnTimer = null;
        }
        console.error('[MADLAD-CIRCUIT-OPEN]', JSON.stringify({
            ts: new Date().toISOString(),
            reason,
            respawnCountLastHour: this._failureTimestamps.length,
            resetAt: null,
            resetMode: 'restart_or_manual'
        }));
    }

    _recordInitFailure() {
        const now = Date.now();
        this._pruneFailures(now);
        this._failureTimestamps.push(now);
        if (this._failureTimestamps.length >= this.MAX_RESPAWNS_PER_HOUR) {
            this._openCircuit('max_init_failures_exceeded');
        }
    }

    /**
     * Resetea manualmente el circuit breaker (uso administrativo / tests).
     */
    resetCircuit() {
        this.circuitOpen = false;
        this.isRespawning = false;
        this._failureTimestamps = [];
        this.lastRespawnAt = null;
        if (this._respawnTimer) {
            clearTimeout(this._respawnTimer);
            this._respawnTimer = null;
        }
    }

    _registerShuttingDownProc(proc) {
        if (!proc) return;
        this._shuttingDownProcs.add(proc);
        const cleanup = () => {
            this._shuttingDownProcs.delete(proc);
        };
        if (typeof proc.once === 'function') {
            proc.once('exit', cleanup);
            proc.once('close', cleanup);
            proc.once('error', cleanup);
        }
    }

    _forceKillProc(proc) {
        if (!proc) return;
        this._intentionalShutdownProcs.add(proc);
        this._registerShuttingDownProc(proc);
        if (!proc.killed && proc.exitCode === null && proc.signalCode === null) {
            try {
                if (process.platform === 'win32') {
                    proc.kill();
                } else {
                    proc.kill('SIGKILL');
                }
            } catch (_) { /* ya terminado */ }
        }
    }

    /**
     * Gobierna únicamente la respuesta idempotente al llamador.
     * Nunca toca task.hardKillTimer (propiedad exclusiva de _releaseInFlight).
     */
    settleOnce(task, { text, ok, fromFallback, reason }) {
        if (!task || task.settled) return;
        task.settled = true;
        if (task.queueTtlTimer) {
            clearTimeout(task.queueTtlTimer);
            task.queueTtlTimer = null;
        }
        if (task.watchdogTimer) {
            clearTimeout(task.watchdogTimer);
            task.watchdogTimer = null;
        }
        task.resolve({ text, ok, fromFallback, reason });
    }

    /**
     * Gobierna únicamente la liberación del slot del motor y su hardKillTimer.
     */
    _releaseInFlight(task) {
        if (!task || this.inFlightTask !== task) return false;
        if (task.hardKillTimer) {
            clearTimeout(task.hardKillTimer);
            task.hardKillTimer = null;
        }
        this.inFlightTask = null;
        return true;
    }

    _flushPendingQueue(reason) {
        const pending = this.queue.splice(0, this.queue.length);
        for (const task of pending) {
            if (task && !task.settled && task.state === 'PENDING') {
                task.state = 'FLUSHED';
                this.settleOnce(task, {
                    text: task.fallbackText,
                    ok: false,
                    fromFallback: true,
                    reason
                });
            }
        }
    }

    _scheduleBackgroundRespawn() {
        if (this.circuitOpen) {
            this.isRespawning = false;
            return;
        }
        if (this._respawnTimer) {
            clearTimeout(this._respawnTimer);
            this._respawnTimer = null;
        }
        this._respawnTimer = setTimeout(() => {
            this._respawnTimer = null;
            if (this.circuitOpen) {
                this.isRespawning = false;
                return;
            }
            this.init()
                .catch((err) => {
                    console.warn('⚠️ [MADLAD-DAEMON] Respawn en background falló:', err && err.message ? err.message : err);
                })
                .finally(() => {
                    this.isRespawning = false;
                });
        }, this._respawnDelayMs);
        if (typeof this._respawnTimer.unref === 'function') {
            this._respawnTimer.unref();
        }
    }

    _triggerHardKillAndRespawn(task, reason, inFlightDurationMs) {
        const now = Date.now();
        this._pruneFailures(now);
        const sinceLastRespawnMs = this.lastRespawnAt === null ? null : (now - this.lastRespawnAt);

        // Opción A (§2.4 / §3.2): flush inmediato de todas las PENDING antes de matar/respawnear
        this._flushPendingQueue('hard_kill_flush');

        const procToKill = this.process;
        if (this.rl) {
            try { this.rl.close(); } catch (_) { }
            this.rl = null;
        }
        this.process = null;
        this.isReady = false;
        this.isInitializing = false;
        this._initPromise = null;

        if (this._failureTimestamps.length >= this.MAX_RESPAWNS_PER_HOUR) {
            console.error('[MADLAD-HARD-KILL]', JSON.stringify({
                ts: new Date().toISOString(),
                id: task ? task.id : '',
                reason,
                respawnCount: this._failureTimestamps.length,
                sinceLastRespawnMs,
                inFlightDurationMs
            }));
            this._forceKillProc(procToKill);
            this._openCircuit('max_respawns_exceeded');
            return;
        }

        this._failureTimestamps.push(now);
        this.lastRespawnAt = now;
        this.isRespawning = true;

        console.error('[MADLAD-HARD-KILL]', JSON.stringify({
            ts: new Date().toISOString(),
            id: task ? task.id : '',
            reason,
            respawnCount: this._failureTimestamps.length,
            sinceLastRespawnMs,
            inFlightDurationMs
        }));

        this._forceKillProc(procToKill);
        this._scheduleBackgroundRespawn();
    }

    _handleUnexpectedExitAndRespawn() {
        const now = Date.now();
        this._pruneFailures(now);

        if (this._failureTimestamps.length >= this.MAX_RESPAWNS_PER_HOUR) {
            this._openCircuit('max_respawns_exceeded');
            return;
        }

        this._failureTimestamps.push(now);
        this.lastRespawnAt = now;
        this.isRespawning = true;
        this._flushPendingQueue('daemon_restarting');
        this._scheduleBackgroundRespawn();
    }

    async init() {
        if (this.isReady && this._isProcessAlive()) return;
        if (this.circuitOpen) {
            throw new Error('MADLAD_CIRCUIT_OPEN');
        }
        if (this._initPromise) {
            return this._initPromise;
        }

        // Re-evaluación fresca sin caché
        if (!this._hasAvailableBinaryAndModel()) {
            console.warn(`⚠️ [MADLAD-DAEMON] Binario o modelo no disponible (${this.binaryPath} | ${this.modelDir}). Fallback defensivo activo.`);
            this.isReady = false;
            return;
        }

        this.isInitializing = true;
        const tInitStart = Date.now();

        const initPromise = new Promise((resolve, reject) => {
            const totalCores = os.cpus().length;
            const safeThreads = Math.max(1, Math.min(4, Math.floor(totalCores / 2)));
            const binaryDir = path.dirname(this.binaryPath);

            console.log(`🧠 [MADLAD-DAEMON] Levantando demonio CTranslate2...`);
            console.log(`   - Binario: ${this.binaryPath}`);
            console.log(`   - Modelo:  ${this.modelDir}`);
            console.log(`   - Hilos seguros: ${safeThreads}`);

            let proc;
            try {
                proc = this._spawnFn(this.binaryPath, [
                    '--model_dir', this.modelDir,
                    '--threads', safeThreads.toString(),
                    '--beam_size', '1',
                    '--max_decoding_length', '96'
                ], {
                    cwd: binaryDir,
                    windowsHide: true,
                    stdio: ['pipe', 'pipe', 'pipe']
                });
            } catch (spawnErr) {
                this.isInitializing = false;
                this.isReady = false;
                this._initPromise = null;
                this._recordInitFailure();
                return reject(spawnErr);
            }

            this.process = proc;
            let settledInit = false;
            let initTimer = null;

            const finishInitReject = (err) => {
                if (settledInit) return;
                settledInit = true;
                if (initTimer) { clearTimeout(initTimer); initTimer = null; }
                reject(err);
            };

            const finishInitResolve = () => {
                if (settledInit) return;
                settledInit = true;
                if (initTimer) { clearTimeout(initTimer); initTimer = null; }
                resolve();
            };

            // Prioridad reducida en Windows para blindar buffers de audio en tiempo real
            if (process.platform === 'win32' && proc && proc.pid) {
                try {
                    os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
                } catch (_) { }
            }

            const rl = readline.createInterface({
                input: proc.stdout,
                crlfDelay: Infinity
            });
            this.rl = rl;

            initTimer = setTimeout(() => {
                if (settledInit || this.process !== proc) return;
                console.error(`❌ [MADLAD-DAEMON] Timeout de arranque (${this.INIT_TIMEOUT_MS}ms). Eliminando proceso hijo atascado.`);
                try { rl.close(); } catch (_) { }
                if (this.rl === rl) this.rl = null;
                this.process = null;
                this.isReady = false;
                this.isInitializing = false;
                this._initPromise = null;
                this._forceKillProc(proc);
                this._recordInitFailure();
                finishInitReject(new Error('TIMEOUT_STARTING_MADLAD_PROCESS'));
            }, this.INIT_TIMEOUT_MS);

            rl.on('line', (line) => {
                if (this.process !== proc) return;
                const trimmed = line.trim();
                if (!trimmed) return;

                if (trimmed === 'READY') {
                    const readyMs = Date.now() - tInitStart;
                    this.isReady = true;
                    this.isInitializing = false;
                    this.isRespawning = false;
                    this._initPromise = null;
                    console.log('[MADLAD-COLD-START]', JSON.stringify({
                        ts: new Date().toISOString(),
                        readyMs,
                        platform: process.platform,
                        threads: safeThreads,
                        binary: this.binaryPath,
                        model: this.modelDir
                    }));
                    finishInitResolve();
                    this._processNextInQueue();
                    return;
                }

                this._onStdoutLine(trimmed);
            });

            if (proc.stderr && typeof proc.stderr.on === 'function') {
                proc.stderr.on('data', (d) => {
                    const msg = d.toString().trim();
                    if (msg) console.warn('⚠️ [MADLAD-DAEMON-STDERR]:', msg);
                });
            }

            proc.on('error', (err) => {
                if (this.process !== proc) return;
                console.error('❌ [MADLAD-DAEMON] Error en proceso hijo:', err && err.message ? err.message : err);
                const wasStarting = this.isInitializing && !this.isReady;
                const wasIntentional = this._intentionalShutdownProcs.has(proc);
                try { rl.close(); } catch (_) { }
                if (this.rl === rl) this.rl = null;
                this.process = null;
                this.isReady = false;
                this.isInitializing = false;
                this._initPromise = null;

                if (this.inFlightTask) {
                    const t = this.inFlightTask;
                    t.state = 'ABORTED';
                    this._releaseInFlight(t);
                    this.settleOnce(t, { text: t.fallbackText, ok: false, fromFallback: true, reason: 'process_exit' });
                }
                this._flushPendingQueue('process_exit');

                if (wasStarting) {
                    if (!wasIntentional) this._recordInitFailure();
                    finishInitReject(err);
                } else if (!wasIntentional) {
                    this._handleUnexpectedExitAndRespawn();
                }
            });

            proc.on('exit', (code, signal) => {
                // Guarda de identidad de proceso: ignorar exit tardío de procesos reemplazados
                if (this.process !== proc) return;

                console.warn(`⚠️ [MADLAD-DAEMON] Proceso terminó (code=${code}, signal=${signal})`);
                const wasStarting = this.isInitializing && !this.isReady;
                const wasIntentional = this._intentionalShutdownProcs.has(proc);
                this._intentionalShutdownProcs.delete(proc);

                try { rl.close(); } catch (_) { }
                if (this.rl === rl) this.rl = null;
                this.process = null;
                this.isReady = false;
                this.isInitializing = false;
                this._initPromise = null;

                if (this.inFlightTask) {
                    const t = this.inFlightTask;
                    t.state = 'ABORTED';
                    this._releaseInFlight(t);
                    this.settleOnce(t, { text: t.fallbackText, ok: false, fromFallback: true, reason: 'process_exit' });
                }
                this._flushPendingQueue('process_exit');

                if (wasStarting) {
                    if (!wasIntentional) this._recordInitFailure();
                    finishInitReject(new Error(`MADLAD_PROCESS_EXITED_EARLY_${code}`));
                } else if (!wasIntentional) {
                    this._handleUnexpectedExitAndRespawn();
                }
            });
        });

        this._initPromise = initPromise;
        return initPromise;
    }

    _onStdoutLine(trimmed) {
        let res;
        try {
            res = JSON.parse(trimmed);
        } catch (_) {
            console.warn('⚠️ [MADLAD-DAEMON] Línea no-JSON ignorada en stdout:', trimmed.slice(0, 120));
            return; // NO libera inFlightTask
        }

        // §2.2 Guarda defensiva: protege contra "null", primitivos e IDs no coincidentes
        if (!res || typeof res !== 'object' || !this.inFlightTask || res.id !== this.inFlightTask.id) {
            console.warn('⚠️ [MADLAD-DAEMON] Respuesta stdout fuera de turno o nula ignorada:', res && typeof res === 'object' ? res.id : null);
            return; // NO libera inFlightTask
        }

        const t = this.inFlightTask;
        // §3.4 Liberar slot y hardKillTimer SIEMPRE antes de bifurcar
        this._releaseInFlight(t);

        if (t.state === 'IN_FLIGHT' && res.status === 'ok') {
            t.state = 'COMPLETED';
            let cleanResult = typeof res.result === 'string' ? res.result : '';
            if (t._addedInternalPeriod) {
                cleanResult = cleanResult.replace(/\.+$/, '').trim();
            }
            // Escudo anti-alucinación en frases cortas sin comas (ej. "Hola amigos, hoy os traigo un nuevo post")
            const srcRaw = typeof t.text === 'string' ? t.text.trim() : '';
            const srcWords = srcRaw ? srcRaw.split(/\s+/).length : 0;
            const resWords = cleanResult ? cleanResult.split(/\s+/).length : 0;
            if (srcWords > 0 && srcWords <= 4 && !srcRaw.includes(',') && resWords > srcWords * 2 && cleanResult.includes(',')) {
                cleanResult = cleanResult.split(',')[0].trim();
            }
            this.settleOnce(t, { text: cleanResult, ok: true, fromFallback: false, reason: 'ok' });
        } else if (t.state === 'IN_FLIGHT') {
            t.state = 'FAILED';
            console.warn(`⚠️ [MADLAD-DAEMON] Error de inferencia para ${res.id}:`, res.error);
            this.settleOnce(t, { text: t.fallbackText, ok: false, fromFallback: true, reason: 'inference_error' });
        } else if (t.state === 'TIMED_OUT_DRAINING') {
            t.state = 'DISCARDED'; // ya respondido al usuario: no cachear ni reenviar
        }

        this._processNextInQueue();
    }

    /**
     * Contrato estructurado principal: siempre devuelve { text, ok, fromFallback, reason }.
     */
    async translateWithMeta(targetPrefix, text) {
        const enqueuedAt = Date.now(); // Opción A estricta: capturado ANTES de cualquier await
        const fallback = (reason) => ({ text, ok: false, fromFallback: true, reason });

        if (this.circuitOpen) return fallback('circuit_open');
        if (this.isRespawning) return fallback('daemon_restarting');
        if (!this.isReady && !this._hasAvailableBinaryAndModel()) return fallback('daemon_unavailable');

        // §2.3 Chequeo síncrono ANTES de cualquier await
        if (this.queue.length >= this.MAX_QUEUE_SIZE) {
            const rejectedId = `req_${++this.requestId}_${Date.now()}`;
            console.warn('[MADLAD-QUEUE-FULL]', JSON.stringify({
                ts: new Date().toISOString(),
                queueLen: this.queue.length,
                maxQueueSize: this.MAX_QUEUE_SIZE,
                rejectedId
            }));
            return fallback('queue_full');
        }

        if (!this.isReady || !this._isProcessAlive()) {
            try {
                await this.init();
            } catch (_) {
                return fallback(this.circuitOpen ? 'circuit_open' : 'init_error');
            }
        }

        // Re-verificación síncrona post-await
        if (this.circuitOpen) return fallback('circuit_open');
        if (this.isRespawning) return fallback('daemon_restarting');
        if (!this.isReady || !this._isProcessAlive()) return fallback('daemon_unavailable');

        // Descontar tiempo consumido en init() del TTL de cola
        const elapsedDuringInit = Date.now() - enqueuedAt;
        const remainingTtl = this.MAX_QUEUE_WAIT_MS - elapsedDuringInit;
        if (remainingTtl <= 0) {
            const expiredId = `req_${++this.requestId}_${Date.now()}`;
            console.warn('[MADLAD-QUEUE-TTL-EXPIRED]', JSON.stringify({
                ts: new Date().toISOString(),
                id: expiredId,
                waitedMs: elapsedDuringInit,
                queueLen: this.queue.length,
                phase: 'during_init',
                textPreview: sanitizePreview(text)
            }));
            return fallback('queue_ttl_during_init');
        }

        if (this.queue.length >= this.MAX_QUEUE_SIZE) {
            const rejectedId = `req_${++this.requestId}_${Date.now()}`;
            console.warn('[MADLAD-QUEUE-FULL]', JSON.stringify({
                ts: new Date().toISOString(),
                queueLen: this.queue.length,
                maxQueueSize: this.MAX_QUEUE_SIZE,
                rejectedId
            }));
            return fallback('queue_full');
        }

        return new Promise((resolve) => {
            const task = {
                id: `req_${++this.requestId}_${Date.now()}`,
                targetPrefix,
                text,
                fallbackText: text,
                state: 'PENDING',
                settled: false,
                enqueuedAt,
                startedAt: null,
                queueTtlTimer: null,
                watchdogTimer: null,
                hardKillTimer: null,
                resolve
            };

            task.queueTtlTimer = setTimeout(() => {
                if (task.state !== 'PENDING' || task.settled) return;
                task.state = 'EXPIRED';
                const idx = this.queue.indexOf(task);
                if (idx !== -1) this.queue.splice(idx, 1);
                console.warn('[MADLAD-QUEUE-TTL-EXPIRED]', JSON.stringify({
                    ts: new Date().toISOString(),
                    id: task.id,
                    waitedMs: Date.now() - task.enqueuedAt,
                    queueLen: this.queue.length,
                    phase: 'pending_queue',
                    textPreview: sanitizePreview(task.text)
                }));
                this.settleOnce(task, {
                    text: task.fallbackText,
                    ok: false,
                    fromFallback: true,
                    reason: 'queue_ttl_expired'
                });
            }, remainingTtl);

            this.queue.push(task);
            this._processNextInQueue();
        });
    }

    /**
     * Wrapper retrocompatible: devuelve únicamente el texto resultante.
     */
    async translate(targetPrefix, text) {
        const res = await this.translateWithMeta(targetPrefix, text);
        return res.text;
    }

    _processNextInQueue() {
        if (this.inFlightTask || !this.isReady || this.isRespawning || this.circuitOpen) {
            return;
        }
        if (!this._isProcessAlive()) {
            this._flushPendingQueue('stdin_unavailable');
            return;
        }

        while (this.queue.length > 0) {
            const next = this.queue.shift();
            if (!next || next.settled || next.state !== 'PENDING') {
                continue; // §2.5 saltar tareas ya resueltas/expiradas
            }

            if (next.queueTtlTimer) {
                clearTimeout(next.queueTtlTimer);
                next.queueTtlTimer = null;
            }

            next.state = 'IN_FLIGHT';
            next.startedAt = Date.now();
            this.inFlightTask = next;

            const dynamicTimeout = this._computeDynamicTimeout(next.text);
            const hardKillMs = this._computeHardKillMs(dynamicTimeout);

            next.watchdogTimer = setTimeout(() => {
                if (this.inFlightTask !== next || next.state !== 'IN_FLIGHT') return;
                next.state = 'TIMED_OUT_DRAINING';
                console.warn('[MADLAD-WATCHDOG]', JSON.stringify({
                    ts: new Date().toISOString(),
                    id: next.id,
                    waitedMs: Date.now() - next.startedAt,
                    dynamicTimeoutMs: dynamicTimeout,
                    textPreview: sanitizePreview(next.text),
                    state: next.state
                }));
                this.settleOnce(next, {
                    text: next.fallbackText,
                    ok: false,
                    fromFallback: true,
                    reason: 'timeout'
                });
            }, dynamicTimeout);

            next.hardKillTimer = setTimeout(() => {
                if (this.inFlightTask !== next) return;
                if (next.state !== 'IN_FLIGHT' && next.state !== 'TIMED_OUT_DRAINING') return;
                const inFlightDurationMs = Date.now() - next.startedAt;
                if (process.env.TALKME_DISABLE_HARD_KILL === '1') {
                    console.warn('[MADLAD-HARD-KILL-SUPPRESSED]', JSON.stringify({
                        ts: new Date().toISOString(),
                        id: next.id,
                        inFlightDurationMs,
                        flag: 'TALKME_DISABLE_HARD_KILL=1'
                    }));
                    return; // deja drenar el stdout tardío sin matar
                }
                next.state = 'KILLED';
                this.settleOnce(next, {
                    text: next.fallbackText,
                    ok: false,
                    fromFallback: true,
                    reason: 'hard_kill'
                });
                this._releaseInFlight(next);
                this._triggerHardKillAndRespawn(next, 'hard_hang', inFlightDurationMs);
            }, hardKillMs);

            const rawTrimmed = typeof next.text === 'string' ? next.text.trim() : '';
            const addedInternalPeriod = rawTrimmed.length > 0 && !/[.!?…]$/.test(rawTrimmed);
            next._addedInternalPeriod = addedInternalPeriod;
            const payloadObj = {
                id: next.id,
                target: next.targetPrefix,
                text: addedInternalPeriod ? `${rawTrimmed}.` : next.text
            };
            // [v60.FASE3] Kill-switch en caliente: fuerza parámetros raw del baseline sin tocar el binario .exe
            if (process.env.TALKME_MADLAD_RAW === '1') {
                payloadObj.repetition_penalty = 1.0;
                payloadObj.no_repeat_ngram_size = 0;
                payloadObj.max_decoding_length = 96;
            }
            const payload = JSON.stringify(payloadObj);

            if (!this._isProcessAlive()) {
                next.state = 'ABORTED';
                this._releaseInFlight(next);
                this.settleOnce(next, {
                    text: next.fallbackText,
                    ok: false,
                    fromFallback: true,
                    reason: 'stdin_unavailable'
                });
                this._flushPendingQueue('stdin_unavailable');
                return;
            }

            try {
                this.process.stdin.write(payload + '\n');
            } catch (err) {
                console.error('❌ [MADLAD-DAEMON] Error escribiendo en stdin:', err);
                next.state = 'ABORTED';
                this._releaseInFlight(next);
                this.settleOnce(next, {
                    text: next.fallbackText,
                    ok: false,
                    fromFallback: true,
                    reason: 'stdin_error'
                });
                continue;
            }
            return;
        }
    }

    /**
     * Apagado limpio multiplataforma (QUIT -> graceMs -> SIGKILL/TerminateProcess).
     * Con force=true (usado en process.on('exit')), mata síncronamente sin timers.
     */
    terminate({ force = false, graceMs = this.SHUTDOWN_GRACE_MS } = {}) {
        if (this._respawnTimer) {
            clearTimeout(this._respawnTimer);
            this._respawnTimer = null;
        }

        if (this.inFlightTask) {
            const t = this.inFlightTask;
            t.state = 'ABORTED';
            this._releaseInFlight(t);
            this.settleOnce(t, {
                text: t.fallbackText,
                ok: false,
                fromFallback: true,
                reason: 'process_exit'
            });
        }
        this._flushPendingQueue('process_exit');

        this.isReady = false;
        this.isInitializing = false;
        this.isRespawning = false;
        this._initPromise = null;

        const activeProc = this.process;
        if (this.rl) {
            try { this.rl.close(); } catch (_) { }
            this.rl = null;
        }
        this.process = null;

        if (activeProc) {
            this._intentionalShutdownProcs.add(activeProc);
            this._registerShuttingDownProc(activeProc);
        }

        if (force) {
            for (const p of Array.from(this._shuttingDownProcs)) {
                if (p && !p.killed && p.exitCode === null && p.signalCode === null) {
                    try {
                        if (process.platform === 'win32') {
                            p.kill();
                        } else {
                            p.kill('SIGKILL');
                        }
                    } catch (_) { /* ya terminado */ }
                }
            }
            return Promise.resolve();
        }

        if (!activeProc || activeProc.killed || activeProc.exitCode !== null || activeProc.signalCode !== null) {
            return Promise.resolve();
        }

        return new Promise((resolve) => {
            let done = false;
            let killTimer = null;
            const finish = () => {
                if (done) return;
                done = true;
                if (killTimer) { clearTimeout(killTimer); killTimer = null; }
                resolve();
            };

            activeProc.once('exit', finish);
            activeProc.once('close', finish);
            activeProc.once('error', finish);

            try {
                if (activeProc.stdin && !activeProc.stdin.destroyed && activeProc.stdin.writable) {
                    activeProc.stdin.write('QUIT\n');
                }
            } catch (_) { }

            if (done) return;

            killTimer = setTimeout(() => {
                if (activeProc && !activeProc.killed && activeProc.exitCode === null && activeProc.signalCode === null) {
                    try {
                        if (process.platform === 'win32') {
                            activeProc.kill();
                        } else {
                            activeProc.kill('SIGKILL');
                        }
                    } catch (_) { /* ya terminado */ }
                }
                // Si el proceso no emite exit rápido tras kill, evitar colgar la promesa
                const fallbackResolve = setTimeout(finish, 250);
                if (typeof fallbackResolve.unref === 'function') fallbackResolve.unref();
            }, graceMs);
        });
    }
}

const daemonInstance = new MadladDaemon();
daemonInstance.MadladDaemon = MadladDaemon;
daemonInstance.isValidModelDir = isValidModelDir;
module.exports = daemonInstance;
