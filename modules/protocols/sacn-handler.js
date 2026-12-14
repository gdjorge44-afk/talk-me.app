const e131 = (() => { try { return require('e131'); } catch (e) { return null; } })();
const DmxProtocolHandler = require('./dmx-protocol-handler');

/**
 * SacnHandler - Motor de escucha UDP (puerto 5568) para Triggers sACN (E1.31) IN.
 * Universos base 1 (1..63999).
 */
class SacnHandler extends DmxProtocolHandler {
    constructor() {
        super('SACN');
        this.server = null;
        this.activeUniverses = new Set();
    }

    /**
     * Inicia o actualiza la escucha de universos sACN sin recrear el servidor si ya está activo.
     * @param {number[]} universes
     */
    start(universes = [1]) {
        if (!e131) {
            console.warn('⚠️ [sACN-IN] Librería e131 no disponible.');
            return;
        }

        const targetUniverses = new Set(
            (Array.isArray(universes) ? universes : [universes])
                .map(u => parseInt(u, 10))
                .filter(u => Number.isFinite(u) && u >= 1 && u <= 63999)
        );
        if (targetUniverses.size === 0) targetUniverses.add(1);

        if (!this.server) {
            try {
                const initialList = Array.from(targetUniverses);
                this.server = new e131.Server(initialList);
                this.activeUniverses = new Set(initialList);

                this.server.on('packet', (packet) => {
                    try {
                        const universe = packet.getUniverse();
                        if (!this.activeUniverses.has(universe)) return;
                        const slotsData = packet.getSlotsData();
                        this.processIncomingFrame(universe, slotsData);
                    } catch (err) {
                        // Protección contra paquetes malformados
                    }
                });

                this.server.on('error', (err) => {
                    console.error('❌ [sACN-IN] Error UDP:', err.message);
                    if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
                        this.stop();
                    }
                });

                console.log(`💡 [sACN-IN] Escuchando UDP 5568 en universos: ${initialList.join(', ')}`);
            } catch (e) {
                console.error('❌ [sACN-IN] Fallo al iniciar servidor sACN:', e.message);
                this.server = null;
            }
            return;
        }

        // Actualización dinámica de universos sin destruir el servidor
        for (const u of targetUniverses) {
            if (!this.activeUniverses.has(u)) {
                this.activeUniverses.add(u);
                if (typeof this.server.addUniverse === 'function') {
                    try { this.server.addUniverse(u); } catch (e) {}
                }
            }
        }
        for (const u of Array.from(this.activeUniverses)) {
            if (!targetUniverses.has(u)) {
                this.activeUniverses.delete(u);
            }
        }
    }

    stop() {
        if (this.server) {
            try {
                this.server.close();
                console.log('🛑 [sACN-IN] Servidor detenido.');
            } catch (e) {}
            this.server = null;
            this.activeUniverses.clear();
        }
    }
}

module.exports = new SacnHandler();
