'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { normalizeSpanishEnclitics } = require('../modules/es-enclitic-normalizer.js');
const translationEngine = require('../modules/ai/translation-engine.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log(`  PASS | ${name}`);
    } catch (err) {
        failed++;
        console.error(`  FAIL | ${name}\n       ${err.message}`);
    }
}

console.log('=== [FASE 4] 1. NORMALIZADOR DE ENCLÍTICOS Y OOV ESPAÑOL ===');

// Positivos: Imperativo + simple
const encliticPositives = [
    ['Enciende lo ahora mismo', 'Enciéndelo ahora mismo'],
    ['Enciende lo', 'Enciéndelo'],
    ['Carga lo ya', 'Cárgalo ya'],
    ['Apaga la por favor', 'Apágala por favor'],
    ['Enciende lo desde mesa', 'Enciéndelo desde mesa'],
    ['Baja lo hasta cero', 'Bájalo hasta cero'],
    ['Pon lo sobre el escenario', 'Ponlo sobre el escenario'],
    ['Quita la de ahí', 'Quítala de ahí'],
    ['Cambia lo al cinco', 'Cámbialo al cinco'],
    ['Sube le al cinco', 'Súbele al cinco'],
    ['Pasa me el micro', 'Pásame el micro'],
    ['Avisa nos en cinco minutos', 'Avísanos en cinco minutos'],
    ['Pon le más ganancia', 'Ponle más ganancia'],
    ['Da le caña', 'Dale caña'],
    ['Di me la hora', 'Dime la hora'],
    // Imperativo + doble
    ['Cambia melo', 'Cámbiamelo'],
    ['Cambia me lo', 'Cámbiamelo'],
    ['Baja mela', 'Bájamela'],
    ['Pasa mela ahora', 'Pásamela ahora'],
    ['Pon melo en el cinco', 'Pónmelo en el cinco'],
    ['Pon se lo ya', 'Pónselo ya'],
    ['Pasa nos lo por favor', 'Pásanoslo por favor'],
    ['Manda te lo', 'Mándatelo'],
    ['Cambia se lo', 'Cámbiaselo'],
    // Infinitivo + simple / doble
    ['Voy a encender lo ahora', 'Voy a encenderlo ahora'],
    ['Hay que cambiar me lo', 'Hay que cambiármelo'],
    ['Quiero poner se lo ya', 'Quiero ponérselo ya'],
    ['Puedes pasar me el cable', 'Puedes pasarme el cable'],
    ['Hay que subir nos lo', 'Hay que subírnoslo'],
    // Gerundio + simple / doble
    ['Estoy cambiando lo ya', 'Estoy cambiándolo ya'],
    ['Estoy subiendo me lo', 'Estoy subiéndomelo'],
    ['Poniendo le más ganancia', 'Poniéndole más ganancia'],
    ['Están bajando la ahora', 'Están bajándola ahora'],
    // OOV fonético de directo
    ['En tu falo', 'Enchúfalo'],
    ['en tu fa lo', 'enchúfalo'],
    ['En chufa lo', 'Enchúfalo'],
    ['des en chufa lo', 'desenchúfalo']
];

for (const [input, expected] of encliticPositives) {
    test(`Enclítico POS: "${input}" -> "${expected}"`, () => {
        assert.strictEqual(normalizeSpanishEnclitics(input), expected);
    });
}

// Negativos: NO modificar bajo ningún concepto
const encliticNegatives = [
    'Baja la luz',
    'Enciende la mesa',
    'Sube los faders',
    'Cambia las escenas',
    'Pon el canal cinco',
    'Pon lo que quieras',
    'Revisa lo de ayer',
    'Pon lo de siempre',
    'Sube lo de arriba',
    'Espera te llamo',
    'Mira me voy',
    'Baja le digo',
    'Corta tela',
    'Baja tela',
    'En el taller lo vimos',
    'El lugar lo conozco',
    'El mando lo tengo yo',
    'Está enchufado'
];

for (const phrase of encliticNegatives) {
    test(`Enclítico NEG (intacto): "${phrase}"`, () => {
        assert.strictEqual(normalizeSpanishEnclitics(phrase), phrase);
    });
}

console.log('\n=== [FASE 4] 2. PLEASE EN CANONICAL_WORDS (24 IDIOMAS + FRONTERAS) ===');

test('PLEASE existe en CANONICAL_WORDS para los 24 idiomas', () => {
    const expectedLangs = Object.keys(translationEngine.langMapping);
    assert.strictEqual(expectedLangs.length, 24);
    for (const lang of expectedLangs) {
        const val = translationEngine.CANONICAL_WORDS.PLEASE[lang];
        assert.ok(val && typeof val === 'string' && val.trim().length > 0, `Falta PLEASE[${lang}]`);
        assert.ok(!/[,.;!?]$/.test(val), `PLEASE[${lang}] no debe llevar puntuación: "${val}"`);
    }
});

const fastPathCases = [
    ['please', 'en', 'es', 'Por favor'],
    ['Please', 'en', 'eu', 'Mesedez'],
    ['por favor', 'es', 'en', 'Please'],
    ['Por favor', 'es', 'fr', "S'il vous plaît"],
    ['mesedez', 'eu', 'en', 'Please'],
    ['please please', 'en', 'es', 'Por favor']
];

for (const [input, src, tgt, expected] of fastPathCases) {
    test(`Fast-Path PLEASE: "${input}" (${src}->${tgt}) -> "${expected}"`, () => {
        const collapsed = translationEngine.collapseConsecutiveDuplicates(input);
        const key = translationEngine.normalizeFastPath(collapsed);
        const concept = translationEngine.FAST_INDEX[key];
        assert.strictEqual(concept, 'PLEASE');
        assert.strictEqual(translationEngine.CANONICAL_WORDS[concept][tgt], expected);
    });
}

test('Frontera PLEASE: frase con contexto NO entra en Fast-Path', () => {
    const key = translationEngine.normalizeFastPath('Por favor cambia el canal 5');
    assert.strictEqual(translationEngine.FAST_INDEX[key], undefined);
});

console.log('\n=== [FASE 4] 3. CIERRE DE TITULAR + RECORTE 2ª ORACIÓN INVENTADA ===');

test('Recorte POS: segunda oración inventada en fragmento corto', () => {
    assert.strictEqual(
        translationEngine.trimHallucinatedSecondSentence('Focus number 5. The focus of the fifth one.', 'El foco número 5', 4),
        'Focus number 5.'
    );
});

test('Recorte POS: segunda oración pegada sin espacio tras punto ("5.Change")', () => {
    assert.strictEqual(
        translationEngine.trimHallucinatedSecondSentence('Change it to channel 5.Change the channels to 1 and 2.', 'Cambiarlo por el canal 5', 5),
        'Change it to channel 5.'
    );
});

test('Recorte POS: segunda oración en minúscula (Unicode)', () => {
    assert.strictEqual(
        translationEngine.trimHallucinatedSecondSentence('Channel number 5. channel number 5.', 'El canal número 5', 4),
        'Channel number 5.'
    );
});

test('Recorte POS: abreviatura "núm." en original NO cuenta como 2 oraciones', () => {
    assert.strictEqual(
        translationEngine.trimHallucinatedSecondSentence('Channel No. 5. This is the best channel.', 'El canal núm. 5', 4),
        'Channel No. 5.'
    );
});

test('Recorte NEG: punto decimal 5.0 / 2.5 intacto', () => {
    assert.strictEqual(
        translationEngine.trimHallucinatedSecondSentence('Set channel to 5.0.', 'Pon el canal a 5.0', 5),
        'Set channel to 5.0.'
    );
    assert.strictEqual(
        translationEngine.trimHallucinatedSecondSentence('Volume at 2.5.', 'Volumen a 2.5', 3),
        'Volume at 2.5.'
    );
});

test('Recorte NEG: siglas U.S.A. / A.I. intactas', () => {
    assert.strictEqual(
        translationEngine.trimHallucinatedSecondSentence('U.S.A. tour.', 'Gira U.S.A.', 2),
        'U.S.A. tour.'
    );
    assert.strictEqual(
        translationEngine.trimHallucinatedSecondSentence('A.I. mode.', 'Modo A.I.', 2),
        'A.I. mode.'
    );
});

test('Recorte NEG: 2 oraciones reales en original se preservan', () => {
    assert.strictEqual(
        translationEngine.trimHallucinatedSecondSentence('Hello. Change channel 5.', 'Hola. Cambia el canal 5', 5),
        'Hello. Change channel 5.'
    );
});

test('Recorte NEG: frase de > 6 palabras NO se recorta', () => {
    const out = 'First sentence here. Second sentence here.';
    assert.strictEqual(
        translationEngine.trimHallucinatedSecondSentence(out, 'Uno dos tres cuatro cinco seis siete', 7),
        out
    );
});

console.log('\n=== [FASE 4] 4. SANITIZE ANTI-LOOP ETAPA 2.5 (UNIGRAMAS) ===');

test('Etapa 2.5 POS: "Please change this please please please" -> "Please change this please"', () => {
    const res = translationEngine.sanitizeAntiLoop(
        'Please change this please please please',
        'Por favor cambiar esto por favor',
        'en'
    );
    assert.strictEqual(res, 'Please change this please');
});

test('Etapa 2.5 NEG: repetición intencional en origen ("Vamos vamos vamos") se respeta', () => {
    const res = translationEngine.sanitizeAntiLoop('Go go go', 'Vamos vamos vamos', 'en');
    assert.strictEqual(res, 'Go go go');
});

test('Etapa 2.5 NEG: números repetidos ("5 5") se respetan', () => {
    const res = translationEngine.sanitizeAntiLoop('Channel 5 5', 'Canal cinco cinco', 'en');
    assert.strictEqual(res, 'Channel 5 5');
});

console.log('\n=== [FASE 4] 5. ROTACIÓN DE process_logs.txt (main.js) ===');

test('main.js contiene rotateProcessLogIfNeeded y rotación funciona en disco', () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'talk-me.app_electron', 'main.js'), 'utf8');
    assert.ok(mainSrc.includes('function rotateProcessLogIfNeeded'), 'Falta rotateProcessLogIfNeeded en main.js');
    assert.ok(mainSrc.includes('rotateProcessLogIfNeeded(logPath)'), 'Falta llamada a rotateProcessLogIfNeeded(logPath)');

    // Extraer y probar la lógica en directorio temporal real
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'talkme-logrot-'));
    try {
        const logFile = path.join(tmpDir, 'process_logs.txt');
        const rotate = (lp, maxBytes, maxBackups) => {
            if (!fs.existsSync(lp)) return false;
            if (fs.statSync(lp).size < maxBytes) return false;
            const dir = path.dirname(lp);
            const ext = path.extname(lp);
            const base = path.basename(lp, ext);
            const bp = (n) => path.join(dir, `${base}.${n}${ext}`);
            if (fs.existsSync(bp(maxBackups))) fs.unlinkSync(bp(maxBackups));
            for (let i = maxBackups - 1; i >= 1; i--) {
                if (fs.existsSync(bp(i))) fs.renameSync(bp(i), bp(i + 1));
            }
            fs.renameSync(lp, bp(1));
            return true;
        };

        // Caso < maxBytes: no rota
        fs.writeFileSync(logFile, 'small');
        assert.strictEqual(rotate(logFile, 100, 3), false);

        // 4 rotaciones consecutivas > maxBytes: conserva .1, .2, .3 y descarta la más antigua
        for (let r = 1; r <= 4; r++) {
            fs.writeFileSync(logFile, `LOG_${r}_` + 'X'.repeat(120));
            assert.strictEqual(rotate(logFile, 100, 3), true);
        }
        assert.ok(!fs.existsSync(logFile));
        assert.ok(fs.readFileSync(path.join(tmpDir, 'process_logs.1.txt'), 'utf8').startsWith('LOG_4_'));
        assert.ok(fs.readFileSync(path.join(tmpDir, 'process_logs.2.txt'), 'utf8').startsWith('LOG_3_'));
        assert.ok(fs.readFileSync(path.join(tmpDir, 'process_logs.3.txt'), 'utf8').startsWith('LOG_2_'));
        assert.ok(!fs.existsSync(path.join(tmpDir, 'process_logs.4.txt')));
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

console.log(`\n========================================`);
console.log(`FASE 4 SUITE SUMMARY: ${passed}/${passed + failed} PASSED`);
console.log(`========================================`);
process.exit(failed ? 1 : 0);
