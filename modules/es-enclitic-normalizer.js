/**
 * 🇪🇸 Normalizador Morfológico de Enclíticos y OOV Fonético para Español (Fase 4)
 *
 * Diseñado específicamente para `vosk-model-small-es-0.42` (39 MB, 0 MB RAM extra, < 0.05 ms).
 * - Cubre:
 *   1. Mapa fonético interno OOV de directo (ej. "en tu falo" / "en chufa lo" -> "enchúfalo").
 *   2. Enclíticos dobles (20 combinaciones CI + CD: me/te/se/nos/os + lo/la/los/las).
 *   3. Enclíticos simples (11 pronombres: lo/la/los/las/le/les/me/te/se/nos/os).
 *   4. Modos: Imperativo, Infinitivo (-ar/-er/-ir) y Gerundio (-ando/-iendo/-yendo) con tilde RAE.
 * - Blindaje anti-falsos positivos (Regla 5):
 *   - Respeta artículos ("baja la luz", "pon el canal").
 *   - Respeta neutro ("pon lo que quieras", "revisa lo de ayer").
 *   - Bloquea proclíticos de cláusula siguiente ("espera te llamo", "mira me voy").
 *   - Excluye sustantivos homógrafos ("corta tela", "en el taller lo vimos", "el mando lo tengo yo").
 */

'use strict';

// 1. Mapa fonético interno OOV de directo (observado empíricamente en vosk-model-small-es-0.42)
const ES_PHONETIC_OOV_RULES = [
    { re: /\bdes\s+en\s+chufa\s+los\b/gi, to: 'desenchúfalos' },
    { re: /\bdes\s+en\s+chufa\s+las\b/gi, to: 'desenchúfalas' },
    { re: /\bdes\s+en\s+chufa\s+lo\b/gi, to: 'desenchúfalo' },
    { re: /\bdes\s+en\s+chufa\s+la\b/gi, to: 'desenchúfala' },
    { re: /\bdes\s+en\s+chufa\b/gi, to: 'desenchufa' },
    { re: /\ben\s+chufa\s+los\b/gi, to: 'enchúfalos' },
    { re: /\ben\s+chufa\s+las\b/gi, to: 'enchúfalas' },
    { re: /\ben\s+chufa\s+lo\b/gi, to: 'enchúfalo' },
    { re: /\ben\s+chufa\s+la\b/gi, to: 'enchúfala' },
    { re: /\ben\s+tu\s+fa\s+lo\b/gi, to: 'enchúfalo' },
    { re: /\ben\s+tu\s+falo\b/gi, to: 'enchúfalo' },
    { re: /\ben\s+chufa\b/gi, to: 'enchufa' }
];

// 2. Verbos imperativos de intercom/directo -> raíces tónicas RAE (+1 enclítico, +2 enclíticos)
const IMPERATIVE_MAP = {
    enciende:   { r1: 'enciénde',   r2: 'enciénde' },
    apaga:      { r1: 'apága',      r2: 'apága' },
    cambia:     { r1: 'cámbia',     r2: 'cámbia' },
    sube:       { r1: 'súbe',       r2: 'súbe' },
    baja:       { r1: 'bája',       r2: 'bája' },
    pasa:       { r1: 'pása',       r2: 'pása' },
    pon:        { r1: 'pon',        r2: 'pón' },
    quita:      { r1: 'quíta',      r2: 'quíta' },
    carga:      { r1: 'cárga',      r2: 'cárga' },
    descarga:   { r1: 'descárga',   r2: 'descárga' },
    enchufa:    { r1: 'enchúfa',    r2: 'enchúfa' },
    desenchufa: { r1: 'desenchúfa', r2: 'desenchúfa' },
    conecta:    { r1: 'conécta',    r2: 'conécta' },
    desconecta: { r1: 'desconécta', r2: 'desconécta' },
    abre:       { r1: 'ábre',       r2: 'ábre' },
    cierra:     { r1: 'ciérra',     r2: 'ciérra' },
    corta:      { r1: 'córta',      r2: 'córta' },
    suelta:     { r1: 'suélta',     r2: 'suélta' },
    lanza:      { r1: 'lánza',      r2: 'lánza' },
    dispara:    { r1: 'dispára',    r2: 'dispára' },
    mete:       { r1: 'méte',       r2: 'méte' },
    saca:       { r1: 'sáca',       r2: 'sáca' },
    manda:      { r1: 'mánda',      r2: 'mánda' },
    envia:      { r1: 'envía',      r2: 'envía' },
    'envía':    { r1: 'envía',      r2: 'envía' },
    graba:      { r1: 'grába',      r2: 'grába' },
    frena:      { r1: 'fréna',      r2: 'fréna' },
    silencia:   { r1: 'siléncia',   r2: 'siléncia' },
    mutea:      { r1: 'mutéa',      r2: 'mutéa' },
    desmutea:   { r1: 'desmutéa',   r2: 'desmutéa' },
    revisa:     { r1: 'revísa',     r2: 'revísa' },
    prueba:     { r1: 'pruéba',     r2: 'pruéba' },
    ajusta:     { r1: 'ajústa',     r2: 'ajústa' },
    gira:       { r1: 'gíra',       r2: 'gíra' },
    mueve:      { r1: 'muéve',      r2: 'muéve' },
    limpia:     { r1: 'límpia',     r2: 'límpia' },
    guarda:     { r1: 'guárda',     r2: 'guárda' },
    borra:      { r1: 'bórra',      r2: 'bórra' },
    repite:     { r1: 'repíte',     r2: 'repíte' },
    mira:       { r1: 'míra',       r2: 'míra' },
    escucha:    { r1: 'escúcha',    r2: 'escúcha' },
    avisa:      { r1: 'avísa',      r2: 'avísa' },
    confirma:   { r1: 'confírma',   r2: 'confírma' },
    espera:     { r1: 'espéra',     r2: 'espéra' },
    prepara:    { r1: 'prepára',    r2: 'prepára' },
    da:         { r1: 'da',         r2: 'dá' },
    di:         { r1: 'di',         r2: 'dí' },
    haz:        { r1: 'haz',        r2: 'ház' },
    trae:       { r1: 'tráe',       r2: 'tráe' },
    lleva:      { r1: 'lléva',      r2: 'lléva' },
    coge:       { r1: 'cóge',       r2: 'cóge' },
    deja:       { r1: 'déja',       r2: 'déja' },
    muestra:    { r1: 'muéstra',    r2: 'muéstra' }
};

// 3. Whitelist de infinitivos de intercom/directo (evita falsos positivos con sustantivos como "taller", "lugar", "mar")
const INFINITIVE_SET = new Set([
    'encender', 'apagar', 'cambiar', 'subir', 'bajar', 'pasar', 'poner', 'quitar',
    'cargar', 'descargar', 'enchufar', 'desenchufar', 'conectar', 'desconectar',
    'abrir', 'cerrar', 'cortar', 'soltar', 'lanzar', 'disparar', 'meter', 'sacar',
    'mandar', 'enviar', 'grabar', 'parar', 'frenar', 'silenciar', 'mutear', 'desmutear',
    'revisar', 'probar', 'ajustar', 'girar', 'mover', 'limpiar', 'guardar', 'borrar',
    'repetir', 'mirar', 'escuchar', 'avisar', 'confirmar', 'esperar', 'preparar',
    'dar', 'decir', 'hacer', 'traer', 'llevar', 'coger', 'dejar', 'mostrar', 'ver',
    'activar', 'desactivar', 'reiniciar', 'bloquear', 'desbloquear', 'calibrar', 'regular'
]);

// 4. Exclusiones de sustantivos/adjetivos acabados en -ando/-iendo/-yendo
const GERUND_EXCLUDE = new Set([
    'comando', 'mando', 'bando', 'cuando', 'blando', 'lindo', 'fondo', 'segundo',
    'mundo', 'profundo', 'redondo', 'estupendo', 'tremendo', 'dividendo',
    'reverendo', 'memorando', 'contrabando', 'fernando', 'orlando', 'armando', 'rolando'
]);

// 5. Determinantes que delatan un sustantivo precedente (ej. "el mando lo tengo yo", "en el taller lo vimos")
const PRECEDING_DETERMINERS = new Set([
    'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas',
    'este', 'esta', 'estos', 'estas', 'ese', 'esa', 'esos', 'esas',
    'aquel', 'aquella', 'mi', 'mis', 'tu', 'tus', 'su', 'sus', 'nuestro', 'nuestra'
]);

// 6. Enclíticos dobles pegados (excluyendo "tela" y "oslo" por ser palabras reales)
const JOINED_DOUBLE_ENCLITICS = new Set([
    'melo', 'mela', 'melos', 'melas',
    'telo', 'telos', 'telas',
    'selo', 'sela', 'selos', 'selas',
    'noslo', 'nosla', 'noslos', 'noslas'
]);

const CI_PRONS = new Set(['me', 'te', 'se', 'nos', 'os']);
const CD_PRONS = new Set(['lo', 'la', 'los', 'las']);
const OI_REFL_PRONS = new Set(['le', 'les', 'me', 'te', 'se', 'nos', 'os']);

// 7. Contexto derecho seguro para unir CD (lo/la/los/las)
const SAFE_RIGHT_ADVERBS_CONJ = new Set([
    'ahora', 'ya', 'por', 'rápido', 'rapido', 'despacio', 'bien', 'mal',
    'aquí', 'aqui', 'allí', 'alli', 'ahí', 'ahi', 'arriba', 'abajo',
    'dentro', 'fuera', 'otra', 'enseguida', 'inmediatamente', 'también', 'tambien',
    'tampoco', 'siempre', 'nunca', 'más', 'mas', 'menos', 'un', 'todo', 'toda',
    'y', 'o', 'pero', 'porque', 'cuando', 'si', 'mientras', 'luego', 'después', 'despues', 'antes'
]);

const SAFE_RIGHT_PREPS_ALL = new Set([
    'en', 'a', 'al', 'con', 'para', 'por', 'sin', 'sobre', 'hasta',
    'desde', 'contra', 'hacia', 'entre', 'tras', 'durante', 'según', 'segun'
]);

// 8. Verbos conjugados/auxiliares que indican que me/te/se/le/les/nos/os es PROCLÍTICO de la cláusula siguiente
// Ej: "espera te llamo" ("espera, te llamo"), "mira me voy" ("mira, me voy"), "para nos vamos"
const PROCLITIC_NEXT_VERBS = new Set([
    'voy', 'vas', 'va', 'vamos', 'van',
    'llamo', 'llamas', 'llama', 'llamamos', 'llaman',
    'digo', 'dices', 'dice', 'dije', 'decimos', 'dicen',
    'mando', 'pongo', 'hago', 'puedo', 'puedes', 'puede', 'podemos', 'pueden',
    'quiero', 'quieres', 'quiere', 'queremos', 'quieren',
    'tengo', 'tienes', 'tiene', 'tenemos', 'tienen',
    'estoy', 'estás', 'estas', 'está', 'esta', 'estamos', 'están', 'estan',
    'soy', 'eres', 'es', 'somos', 'son', 'fue', 'fueron', 'era', 'eran',
    'hay', 'he', 'has', 'ha', 'hemos', 'han',
    'veo', 'ves', 've', 'vemos', 'ven',
    'vengo', 'vienes', 'viene', 'venimos', 'vienen',
    'salgo', 'sales', 'sale', 'salimos', 'salen',
    'subo', 'bajo', 'cambio', 'paso', 'dejo', 'aviso', 'confirmo', 'cuento', 'cuento'
]);

function preserveCase(sourceWord, targetWord) {
    if (!sourceWord || !targetWord) return targetWord || '';
    const first = sourceWord.charAt(0);
    if (first === first.toUpperCase() && first !== first.toLowerCase()) {
        return targetWord.charAt(0).toUpperCase() + targetWord.slice(1);
    }
    return targetWord;
}

function accentInfinitive(inf) {
    if (inf.endsWith('ar')) return inf.slice(0, -2) + 'ár';
    if (inf.endsWith('er')) return inf.slice(0, -2) + 'ér';
    if (inf.endsWith('ir')) return inf.slice(0, -2) + 'ír';
    return inf;
}

function accentGerund(ger) {
    if (ger.endsWith('ando')) return ger.slice(0, -4) + 'ándo';
    if (ger.endsWith('iendo')) return ger.slice(0, -5) + 'iéndo';
    if (ger.endsWith('yendo')) return ger.slice(0, -5) + 'yéndo';
    return ger;
}

function isGerundVerb(lowerWord) {
    if (lowerWord.length < 6) return false;
    if (GERUND_EXCLUDE.has(lowerWord)) return false;
    return /(?:ando|iendo|yendo)$/.test(lowerWord);
}

/**
 * Clasifica un token como verbo apto para enclíticos (si no le precede un determinante de sustantivo).
 * Retorna { kind: 'imp'|'inf'|'ger', lower } o null.
 */
function classifyVerb(lowerWord, prevLower) {
    if (!lowerWord) return null;
    if (prevLower && PRECEDING_DETERMINERS.has(prevLower)) return null;
    if (Object.prototype.hasOwnProperty.call(IMPERATIVE_MAP, lowerWord)) {
        return { kind: 'imp', lower: lowerWord };
    }
    if (INFINITIVE_SET.has(lowerWord)) {
        return { kind: 'inf', lower: lowerWord };
    }
    if (isGerundVerb(lowerWord)) {
        return { kind: 'ger', lower: lowerWord };
    }
    return null;
}

function fuseVerb(verbInfo, rawVerb, encliticCount, suffix) {
    let base = verbInfo.lower;
    if (verbInfo.kind === 'imp') {
        const entry = IMPERATIVE_MAP[verbInfo.lower];
        base = encliticCount >= 2 ? entry.r2 : entry.r1;
    } else if (verbInfo.kind === 'inf') {
        base = encliticCount >= 2 ? accentInfinitive(verbInfo.lower) : verbInfo.lower;
    } else if (verbInfo.kind === 'ger') {
        base = accentGerund(verbInfo.lower);
    }
    return preserveCase(rawVerb, base + suffix);
}

/**
 * Evalúa si el contexto derecho (siguiente token y puntuación adjunta) permite unir un CD (lo/la/los/las).
 */
function isSafeRightContextForCD(cdLower, trailingPunctOnCD, nextTokenLower) {
    // Si el pronombre ya tiene puntuación pegada o es final de frase
    if (trailingPunctOnCD || !nextTokenLower) return true;
    // Preposiciones siempre seguras (en, a, al, con, para, por, sin, sobre, hasta, desde, contra, hacia, entre, tras, durante, según)
    if (SAFE_RIGHT_PREPS_ALL.has(nextTokenLower)) return true;
    // Caso especial "de" / "del": permitido tras la/los/las, BLOQUEADO tras "lo" ("pon lo de siempre", "revisa lo de ayer")
    if (nextTokenLower === 'de' || nextTokenLower === 'del') {
        return cdLower !== 'lo';
    }
    // Adverbios y conjunciones seguras ("ahora", "ya", "por favor", "rápido", etc.)
    if (SAFE_RIGHT_ADVERBS_CONJ.has(nextTokenLower)) return true;
    return false;
}

/**
 * Normaliza una cadena en español aplicando:
 * 1. Mapa fonético interno OOV (ej. "en tu falo" -> "enchúfalo").
 * 2. Fusión morfológica segura de enclíticos (simples y dobles; imperativo, infinitivo y gerundio).
 */
function normalizeSpanishEnclitics(text) {
    if (!text || typeof text !== 'string') return text || '';
    try {
        let out = text;

        // 1. Correcciones fonéticas OOV inequívocas (preservando capitalización inicial)
        for (const rule of ES_PHONETIC_OOV_RULES) {
            out = out.replace(rule.re, (match) => preserveCase(match, rule.to));
        }

        // 2. Tokenización preservando puntuación adjunta al final de cada palabra
        const rawTokens = out.split(/\s+/).filter(Boolean);
        if (rawTokens.length < 2) return out;

        const parseToken = (tok) => {
            const m = /^([¿¡"'(\[]*)([\p{L}\p{N}]+)([.,;:!?)"'\]]*)$/u.exec(tok);
            if (!m) return { lead: '', word: tok, lower: tok.toLowerCase(), trail: '' };
            return { lead: m[1], word: m[2], lower: m[2].toLowerCase(), trail: m[3] };
        };

        const tokens = rawTokens.map(parseToken);
        const result = [];

        for (let i = 0; i < tokens.length; i++) {
            const curr = tokens[i];
            const prevLower = i > 0 ? tokens[i - 1].lower : '';

            // Si el verbo tiene puntuación de cierre detrás (ej. "enciende, lo vemos"), no fusionar
            if (curr.trail) {
                result.push(rawTokens[i]);
                continue;
            }

            const verbInfo = classifyVerb(curr.lower, prevLower);
            if (!verbInfo || i + 1 >= tokens.length) {
                result.push(rawTokens[i]);
                continue;
            }

            const t1 = tokens[i + 1];
            const t2 = i + 2 < tokens.length ? tokens[i + 2] : null;
            const t3 = i + 3 < tokens.length ? tokens[i + 3] : null;

            // Caso A: Enclítico doble pegado (ej. "cambia melo", "baja mela", "pon selo")
            if (!t1.lead && JOINED_DOUBLE_ENCLITICS.has(t1.lower)) {
                const fused = curr.lead + fuseVerb(verbInfo, curr.word, 2, t1.lower) + t1.trail;
                result.push(fused);
                i += 1;
                continue;
            }

            // Caso B: Enclítico doble separado (ej. "cambia me lo", "pon se lo", "pasa nos lo", "manda te lo")
            // Exige contexto derecho seguro para el CD para no romper "di me la hora" -> "Dime la hora"
            if (!t1.lead && !t1.trail && CI_PRONS.has(t1.lower) && t2 && !t2.lead && CD_PRONS.has(t2.lower)) {
                const nextLowerAfterDouble = t3 ? t3.lower : '';
                if (
                    isSafeRightContextForCD(t2.lower, t2.trail, nextLowerAfterDouble) &&
                    (!nextLowerAfterDouble || !PROCLITIC_NEXT_VERBS.has(nextLowerAfterDouble))
                ) {
                    const fused = curr.lead + fuseVerb(verbInfo, curr.word, 2, t1.lower + t2.lower) + t2.trail;
                    result.push(fused);
                    i += 2;
                    continue;
                }
            }

            // Caso C: Enclítico simple CD (lo / la / los / las) con contexto derecho seguro
            if (!t1.lead && CD_PRONS.has(t1.lower)) {
                const nextLower = t2 ? t2.lower : '';
                if (isSafeRightContextForCD(t1.lower, t1.trail, nextLower)) {
                    const fused = curr.lead + fuseVerb(verbInfo, curr.word, 1, t1.lower) + t1.trail;
                    result.push(fused);
                    i += 1;
                    continue;
                }
            }

            // Caso D: Enclítico simple OI / Reflexivo (le / les / me / te / se / nos / os)
            // Bloquea proclíticos de la cláusula siguiente ("espera te llamo", "mira me voy")
            if (!t1.lead && OI_REFL_PRONS.has(t1.lower)) {
                const nextLower = t2 ? t2.lower : '';
                if (t1.trail || !nextLower || !PROCLITIC_NEXT_VERBS.has(nextLower)) {
                    const fused = curr.lead + fuseVerb(verbInfo, curr.word, 1, t1.lower) + t1.trail;
                    result.push(fused);
                    i += 1;
                    continue;
                }
            }

            result.push(rawTokens[i]);
        }

        return result.join(' ');
    } catch (e) {
        // Regla 5 (Ley de Murphy): fallback incondicional al texto original
        return text;
    }
}

module.exports = {
    normalizeSpanishEnclitics,
    IMPERATIVE_MAP,
    INFINITIVE_SET
};
