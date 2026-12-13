/**
 * NativeChannelProcessor - Réplica en servidor de la máquina de estados de audio
 * de module-audio-capture.js (Pre-Roll 4800, VAD con histéresis, PTT y TTS Gate).
 */
class NativeChannelProcessor {
    constructor({
        key,
        subUserId = 'root',
        lang = 'es',
        category = 'General',
        micMode = 'auto',
        sensitivity = 50,
        ttsGateEnabled = false,
        dispatch
    }) {
        this.key = key;
        this.subUserId = subUserId;
        this.lang = lang;
        this.category = category;
        this.micMode = micMode; // 'auto' | 'ptt' | 'always'
        const parsedSens = Number(sensitivity);
        this.sensitivity = Number.isFinite(parsedSens) ? parsedSens : 50;
        this.ttsGateEnabled = Boolean(ttsGateEnabled);
        this.isPTTActive = false;
        this.isTTSPlaying = false;
        this.dispatch = dispatch; // { voskStart, voskChunk, voskEnd, streamStart, streamChunk, streamEnd }

        this.PRE_ROLL_MAX_SAMPLES = 4800; // ~300ms @ 16kHz
        this.CHUNK_SAMPLES = 4000;        // ~250ms @ 16kHz
        this.VAD_HOLD_TIME = 750;

        this.smoothedRMS = 0;
        this.isVADActive = false;
        this.silenceStart = 0;
        this.preRoll = [];
        this.preRollSamples = 0;
        this.voskAccum = [];
        this.voskSamples = 0;
        this.streamAccum = [];
        this.streamSamples = 0;
        this.streamId = null;
        this.streamSeq = 0; // Numérico (Number) alineado con nackCache / audio-stream-chunk
        this.sessionActive = false;
    }

    updateConfig(cfg = {}) {
        if (cfg.lang !== undefined) this.lang = cfg.lang;
        if (cfg.category !== undefined) this.category = cfg.category;
        if (cfg.micMode !== undefined) this.micMode = cfg.micMode;
        if (cfg.sensitivity !== undefined) {
            const parsedSens = Number(cfg.sensitivity);
            this.sensitivity = Number.isFinite(parsedSens) ? parsedSens : 50;
        }
        if (cfg.isPTTActive !== undefined) this.isPTTActive = Boolean(cfg.isPTTActive);
        if (cfg.ttsGateEnabled !== undefined) this.ttsGateEnabled = Boolean(cfg.ttsGateEnabled);
        if (cfg.isTTSPlaying !== undefined) this.isTTSPlaying = Boolean(cfg.isTTSPlaying);
    }

    processPcm16Buffer(int16Buffer) {
        if (!int16Buffer || int16Buffer.length < 2) return;
        const sampleCount = int16Buffer.length >> 1;
        const f32 = new Float32Array(sampleCount);
        let sum = 0;
        for (let i = 0; i < sampleCount; i++) {
            const s = int16Buffer.readInt16LE(i * 2) / 32768;
            f32[i] = s;
            sum += s * s;
        }
        const rms = Math.sqrt(sum / sampleCount);
        this.smoothedRMS = this.smoothedRMS + (rms - this.smoothedRMS) * 0.2;

        if (this.ttsGateEnabled && this.isTTSPlaying) {
            this._pushPreRoll(f32);
            return;
        }

        const now = Date.now();
        if (this.micMode === 'auto') {
            const startThr = this.sensitivity / 1000;
            const stopThr = startThr * 0.5;
            if (!this.isVADActive) {
                if (this.smoothedRMS >= startThr && this.smoothedRMS > 0.0005) {
                    this.isVADActive = true;
                    this.silenceStart = 0;
                    this._openSession();
                } else {
                    this._pushPreRoll(f32);
                    return;
                }
            } else if (this.smoothedRMS < stopThr) {
                if (this.silenceStart === 0) this.silenceStart = now;
                if (now - this.silenceStart > this.VAD_HOLD_TIME) {
                    this.isVADActive = false;
                    this.silenceStart = 0;
                    this.closeSession();
                    return;
                }
            } else {
                this.silenceStart = 0;
            }
        } else if (this.micMode === 'ptt') {
            if (this.isPTTActive && !this.sessionActive) this._openSession();
            if (!this.isPTTActive) {
                if (this.sessionActive) this.closeSession();
                this._pushPreRoll(f32);
                return;
            }
        } else if (!this.sessionActive) {
            this._openSession();
        }

        this._enqueueAudio(f32);
    }

    _pushPreRoll(f32) {
        this.preRoll.push(f32);
        this.preRollSamples += f32.length;
        while (this.preRoll.length > 0 && this.preRollSamples > this.PRE_ROLL_MAX_SAMPLES) {
            const dropped = this.preRoll.shift();
            this.preRollSamples -= dropped ? dropped.length : 0;
        }
    }

    _openSession() {
        if (this.sessionActive) return;
        this.sessionActive = true;
        this.streamId = `native-${this.subUserId}-${Date.now()}`;
        this.streamSeq = 0;
        if (this.dispatch.voskStart) {
            this.dispatch.voskStart({ subUserId: this.subUserId, lang: this.lang });
        }
        if (this.dispatch.streamStart) {
            this.dispatch.streamStart({
                streamId: this.streamId,
                category: this.category,
                subUserId: this.subUserId === 'root' ? null : this.subUserId
            });
        }
        for (const pre of this.preRoll) this._enqueueAudio(pre);
        this.preRoll = [];
        this.preRollSamples = 0;
    }

    _enqueueAudio(f32) {
        this.voskAccum.push(f32);
        this.voskSamples += f32.length;
        if (this.voskSamples >= this.CHUNK_SAMPLES) this._flushVosk();

        this.streamAccum.push(f32);
        this.streamSamples += f32.length;
        if (this.streamSamples >= this.CHUNK_SAMPLES) this._flushStream();
    }

    _flushVosk() {
        if (!this.voskSamples) return;
        const int16 = this._mergeToInt16(this.voskAccum, this.voskSamples);
        this.voskAccum = [];
        this.voskSamples = 0;
        if (this.dispatch.voskChunk) {
            this.dispatch.voskChunk({ subUserId: this.subUserId, streamingId: this.streamId, audioData: int16 });
        }
    }

    _flushStream() {
        if (!this.streamSamples) return;
        const int16 = this._mergeToInt16(this.streamAccum, this.streamSamples);
        this.streamAccum = [];
        this.streamSamples = 0;
        if (this.dispatch.streamChunk) {
            this.dispatch.streamChunk({
                streamId: this.streamId,
                seq: this.streamSeq++,
                chunk: int16,
                mimeType: 'audio/pcm;rate=16000',
                timestamp: Date.now(),
                category: this.category,
                subUserId: this.subUserId === 'root' ? null : this.subUserId
            });
        }
    }

    closeSession() {
        if (!this.sessionActive) return;
        this._flushVosk();
        this._flushStream();
        if (this.dispatch.voskEnd) {
            this.dispatch.voskEnd({ subUserId: this.subUserId, streamingId: this.streamId });
        }
        if (this.dispatch.streamEnd) {
            this.dispatch.streamEnd({ streamId: this.streamId });
        }
        this.sessionActive = false;
        this.streamId = null;
    }

    _mergeToInt16(chunks, totalSamples) {
        const buf = Buffer.allocUnsafe(totalSamples * 2);
        let offset = 0;
        for (const arr of chunks) {
            for (let i = 0; i < arr.length; i++) {
                const s = Math.max(-1, Math.min(1, arr[i]));
                buf.writeInt16LE(s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), offset);
                offset += 2;
            }
        }
        return buf;
    }
}

module.exports = NativeChannelProcessor;
