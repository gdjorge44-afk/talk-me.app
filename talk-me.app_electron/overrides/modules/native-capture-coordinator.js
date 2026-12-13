const { spawn } = require('child_process');
const crypto = require('crypto');
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const path = require('path');
const NativeChannelProcessor = require('./native-channel-processor');

const MAX_FRAME_SIZE = 262144; // 256 KB límite anti-OOM

class NativeCaptureCoordinator extends EventEmitter {
    constructor() {
        super();
        this.child = null;
        this.tcpServer = null;
        this.tcpSocket = null;
        this.tcpAuthed = false;
        this.tcpPort = 0;
        this.sessionToken = null;
        this.tcpBuffer = Buffer.alloc(0);
        this._reopenAttempts = new Map();
        this._reopenTimers = new Map();
        this.stdoutBuffer = '';
        this.available = false;
        this.startingPromise = null;
        this.pendingListResolvers = [];
        this.cachedDevices = [];

        // Suscripciones activas: Map<subKey, { socketId, role, deviceId, channelIndex, mode, subUserId, socket, config, dispatch }>
        this.subscriptions = new Map();
        // Procesadores activos en modo 'capture': Map<"${deviceId}:${channelIndex}", NativeChannelProcessor>
        this.processors = new Map();
        // Dispositivos abiertos en el demonio: Set<deviceId>
        this.openDevices = new Set();
        // Mapeo bidireccional deviceId <-> sessionId (uint8 0..254) para multiplexación TCP
        this.deviceToSessionId = new Map();
        this.sessionIdToDevice = new Map();
        // Estado de auto-respawn ante caída inesperada del demonio
        this._daemonReady = false;
        this._respawnTimer = null;
        this._respawnTimestamps = [];
        this._isShuttingDown = false;
    }

    isEnabled() {
        return process.env.TALKME_NATIVE_AUDIO === '1';
    }

    resolveBinaryPath() {
        const binName = process.platform === 'win32' ? 'talkme-audio-daemon.exe' : 'talkme-audio-daemon';
        const candidates = [
            path.resolve(__dirname, '..', 'bin', 'audio', binName),
            path.resolve(process.cwd(), 'bin', 'audio', binName),
            path.resolve(__dirname, '..', 'talk-me.app_electron', 'app_build', 'bin', 'audio', binName)
        ];
        if (process.resourcesPath) {
            candidates.push(path.join(process.resourcesPath, 'app', 'bin', 'audio', binName));
            candidates.push(path.join(process.resourcesPath, 'bin', 'audio', binName));
        }
        for (const p of candidates) {
            try {
                if (fs.existsSync(p)) return p;
            } catch (_) { }
        }
        return null;
    }

    async ensureStarted() {
        if (!this.isEnabled()) return false;
        if (this.available && this.child && !this.child.killed) return true;
        if (this.startingPromise) return await this.startingPromise;

        this.startingPromise = (async () => {
            const binPath = this.resolveBinaryPath();
            if (!binPath) {
                console.warn('⚠️ [NATIVE-AUDIO] Binario talkme-audio-daemon no encontrado. Degradando automáticamente a modo navegador.');
                this.available = false;
                return false;
            }

            try {
                this._isShuttingDown = false;
                this._daemonReady = false;
                await this._startTcpServer();
                this.sessionToken = crypto.randomBytes(24).toString('hex');

                this.child = spawn(binPath, ['--port', String(this.tcpPort), '--token', this.sessionToken], {
                    stdio: ['pipe', 'pipe', 'pipe'],
                    windowsHide: true
                });

                this.child.stdout.setEncoding('utf8');
                this.child.stdout.on('data', (chunk) => this._onStdoutData(chunk));

                this.child.stderr.setEncoding('utf8');
                this.child.stderr.on('data', (chunk) => {
                    const lines = String(chunk).split(/\r?\n/).filter(Boolean);
                    for (const l of lines) console.debug(`[talkme-audio-daemon] ${l}`);
                });

                this.child.on('error', (err) => {
                    console.warn('⚠️ [NATIVE-AUDIO] Error lanzando demonio nativo (degradando a navegador):', err.message);
                    this._handleDaemonDown();
                });

                this.child.on('exit', (code, signal) => {
                    console.warn(`⚠️ [NATIVE-AUDIO] Demonio finalizado (code=${code}, signal=${signal}).`);
                    this._handleDaemonDown();
                });

                this.available = true;
                return true;
            } catch (err) {
                console.warn('⚠️ [NATIVE-AUDIO] Fallo iniciando coordinador nativo:', err.message);
                this._handleDaemonDown();
                return false;
            } finally {
                this.startingPromise = null;
            }
        })();

        return await this.startingPromise;
    }

    _startTcpServer() {
        return new Promise((resolve, reject) => {
            if (this.tcpServer) {
                try { this.tcpServer.close(); } catch (_) { }
            }
            const srv = net.createServer((sock) => {
                sock.setNoDelay(true);
                if (this.tcpSocket) {
                    try { this.tcpSocket.destroy(); } catch (_) { }
                }
                this.tcpSocket = sock;
                this.tcpAuthed = false;
                this.tcpBuffer = Buffer.alloc(0);
        this._reopenAttempts = new Map();
        this._reopenTimers = new Map();

                sock.on('data', (chunk) => this._onTcpData(chunk));
                sock.on('error', (err) => console.warn('⚠️ [NATIVE-AUDIO] TCP error:', err.message));
                sock.on('close', () => {
                    if (this.tcpSocket === sock) {
                        this.tcpSocket = null;
                        this.tcpAuthed = false;
                    }
                });
            });
            srv.on('error', reject);
            srv.listen(0, '127.0.0.1', () => {
                const addr = srv.address();
                this.tcpPort = addr && typeof addr === 'object' ? addr.port : 0;
                this.tcpServer = srv;
                resolve();
            });
        });
    }

    _handleDaemonDown() {
        this.available = false;
        this.child = null;
        this._daemonReady = false;
        this.openDevices.clear();
        this.sessionIdToDevice.clear();
        for (const proc of this.processors.values()) {
            try { proc.closeSession(); } catch (_) { }
        }
        while (this.pendingListResolvers.length > 0) {
            const res = this.pendingListResolvers.shift();
            try { res(this.cachedDevices); } catch (_) { }
        }
        if (!this._isShuttingDown && this.isEnabled()) {
            this._scheduleDaemonRespawn();
        }
    }

    _scheduleDaemonRespawn() {
        if (this._respawnTimer || this._isShuttingDown || !this.isEnabled()) return;
        const now = Date.now();
        this._respawnTimestamps = this._respawnTimestamps.filter((ts) => (now - ts) <= 60000);
        if (this._respawnTimestamps.length >= 5) {
            console.error('🛑 [NATIVE-AUDIO] Límite de 5 reintentos en 60s alcanzado. Manteniendo degradación limpia a navegador.');
            return;
        }
        const backoffTable = [1500, 3000, 6000, 12000];
        const attempt = this._respawnTimestamps.length;
        const delayMs = backoffTable[Math.min(attempt, backoffTable.length - 1)];
        this._respawnTimestamps.push(now);

        console.warn(`🔄 [NATIVE-AUDIO] Reintentando arrancar demonio en ${delayMs}ms (intento ${attempt + 1}/5)...`);
        this._respawnTimer = setTimeout(() => {
            this._respawnTimer = null;
            if (this._isShuttingDown || !this.isEnabled()) return;
            this.ensureStarted();
        }, delayMs);
    }

    _getOrAllocSessionId(deviceId) {
        if (this.deviceToSessionId.has(deviceId)) {
            const existing = this.deviceToSessionId.get(deviceId);
            this.sessionIdToDevice.set(existing, deviceId);
            return existing;
        }
        for (let sid = 0; sid <= 254; sid++) {
            if (!this.sessionIdToDevice.has(sid)) {
                this.deviceToSessionId.set(deviceId, sid);
                this.sessionIdToDevice.set(sid, deviceId);
                return sid;
            }
        }
        const fallbackSid = this.deviceToSessionId.size % 255;
        this.deviceToSessionId.set(deviceId, fallbackSid);
        this.sessionIdToDevice.set(fallbackSid, deviceId);
        return fallbackSid;
    }

    _restoreSubscriptionsOnDaemonReady() {
        if (!this._daemonReady || !this.tcpAuthed || this.subscriptions.size === 0) return;
        const uniqueDevices = new Set();
        for (const sub of this.subscriptions.values()) {
            if (sub.deviceId) uniqueDevices.add(sub.deviceId);
        }
        for (const deviceId of uniqueDevices) {
            if (!this.openDevices.has(deviceId)) {
                const sessionId = this._getOrAllocSessionId(deviceId);
                this.activeDeviceId = deviceId;
                this._sendCmd({ cmd: 'start', deviceId, sessionId });
                this.openDevices.add(deviceId);
            }
            this._syncDeviceChannels(deviceId);
        }
    }

    _sendCmd(obj) {
        if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return false;
        try {
            this.child.stdin.write(JSON.stringify(obj) + '\n');
            return true;
        } catch (e) {
            return false;
        }
    }

    _onStdoutData(chunk) {
        this.stdoutBuffer += chunk;
        let idx;
        while ((idx = this.stdoutBuffer.indexOf('\n')) !== -1) {
            const line = this.stdoutBuffer.slice(0, idx).trim();
            this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
            if (!line) continue;
            try {
                const msg = JSON.parse(line);
                this._handleDaemonEvent(msg);
            } catch (e) {
                console.warn('⚠️ [NATIVE-AUDIO] NDJSON inválido:', line);
            }
        }
    }

    _handleDaemonEvent(msg) {
        if (!msg || !msg.event) return;
        if (msg.event === 'ready') {
            this._daemonReady = true;
            this._restoreSubscriptionsOnDaemonReady();
        } else if (msg.event === 'devices') {
            this.cachedDevices = Array.isArray(msg.devices) ? msg.devices : [];
            while (this.pendingListResolvers.length > 0) {
                const res = this.pendingListResolvers.shift();
                try { res(this.cachedDevices); } catch (_) { }
            }
        } else if (msg.event === 'smpte-sync') {
            this.emit('smpte-sync', msg);
        } else if (msg.event === 'started') {
            if (msg.deviceId) {
                this._reopenAttempts.delete(msg.deviceId);
                this._syncDeviceChannels(msg.deviceId);
            }
        } else if (msg.event === 'device-stalled') {
            console.warn(`🚨 [NATIVE-AUDIO] Watchdog: dispositivo bloqueado (${msg.deviceId}). Reabriendo...`);
            this._reopenDevice(msg.deviceId);
        } else if (msg.event === 'error') {
            console.warn(`⚠️ [NATIVE-AUDIO] Error del demonio (${msg.deviceId || 'global'}): ${msg.error}`);
            if (msg.deviceId && this.activeDeviceId === msg.deviceId) {
                this._reopenDevice(msg.deviceId);
            }
        }
    }

    _onTcpData(chunk) {
        this.tcpBuffer = Buffer.concat([this.tcpBuffer, chunk]);
        while (this.tcpBuffer.length >= 8) {
            const sessionId = this.tcpBuffer.readUInt8(0);
            const channelId = this.tcpBuffer.readUInt16LE(1);
            const type = this.tcpBuffer.readUInt8(3);
            const length = this.tcpBuffer.readUInt32LE(4);

            if (length > MAX_FRAME_SIZE) {
                console.error(`❌ [NATIVE-AUDIO] Trama TCP corrupta (length=${length}). Reiniciando conexión.`);
                if (this.tcpSocket) this.tcpSocket.destroy();
                this.tcpBuffer = Buffer.alloc(0);
                this._reopenAttempts = new Map();
                this._reopenTimers = new Map();
                return;
            }
            if (this.tcpBuffer.length < 8 + length) break;

            const payload = this.tcpBuffer.subarray(8, 8 + length);
            this.tcpBuffer = this.tcpBuffer.subarray(8 + length);

            if (!this.tcpAuthed) {
                if (type === 0x00 && sessionId === 0xFF && channelId === 0xFFFF && payload.toString('utf8') === this.sessionToken) {
                    this.tcpAuthed = true;
                    this._restoreSubscriptionsOnDaemonReady();
                } else {
                    console.warn('🚫 [NATIVE-AUDIO] Handshake TCP inválido.');
                    if (this.tcpSocket) this.tcpSocket.destroy();
                    return;
                }
                continue;
            }

            const deviceId = this.sessionIdToDevice.get(sessionId);
            if (!deviceId) continue;

            if (type === 0x01) {
                this._dispatchPcmFrame(deviceId, channelId, payload);
            } else if (type === 0x02 && payload.length >= 4) {
                const rms = payload.readFloatLE(0);
                this._dispatchRms(deviceId, channelId, rms);
            }
        }
    }

    _dispatchPcmFrame(deviceId, channelId, payload) {
        if (!deviceId) return;
        const proc = this.processors.get(`${deviceId}:${channelId}`);
        if (proc) {
            proc.processPcm16Buffer(payload);
        }
    }

    _dispatchRms(deviceId, channelId, rms) {
        for (const sub of this.subscriptions.values()) {
            if (sub.deviceId === deviceId && sub.channelIndex === channelId && sub.socket && sub.socket.connected) {
                sub.socket.emit('native-rms', {
                    deviceId: sub.deviceId,
                    channel: channelId,
                    role: sub.role,
                    subUserId: sub.subUserId || null,
                    rms
                });
            }
        }
    }

    async listDevices() {
        const ok = await this.ensureStarted();
        if (!ok) return [];
        return new Promise((resolve) => {
            const timer = setTimeout(() => resolve(this.cachedDevices), 1500);
            this.pendingListResolvers.push((devs) => {
                clearTimeout(timer);
                resolve(devs);
            });
            if (!this._sendCmd({ cmd: 'list-devices' })) {
                clearTimeout(timer);
                resolve(this.cachedDevices);
            }
        });
    }

    async subscribe({ socketId, role, deviceId, channelIndex = 0, mode = 'monitor', subUserId = 'root', socket, config = {}, dispatch = null }) {
        const ok = await this.ensureStarted();
        if (!ok) return { ok: false, error: 'native_unavailable' };

        const ch = Math.max(0, parseInt(channelIndex, 10) || 0);
        const subKey = `${socketId}:${role}`;
        // Guarda ASIO en Windows: un driver ASIO suele ser exclusivo de un dispositivo activo
        if (process.platform === 'win32' && typeof deviceId === 'string' && deviceId.startsWith('native:asio:') && !this.openDevices.has(deviceId)) {
            const openAsioDev = Array.from(this.openDevices).find((d) => d !== deviceId && d.startsWith('native:asio:'));
            if (openAsioDev) {
                if (role === 'preview') {
                    return { ok: false, reason: 'asio_busy' };
                }
                if (role === 'master') {
                    this._sendCmd({ cmd: 'stop', deviceId: openAsioDev });
                    this.openDevices.delete(openAsioDev);
                    const oldSid = this.deviceToSessionId.get(openAsioDev);
                    if (oldSid !== undefined) this.sessionIdToDevice.delete(oldSid);
                }
            }
        }

        if (role === 'master') {
            for (const [k, s] of this.subscriptions.entries()) {
                if (s.role === 'master' && k !== subKey) {
                    this.subscriptions.delete(k);
                    const oldKey = `${s.deviceId}:${s.channelIndex}`;
                    if (this.processors.has(oldKey)) {
                        this.processors.get(oldKey).closeSession();
                        this.processors.delete(oldKey);
                    }
                }
            }
        }
        const prev = this.subscriptions.get(subKey);
        if (prev && (prev.deviceId !== deviceId || prev.channelIndex !== ch || prev.mode !== mode)) {
            const oldProcKey = `${prev.deviceId}:${prev.channelIndex}`;
            if (prev.mode === 'capture' && this.processors.has(oldProcKey)) {
                this.processors.get(oldProcKey).closeSession();
                this.processors.delete(oldProcKey);
            }
        }

        this.subscriptions.set(subKey, {
            socketId,
            role,
            deviceId,
            channelIndex: ch,
            mode,
            subUserId,
            socket,
            config,
            dispatch
        });

        if (!this.openDevices.has(deviceId)) {
            const sessionId = this._getOrAllocSessionId(deviceId);
            this.activeDeviceId = deviceId;
            this._sendCmd({ cmd: 'start', deviceId, sessionId });
            this.openDevices.add(deviceId);
        }

        this._syncDeviceChannels(deviceId);
        if (prev && prev.deviceId !== deviceId) {
            this._syncDeviceChannels(prev.deviceId);
        }
        return { ok: true };
    }

    unsubscribe({ socketId, role }) {
        const subKey = `${socketId}:${role}`;
        const sub = this.subscriptions.get(subKey);
        if (!sub) return;
        this.subscriptions.delete(subKey);
        this._syncDeviceChannels(sub.deviceId);
    }

    cleanupSocket(socketId) {
        const affectedDevices = new Set();
        for (const [subKey, sub] of this.subscriptions.entries()) {
            if (sub.socketId === socketId) {
                affectedDevices.add(sub.deviceId);
                this.subscriptions.delete(subKey);
            }
        }
        for (const devId of affectedDevices) {
            this._syncDeviceChannels(devId);
        }
    }

    updateChannelState({ socketId, role, config = {} }) {
        const subKey = `${socketId}:${role}`;
        const sub = this.subscriptions.get(subKey);
        if (!sub) return;
        sub.config = Object.assign({}, sub.config, config);
        const procKey = `${sub.deviceId}:${sub.channelIndex}`;
        const proc = this.processors.get(procKey);
        if (proc) proc.updateConfig(config);
    }

    _syncDeviceChannels(deviceId) {
        if (!deviceId) return;
        const consolidated = new Map(); // channelIndex -> { mode, sub }
        let smpteChannel = -1;

        for (const sub of this.subscriptions.values()) {
            if (sub.deviceId !== deviceId) continue;
            if (sub.role === 'smpte') {
                smpteChannel = sub.channelIndex;
                continue;
            }
            const cur = consolidated.get(sub.channelIndex);
            const nextMode = (cur && cur.mode === 'capture') || sub.mode === 'capture' ? 'capture' : 'monitor';
            consolidated.set(sub.channelIndex, { mode: nextMode, sub: sub.mode === 'capture' ? sub : (cur ? cur.sub : sub) });
        }

        // Actualizar NativeChannelProcessor por canal en modo 'capture'
        for (const [procKey, proc] of Array.from(this.processors.entries())) {
            if (!procKey.startsWith(`${deviceId}:`)) continue;
            const ch = parseInt(procKey.slice(deviceId.length + 1), 10);
            const info = consolidated.get(ch);
            if (!info || info.mode !== 'capture') {
                proc.closeSession();
                this.processors.delete(procKey);
            }
        }

        for (const [ch, info] of consolidated.entries()) {
            if (info.mode === 'capture' && info.sub && info.sub.dispatch) {
                const procKey = `${deviceId}:${ch}`;
                if (!this.processors.has(procKey)) {
                    this.processors.set(procKey, new NativeChannelProcessor({
                        key: procKey,
                        subUserId: info.sub.subUserId || 'root',
                        ...(info.sub.config || {}),
                        dispatch: info.sub.dispatch
                    }));
                } else {
                    this.processors.get(procKey).updateConfig(info.sub.config || {});
                }
            }
        }

        if (consolidated.size === 0 && smpteChannel < 0) {
            if (this.openDevices.has(deviceId)) {
                this._sendCmd({ cmd: 'stop', deviceId });
                this.openDevices.delete(deviceId);
                const sid = this.deviceToSessionId.get(deviceId);
                if (sid !== undefined) this.sessionIdToDevice.delete(sid);
            }
            return;
        }

        const channelsPayload = Array.from(consolidated.entries()).map(([index, info]) => ({
            index,
            mode: info.mode
        }));
        this._sendCmd({ cmd: 'set-channels', deviceId, channels: channelsPayload, smpteChannel });
    }

    _reopenDevice(deviceId) {
        if (!deviceId) return;
        const prevTimer = this._reopenTimers.get(deviceId);
        if (prevTimer) clearTimeout(prevTimer);

        const attempt = this._reopenAttempts.get(deviceId) || 0;
        const backoffTable = [2000, 5000, 10000];
        const delayMs = backoffTable[Math.min(attempt, backoffTable.length - 1)];
        this._reopenAttempts.set(deviceId, attempt + 1);

        this._sendCmd({ cmd: 'stop', deviceId });
        this.openDevices.delete(deviceId);

        const timer = setTimeout(() => {
            this._reopenTimers.delete(deviceId);
            if (!this.available) return;
            const sessionId = this._getOrAllocSessionId(deviceId);
            this.activeDeviceId = deviceId;
            this._sendCmd({ cmd: 'start', deviceId, sessionId });
            this.openDevices.add(deviceId);
        }, delayMs);
        this._reopenTimers.set(deviceId, timer);
    }

    shutdown() {
        this._isShuttingDown = true;
        if (this._respawnTimer) {
            clearTimeout(this._respawnTimer);
            this._respawnTimer = null;
        }
        for (const proc of this.processors.values()) {
            try { proc.closeSession(); } catch (_) { }
        }
        this.processors.clear();
        if (this.child && !this.child.killed) {
            try { this._sendCmd({ cmd: 'stop', deviceId: '' }); } catch (_) { }
            try { this.child.stdin.end(); } catch (_) { }
            try { this.child.kill(); } catch (_) { }
        }
        if (this.tcpSocket) {
            try { this.tcpSocket.destroy(); } catch (_) { }
        }
        if (this.tcpServer) {
            try { this.tcpServer.close(); } catch (_) { }
        }
    }
}

module.exports = new NativeCaptureCoordinator();
