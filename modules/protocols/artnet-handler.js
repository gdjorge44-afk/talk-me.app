const dgram = require('dgram');
const DmxProtocolHandler = require('./dmx-protocol-handler');

const ARTNET_PORT = 6454;
const ARTNET_HEADER = Buffer.from('Art-Net\0', 'ascii');
const OPCODE_ARTPOLL = 0x2000;
const OPCODE_ARTPOLL_REPLY = 0x2100;
const OPCODE_ARTDMX = 0x5000;

/**
 * ArtnetHandler - Motor bidireccional Art-Net (UDP 6454, IN y OUT) sin dependencias nativas.
 * Universos base 0 (0..32767).
 */
class ArtnetHandler extends DmxProtocolHandler {
    constructor() {
        super('ARTNET');
        this.socket = null;
        this.listening = false;
        this.activeUniverses = new Set();
        this.sequence = 1;
    }

    ensureSocket() {
        if (this.socket) return this.socket;
        try {
            const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
            sock.on('error', (err) => {
                console.error('❌ [Art-Net] Error UDP:', err.message);
            });
            sock.on('message', (msg, rinfo) => {
                this.handlePacket(msg, rinfo);
            });
            this.socket = sock;
            return sock;
        } catch (e) {
            console.error('❌ [Art-Net] No se pudo crear socket UDP:', e.message);
            return null;
        }
    }

    /**
     * Inicia la escucha Art-Net IN en UDP 6454 para los universos indicados (base 0).
     * @param {number[]} universes
     */
    start(universes = [0]) {
        const target = (Array.isArray(universes) ? universes : [universes])
            .map(u => parseInt(u, 10))
            .filter(u => Number.isFinite(u) && u >= 0 && u <= 32767);
        this.activeUniverses = new Set(target.length > 0 ? target : [0]);

        const sock = this.ensureSocket();
        if (!sock || this.listening) return;

        try {
            sock.bind(ARTNET_PORT, '0.0.0.0', () => {
                try { sock.setBroadcast(true); } catch (e) {}
                this.listening = true;
                console.log(`🎨 [Art-Net-IN] Escuchando UDP ${ARTNET_PORT} (universos: ${Array.from(this.activeUniverses).join(', ')})`);
            });
        } catch (e) {
            console.error('❌ [Art-Net-IN] Fallo al enlazar puerto 6454:', e.message);
        }
    }

    handlePacket(msg, rinfo) {
        if (!msg || msg.length < 12) return;
        if (!msg.subarray(0, 8).equals(ARTNET_HEADER)) return;

        const opCode = msg.readUInt16LE(8);
        if (opCode === OPCODE_ARTDMX && msg.length >= 18) {
            const universe = msg.readUInt16LE(14); // SubUni + Net
            if (this.activeUniverses.size > 0 && !this.activeUniverses.has(universe)) return;
            const length = msg.readUInt16BE(16);
            const data = msg.subarray(18, Math.min(msg.length, 18 + length));
            this.processIncomingFrame(universe, data);
        } else if (opCode === OPCODE_ARTPOLL) {
            this.sendArtPollReply(rinfo.address);
        }
    }

    sendArtPollReply(targetIp) {
        const sock = this.ensureSocket();
        if (!sock) return;
        try {
            const reply = Buffer.alloc(239, 0);
            ARTNET_HEADER.copy(reply, 0);
            reply.writeUInt16LE(OPCODE_ARTPOLL_REPLY, 8);
            reply.writeUInt16BE(ARTNET_PORT, 16);
            reply.write('Talk.me', 26, 'ascii');
            reply.write('Talk.me Art-Net Node', 44, 'ascii');
            sock.send(reply, ARTNET_PORT, targetIp);
        } catch (e) {}
    }

    /**
     * Envía un paquete ArtDMX (OUT) usando el buffer de 512 canales del universo.
     */
    sendArtnet({ host = '255.255.255.255', universe = 0, channels = [] }) {
        const sock = this.ensureSocket();
        if (!sock) return;
        try {
            const uni = Number.isFinite(parseInt(universe, 10)) ? Math.max(0, Math.min(32767, parseInt(universe, 10))) : 0;
            const { buffer, maxChannel } = this.updateOutBuffer(uni, channels);
            const payloadLen = maxChannel % 2 === 0 ? maxChannel : Math.min(512, maxChannel + 1);

            const packet = Buffer.alloc(18 + payloadLen);
            ARTNET_HEADER.copy(packet, 0);
            packet.writeUInt16LE(OPCODE_ARTDMX, 8);
            packet.writeUInt16BE(14, 10); // ProtVer 14
            this.sequence = (this.sequence % 255) + 1;
            packet.writeUInt8(this.sequence, 12);
            packet.writeUInt8(0, 13); // Physical
            packet.writeUInt16LE(uni, 14);
            packet.writeUInt16BE(payloadLen, 16);
            Buffer.from(buffer.subarray(0, payloadLen)).copy(packet, 18);

            const dest = (host || '').trim() || '255.255.255.255';
            sock.send(packet, ARTNET_PORT, dest, (err) => {
                if (err) console.error(`❌ [Art-Net-OUT] Error enviando a ${dest}:`, err.message);
            });
        } catch (e) {
            console.error('❌ [Art-Net-OUT] Error:', e.message);
        }
    }

    stop() {
        if (this.socket) {
            try { this.socket.close(); } catch (e) {}
            this.socket = null;
            this.listening = false;
            this.activeUniverses.clear();
        }
    }
}

module.exports = new ArtnetHandler();
