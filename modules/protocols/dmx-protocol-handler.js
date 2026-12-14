const { EventEmitter } = require('events');

/**
 * DmxProtocolHandler - Clase base común para protocolos DMX sobre IP (sACN / Art-Net).
 * Provee:
 *  - Buffer de estado de 512 canales por universo en salida (evita que múltiples triggers se pisen con ceros).
 *  - Filtro anti-flood en entrada (solo emite cuando cambia algún canal respecto al último frame).
 */
class DmxProtocolHandler extends EventEmitter {
    constructor(protocolName) {
        super();
        this.protocolName = protocolName;
        this.outBuffers = new Map(); // universe -> Uint8Array(512)
        this.lastInFrames = new Map(); // universe -> Uint8Array(512)
    }

    /**
     * Actualiza el buffer de salida de un universo con los canales indicados y retorna el buffer completo (512 bytes)
     * junto con el índice más alto activo (1..512).
     * @param {number} universe
     * @param {Array<{channel: number, value: number}>} channels
     * @returns {{ buffer: Uint8Array, maxChannel: number }}
     */
    updateOutBuffer(universe, channels = []) {
        const uni = Number.isFinite(parseInt(universe, 10)) ? parseInt(universe, 10) : 0;
        const key = `${this.protocolName}:${uni}`;
        let buf = this.outBuffers.get(key);
        if (!buf) {
            buf = new Uint8Array(512);
            this.outBuffers.set(key, buf);
        }

        let maxChannel = 1;
        for (const ch of channels) {
            const idx = (parseInt(ch.channel, 10) || 1) - 1;
            if (idx >= 0 && idx < 512) {
                buf[idx] = Math.max(0, Math.min(255, Math.round(Number(ch.value) || 0)));
                if (idx + 1 > maxChannel) maxChannel = idx + 1;
            }
        }

        // Asegurar que maxChannel cubra cualquier canal activo previo
        for (let i = 511; i >= maxChannel; i--) {
            if (buf[i] !== 0) {
                maxChannel = i + 1;
                break;
            }
        }

        return { buffer: buf, maxChannel };
    }

    /**
     * Evalúa un frame DMX entrante y emite 'trigger' únicamente si algún canal cambió.
     * @param {number} universe
     * @param {Buffer|Uint8Array} slotsData
     */
    processIncomingFrame(universe, slotsData) {
        if (!slotsData || slotsData.length === 0) return;

        const uni = Number.isFinite(parseInt(universe, 10)) ? parseInt(universe, 10) : 0;
        const key = `${this.protocolName}:${uni}`;
        let prev = this.lastInFrames.get(key);
        const len = Math.min(512, slotsData.length);
        let changed = false;

        if (!prev) {
            prev = new Uint8Array(512);
            this.lastInFrames.set(key, prev);
            changed = true;
        } else {
            for (let i = 0; i < len; i++) {
                if (prev[i] !== slotsData[i]) {
                    changed = true;
                    break;
                }
            }
        }

        if (!changed) return;

        for (let i = 0; i < len; i++) {
            prev[i] = slotsData[i];
        }

        this.emit('trigger', {
            type: this.protocolName,
            universe: uni,
            slotsData: prev
        });
    }
}

module.exports = DmxProtocolHandler;
