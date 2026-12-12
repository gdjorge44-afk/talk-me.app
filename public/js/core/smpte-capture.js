/**
 * 🕒 SMPTE Capture Bridge (v60)
 * 
 * Propósito: Capturar audio LTC desde el navegador y enviarlo al servidor
 * para su decodificación en tiempo real.
 */

class SMPTECapture {
    constructor(socket = null) {
        this.socket = socket;
        this.audioContext = null;
        this.stream = null;
        this.processor = null;
        this.smpteNode = null;
        this.sourceNode = null;
        this.splitterNode = null;
        this.analyserNode = null;
        this.silentGain = null;
        this.isActive = false;
        this.lastPeak = 0;
        this.sampleRate = 48000;
        this.bufferSize = 1024; 
        this.currentChannelIndex = 0; // [v60.Elite] Trackeo de canal activo
        this.currentDeviceId = null; // [v60.Elite] Trackeo de dispositivo activo
        this.isMonitoringOnly = false; // [v60.Elite] Si es true, recibe tiempo pero NO envía audio
        this._listenersBound = false;
        this._startSeq = 0;
        this._ownsStream = false;
        this._ownsContext = false;
        this._diagTimer = null;
        
        // [v60.Elite] Blindaje Defensivo: Evitar crash si el socket no está listo
        if (this.socket) {
            this._setupSocketListeners();
        }
    }

    /**
     * Comprueba si el stream está compartido con el Master, caché o Sub-usuarios.
     */
    _isStreamShared(stream) {
        if (!stream) return false;
        if (window.mediaStream === stream) return true;
        if (window._deviceStreamCache) {
            for (const devId of Object.keys(window._deviceStreamCache)) {
                if (window._deviceStreamCache[devId] && window._deviceStreamCache[devId].stream === stream) {
                    return true;
                }
            }
        }
        if (window._subUserPipelines) {
            for (const subId of Object.keys(window._subUserPipelines)) {
                if (window._subUserPipelines[subId] && window._subUserPipelines[subId].stream === stream) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Vincula un socket de forma tardía si no estaba disponible en el constructor
     */
    setSocket(socket) {
        this.socket = socket;
        this._setupSocketListeners();
    }

    _setupSocketListeners() {
        if (!this.socket || this._listenersBound) return;
        this._listenersBound = true;

        // Listener de conflicto para pasar a modo monitor
        this.socket.on('smpte-capture-conflict', (data) => {
            console.log(`⚠️ [SMPTE] Canal ocupado por otra pestaña. Entrando en Modo Monitor Pasivo.`);
            this.isMonitoringOnly = true;
        });

        this.socket.on('smpte-capture-available', (data) => {
            if (this.isActive && this.isMonitoringOnly) {
                console.log(`🚀 [SMPTE] Canal liberado. Tomando el relevo como Productor Activo.`);
                this.isMonitoringOnly = false;
            }
        });
    }

    _matchesActiveMaster(deviceId, resolvedLabel) {
        try {
            if (!window.mediaStream || !window.mediaStream.active) return false;
            const masterTrack = window.mediaStream.getAudioTracks ? window.mediaStream.getAudioTracks()[0] : null;
            if (!masterTrack || masterTrack.readyState !== 'live') return false;
            const masterDevId = masterTrack.getSettings ? (masterTrack.getSettings().deviceId || '') : '';
            const masterLabel = masterTrack.label || '';
            if (deviceId && deviceId !== 'default' && masterDevId && masterDevId === deviceId) {
                return true;
            }
            const stripPrefix = (s) => String(s || '').replace(/^(predeterminado|default|standard|comunicaciones|communications)\s*-\s*/i, '').trim().toLowerCase();
            const cleanReq = stripPrefix(resolvedLabel);
            const cleanMaster = stripPrefix(masterLabel);
            if (cleanReq && cleanMaster && cleanReq === cleanMaster) {
                return true;
            }
            return false;
        } catch (_) {
            return false;
        }
    }

    _emitDiag(phase, payload = {}) {
        try {
            if (this.socket && this.socket.connected) {
                this.socket.emit('smpte-diag', { phase, ...payload, ts: Date.now() });
            }
        } catch (_) { }
    }

    async _loadWorkletModule(localCtx) {
        let blobUrl = null;
        try {
            const resp = await fetch('/js/workers/smpte-processor.js', { cache: 'no-store' });
            if (resp.ok) {
                const code = await resp.text();
                const blob = new Blob([code], { type: 'application/javascript' });
                blobUrl = URL.createObjectURL(blob);
                await localCtx.audioWorklet.addModule(blobUrl);
                return;
            }
        } catch (fetchErr) {
            console.warn('⚠️ [SMPTE] Fallback carga directa AudioWorklet:', fetchErr.message || fetchErr);
        } finally {
            if (blobUrl) {
                try { URL.revokeObjectURL(blobUrl); } catch (_) { }
            }
        }
        await localCtx.audioWorklet.addModule('/js/workers/smpte-processor.js');
    }

    async start(deviceId = null, channelIndex = 0, deviceLabel = '') {
        const mySeq = ++this._startSeq;

        if (this.isActive || this.audioContext || this.smpteNode || this.silentGain || this.stream) {
            await this.stop();
        }
        if (mySeq !== this._startSeq) return false;

        // [v60.Elite] CASTING CRÍTICO: Asegurar que el canal sea un número para evitar fallos de ruteo
        this.currentChannelIndex = parseInt(channelIndex, 10) || 0;
        this.currentDeviceId = deviceId || 'default';
        this.isMonitoringOnly = false; // Reset al empezar
        this.lastPeak = 0;
        let chanIdx = this.currentChannelIndex;

        // [Puerta 3] Suscripción nativa para SMPTE LTC (sin getUserMedia)
        if (String(this.currentDeviceId).startsWith('native:')) {
            this.isNative = true;
            this.isActive = true;
            const sock = this.socket || window.socket;
            if (sock) {
                this._nativeSmpteHandler = (data) => {
                    if (!this.isActive || this.isMonitoringOnly || !data) return;
                    this.lastPeak = data.peak || 0;
                    if (window.AudioStateManager) {
                        window.AudioStateManager.set('smptePeak', this.lastPeak);
                        window.AudioStateManager.set('smpteClipping', this.lastPeak > 0.95);
                    }
                    if (typeof window.updateChatHeaderTimecode === 'function') {
                        window.updateChatHeaderTimecode(data);
                    }
                };
                sock.on('smpte-sync', this._nativeSmpteHandler);
                if (sock.connected) {
                    sock.emit('native-audio-subscribe', {
                        role: 'smpte',
                        deviceId: this.currentDeviceId,
                        channelIndex: chanIdx,
                        mode: 'monitor'
                    });
                }
            }
            return true;
        }
        this.isNative = false;

        let resolvedLabel = deviceLabel || '';
        if (!resolvedLabel && this.currentDeviceId && window.lastAudioDevices) {
            const dev = window.lastAudioDevices.find(d => d.deviceId === this.currentDeviceId);
            if (dev && dev.label) resolvedLabel = dev.label;
        }

        try {
            let acquiredStream = null;
            let ownsStream = false;
            let isSharedWithMaster = false;

            // [v60.Murphy-CoreAudio] Doble vía explícita:
            // Camino A: Si SMPTE coincide con la tarjeta activa del Master (y cubre el canal pedido), compartir stream + contexto.
            if (this._matchesActiveMaster(this.currentDeviceId, resolvedLabel)) {
                const masterTrack = window.mediaStream.getAudioTracks()[0];
                const masterCh = (masterTrack && masterTrack.getSettings && masterTrack.getSettings().channelCount) || 1;
                if (chanIdx === 0 || masterCh > chanIdx) {
                    acquiredStream = window.mediaStream;
                    ownsStream = false;
                    isSharedWithMaster = true;
                }
            }

            // Camino B: Dispositivo físico independiente del Master -> getUserMedia directo y limpio con { ideal } (sin caché vieja ni { exact: parsedCaps })
            if (!acquiredStream) {
                const directAudio = {
                    echoCancellation: false,
                    noiseSuppression: false,
                    autoGainControl: false,
                    channelCount: { ideal: Math.max(2, chanIdx + 1) }
                };
                if (this.currentDeviceId && this.currentDeviceId !== 'default') {
                    directAudio.deviceId = { exact: this.currentDeviceId };
                }
                try {
                    acquiredStream = await navigator.mediaDevices.getUserMedia({ audio: directAudio });
                    ownsStream = true;
                } catch (directErr) {
                    console.warn('⚠️ [SMPTE] getUserMedia directo falló, usando fallback getDeviceStream(force:true):', directErr.message);
                    if (typeof window.getDeviceStream === 'function') {
                        acquiredStream = await window.getDeviceStream(this.currentDeviceId, {
                            force: true,
                            requiredChannel: chanIdx,
                            label: resolvedLabel
                        });
                        ownsStream = false;
                    } else {
                        throw directErr;
                    }
                }
            }

            if (mySeq !== this._startSeq) {
                if (ownsStream && acquiredStream && !this._isStreamShared(acquiredStream)) {
                    try { acquiredStream.getTracks().forEach(t => t.stop()); } catch (_) { }
                }
                return false;
            }

            this.stream = acquiredStream;
            this._ownsStream = ownsStream;

            const acquiredTrack = this.stream.getAudioTracks ? this.stream.getAudioTracks()[0] : null;
            const acquiredSettings = (acquiredTrack && acquiredTrack.getSettings) ? acquiredTrack.getSettings() : {};
            const trackSampleRate = acquiredSettings.sampleRate || undefined;

            // Camino A comparte window.audioContext; Camino B crea un AudioContext propio alineado al sampleRate nativo de la tarjeta USB
            const AudioCtxCtor = window.AudioContext || window.webkitAudioContext;
            let localCtx = null;
            if (isSharedWithMaster && window.audioContext && window.audioContext.state !== 'closed') {
                localCtx = window.audioContext;
                this._ownsContext = false;
            } else {
                try {
                    localCtx = new AudioCtxCtor(
                        trackSampleRate ? { latencyHint: 'interactive', sampleRate: trackSampleRate } : { latencyHint: 'interactive' }
                    );
                } catch (_) {
                    localCtx = new AudioCtxCtor({ latencyHint: 'interactive' });
                }
                this._ownsContext = true;
            }
            this.audioContext = localCtx;

            // [v60.Elite] Auto-Recuperación de Contexto (solo si somos dueños del contexto)
            if (this._ownsContext) {
                localCtx.onstatechange = () => {
                    if (this.audioContext === localCtx && localCtx.state === 'suspended' && this.isActive) {
                        console.warn('⚠️ [SMPTE] AudioContext suspendido. Intentando reanudar...');
                        localCtx.resume().catch(() => { });
                    }
                };
            }
            this.sampleRate = localCtx.sampleRate;

            // [v60.Elite] Carga del Procesador "Tanque Ágil" (AudioWorklet)
            try {
                // Cada AudioContext necesita su propia carga del módulo
                if (!localCtx._smpteLoaded) {
                    localCtx._smpteLoaded = this._loadWorkletModule(localCtx);
                }
                await localCtx._smpteLoaded;

                if (mySeq !== this._startSeq || this.audioContext !== localCtx) {
                    if (this._ownsContext) {
                        try { await localCtx.close(); } catch (_) { }
                    }
                    return false;
                }

                this.smpteNode = new AudioWorkletNode(localCtx, 'smpte-processor');
                
                this.smpteNode.port.onmessage = (event) => {
                    if (!this.isActive || this.isMonitoringOnly) return;
                    
                    const { type, timecode, hours, minutes, seconds, frames, peak, quality } = event.data;
                    
                    if (type === 'timecode' && timecode) {
                        console.debug(`🕒 [SMPTE] Data received: ${timecode}`);
                    }
                    
                    if (type === 'telemetry') {
                        this.lastPeak = peak;
                        if (window.AudioStateManager) {
                            window.AudioStateManager.set('smptePeak', peak);
                            window.AudioStateManager.set('smpteClipping', peak > 0.95);
                        }
                    } else if (type === 'timecode') {
                        // [v60.Elite] Actualización instantánea en la cabecera del chat
                        if (typeof window.updateChatHeaderTimecode === 'function') {
                            window.updateChatHeaderTimecode(event.data);
                        }

                        // [v60.Elite] ENVÍO ATÓMICO DE METADATOS
                        if (this.socket) {
                            this.socket.emit('smpte-sync', {
                                timecode: timecode,
                                hours: hours,
                                minutes: minutes,
                                seconds: seconds,
                                frames: frames,
                                fps: event.data.fps || 25,
                                isDropFrame: !!event.data.isDropFrame,
                                level: event.data.level || 'optimal',
                                peak: this.lastPeak || event.data.peak || 0,
                                quality: quality || 1.0,
                                channel: this.currentChannelIndex || 0,
                                timestamp: Date.now() // Sello para compensación NTP
                            });
                        }
                    }
                };

                const source = localCtx.createMediaStreamSource(this.stream);
                this.sourceNode = source;
                const track = this.stream.getAudioTracks()[0];
                if (track && !this._isStreamShared(this.stream)) {
                    track.enabled = true;
                }
                const settings = track ? track.getSettings() : {};
                const actualChannels = settings.channelCount || source.channelCount || 1;
                
                // [v60.Elite] Verificación de Límites de Hardware (No destructivo)
                if (chanIdx >= actualChannels) {
                    console.warn(`⚠️ [SMPTE] DESVIACIÓN DETECTADA: El canal seleccionado (${chanIdx + 1}) excede la capacidad del stream (${actualChannels} ch). El audio podría estar en silencio.`);
                }

                const splitterChannels = Math.max(actualChannels, chanIdx + 1, 2);
                const splitter = localCtx.createChannelSplitter(splitterChannels);
                this.splitterNode = splitter;
                source.connect(splitter);
                
                // Conectamos el canal seleccionado al procesador (input 0) y a un AnalyserNode de bombeo continuo
                splitter.connect(this.smpteNode, chanIdx, 0);
                try {
                    const analyser = localCtx.createAnalyser();
                    analyser.fftSize = 256;
                    splitter.connect(analyser, chanIdx, 0);
                    this.analyserNode = analyser;
                } catch (_) { }

                // [v60.Murphy-CoreAudio] En macOS CoreAudio/WebKit/Chromium un AudioWorklet desconectado
                // en salida puede quedar sin bombeo de render quantum. Sumidero silencioso (gain=0) obligatorio.
                const silentGain = localCtx.createGain();
                silentGain.gain.value = 0;
                this.smpteNode.connect(silentGain);
                silentGain.connect(localCtx.destination);
                this.silentGain = silentGain;

                // Forzar activación proactiva (Safari/Chrome/Firefox)
                if (localCtx.state === 'suspended') {
                    await localCtx.resume();
                }

                if (mySeq !== this._startSeq) {
                    await this.stop();
                    return false;
                }

                this.isActive = true;
                if (window.AudioStateManager) window.AudioStateManager.set('smpteChannelError', false);

                const diagBase = {
                    requestedDevId: this.currentDeviceId,
                    requestedLabel: resolvedLabel || '',
                    actualTrackLabel: track ? (track.label || '') : '',
                    actualDevId: settings.deviceId || '',
                    trackState: track ? track.readyState : 'none',
                    trackEnabled: track ? !!track.enabled : false,
                    trackChannels: actualChannels,
                    trackSampleRate: settings.sampleRate || 0,
                    ctxSampleRate: localCtx.sampleRate || 0,
                    ctxState: localCtx.state,
                    isSharedStream: isSharedWithMaster,
                    ownsContext: this._ownsContext,
                    channel: chanIdx + 1
                };
                console.log(`🚀 [SMPTE] Tanque Ágil Activado (Dev: ${diagBase.actualTrackLabel || resolvedLabel || this.currentDeviceId}, Ch: ${chanIdx + 1}/${actualChannels}, SR: ${diagBase.trackSampleRate}/${diagBase.ctxSampleRate}, Shared: ${isSharedWithMaster})`);
                this._emitDiag('started', { ...diagBase, lastPeak: this.lastPeak });

                if (this._diagTimer) clearTimeout(this._diagTimer);
                this._diagTimer = setTimeout(() => {
                    if (mySeq === this._startSeq && this.isActive) {
                        this._emitDiag('probe_2.5s', {
                            ...diagBase,
                            ctxState: this.audioContext ? this.audioContext.state : 'closed',
                            trackState: track ? track.readyState : 'none',
                            lastPeak: this.lastPeak || 0
                        });
                    }
                }, 2500);
                return true;

            } catch (workletErr) {
                console.error('❌ [SMPTE] Fallo al cargar AudioWorklet:', workletErr);
                if (window.AudioStateManager) window.AudioStateManager.set('smpteChannelError', true);
                if (this._ownsContext) {
                    try { await localCtx.close(); } catch (_) { }
                }
                if (this.audioContext === localCtx) {
                    this.audioContext = null;
                    this._ownsContext = false;
                }
                return false;
            }

        } catch (err) {
            console.error('❌ [SMPTE] Error al acceder al dispositivo de audio:', err);
            if (window.AudioStateManager) window.AudioStateManager.set('smpteChannelError', true);
            return false;
        }
    }

    async stop() {
        if (this._diagTimer) {
            clearTimeout(this._diagTimer);
            this._diagTimer = null;
        }
        const hadResources = this.isActive || this.isNative || this.audioContext || this.sourceNode || this.splitterNode || this.analyserNode || this.smpteNode || this.silentGain || this.stream;
        if (!hadResources) return;

        this.isActive = false;

        if (this.isNative) {
            this.isNative = false;
            const sock = this.socket || window.socket;
            if (sock) {
                if (this._nativeSmpteHandler) {
                    try { sock.off('smpte-sync', this._nativeSmpteHandler); } catch (_) { }
                    this._nativeSmpteHandler = null;
                }
                if (sock.connected) {
                    sock.emit('native-audio-unsubscribe', { role: 'smpte' });
                }
            }
            return;
        }

        if (this.sourceNode) {
            try { this.sourceNode.disconnect(); } catch (_) { }
            this.sourceNode = null;
        }

        if (this.splitterNode) {
            try { this.splitterNode.disconnect(); } catch (_) { }
            this.splitterNode = null;
        }

        if (this.analyserNode) {
            try { this.analyserNode.disconnect(); } catch (_) { }
            this.analyserNode = null;
        }

        if (this.smpteNode) {
            try { this.smpteNode.disconnect(); } catch (_) { }
            this.smpteNode = null;
        }

        if (this.silentGain) {
            try { this.silentGain.disconnect(); } catch (_) { }
            this.silentGain = null;
        }

        if (this.audioContext) {
            const ctx = this.audioContext;
            const ownsCtx = this._ownsContext;
            this.audioContext = null;
            this._ownsContext = false;
            if (ownsCtx) {
                try {
                    await ctx.close();
                } catch (e) {}
            }
        }

        if (this.stream) {
            const streamToRelease = this.stream;
            const owned = this._ownsStream;
            this.stream = null;
            this._ownsStream = false;
            if (owned && !this._isStreamShared(streamToRelease)) {
                try { streamToRelease.getTracks().forEach(track => track.stop()); } catch (_) { }
            }
        }

        console.log('🛑 [SMPTE] Captura de audio detenida');
    }

    /**
     * [v60.Elite] Conversión de alta fidelidad para LTC
     * Se evita la ganancia destructiva para no deformar los pulsos.
     */
    _float32ToInt16(buffer) {
        let l = buffer.length;
        let buf = new Int16Array(l);
        while (l--) {
            // Normalización suave (limitación a 1.0)
            const s = Math.max(-1, Math.min(1, buffer[l]));
            buf[l] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        }
        return buf;
    }
}

export default SMPTECapture;
