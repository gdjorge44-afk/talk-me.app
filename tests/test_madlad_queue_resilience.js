/**
 * 🧪 Suite Determinista de Resiliencia de Cola, Watchdog, Caché y Shutdown (Fase 1)
 * tests/test_madlad_queue_resilience.js
 *
 * Cubre los 18 casos contractuales de 00dev-backups/26-11-19/contrato_fase1_madlad_resiliencia_26-11-19.md
 * con proceso hijo mock determinista (sin cargar el modelo de 2.8 GB).
 */

const assert = require('assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

const madladDaemonSingleton = require('../modules/ai/madlad-daemon.js');
const { MadladDaemon } = madladDaemonSingleton;
const translationEngine = require('../modules/ai/translation-engine.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Crea un proceso hijo mock compatible con ChildProcess (EventEmitter + stdin/stdout/stderr).
 */
function createMockProcess(options = {}) {
    const proc = new EventEmitter();
    proc.pid = options.pid || Math.floor(10000 + Math.random() * 50000);
    proc.killed = false;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new PassThrough();
    proc.writtenLines = [];
    proc.killCalls = [];

    let stdinBuf = '';
    proc.stdin.on('data', (chunk) => {
        stdinBuf += chunk.toString('utf8');
        let idx;
        while ((idx = stdinBuf.indexOf('\n')) !== -1) {
            const line = stdinBuf.slice(0, idx).trim();
            stdinBuf = stdinBuf.slice(idx + 1);
            if (!line) continue;
            proc.writtenLines.push(line);
            if (typeof options.onStdinLine === 'function') {
                options.onStdinLine(line, proc);
            } else if (line === 'QUIT' && !options.ignoreQuit) {
                setTimeout(() => proc._simulateExit(0, null), options.quitDelayMs || 15);
            }
        }
    });

    proc._simulateExit = (code = 0, signal = null) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return;
        proc.exitCode = code;
        proc.signalCode = signal;
        try { proc.stdout.end(); } catch (_) { }
        try { proc.stderr.end(); } catch (_) { }
        try { proc.stdin.end(); } catch (_) { }
        proc.emit('exit', code, signal);
        proc.emit('close', code, signal);
    };

    proc.kill = (sig) => {
        proc.killCalls.push(sig || 'DEFAULT');
        proc.killed = true;
        if (!options.hangOnKill) {
            setTimeout(() => {
                proc._simulateExit(process.platform === 'win32' ? 1 : null, process.platform === 'win32' ? null : (sig || 'SIGKILL'));
            }, options.killDelayMs || 10);
        }
        return true;
    };

    if (options.autoReady !== false) {
        const delay = options.readyDelayMs !== undefined ? options.readyDelayMs : 15;
        setTimeout(() => {
            if (!proc.killed && proc.exitCode === null) {
                proc.stdout.write('READY\n');
            }
        }, delay);
    }

    return proc;
}

function captureConsole(fn) {
    const logs = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origErr = console.error;
    const push = (lvl) => (...args) => logs.push({ lvl, msg: args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') });
    console.log = push('log');
    console.warn = push('warn');
    console.error = push('error');
    return Promise.resolve()
        .then(fn)
        .then(
            (val) => { console.log = origLog; console.warn = origWarn; console.error = origErr; return { val, logs }; },
            (err) => { console.log = origLog; console.warn = origWarn; console.error = origErr; throw err; }
        );
}

let passed = 0;
let failed = 0;

async function runCase(num, name, fn) {
    try {
        await fn();
        passed++;
        console.log(`✅ [PASS #${num}] ${name}`);
    } catch (err) {
        failed++;
        console.error(`❌ [FAIL #${num}] ${name}\n   -> ${err.stack || err.message}`);
    }
}

async function main() {
    console.log('🧪 Iniciando Suite Determinista Fase 1 — 18 Casos Contractuales...\n');

    // =========================================================================
    // #1: Watchdog dispara y llega stdout tardío -> DISCARDED, sin doble respuesta
    // =========================================================================
    await runCase(1, 'Watchdog dispara y llega stdout tardío -> DISCARDED, sin doble respuesta y libera cola', async () => {
        let proc;
        let resolveCount = 0;
        const daemon = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            dynamicTimeoutFn: () => 80,
            hardKillMsFn: () => 600,
            spawnFn: () => {
                proc = createMockProcess({
                    onStdinLine: (line, p) => {
                        if (line === 'QUIT') return p._simulateExit(0, null);
                        const req = JSON.parse(line);
                        if (req.text === 'slow') {
                            setTimeout(() => p.stdout.write(JSON.stringify({ id: req.id, status: 'ok', result: 'LATE_RESULT' }) + '\n'), 180);
                        } else {
                            setTimeout(() => p.stdout.write(JSON.stringify({ id: req.id, status: 'ok', result: 'FAST_OK' }) + '\n'), 20);
                        }
                    }
                });
                return proc;
            }
        });

        await daemon.init();
        const p1 = daemon.translateWithMeta('<2en>', 'slow').then((r) => { resolveCount++; return r; });
        const p2 = daemon.translateWithMeta('<2en>', 'fast');

        const r1 = await p1;
        assert.strictEqual(r1.ok, false);
        assert.strictEqual(r1.fromFallback, true);
        assert.strictEqual(r1.reason, 'timeout');
        assert.strictEqual(r1.text, 'slow');
        // p2 no debe haber tocado stdin todavía mientras p1 está drenando
        assert.strictEqual(proc.writtenLines.length, 1);

        const r2 = await p2;
        assert.strictEqual(r2.ok, true);
        assert.strictEqual(r2.fromFallback, false);
        assert.strictEqual(r2.text, 'FAST_OK');
        assert.strictEqual(resolveCount, 1); // cero doble respuesta
        assert.strictEqual(daemon.inFlightTask, null);
        await daemon.terminate({ graceMs: 100 });
    });

    // =========================================================================
    // #2: Hard-kill dispara antes de stdout + flag TALKME_DISABLE_HARD_KILL=1
    // =========================================================================
    await runCase(2, 'Hard-kill dispara antes de stdout (flushea PENDING + respawn) y TALKME_DISABLE_HARD_KILL=1 suprime kill', async () => {
        const spawned = [];
        const daemon = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            dynamicTimeoutFn: () => 60,
            hardKillMsFn: () => 140,
            respawnDelayMs: 30,
            spawnFn: () => {
                const idx = spawned.length;
                const p = createMockProcess({
                    ignoreQuit: true,
                    onStdinLine: (line, pr) => {
                        if (line === 'QUIT') return pr._simulateExit(0, null);
                        if (idx > 0) {
                            const req = JSON.parse(line);
                            setTimeout(() => pr.stdout.write(JSON.stringify({ id: req.id, status: 'ok', result: 'RECOVERED' }) + '\n'), 15);
                        }
                        // idx === 0 nunca responde (cuelgue real)
                    }
                });
                spawned.push(p);
                return p;
            }
        });

        const { logs } = await captureConsole(async () => {
            await daemon.init();
            const p1 = daemon.translateWithMeta('<2en>', 'hang');
            const p2 = daemon.translateWithMeta('<2en>', 'queued_behind_hang');
            const r1 = await p1;
            assert.strictEqual(r1.reason, 'timeout');
            const r2 = await p2;
            assert.strictEqual(r2.ok, false);
            assert.strictEqual(r2.reason, 'hard_kill_flush');
            await sleep(120); // esperar respawn en background
        });

        assert.strictEqual(spawned[0].killCalls.length >= 1, true);
        assert.strictEqual(spawned.length, 2);
        assert.strictEqual(logs.some((l) => l.msg.includes('[MADLAD-HARD-KILL]')), true);
        const after = await daemon.translateWithMeta('<2en>', 'post_respawn');
        assert.strictEqual(after.ok, true);
        assert.strictEqual(after.text, 'RECOVERED');
        await daemon.terminate({ graceMs: 100 });

        // Subcaso 2B: TALKME_DISABLE_HARD_KILL=1 suprime kill y deja drenar stdout tardío
        process.env.TALKME_DISABLE_HARD_KILL = '1';
        try {
            let pFlag;
            const dFlag = new MadladDaemon({
                registerProcessHooks: false,
                availabilityChecker: () => true,
                dynamicTimeoutFn: () => 50,
                hardKillMsFn: () => 100,
                spawnFn: () => {
                    pFlag = createMockProcess({
                        onStdinLine: (line, pr) => {
                            if (line === 'QUIT') return pr._simulateExit(0, null);
                            const req = JSON.parse(line);
                            setTimeout(() => pr.stdout.write(JSON.stringify({ id: req.id, status: 'ok', result: 'VERY_LATE' }) + '\n'), 180);
                        }
                    });
                    return pFlag;
                }
            });
            const { logs: flagLogs } = await captureConsole(async () => {
                await dFlag.init();
                const r = await dFlag.translateWithMeta('<2en>', 'slow_but_alive');
                assert.strictEqual(r.reason, 'timeout');
                await sleep(160);
            });
            assert.strictEqual(pFlag.killCalls.length, 0);
            assert.strictEqual(flagLogs.some((l) => l.msg.includes('[MADLAD-HARD-KILL-SUPPRESSED]')), true);
            assert.strictEqual(dFlag.inFlightTask, null); // liberado al llegar el stdout tardío
            await dFlag.terminate({ graceMs: 100 });
        } finally {
            delete process.env.TALKME_DISABLE_HARD_KILL;
        }
    });

    // =========================================================================
    // #3: MAX_QUEUE_SIZE alcanzado -> REJECTED_FAST queue_full
    // =========================================================================
    await runCase(3, 'MAX_QUEUE_SIZE (3) alcanzado -> REJECTED_FAST con queue_full y log [MADLAD-QUEUE-FULL]', async () => {
        let proc;
        const daemon = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            maxQueueSize: 3,
            dynamicTimeoutFn: () => 500,
            hardKillMsFn: () => 2000,
            spawnFn: () => {
                proc = createMockProcess({
                    onStdinLine: (line, p) => {
                        if (line === 'QUIT') return p._simulateExit(0, null);
                        const req = JSON.parse(line);
                        setTimeout(() => p.stdout.write(JSON.stringify({ id: req.id, status: 'ok', result: 'OK_' + req.text }) + '\n'), 60);
                    }
                });
                return proc;
            }
        });
        await daemon.init();
        const { logs } = await captureConsole(async () => {
            const p1 = daemon.translateWithMeta('<2en>', '1'); // IN_FLIGHT
            const p2 = daemon.translateWithMeta('<2en>', '2'); // PENDING 1
            const p3 = daemon.translateWithMeta('<2en>', '3'); // PENDING 2
            const p4 = daemon.translateWithMeta('<2en>', '4'); // PENDING 3
            const t0 = Date.now();
            const r5 = await daemon.translateWithMeta('<2en>', '5'); // REJECTED_FAST
            const elapsed = Date.now() - t0;
            assert.strictEqual(r5.ok, false);
            assert.strictEqual(r5.fromFallback, true);
            assert.strictEqual(r5.reason, 'queue_full');
            assert.strictEqual(elapsed < 50, true);
            const results = await Promise.all([p1, p2, p3, p4]);
            assert.strictEqual(results.every((r) => r.ok), true);
        });
        assert.strictEqual(logs.some((l) => l.msg.includes('[MADLAD-QUEUE-FULL]')), true);
        await daemon.terminate({ graceMs: 100 });
    });

    // =========================================================================
    // #4: Circuito abierto -> REJECTED_FAST circuit_open + resetCircuit()
    // =========================================================================
    await runCase(4, 'Circuito abierto -> REJECTED_FAST circuit_open y recuperación con resetCircuit()', async () => {
        let spawnCount = 0;
        const daemon = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            spawnFn: () => {
                spawnCount++;
                return createMockProcess({
                    onStdinLine: (line, p) => {
                        if (line === 'QUIT') return p._simulateExit(0, null);
                        const req = JSON.parse(line);
                        p.stdout.write(JSON.stringify({ id: req.id, status: 'ok', result: 'RESUMED' }) + '\n');
                    }
                });
            }
        });
        daemon.circuitOpen = true;
        const rOpen = await daemon.translateWithMeta('<2en>', 'hola');
        assert.strictEqual(rOpen.ok, false);
        assert.strictEqual(rOpen.reason, 'circuit_open');
        assert.strictEqual(spawnCount, 0);

        daemon.resetCircuit();
        const rOk = await daemon.translateWithMeta('<2en>', 'hola');
        assert.strictEqual(rOk.ok, true);
        assert.strictEqual(rOk.text, 'RESUMED');
        assert.strictEqual(spawnCount, 1);
        await daemon.terminate({ graceMs: 100 });
    });

    // =========================================================================
    // #5: Crash en reposo/vuelo + guarda identidad this.process !== proc
    // =========================================================================
    await runCase(5, 'Crash inesperado del proceso -> ABORTED/FLUSHED, reset _initPromise y guarda de identidad proc', async () => {
        const procs = [];
        const daemon = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            respawnDelayMs: 25,
            spawnFn: () => {
                const p = createMockProcess({
                    onStdinLine: (line, pr) => {
                        if (line === 'QUIT') return pr._simulateExit(0, null);
                        const req = JSON.parse(line);
                        if (req.text !== 'crash_me') {
                            pr.stdout.write(JSON.stringify({ id: req.id, status: 'ok', result: 'OK_AFTER_CRASH' }) + '\n');
                        }
                    }
                });
                procs.push(p);
                return p;
            }
        });
        await daemon.init();
        const p1 = daemon.translateWithMeta('<2en>', 'crash_me');
        const p2 = daemon.translateWithMeta('<2en>', 'queued');
        await sleep(20);
        procs[0]._simulateExit(139, null); // crash inesperado (SIGSEGV)
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.strictEqual(r1.reason, 'process_exit');
        assert.strictEqual(r2.reason, 'process_exit');
        assert.strictEqual(daemon._initPromise, null);

        await sleep(100); // esperar respawn background
        assert.strictEqual(procs.length, 2);
        assert.strictEqual(daemon.isReady, true);

        // Emitir exit tardío espurio desde procs[0] NO debe afectar a procs[1]
        procs[0].emit('exit', 1, null);
        assert.strictEqual(daemon.process, procs[1]);
        assert.strictEqual(daemon.isReady, true);

        const r3 = await daemon.translateWithMeta('<2en>', 'hello');
        assert.strictEqual(r3.ok, true);
        assert.strictEqual(r3.text, 'OK_AFTER_CRASH');
        await daemon.terminate({ graceMs: 100 });
    });

    // =========================================================================
    // #6: Init timeout 3 veces -> mata hijos atascados y abre circuito
    // =========================================================================
    await runCase(6, 'Init timeout 3 veces -> mata cada proceso atascado y abre circuitOpen tras el 3.º', async () => {
        const spawned = [];
        const daemon = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            initTimeoutMs: 60,
            maxRespawnsPerHour: 3,
            spawnFn: () => {
                const p = createMockProcess({ autoReady: false }); // nunca emite READY
                spawned.push(p);
                return p;
            }
        });

        const { logs } = await captureConsole(async () => {
            const r1 = await daemon.translateWithMeta('<2en>', 'a');
            assert.strictEqual(r1.reason, 'init_error');
            assert.strictEqual(daemon.circuitOpen, false);

            const r2 = await daemon.translateWithMeta('<2en>', 'b');
            assert.strictEqual(r2.reason, 'init_error');
            assert.strictEqual(daemon.circuitOpen, false);

            const r3 = await daemon.translateWithMeta('<2en>', 'c');
            assert.strictEqual(r3.reason, 'circuit_open');
            assert.strictEqual(daemon.circuitOpen, true);
        });

        assert.strictEqual(spawned.length, 3);
        assert.strictEqual(spawned.every((p) => p.killCalls.length >= 1), true);
        assert.strictEqual(logs.some((l) => l.msg.includes('[MADLAD-CIRCUIT-OPEN]')), true);
        await daemon.terminate({ graceMs: 50 });
    });

    // =========================================================================
    // #7, #8, #9: stdout con res.id ajeno, JSON inválido y "null" NO liberan inFlightTask
    // =========================================================================
    await runCase(7, 'res.id no coincide -> NO libera inFlightTask y espera respuesta real', async () => {
        let proc;
        const daemon = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            spawnFn: () => {
                proc = createMockProcess({
                    onStdinLine: (line, p) => {
                        if (line === 'QUIT') return p._simulateExit(0, null);
                        const req = JSON.parse(line);
                        p.stdout.write(JSON.stringify({ id: 'wrong_id_999', status: 'ok', result: 'WRONG' }) + '\n');
                        setTimeout(() => p.stdout.write(JSON.stringify({ id: req.id, status: 'ok', result: 'RIGHT' }) + '\n'), 30);
                    }
                });
                return proc;
            }
        });
        await daemon.init();
        const r = await daemon.translateWithMeta('<2en>', 'test');
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.text, 'RIGHT');
        await daemon.terminate({ graceMs: 100 });
    });

    await runCase(8, 'Línea no-JSON en stdout (warning nativo) -> NO libera inFlightTask y cola sigue serializada', async () => {
        let proc;
        const daemon = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            spawnFn: () => {
                proc = createMockProcess({
                    onStdinLine: (line, p) => {
                        if (line === 'QUIT') return p._simulateExit(0, null);
                        const req = JSON.parse(line);
                        p.stdout.write('OMP: Warning #96: deprecated env var\n');
                        setTimeout(() => p.stdout.write(JSON.stringify({ id: req.id, status: 'ok', result: 'VALID_' + req.text }) + '\n'), 30);
                    }
                });
                return proc;
            }
        });
        await daemon.init();
        const p1 = daemon.translateWithMeta('<2en>', 'A');
        const p2 = daemon.translateWithMeta('<2en>', 'B');
        await sleep(10);
        // p2 no debe escribirse hasta que p1 reciba su JSON válido
        assert.strictEqual(proc.writtenLines.length, 1);
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.strictEqual(r1.text, 'VALID_A');
        assert.strictEqual(r2.text, 'VALID_B');
        await daemon.terminate({ graceMs: 100 });
    });

    await runCase(9, 'JSON.parse devuelve null o primitivo -> sin TypeError y NO libera inFlightTask', async () => {
        let proc;
        const daemon = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            spawnFn: () => {
                proc = createMockProcess({
                    onStdinLine: (line, p) => {
                        if (line === 'QUIT') return p._simulateExit(0, null);
                        const req = JSON.parse(line);
                        p.stdout.write('null\n');
                        p.stdout.write('12345\n');
                        setTimeout(() => p.stdout.write(JSON.stringify({ id: req.id, status: 'ok', result: 'STILL_OK' }) + '\n'), 25);
                    }
                });
                return proc;
            }
        });
        await daemon.init();
        const r = await daemon.translateWithMeta('<2en>', 'x');
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.text, 'STILL_OK');
        await daemon.terminate({ graceMs: 100 });
    });

    // =========================================================================
    // #10: terminate() en idle -> QUIT limpio en < 500 ms sin kill forzado
    // =========================================================================
    await runCase(10, 'terminate() en idle -> envía QUIT y cierra limpio sin kill forzado (< 500 ms)', async () => {
        let proc;
        const daemon = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            spawnFn: () => { proc = createMockProcess({ quitDelayMs: 20 }); return proc; }
        });
        await daemon.init();
        const t0 = Date.now();
        await daemon.terminate({ graceMs: 500 });
        const ms = Date.now() - t0;
        assert.strictEqual(proc.writtenLines.includes('QUIT'), true);
        assert.strictEqual(proc.killCalls.length, 0);
        assert.strictEqual(proc.exitCode, 0);
        assert.strictEqual(ms < 500, true);
    });

    // =========================================================================
    // #11: terminate() durante inferencia bloqueada -> graceMs -> kill, y force=true síncrono
    // =========================================================================
    await runCase(11, 'terminate() bloqueado en inferencia -> graceMs -> kill sin huérfanos + force:true síncrono', async () => {
        let proc;
        const daemon = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            spawnFn: () => { proc = createMockProcess({ ignoreQuit: true, onStdinLine: () => { } }); return proc; }
        });
        await daemon.init();
        const pInflight = daemon.translateWithMeta('<2en>', 'busy');
        await sleep(15);
        await daemon.terminate({ graceMs: 80 });
        const r = await pInflight;
        assert.strictEqual(r.reason, 'process_exit');
        assert.strictEqual(proc.killCalls.length, 1);

        // Verificar force:true síncrono
        let proc2;
        const d2 = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            spawnFn: () => { proc2 = createMockProcess({ ignoreQuit: true }); return proc2; }
        });
        await d2.init();
        d2.terminate({ force: true });
        assert.strictEqual(proc2.killCalls.length, 1);
    });

    // =========================================================================
    // #12: signalCode !== null en _shuttingDownProcs -> NO doble kill
    // =========================================================================
    await runCase(12, 'signalCode !== null en _shuttingDownProcs -> NO vuelve a llamar kill()', async () => {
        const daemon = new MadladDaemon({ registerProcessHooks: false });
        const fakeDeadBySignal = new EventEmitter();
        fakeDeadBySignal.killed = false;
        fakeDeadBySignal.exitCode = null;
        fakeDeadBySignal.signalCode = 'SIGTERM';
        fakeDeadBySignal.killCalls = 0;
        fakeDeadBySignal.kill = () => { fakeDeadBySignal.killCalls++; };

        daemon._shuttingDownProcs.add(fakeDeadBySignal);
        daemon.terminate({ force: true });
        assert.strictEqual(fakeDeadBySignal.killCalls, 0);
    });

    // =========================================================================
    // #13 & #14: translation-engine.js con fromFallback=true (no cachea, no anti-loop, no fuga [[_W0_]])
    // =========================================================================
    await runCase(13, 'fromFallback=true en translateWithMeta -> NO anti-loop, NO cachea; traducción ok idéntica SÍ cachea', async () => {
        const origTWM = madladDaemonSingleton.translateWithMeta;
        const origAnti = translationEngine.sanitizeAntiLoop;
        const origReady = translationEngine.isReady;
        let antiCalls = 0;
        let daemonCalls = 0;
        try {
            translationEngine.clearCache();
            translationEngine.isReady = true;
            translationEngine.sanitizeAntiLoop = function (...args) {
                antiCalls++;
                return origAnti.apply(this, args);
            };
            madladDaemonSingleton.translateWithMeta = async (tgt, txt) => {
                daemonCalls++;
                if (daemonCalls === 1) {
                    return { text: txt, ok: false, fromFallback: true, reason: 'timeout' };
                }
                return { text: 'SoundGrid', ok: true, fromFallback: false, reason: 'ok' };
            };

            // 1.ª llamada: timeout -> no anti-loop, no cachea
            const r1 = await translationEngine.translate('SoundGrid', 'es', 'en');
            assert.strictEqual(r1, 'SoundGrid');
            assert.strictEqual(antiCalls, 0);
            assert.strictEqual(translationEngine.cache.size, 0);

            // 2.ª llamada: ok=true idéntico ("SoundGrid" -> "SoundGrid") -> SÍ corre anti-loop y SÍ cachea
            const r2 = await translationEngine.translate('SoundGrid', 'es', 'en');
            assert.strictEqual(r2, 'SoundGrid');
            assert.strictEqual(antiCalls, 1);
            assert.strictEqual(translationEngine.cache.size, 1);

            // 3.ª llamada: hit de caché (daemonCalls no sube)
            const r3 = await translationEngine.translate('SoundGrid', 'es', 'en');
            assert.strictEqual(r3, 'SoundGrid');
            assert.strictEqual(daemonCalls, 2);
        } finally {
            madladDaemonSingleton.translateWithMeta = origTWM;
            translationEngine.sanitizeAntiLoop = origAnti;
            translationEngine.isReady = origReady;
            translationEngine.clearCache();
        }
    });

    await runCase(14, 'Placeholder [[_W0_]] NO se fuga en timeout/DISCARDED y se restaura en siguiente traducción válida', async () => {
        const origTWM = madladDaemonSingleton.translateWithMeta;
        const origReady = translationEngine.isReady;
        let callIdx = 0;
        try {
            translationEngine.clearCache();
            translationEngine.isReady = true;
            madladDaemonSingleton.translateWithMeta = async (tgt, txt) => {
                callIdx++;
                assert.strictEqual(txt.includes('[[_W0_]]'), true, 'Debe proteger la palabra antes de enviar al daemon');
                if (callIdx === 1) {
                    // Simula fallback/timeout donde el daemon devuelve textToInfer (que aún contiene [[_W0_]] y '.')
                    return { text: txt, ok: false, fromFallback: true, reason: 'timeout' };
                }
                return { text: 'Check [[_W0_]].', ok: true, fromFallback: false, reason: 'ok' };
            };

            const rFallback = await translationEngine.translate('Revisa Dante', 'es', 'en', ['Dante']);
            assert.strictEqual(rFallback, 'Revisa Dante');
            assert.strictEqual(rFallback.includes('[[_W0_]]'), false);
            assert.strictEqual(rFallback.endsWith('.'), false);

            const rValid = await translationEngine.translate('Revisa Dante', 'es', 'en', ['Dante']);
            assert.strictEqual(rValid, 'Check Dante');
            assert.strictEqual(rValid.includes('[[_W0_]]'), false);
        } finally {
            madladDaemonSingleton.translateWithMeta = origTWM;
            translationEngine.isReady = origReady;
            translationEngine.clearCache();
        }
    });

    // =========================================================================
    // #15: Expiración de TTL en PENDING -> EXPIRED, nunca toca stdin
    // =========================================================================
    await runCase(15, 'TTL expira mientras está PENDING -> EXPIRED y _processNextInQueue() la salta sin tocar stdin', async () => {
        let proc;
        const daemon = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            maxQueueWaitMs: 80,
            dynamicTimeoutFn: () => 500,
            hardKillMsFn: () => 2000,
            spawnFn: () => {
                proc = createMockProcess({
                    onStdinLine: (line, p) => {
                        if (line === 'QUIT') return p._simulateExit(0, null);
                        const req = JSON.parse(line);
                        setTimeout(() => p.stdout.write(JSON.stringify({ id: req.id, status: 'ok', result: 'DONE_' + req.text }) + '\n'), 180);
                    }
                });
                return proc;
            }
        });

        await daemon.init();
        const p1 = daemon.translateWithMeta('<2en>', 'first_occupies');
        const p2 = daemon.translateWithMeta('<2en>', 'second_expires');
        const r2 = await p2;
        assert.strictEqual(r2.ok, false);
        assert.strictEqual(r2.reason, 'queue_ttl_expired');

        const r1 = await p1;
        assert.strictEqual(r1.ok, true);
        assert.strictEqual(r1.text, 'DONE_first_occupies');

        // Verificar que second_expires NUNCA llegó a stdin
        const sentSecond = proc.writtenLines.some((l) => l.includes('second_expires'));
        assert.strictEqual(sentSecond, false);
        await daemon.terminate({ graceMs: 100 });
    });

    // =========================================================================
    // #16: Cortocircuito sourceLang === targetLang (incluyendo BCP-47; nunca 'auto')
    // =========================================================================
    await runCase(16, 'Cortocircuito sourceLang === targetLang (es===es, es-ES===es) y NO cortocircuito en auto', async () => {
        const origTWM = madladDaemonSingleton.translateWithMeta;
        const origReady = translationEngine.isReady;
        let daemonCalls = 0;
        try {
            translationEngine.clearCache();
            translationEngine.isReady = true;
            madladDaemonSingleton.translateWithMeta = async () => {
                daemonCalls++;
                return { text: 'From auto', ok: true, fromFallback: false, reason: 'ok' };
            };

            const r1 = await translationEngine.translate('Prueba de micro', 'es', 'es');
            assert.strictEqual(r1, 'Prueba de micro');
            assert.strictEqual(daemonCalls, 0);

            const r2 = await translationEngine.translate('Prueba regional', 'es-ES', 'es');
            assert.strictEqual(r2, 'Prueba regional');
            assert.strictEqual(daemonCalls, 0);

            const r3 = await translationEngine.translate('Texto detectado', 'auto', 'es');
            assert.strictEqual(r3, 'From auto');
            assert.strictEqual(daemonCalls, 1);
        } finally {
            madladDaemonSingleton.translateWithMeta = origTWM;
            translationEngine.isReady = origReady;
            translationEngine.clearCache();
        }
    });

    // =========================================================================
    // #17: _hasAvailableBinaryAndModel() sin caché + daemon_unavailable sin abrir circuito
    // =========================================================================
    await runCase(17, '_hasAvailableBinaryAndModel() sin caché -> daemon_unavailable inmediato sin colgar ni abrir circuitOpen', async () => {
        let modelPresent = false;
        let spawnCalls = 0;
        const daemon = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => modelPresent,
            spawnFn: () => {
                spawnCalls++;
                return createMockProcess({
                    onStdinLine: (line, p) => {
                        if (line === 'QUIT') return p._simulateExit(0, null);
                        const req = JSON.parse(line);
                        p.stdout.write(JSON.stringify({ id: req.id, status: 'ok', result: 'LIVE' }) + '\n');
                    }
                });
            }
        });

        // 5 llamadas sin modelo: todas rápidas, 0 spawns, circuitOpen sigue false
        for (let i = 0; i < 5; i++) {
            const t0 = Date.now();
            const r = await daemon.translateWithMeta('<2en>', 'hola');
            assert.strictEqual(r.ok, false);
            assert.strictEqual(r.reason, 'daemon_unavailable');
            assert.strictEqual(Date.now() - t0 < 50, true);
        }
        assert.strictEqual(spawnCalls, 0);
        assert.strictEqual(daemon.circuitOpen, false);

        // El modelo aparece en disco -> ahora arranca y traduce sin reiniciar la app
        modelPresent = true;
        const rOk = await daemon.translateWithMeta('<2en>', 'hola');
        assert.strictEqual(rOk.ok, true);
        assert.strictEqual(rOk.text, 'LIVE');

        // El proceso se detiene y el usuario borra model.bin -> detecta ausencia SIN caché y SIN abrir circuito
        await daemon.terminate({ graceMs: 100 });
        modelPresent = false;
        const rGone = await daemon.translateWithMeta('<2en>', 'hola');
        assert.strictEqual(rGone.ok, false);
        assert.strictEqual(rGone.reason, 'daemon_unavailable');
        assert.strictEqual(daemon.circuitOpen, false);
    });

    // =========================================================================
    // #18 (18A + 18B): TTL real desde enqueuedAt durante init() con medición de waitedMs
    // =========================================================================
    await runCase(18, 'TTL desde enqueuedAt durante init() (18A queue_ttl_during_init + 18B remainingTtl real)', async () => {
        // 18A: init tarda 260 ms > MAX_QUEUE_WAIT_MS (150 ms) -> queue_ttl_during_init, stdinWrites === 0
        let procA;
        const daemonA = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            maxQueueWaitMs: 150,
            spawnFn: () => {
                procA = createMockProcess({ readyDelayMs: 260 });
                return procA;
            }
        });
        const rA = await daemonA.translateWithMeta('<2en>', 'too_late_after_init');
        assert.strictEqual(rA.ok, false);
        assert.strictEqual(rA.reason, 'queue_ttl_during_init');
        assert.strictEqual(procA.writtenLines.length, 0);
        assert.strictEqual(daemonA.isReady, true); // el motor ya quedó caliente
        await daemonA.terminate({ graceMs: 100 });

        // 18B: init tarda 200 ms < MAX_QUEUE_WAIT_MS (360 ms); 2 peticiones entran en t=0.
        // Req #1 entra en IN_FLIGHT (ocupa 450 ms). Req #2 entra en PENDING con remainingTtl ~160 ms.
        // Req #2 debe expirar en t <= 360 + 130 ms (NUNCA en 200 + 360 = 560 ms) y jamás llegar a stdin.
        let procB;
        const daemonB = new MadladDaemon({
            registerProcessHooks: false,
            availabilityChecker: () => true,
            maxQueueWaitMs: 360,
            dynamicTimeoutFn: () => 800,
            hardKillMsFn: () => 2000,
            spawnFn: () => {
                procB = createMockProcess({
                    readyDelayMs: 200,
                    onStdinLine: (line, p) => {
                        if (line === 'QUIT') return p._simulateExit(0, null);
                        const req = JSON.parse(line);
                        setTimeout(() => p.stdout.write(JSON.stringify({ id: req.id, status: 'ok', result: 'OK_' + req.text }) + '\n'), 450);
                    }
                });
                return procB;
            }
        });

        const t0 = Date.now();
        const p1 = daemonB.translateWithMeta('<2en>', 'req1_holds_engine');
        const p2 = daemonB.translateWithMeta('<2en>', 'req2_must_expire_from_t0');
        const r2 = await p2;
        const waitedMs = Date.now() - t0;

        assert.strictEqual(r2.ok, false);
        assert.strictEqual(r2.reason, 'queue_ttl_expired');
        // Verifica explícitamente que waitedMs se contó desde t=0 (~360ms), NO desde post-init (~560ms)
        assert.strictEqual(waitedMs < 490, true, `waitedMs=${waitedMs}ms demasiado alto (parece contado tras init)`);
        assert.strictEqual(waitedMs >= 320, true, `waitedMs=${waitedMs}ms expiró antes de tiempo`);

        const r1 = await p1;
        assert.strictEqual(r1.ok, true);
        assert.strictEqual(procB.writtenLines.some((l) => l.includes('req2_must_expire_from_t0')), false);
        await daemonB.terminate({ graceMs: 100 });
    });

    console.log('\n======================================================');
    console.log(`📊 RESULTADO SUITE FASE 1: ${passed} PASS / ${failed} FAIL (Total: ${passed + failed})`);
    console.log('======================================================');
    process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
    console.error('❌ Error fatal en suite:', err);
    process.exit(1);
});
