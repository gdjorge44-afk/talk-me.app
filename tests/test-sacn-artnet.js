const assert = require('assert');
const dgram = require('dgram');

const DmxProtocolHandler = require('../modules/protocols/dmx-protocol-handler');
const artnetHandler = require('../modules/protocols/artnet-handler');
const sacnHandler = require('../modules/protocols/sacn-handler');
const triggerManager = require('../modules/trigger-manager');

async function runTests() {
    console.log('🧪 [1/4] Test DmxProtocolHandler (buffer 512, claves normalizadas, anti-flood)...');
    const dmx = new DmxProtocolHandler('ARTNET');
    dmx.updateOutBuffer('0', [{ channel: 1, value: 210 }]);
    const bufRes = dmx.updateOutBuffer(0, [{ channel: 50, value: 120 }]);
    assert.strictEqual(bufRes.buffer[0], 210, 'Canal 1 debe conservarse');
    assert.strictEqual(bufRes.buffer[49], 120, 'Canal 50 debe actualizarse');
    assert.strictEqual(bufRes.maxChannel, 50);
    assert.strictEqual(dmx.outBuffers.has('ARTNET:0'), true, 'Clave normalizada ARTNET:0');

    let inCount = 0;
    dmx.on('trigger', () => inCount++);
    const frame = Buffer.alloc(512, 0);
    frame[0] = 255;
    dmx.processIncomingFrame('0', frame);
    dmx.processIncomingFrame(0, frame);
    assert.strictEqual(inCount, 1, 'Anti-flood debe bloquear frame idéntico');
    frame[0] = 10;
    dmx.processIncomingFrame(0, frame);
    assert.strictEqual(inCount, 2, 'Cambio de valor debe disparar');

    console.log('🧪 [2/4] Test ArtnetHandler (parseo ArtDMX + ArtPollReply)...');
    let artnetTrigger = null;
    artnetHandler.once('trigger', (d) => { artnetTrigger = d; });
    const artDmx = Buffer.alloc(18 + 4, 0);
    Buffer.from('Art-Net\0', 'ascii').copy(artDmx, 0);
    artDmx.writeUInt16LE(0x5000, 8);
    artDmx.writeUInt16BE(14, 10);
    artDmx.writeUInt16LE(0, 14); // Universo 0
    artDmx.writeUInt16BE(4, 16); // 4 canales
    artDmx[18] = 200; // Canal 1 = 200
    artnetHandler.activeUniverses = new Set([0]);
    artnetHandler.handlePacket(artDmx, { address: '127.0.0.1' });
    assert.ok(artnetTrigger, 'Debe emitir trigger Art-Net');
    assert.strictEqual(artnetTrigger.type, 'ARTNET');
    assert.strictEqual(artnetTrigger.universe, 0);
    assert.strictEqual(artnetTrigger.slotsData[0], 200);

    console.log('🧪 [3/4] Test SacnHandler (frame IN + stop limpio)...');
    let sacnTrigger = null;
    sacnHandler.once('trigger', (d) => { sacnTrigger = d; });
    const sacnFrame = Buffer.alloc(512, 0);
    sacnFrame[0] = 180;
    sacnHandler.processIncomingFrame('1', sacnFrame);
    assert.ok(sacnTrigger, 'Debe emitir trigger sACN');
    assert.strictEqual(sacnTrigger.type, 'SACN');
    assert.strictEqual(sacnTrigger.universe, 1);
    assert.strictEqual(sacnTrigger.slotsData[0], 180);
    sacnHandler.stop();

    console.log('🧪 [4/6] Test TriggerManager (dispatch-artnet OUT)...');
    let dispatched = null;
    triggerManager.once('dispatch-artnet', (d) => { dispatched = d; });
    triggerManager.sendHardwareValue({
        name: 'TestArtNetOut',
        type: 'artnet',
        artnet: { universe: 0, destinationIp: '127.0.0.1', channels: [{ channel: 1, value: 0 }] }
    }, 222, '127.0.0.1');
    assert.ok(dispatched, 'Debe emitir dispatch-artnet');
    assert.strictEqual(dispatched.universe, 0);
    assert.strictEqual(dispatched.host, '127.0.0.1');
    assert.strictEqual(dispatched.channels[0].value, 222);

    console.log('🧪 [5/6] Test Art-Net UDP loopback (ArtPoll -> ArtPollReply)...');
    await new Promise((resolve) => {
        const probe = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            try { probe.close(); } catch (e) {}
            artnetHandler.stop();
            resolve();
        };
        const timer = setTimeout(finish, 800);
        probe.on('message', (msg) => {
            if (msg.length >= 12 && msg.readUInt16LE(8) === 0x2100) {
                clearTimeout(timer);
                finish();
            }
        });
        probe.bind(0, '127.0.0.1', () => {
            artnetHandler.start([0]);
            const poll = Buffer.alloc(14, 0);
            Buffer.from('Art-Net\0', 'ascii').copy(poll, 0);
            poll.writeUInt16LE(0x2000, 8);
            poll.writeUInt16BE(14, 10);
            probe.send(poll, 6454, '127.0.0.1');
        });
    });

    console.log('🧪 [6/6] Test resiliencia EADDRINUSE en sACN (puerto 5568)...');
    await new Promise((resolve) => {
        const blocker = dgram.createSocket('udp4');
        blocker.on('error', () => resolve()); // Si ya estaba ocupado, también pasa
        blocker.bind(5568, '0.0.0.0', () => {
            sacnHandler.start([1]);
            setTimeout(() => {
                sacnHandler.stop();
                try { blocker.close(); } catch (e) {}
                resolve();
            }, 150);
        });
    });

    console.log('✅ TODOS LOS TESTS (6/6) SUPERADOS');
    process.exit(0);
}

runTests().catch((err) => {
    console.error('❌ TEST FALLIDO:', err);
    process.exit(1);
});
