const express = require('express');
const Joi = require('joi');
const router = express.Router();
const audioManager = require('./audio-device-manager');

/**
 * 🔌 Audio API Routes
 * 
 * Provides endpoints for frontend to query professional audio capabilities.
 */

// 1. List all devices and their basic metadata
router.get('/devices', async (req, res) => {
    try {
        const clientKey = req.ip || (req.connection && req.connection.remoteAddress) || 'global';
        const devices = await audioManager.getDevices(clientKey);
        res.json({
            success: true,
            data: devices
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 2. Get detailed channel list for a specific device
// Supports ?label=...&type=input|output query params to prevent IN/OUT collisions on CoreAudio
router.get('/channels/:deviceId', async (req, res) => {
    try {
        const { deviceId } = req.params;
        const { label, type } = req.query;
        const direction = (type === 'output') ? 'output' : 'input';
        const clientKey = req.ip || (req.connection && req.connection.remoteAddress) || 'global';
        const result = await audioManager.getDeviceChannelInfo(deviceId, label, clientKey, direction);
        res.json({
            success: true,
            data: result.channels,
            meta: result.meta
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 2b. Report actual physical capabilities detected by the browser (Fase 1)
router.post('/channels/:deviceId/capabilities', async (req, res) => {
    try {
        const { deviceId } = req.params;
        const capabilitiesSchema = Joi.object({
            channels: Joi.number().integer().min(1).required(),
            label: Joi.string().allow('').optional(),
            type: Joi.string().valid('input', 'output').optional()
        });
        const { error, value } = capabilitiesSchema.validate(req.body);
        if (error) {
            return res.status(400).json({ success: false, error: error.details[0].message });
        }
        const { channels, label, type } = value;
        const direction = (type === 'output') ? 'output' : 'input';
        const clientKey = req.ip || (req.connection && req.connection.remoteAddress) || 'global';
        if (channels > 0) {
            audioManager.setDeviceChannels(deviceId, channels, label, clientKey, direction);
        }
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 3. Force a hardware scan (RJ45 / ASIO)
router.post('/refresh', async (req, res) => {
    try {
        const nodes = await audioManager.refreshHardware();
        res.json({
            success: true,
            message: 'Hardware scan completed',
            discoveredNodes: nodes.length
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// 4. Post/Verify audio route
router.post('/route', async (req, res) => {
    try {
        const { inputId, inputChannel, outputId, outputChannel } = req.body;
        console.log(`🎙️ [AUDIO] New Routing Request: IN(${inputId}:${inputChannel}) -> OUT(${outputId}:${outputChannel})`);
        
        // Here we could add validation logic or hardware setup calls
        res.json({
            success: true,
            message: 'Route validated'
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;
