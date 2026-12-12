const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const soundgrid = require('./soundgrid-client');

/**
 * 🎙️ AudioDeviceManager - Core manager for professional audio interfaces
 * 
 * Provides enumeration and metadata for ASIO, SoundGrid, and standard devices.
 * Integrates with node-asio if available.
 */
class AudioDeviceManager {
    constructor() {
        this.asioSupported = false;
        this.asioInstance = null;
        this.channelOverrides = new Map(); // [v60.ELITE] Mapa para capacidades reales reportadas por el frontend
        this._coreAudioCache = { ts: 0, devices: [] };
        this._coreAudioPromise = null;
        this._loadChannelOverrides();
        this._initAsio();
    }

    _initAsio() {
        try {
            // Attempt to load native ASIO bindings
            // This requires 'node-asio' to be installed and compiled
            this.asioInstance = require('node-asio');
            this.asioSupported = true;
            console.log('✅ [AUDIO] ASIO native support initialized');
        } catch (e) {
            this.asioSupported = false;
            console.warn('⚠️ [AUDIO] ASIO native support not available (using emulator/fallback)');
        }
    }

    /**
     * Force a hardware scan (mDNS / UDP / Driver probe)
     */
    async refreshHardware() {
        console.log('🔄 [AUDIO] Refreshing professional hardware list...');
        // Al sincronizar hardware, limpiamos los overrides dinámicos para forzar una nueva medición física real
        this.channelOverrides.clear();
        this._coreAudioCache = { ts: 0, devices: [] };
        this._saveChannelOverrides();
        return await soundgrid.discoverNodes();
    }

    _isProHardwareLabel(label = '') {
        return /soundgrid|waves|dante|madi|digico|ravenna|x32|m32|behringer|focusrite|scarlett|motu|rme|presonus|audiobox|steinberg|midas|allen|heath|uaudio|universal audio|apollo|apogee|ssl|antelope|asio/i.test(String(label || ''));
    }

    _isLocalClient(clientKey) {
        const key = String(clientKey || '').trim().toLowerCase();
        return key === '127.0.0.1' || key === '::1' || key === '::ffff:127.0.0.1' || key === 'localhost';
    }

    _normalizeDeviceName(name) {
        if (!name || typeof name !== 'string') return '';
        return name
            .toLowerCase()
            .replace(/^(predeterminado|default|standard|comunicaciones|communications)\s*-\s*/i, '')
            .replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, '')
            .replace(/\s*\((built-in|integrado|integrada|virtual|usb)\)\s*$/i, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    async _execSystemProfilerJson() {
        const { stdout } = await execFileAsync('/usr/sbin/system_profiler', ['SPAudioDataType', '-json'], {
            timeout: 3000,
            maxBuffer: 2 * 1024 * 1024
        });
        return JSON.parse(stdout || '{}');
    }

    async _getMacCoreAudioDevices() {
        if (process.platform !== 'darwin') return [];
        if (this._coreAudioCache && (Date.now() - this._coreAudioCache.ts) < 10000 && Array.isArray(this._coreAudioCache.devices)) {
            return this._coreAudioCache.devices;
        }
        if (this._coreAudioPromise) {
            return await this._coreAudioPromise;
        }

        this._coreAudioPromise = (async () => {
            try {
                const parsed = await this._execSystemProfilerJson();
                const sections = Array.isArray(parsed && parsed.SPAudioDataType) ? parsed.SPAudioDataType : [];
                const rawItems = [];
                const collectItems = (arr) => {
                    for (const item of arr) {
                        if (!item || typeof item !== 'object') continue;
                        if (Array.isArray(item._items)) {
                            collectItems(item._items);
                        }
                        if (item._name) {
                            rawItems.push(item);
                        }
                    }
                };
                collectItems(sections);

                const byNormName = new Map();
                for (const item of rawItems) {
                    const name = String(item._name || '').trim();
                    const normName = this._normalizeDeviceName(name);
                    if (!normName) continue;
                    const inputChannels = parseInt(item.coreaudio_device_input, 10) || 0;
                    const outputChannels = parseInt(item.coreaudio_device_output, 10) || 0;
                    const transport = String(item.coreaudio_device_transport || '');
                    const isBuiltin = /builtin/i.test(transport);

                    if (byNormName.has(normName)) {
                        const existing = byNormName.get(normName);
                        existing.inputChannels = Math.max(existing.inputChannels, inputChannels);
                        existing.outputChannels = Math.max(existing.outputChannels, outputChannels);
                        existing.isBuiltin = existing.isBuiltin || isBuiltin;
                        if (!existing.transport && transport) existing.transport = transport;
                    } else {
                        byNormName.set(normName, {
                            name,
                            normName,
                            inputChannels,
                            outputChannels,
                            transport,
                            isBuiltin
                        });
                    }
                }

                const devices = Array.from(byNormName.values());
                this._coreAudioCache = { ts: Date.now(), devices };
                return devices;
            } catch (err) {
                console.warn('⚠️ [AUDIO-HW] CoreAudio system_profiler fallback:', err.message);
                return [];
            } finally {
                this._coreAudioPromise = null;
            }
        })();

        return await this._coreAudioPromise;
    }

    _matchCoreAudioDevice(coreDevices, deviceLabel, direction = 'input') {
        if (!Array.isArray(coreDevices) || coreDevices.length === 0) return null;
        const normLabel = this._normalizeDeviceName(deviceLabel);
        if (!normLabel || /^(default|por defecto del sistema|predeterminado|standard|mute)$/i.test(normLabel)) {
            return null;
        }

        const dirPool = coreDevices.filter(d => (direction === 'output' ? d.outputChannels : d.inputChannels) > 0);
        const searchPool = dirPool.length > 0 ? dirPool : coreDevices;

        const exact = searchPool.find(d => d.normName === normLabel);
        if (exact) return exact;

        let bestSub = null;
        let bestLen = 0;
        for (const d of searchPool) {
            if (!d.normName) continue;
            if (normLabel.includes(d.normName) || d.normName.includes(normLabel)) {
                if (d.normName.length > bestLen) {
                    bestLen = d.normName.length;
                    bestSub = d;
                }
            }
        }
        if (bestSub) return bestSub;

        const rawLower = String(deviceLabel || '').toLowerCase();
        const looksBuiltinLabel = /\b(built-in|macbook|imac|mac mini|mac studio|mac pro|internal|integrado|integrada)\b/i.test(rawLower);
        if (looksBuiltinLabel) {
            const builtinCandidates = searchPool.filter(d => d.isBuiltin);
            if (builtinCandidates.length === 1) {
                return builtinCandidates[0];
            }
            if (builtinCandidates.length > 1) {
                const labelTokens = normLabel.split(/[^a-z0-9]+/).filter(t => t.length >= 3);
                let bestBuilt = null;
                let bestScore = -1;
                for (const d of builtinCandidates) {
                    const score = labelTokens.filter(t => d.normName.includes(t)).length;
                    if (score > bestScore) {
                        bestScore = score;
                        bestBuilt = d;
                    }
                }
                if (bestBuilt) return bestBuilt;
            }
        }

        return null;
    }

    async getDeviceChannelInfo(deviceId, deviceLabel = '', clientKey = 'global', direction = 'input') {
        const dir = (direction === 'output') ? 'output' : 'input';
        // [Puerta 3] Resolución directa para deviceId native: sin pasar por system_profiler ni channelOverrides
        if (dir === 'input' && String(deviceId || '').startsWith('native:') && process.env.TALKME_NATIVE_AUDIO === '1' && this._isLocalClient(clientKey)) {
            const nativeCoordinator = require('./native-capture-coordinator');
            const nativeDevs = await nativeCoordinator.listDevices();
            const found = nativeDevs.find(d => d.id === deviceId);
            if (found && found.inputChannels > 0) {
                return {
                    channels: this._buildChannelList(found.inputChannels),
                    meta: { source: 'native', driver: found.driver, name: found.name, sampleRate: found.sampleRate }
                };
            }
        }
        if (process.platform === 'darwin' && this._isLocalClient(clientKey) && deviceLabel) {
            const coreDevices = await this._getMacCoreAudioDevices();
            const matched = this._matchCoreAudioDevice(coreDevices, deviceLabel, dir);
            if (matched) {
                const chCount = (dir === 'output') ? matched.outputChannels : matched.inputChannels;
                if (chCount > 0) {
                    console.log(`🍎 [COREAUDIO-HAL] ${matched.name} (${matched.transport}, ${dir}) -> ${chCount} canales`);
                    return {
                        channels: this._buildChannelList(chCount),
                        meta: {
                            source: 'coreaudio',
                            isBuiltin: !!matched.isBuiltin,
                            transport: matched.transport,
                            name: matched.name
                        }
                    };
                }
            }
        }

        const channels = await this.getDeviceChannels(deviceId, deviceLabel, clientKey, dir);
        return { channels, meta: null };
    }

    /**
     * Get list of all available devices with channel metadata
     */
    async getDevices(clientKey = 'global') {
        const devices = {
            input: [],
            output: []
        };

        if (!this._isLocalClient(clientKey || 'global')) {
            return devices;
        }

        // [Puerta 3] Dispositivos nativos reales del demonio C++ (solo Host local con TALKME_NATIVE_AUDIO=1)
        if (process.env.TALKME_NATIVE_AUDIO === '1') {
            try {
                const nativeCoordinator = require('./native-capture-coordinator');
                const nativeDevices = await nativeCoordinator.listDevices();
                for (const nd of nativeDevices) {
                    devices.input.push({
                        id: nd.id,
                        name: nd.name,
                        driver: nd.driver,
                        channels: nd.inputChannels,
                        sampleRate: nd.sampleRate,
                        backend: 'native'
                    });
                }
            } catch (e) {
                console.warn('⚠️ [AUDIO-HW] Degradación automática a modo navegador:', e.message);
            }
        }

        // 1. Enumerate ASIO Devices (if supported)
        if (this.asioSupported && this.asioInstance) {
            try {
                const asioDevices = this.asioInstance.getDevices();
                asioDevices.forEach(d => {
                    devices.input.push({
                        id: `asio:${d.name}`,
                        name: `${d.name} (ASIO)`,
                        channels: d.inputChannels || 8, // Default to 8 if not reported
                        type: 'asio'
                    });
                    devices.output.push({
                        id: `asio:${d.name}`,
                        name: `${d.name} (ASIO)`,
                        channels: d.outputChannels || 8,
                        type: 'asio'
                    });
                });
            } catch (err) {
                console.error('❌ Error enumerating ASIO devices:', err.message);
            }
        }

        // 2. SoundGrid Real Hardware / Detection
        // Ask the SoundGrid client for found nodes via RJ45
        const sgNodes = await soundgrid.discoverNodes();
        if (sgNodes.length > 0) {
            sgNodes.forEach(node => {
                devices.input.push({
                    id: `soundgrid:${node.id}`,
                    name: `${node.name}`,
                    channels: node.channels,
                    type: 'soundgrid',
                    ip: node.ip
                });
                devices.output.push({
                    id: `soundgrid:${node.id}`,
                    name: `${node.name}`,
                    channels: node.channels,
                    type: 'soundgrid',
                    ip: node.ip
                });
            });
        } else {
            // Fallback virtual entry if no hardware found yet
            devices.input.push({
                id: 'soundgrid-input',
                name: 'Waves SoundGrid (Virtual)',
                channels: 32, // User hardware capacity
                type: 'soundgrid'
            });
            devices.output.push({
                id: 'soundgrid-output',
                name: 'Waves SoundGrid (Virtual)',
                channels: 32,
                type: 'soundgrid'
            });
        }

        // 3. Virtual Talk.Me Driver
        devices.input.push({
            id: 'talkme-virtual-input',
            name: 'Talk.Me Virtual Driver',
            channels: 16,
            type: 'virtual'
        });
        devices.output.push({
            id: 'talkme-virtual-output',
            name: 'Talk.Me Virtual Driver',
            channels: 16,
            type: 'virtual'
        });

        return devices;
    }

    /**
     * Permite al frontend reportar la capacidad real detectada tras un probe físico,
     * aislando por clientKey y direction ('input' | 'output') para evitar colisiones
     * entre dispositivos con el mismo nombre en macOS CoreAudio y entre máquinas en LAN.
     */
    setDeviceChannels(deviceId, channels, label = '', clientKey = 'global', direction = 'input') {
        if (!deviceId) return;
        const count = parseInt(channels, 10);
        if (!count || count <= 0) return;

        const safeClient = clientKey || 'global';
        const dir = (direction === 'output') ? 'output' : 'input';
        const isGenericId = (deviceId === 'default' || deviceId === 'communications');

        // [Puerta 1] Nunca sobrescribir a la baja tarjetas Pro con el tope de 2ch de getUserMedia()
        const existingCount = this.channelOverrides.get(`${safeClient}:${dir}:${deviceId}`) || this.channelOverrides.get(`${dir}:${deviceId}`) || 0;
        if (count <= 2 && (existingCount > 2 || this._isProHardwareLabel(label))) {
            return;
        }

        this.channelOverrides.set(`${safeClient}:${dir}:${deviceId}`, count);
        if (label) {
            this.channelOverrides.set(`${safeClient}:${dir}:${label}`, count);
        }

        if (!isGenericId) {
            this.channelOverrides.set(`${dir}:${deviceId}`, count);
            if (label && !/^(default|predeterminado|standard|comunicaciones|communications)/i.test(label)) {
                this.channelOverrides.set(`${dir}:${label}`, count); // Cross-browser sharing aislado por sentido IN/OUT
            }
        }

        console.log(`📡 [AUDIO-HW] Capacidad actualizada [${safeClient}:${dir}]: ${label || deviceId} -> ${count} canales`);
        this._saveChannelOverrides();
    }

    /**
     * Get specifically the channel list for a device scoped by clientKey and direction
     * @param {string} deviceId 
     * @param {string} deviceLabel - Optional label from frontend to help identification
     * @param {string} clientKey - Client IP/session identifier to isolate overrides across machines
     * @param {string} direction - 'input' | 'output'
     */
    async getDeviceChannels(deviceId, deviceLabel = '', clientKey = 'global', direction = 'input') {
        const safeClient = clientKey || 'global';
        const dir = (direction === 'output') ? 'output' : 'input';
        const isGenericId = (deviceId === 'default' || deviceId === 'communications');

        // [Puerta 3] Resolución directa para deviceId native: sin caer en channelOverrides
        if (dir === 'input' && String(deviceId || '').startsWith('native:') && process.env.TALKME_NATIVE_AUDIO === '1' && this._isLocalClient(safeClient)) {
            try {
                const nativeCoordinator = require('./native-capture-coordinator');
                const nativeDevs = await nativeCoordinator.listDevices();
                const found = nativeDevs.find(d => d.id === deviceId);
                if (found && found.inputChannels > 0) {
                    return this._buildChannelList(found.inputChannels);
                }
            } catch (_) { }
        }

        // 0. Prioridad absoluta: Sobrescritura dinámica aislada por cliente y sentido (input/output)
        if (deviceId && this.channelOverrides.has(`${safeClient}:${dir}:${deviceId}`)) {
            const count = this.channelOverrides.get(`${safeClient}:${dir}:${deviceId}`);
            console.log(`📡 [AUDIO-HW] Usando override [${safeClient}:${dir}] para ID ${deviceId}: ${count} canales`);
            return this._buildChannelList(count);
        }
        if (deviceLabel && this.channelOverrides.has(`${safeClient}:${dir}:${deviceLabel}`)) {
            const count = this.channelOverrides.get(`${safeClient}:${dir}:${deviceLabel}`);
            console.log(`📡 [AUDIO-HW] Usando override [${safeClient}:${dir}] para label '${deviceLabel}': ${count} canales`);
            return this._buildChannelList(count);
        }

        // Retrocompatibilidad segura: solo para 'input' leer claves legadas sin prefijo de dirección (nunca contaminar 'output')
        if (dir === 'input') {
            if (deviceId && this.channelOverrides.has(`${safeClient}:${deviceId}`)) {
                const count = this.channelOverrides.get(`${safeClient}:${deviceId}`);
                console.log(`📡 [AUDIO-HW] Usando override legado [${safeClient}:input] para ID ${deviceId}: ${count} canales`);
                return this._buildChannelList(count);
            }
            if (deviceLabel && this.channelOverrides.has(`${safeClient}:${deviceLabel}`)) {
                const count = this.channelOverrides.get(`${safeClient}:${deviceLabel}`);
                console.log(`📡 [AUDIO-HW] Usando override legado [${safeClient}:input] para label '${deviceLabel}': ${count} canales`);
                return this._buildChannelList(count);
            }
        }

        // Fallback global sólo para dispositivos no genéricos (nunca propagar 'default'/'communications' entre clientes)
        if (!isGenericId) {
            if (this.channelOverrides.has(`${dir}:${deviceId}`)) {
                const count = this.channelOverrides.get(`${dir}:${deviceId}`);
                console.log(`📡 [AUDIO-HW] Usando override global [${dir}] para ID ${deviceId}: ${count} canales`);
                return this._buildChannelList(count);
            }
            if (deviceLabel && this.channelOverrides.has(`${dir}:${deviceLabel}`)) {
                const count = this.channelOverrides.get(`${dir}:${deviceLabel}`);
                console.log(`📡 [AUDIO-HW] Usando override global [${dir}] para label '${deviceLabel}': ${count} canales`);
                return this._buildChannelList(count);
            }
            if (dir === 'input') {
                if (this.channelOverrides.has(deviceId)) {
                    const count = this.channelOverrides.get(deviceId);
                    return this._buildChannelList(count);
                }
                if (deviceLabel && this.channelOverrides.has(deviceLabel)) {
                    const count = this.channelOverrides.get(deviceLabel);
                    return this._buildChannelList(count);
                }
            }
        }

        const all = await this.getDevices(safeClient);
        const dirDevices = (dir === 'output') ? all.output : all.input;
        
        // 1. Intentar coincidencia exacta por ID de backend nativo según sentido (ej. "asio:..." o "soundgrid:...")
        let dev = dirDevices.find(d => d.id === deviceId);
        
        // 2. Si no coincide el ID (caso común de ID dinámico de Chrome), buscar coincidencia por etiqueta 
        // con hardware real activo en el backend
        if (!dev && deviceLabel) {
            // A. Buscar en nodos de red activos de SoundGrid descubiertos por RJ45
            const sgNodes = await soundgrid.discoverNodes();
            if (soundgrid.isSoundGridDevice(deviceLabel)) {
                // Solo si hay un nodo físico real descubierto en la red
                const realNode = sgNodes.find(n => n.type === 'network-node' && n.channels > 0);
                if (realNode) {
                    dev = { channels: realNode.channels };
                    console.log(`🎯 [AUDIO-HW] Waves SoundGrid real detectado en red RJ45: ${realNode.name} -> ${dev.channels} canales`);
                }
            }
            
            // B. Buscar en dispositivos nativos ASIO activos respetando canales de entrada vs salida
            if (!dev && /asio/i.test(deviceLabel) && this.asioSupported && this.asioInstance) {
                try {
                    const asioDevices = this.asioInstance.getDevices();
                    const matchedAsio = asioDevices.find(d => 
                        deviceLabel.toLowerCase().includes(d.name.toLowerCase()) || 
                        d.name.toLowerCase().includes(deviceLabel.toLowerCase())
                    );
                    if (matchedAsio) {
                        const asioCh = (dir === 'output') ? (matchedAsio.outputChannels || 8) : (matchedAsio.inputChannels || 8);
                        dev = { channels: asioCh };
                        console.log(`🎯 [AUDIO-HW] Driver ASIO nativo activo emparejado [${dir}]: ${matchedAsio.name} -> ${dev.channels} canales`);
                    }
                } catch (e) {
                    console.warn('Error emparejando driver ASIO:', e);
                }
            }
        }

        // Si es un dispositivo genérico del navegador (Micrófono Realtek de portátil, etc) y no encaja en hardware nativo,
        // devolvemos [] para forzar al frontend a realizar el probe físico real con getUserMedia (y el nuevo chequeo de Web Audio).
        if (!dev) {
            console.log(`📡 [AUDIO-HW] Dispositivo genérico [${dir}] '${deviceLabel || deviceId}'. Retornando [] para probe físico local.`);
            return [];
        }

        return this._buildChannelList(dev.channels);
    }

    /**
     * Genera la estructura de lista de canales
     * @private
     */
    _loadChannelOverrides() {
        this.channelOverrides = new Map();
        const baseStorage = process.env.USER_DATA_PATH 
            ? path.join(process.env.USER_DATA_PATH, 'storage') 
            : path.join(__dirname, '..', 'storage');
        try { if (!fs.existsSync(baseStorage)) fs.mkdirSync(baseStorage, { recursive: true }); } catch (_) {}
        const filePath = path.join(baseStorage, 'channelOverrides.json');
        try {
            if (fs.existsSync(filePath)) {
                const raw = fs.readFileSync(filePath, 'utf8');
                const json = JSON.parse(raw);
                let purged = false;
                for (const [k, v] of Object.entries(json)) {
                    const num = Number(v);
                    if (num <= 2 && this._isProHardwareLabel(k)) {
                        purged = true;
                        continue;
                    }
                    this.channelOverrides.set(k, num);
                }
                if (purged) {
                    console.log('🧹 [AUDIO] Purgadas entradas <=2ch contaminadas de tarjetas Pro en channelOverrides.json');
                    this._saveChannelOverrides();
                }
                console.log('🔧 [AUDIO] Channel overrides loaded from JSON');
            }
        } catch (e) {
            console.warn('⚠️ [AUDIO] Failed to load channel overrides:', e.message);
        }
    }

    _saveChannelOverrides() {
        const baseStorage = process.env.USER_DATA_PATH 
            ? path.join(process.env.USER_DATA_PATH, 'storage') 
            : path.join(__dirname, '..', 'storage');
        try { if (!fs.existsSync(baseStorage)) fs.mkdirSync(baseStorage, { recursive: true }); } catch (_) {}
        const filePath = path.join(baseStorage, 'channelOverrides.json');
        try {
            const obj = Object.fromEntries(this.channelOverrides);
            fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf8');
            console.log('💾 [AUDIO] Channel overrides saved');
        } catch (e) {
            console.error('❌ [AUDIO] Failed to save channel overrides:', e.message);
        }
    }

    _buildChannelList(count) {
        const channels = [];
        for (let i = 1; i <= count; i++) {
            channels.push({
                index: i - 1,
                label: `Ch ${i}`
            });
        }
        return channels;
    }

}

module.exports = new AudioDeviceManager();
