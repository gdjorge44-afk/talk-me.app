/**
 * 🌍 Babel Translation Engine - Neural Inference (v60.100 - MADLAD-400 INT8)
 * 
 * Basado en CTranslate2 C++ nativo (Google MADLAD-400-3B cuantizado INT8).
 * Licencia: Apache 2.0 (100% Comercial y Libre).
 * Optimizado para Talk.me con soporte nativo de Euskera, Gallego y 24 idiomas.
 */

const path = require('path');
const madladDaemon = require('./madlad-daemon.js');

class TranslationEngine {
    constructor() {
        this.modelName = 'google/madlad400-3b-mt (CTranslate2 INT8)';
        this.initializing = false;
        this.isReady = false;
        
        // Mapeo de idiomas de Talk.me a prefijos T5 de Google MADLAD-400
        this.langMapping = {
            'es': '<2es>',
            'en': '<2en>',
            'eu': '<2eu>',
            'gl': '<2gl>',
            'de': '<2de>',
            'fr': '<2fr>',
            'it': '<2it>',
            'ja': '<2ja>',
            'pt': '<2pt>',
            'ru': '<2ru>',
            'zh': '<2zh>',
            'tr': '<2tr>',
            'ca': '<2ca>',
            'ar': '<2ar>',
            'fa': '<2fa>',
            'uk': '<2uk>',
            'sv': '<2sv>',
            'vi': '<2vi>',
            'ko': '<2ko>',
            'nl': '<2nl>',
            'uz': '<2uz>',
            'kk': '<2kk>',
            'pl': '<2pl>',
            'eo': '<2eo>'
        };

        // Regex elástica ultra-defensiva contra variaciones de SentencePiece: soporta [, [[, espacios y caja
        this.JARGON_RESTORE_REGEX = /\[+\s*[_Ww]+(\d+)_*\s*\]+/gi;


        // ⚡ FLASH CACHE: Memoria de respuesta instantánea para palabras y frases frecuentes
        this.cache = new Map();
        this.MAX_CACHE_SIZE = 1000;
        this.CACHE_VERSION = 'v60.5';
        this.ENABLE_ANTI_LOOP = true;

        // 🛡️ FAST-PATH INMUTABLE: Matriz semántica conceptual en 24 idiomas (Cobertura 552 pares al 100%)
        this.CANONICAL_WORDS = Object.freeze({
            THANKS: {
                es: "Gracias", en: "Thank you", eu: "Eskerrik asko", gl: "Grazas",
                de: "Danke", fr: "Merci", it: "Grazie", ja: "ありがとう",
                pt: "Obrigado", ru: "Спасибо", zh: "谢谢", tr: "Teşekkürler",
                ca: "Gràcies", ar: "شكراً", fa: "متشکرم", uk: "Дякую",
                sv: "Tack", vi: "Cảm ơn", ko: "감사합니다", nl: "Bedankt",
                uz: "Rahmat", kk: "Рахмет", pl: "Dziękuję", eo: "Dankon"
            },
            MANY_THANKS: {
                es: "Muchas gracias", en: "Thank you very much", eu: "Mila esker", gl: "Moitas grazas",
                de: "Vielen Dank", fr: "Merci beaucoup", it: "Molte grazie", ja: "どうもありがとう",
                pt: "Muito obrigado", ru: "Большое спасибо", zh: "非常感谢", tr: "Çok teşekkürler",
                ca: "Moltes gràcies", ar: "شكراً جزيلاً", fa: "بسیار متشکرم", uk: "Дуже дякую",
                sv: "Tack så mycket", vi: "Cảm ơn rất nhiều", ko: "대단히 감사합니다", nl: "Hartelijk dank",
                uz: "Katta rahmat", kk: "Көп рахмет", pl: "Bardzo dziękuję", eo: "Multan dankon"
            },
            HELLO: {
                es: "Hola", en: "Hello", eu: "Kaixo", gl: "Ola",
                de: "Hallo", fr: "Bonjour", it: "Ciao", ja: "こんにちは",
                pt: "Olá", ru: "Привет", zh: "你好", tr: "Merhaba",
                ca: "Hola", ar: "مرحبا", fa: "سلام", uk: "Привіт",
                sv: "Hej", vi: "Xin chào", ko: "안녕하세요", nl: "Hallo",
                uz: "Salom", kk: "Сәлем", pl: "Cześć", eo: "Saluton"
            },
            HELLO_FRIENDS: {
                es: "Hola amigos", en: "Hello friends", eu: "Kaixo lagunak", gl: "Ola amigos",
                de: "Hallo Freunde", fr: "Bonjour les amis", it: "Ciao amici", ja: "こんにちは皆さん",
                pt: "Olá amigos", ru: "Привет, друзья", zh: "你好朋友们", tr: "Merhaba arkadaşlar",
                ca: "Hola amics", ar: "مرحبا أصدقائي", fa: "سلام دوستان", uk: "Привіт, друзі",
                sv: "Hej vänner", vi: "Xin chào các bạn", ko: "안녕하세요 여러분", nl: "Hallo vrienden",
                uz: "Salom do‘stlar", kk: "Сәлем достар", pl: "Cześć przyjaciele", eo: "Saluton amikoj"
            },
            GOOD_MORNING: {
                es: "Buenos días", en: "Good morning", eu: "Egun on", gl: "Bos días",
                de: "Guten Morgen", fr: "Bonjour", it: "Buongiorno", ja: "おはようございます",
                pt: "Bom dia", ru: "Доброе утро", zh: "早上好", tr: "Günaydın",
                ca: "Bon dia", ar: "صباح الخير", fa: "صبح بخیر", uk: "Доброго ранку",
                sv: "God morgon", vi: "Chào buổi sáng", ko: "좋은 아침입니다", nl: "Goedemorgen",
                uz: "Xayrli tong", kk: "Қайырлы таң", pl: "Dzień dobry", eo: "Bonan matenon"
            },
            GOOD_AFTERNOON: {
                es: "Buenas tardes", en: "Good afternoon", eu: "Arratsalde on", gl: "Boas tardes",
                de: "Guten Tag", fr: "Bon après-midi", it: "Buon pomeriggio", ja: "こんにちは",
                pt: "Boa tarde", ru: "Добрый день", zh: "下午好", tr: "Tünaydın",
                ca: "Bona tarda", ar: "مساء الخير", fa: "عصر بخیر", uk: "Добрий день",
                sv: "God eftermiddag", vi: "Chào buổi chiều", ko: "좋은 오후입니다", nl: "Goedemiddag",
                uz: "Xayrli kun", kk: "Қайырлы күн", pl: "Dobre popołudnie", eo: "Bonan posttagmezon"
            },
            GOOD_NIGHT: {
                es: "Buenas noches", en: "Good night", eu: "Gau on", gl: "Boas noites",
                de: "Gute Nacht", fr: "Bonne nuit", it: "Buona notte", ja: "おやすみなさい",
                pt: "Boa noite", ru: "Спокойной ночи", zh: "晚安", tr: "İyi geceler",
                ca: "Bona nit", ar: "تصبح على خير", fa: "شب بخیر", uk: "Добраніч",
                sv: "God natt", vi: "Chúc ngủ ngon", ko: "안녕히 주무세요", nl: "Goedenacht",
                uz: "Xayrli tun", kk: "Қайырлы түн", pl: "Dobranoc", eo: "Bonan nokton"
            },
            YES: {
                es: "Sí", en: "Yes", eu: "Bai", gl: "Si",
                de: "Ja", fr: "Oui", it: "Sì", ja: "はい",
                pt: "Sim", ru: "Да", zh: "是的", tr: "Evet",
                ca: "Sí", ar: "نعم", fa: "بله", uk: "Так",
                sv: "Ja", vi: "Vâng", ko: "네", nl: "Ja",
                uz: "Ha", kk: "Иә", pl: "Tak", eo: "Jes"
            },
            NO: {
                es: "No", en: "No", eu: "Ez", gl: "Non",
                de: "Nein", fr: "Non", it: "No", ja: "いいえ",
                pt: "Não", ru: "Нет", zh: "不", tr: "Hayır",
                ca: "No", ar: "لا", fa: "خیر", uk: "Ні",
                sv: "Nej", vi: "Không", ko: "아니요", nl: "Nee",
                uz: "Yo'q", kk: "Жоқ", pl: "Nie", eo: "Ne"
            },
            OK: {
                es: "De acuerdo", en: "OK", eu: "Ados", gl: "De acordo",
                de: "In Ordnung", fr: "D'accord", it: "D'accordo", ja: "了解",
                pt: "De acordo", ru: "Хорошо", zh: "好的", tr: "Tamam",
                ca: "D'acord", ar: "حسنا", fa: "باشه", uk: "Добре",
                sv: "Okej", vi: "Được", ko: "알겠습니다", nl: "Akkoord",
                uz: "Mayli", kk: "Жарайды", pl: "Zgoda", eo: "Bone"
            },
            BYE: {
                es: "Adiós", en: "Goodbye", eu: "Agur", gl: "Adeus",
                de: "Auf Wiedersehen", fr: "Au revoir", it: "Arrivederci", ja: "さようなら",
                pt: "Adeus", ru: "До свидания", zh: "再见", tr: "Hoşça kal",
                ca: "Adéu", ar: "مع السلامة", fa: "خداحافظ", uk: "До побачення",
                sv: "Hej då", vi: "Tạm biệt", ko: "안녕히 가세요", nl: "Tot ziens",
                uz: "Xayr", kk: "Сау болыңыз", pl: "Do widzenia", eo: "Ĝis revido"
            },
            PLEASE: {
                es: "Por favor", en: "Please", eu: "Mesedez", gl: "Por favor",
                de: "Bitte", fr: "S'il vous plaît", it: "Per favore", ja: "お願いします",
                pt: "Por favor", ru: "Пожалуйста", zh: "请", tr: "Lütfen",
                ca: "Si us plau", ar: "من فضلك", fa: "لطفاً", uk: "Будь ласка",
                sv: "Snälla", vi: "Làm ơn", ko: "제발", nl: "Alsjeblieft",
                uz: "Iltimos", kk: "Өтінемін", pl: "Proszę", eo: "Bonvolu"
            }
        });

        // Índice Inverso FAST_INDEX: O(1) key -> concept lookup
        this.FAST_INDEX = {};
        for (const [concept, langs] of Object.entries(this.CANONICAL_WORDS)) {
            for (const [lang, word] of Object.entries(langs)) {
                const normKey = this.normalizeFastPath(word);
                if (normKey) {
                    this.FAST_INDEX[normKey] = concept;
                }
            }
        }
        // Variantes idiomáticas adicionales frecuentes en intercom
        const extraMappings = {
            "vale": "OK",
            "entendido": "OK",
            "recibido": "OK",
            "okay": "OK",
            "ok": "OK",
            "buenas": "HELLO",
            "chao": "BYE",
            "ciao": "HELLO",
            "bye": "BYE"
        };
        for (const [vWord, concept] of Object.entries(extraMappings)) {
            const k = this.normalizeFastPath(vWord);
            if (k) this.FAST_INDEX[k] = concept;
        }
    }

    /**
     * Normalización estricta de palabras atómicas para indexación y consulta Fast-Path
     */
    normalizeFastPath(text) {
        if (!text || typeof text !== 'string') return '';
        return text
            .normalize('NFKC')
            .trim()
            .toLowerCase()
            .replace(/^[¡¿"'«»\s]+/, '')
            .replace(/[!?.,;:"'«»。！؟\s]+$/, '')
            .replace(/(.)\1{2,}/g, '$1'); // "graciasss" -> "gracias"
    }

    /**
     * Colapsa palabras consecutivas idénticas en la entrada (Prevención de resonancia de atención)
     * Ej: "okay okay recibido" -> "okay recibido"
     */
    collapseConsecutiveDuplicates(text) {
        if (!text || typeof text !== 'string') return '';
        const words = text.trim().split(/\s+/);
        const out = [];
        for (const w of words) {
            const prev = out[out.length - 1];
            if (prev && prev.toLowerCase() === w.toLowerCase()) continue;
            out.push(w);
        }
        return out.join(' ');
    }

    /**
     * Conteo defensivo de unidades textuales: palabras en alfabéticos, caracteres en CJK
     */
    countUnits(text) {
        if (!text || typeof text !== 'string') return 0;
        const isCJK = /[\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7af]/.test(text);
        return isCJK ? [...text.trim()].length : text.trim().split(/\s+/).filter(Boolean).length;
    }

    /**
     * Normalización ligera para comparaciones estructurales Anti-Loop (latino + CJK)
     */
    _normAntiLoopUnit(str) {
        if (!str || typeof str !== 'string') return '';
        return str
            .normalize('NFKC')
            .toLowerCase()
            .replace(/^[¡¿"'«»\s]+|[!?.,;:"'«»。！؟，、；：\s]+$/g, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    /**
     * Detecta si un bloque es puramente numérico / cue técnico (ej. "5", "5 a 5", "10-10")
     */
    _isNumericOrCueOnly(str) {
        const cleaned = this._normAntiLoopUnit(str);
        if (!cleaned) return true;
        return /^[\d\s\-.:/]+$/.test(cleaned);
    }

    /**
     * Etapa 0 — Guard Estructural Cross-Language (Safety-First)
     * Detecta repetición estructural consecutiva en el origen:
     *  - Cláusulas con período p ∈ [1, 6] (ej. "Para, para", "Uno, dos, tres, uno, dos, tres", "No, no, no")
     *  - N-gramas consecutivos de >= 2 palabras (latino) o >= 4 chars (CJK)
     * NO dispara por palabras sueltas repetidas a distancia (ej. "Please turn on the channel number 5 please" -> false).
     */
    hasStructuralSourceRepetition(originalInput) {
        if (!originalInput || typeof originalInput !== 'string') return { blocked: false, pattern: null };
        const trimmed = originalInput.trim();
        if (!trimmed) return { blocked: false, pattern: null };

        const isCJK = /[\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7af]/.test(trimmed);
        const rawClauses = trimmed
            .split(/\s*[,;.!?؟？，。、！？；：]+\s*/)
            .map(c => this._normAntiLoopUnit(c))
            .filter(Boolean);

        // 1. Cláusulas consecutivas de período p ∈ [1, 6]
        if (rawClauses.length >= 2) {
            const maxP = Math.min(6, Math.floor(rawClauses.length / 2));
            for (let p = 1; p <= maxP; p++) {
                for (let i = 0; i <= rawClauses.length - 2 * p; i++) {
                    let match = true;
                    for (let k = 0; k < p; k++) {
                        if (rawClauses[i + k] !== rawClauses[i + p + k]) {
                            match = false;
                            break;
                        }
                    }
                    if (match) {
                        const snippet = rawClauses.slice(i, i + p).join(', ');
                        if (!this._isNumericOrCueOnly(snippet)) {
                            return { blocked: true, pattern: `clause_p${p}:${snippet}` };
                        }
                    }
                }
            }
        }

        // 2. N-grama consecutivo idéntico en origen (>= 2 palabras en latino, >= 4 chars en CJK)
        if (isCJK) {
            const pure = this._normAntiLoopUnit(trimmed).replace(/[\s,;.!?؟？，。、！？；：]+/g, '');
            const chars = [...pure];
            const maxN = Math.min(20, Math.floor(chars.length / 2));
            for (let n = maxN; n >= 4; n--) {
                for (let i = 0; i <= chars.length - 2 * n; i++) {
                    const a = chars.slice(i, i + n).join('');
                    const b = chars.slice(i + n, i + 2 * n).join('');
                    if (a === b && !this._isNumericOrCueOnly(a)) {
                        return { blocked: true, pattern: `cjk_ngram_${n}:${a}` };
                    }
                }
            }
        } else {
            const words = this._normAntiLoopUnit(trimmed)
                .replace(/[,;.!?؟？，。、！？；：]+/g, ' ')
                .split(/\s+/)
                .filter(Boolean);
            const maxN = Math.min(20, Math.floor(words.length / 2));
            for (let n = maxN; n >= 2; n--) {
                for (let i = 0; i <= words.length - 2 * n; i++) {
                    let same = true;
                    for (let k = 0; k < n; k++) {
                        if (words[i + k] !== words[i + n + k]) {
                            same = false;
                            break;
                        }
                    }
                    if (same) {
                        const snippet = words.slice(i, i + n).join(' ');
                        if (!this._isNumericOrCueOnly(snippet)) {
                            return { blocked: true, pattern: `word_ngram_${n}:${snippet}` };
                        }
                    }
                }
            }
        }

        return { blocked: false, pattern: null };
    }

    /**
     * [v60.4 ANTI-LOOP UNIFICADO E IDEMPOTENTE]
     * Contrato:
     *  - Si translatedText no es string no vacío, lo devuelve tal cual sin lanzar.
     *  - Rollback inmediato vía ENABLE_ANTI_LOOP o process.env.TALKME_DISABLE_ANTI_LOOP === '1'.
     *  - Etapa 0: Guard estructural cross-language (safety-first para órdenes repetidas en directo).
     *  - Etapa 1: Deduplicación de cláusulas con período p ∈ [1, 6] preservando delimitadores y puntuación final.
     *  - Etapa 2: Colapso de N-gramas consecutivos exactos no solapados (longest-first hasta punto fijo).
     */
    sanitizeAntiLoop(translatedText, originalInput = '', targetLang = '') {
        if (typeof translatedText !== 'string' || !translatedText.trim()) {
            return translatedText;
        }
        if (!this.ENABLE_ANTI_LOOP || process.env.TALKME_DISABLE_ANTI_LOOP === '1') {
            return translatedText;
        }

        const t0 = Date.now();
        const uIn = this.countUnits(originalInput || '');
        const uOutBefore = this.countUnits(translatedText);

        // Etapa 0: Guard Estructural Cross-Language
        const guard = this.hasStructuralSourceRepetition(originalInput);
        if (guard.blocked) {
            try {
                console.log(`[ANTI-LOOP] guardBlocked=true lang=${targetLang || '?'} uIn=${uIn} uOut=${uOutBefore} sourcePattern="${guard.pattern}"`);
            } catch (_) { }
            return translatedText;
        }

        const isCJK = /[\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7af]/.test(translatedText);
        let current = translatedText.trim();
        let stageApplied = null;

        // Etapa 1: Cláusulas consecutivas de período p ∈ [1, 6] preservando delimitadores
        const trailingPunctMatch = /[.,!?;:؟？。！；：]+$/.exec(current);
        const trailingPunct = trailingPunctMatch ? trailingPunctMatch[0] : '';
        const body = trailingPunct ? current.slice(0, -trailingPunct.length).trim() : current;

        const tokens = body.split(/(\s*[,;.!?؟？，。、！？；：]+\s*)/);
        if (tokens.length >= 3) {
            // Reconstruir pares [texto, delimitador_siguiente]
            let items = [];
            for (let i = 0; i < tokens.length; i += 2) {
                const txt = (tokens[i] || '').trim();
                const delim = tokens[i + 1] || '';
                if (txt) {
                    items.push({ raw: txt, norm: this._normAntiLoopUnit(txt), delim });
                }
            }

            let changedClause = true;
            let guardIter = 0;
            while (changedClause && guardIter < 8) {
                changedClause = false;
                guardIter++;
                const maxP = Math.min(6, Math.floor(items.length / 2));
                outerClause:
                for (let p = maxP; p >= 1; p--) {
                    for (let i = 0; i <= items.length - 2 * p; i++) {
                        let same = true;
                        for (let k = 0; k < p; k++) {
                            if (items[i + k].norm !== items[i + p + k].norm) {
                                same = false;
                                break;
                            }
                        }
                        if (same) {
                            const blockText = items.slice(i, i + p).map(x => x.norm).join(isCJK ? '' : ' ');
                            const blockUnits = this.countUnits(blockText);
                            const minUnits = isCJK ? 4 : 2;
                            if (blockUnits >= minUnits && !this._isNumericOrCueOnly(blockText)) {
                                // Eliminar el bloque repetido (i+p .. i+2p-1) conservando delimitador previo limpio
                                items.splice(i + p, p);
                                changedClause = true;
                                stageApplied = stageApplied || `clause_p${p}`;
                                break outerClause;
                            }
                        }
                    }
                }
            }

            if (stageApplied) {
                let rebuilt = '';
                for (let i = 0; i < items.length; i++) {
                    rebuilt += items[i].raw;
                    if (i < items.length - 1) {
                        rebuilt += items[i].delim || (isCJK ? '，' : ', ');
                    }
                }
                current = rebuilt.trim() + trailingPunct;
            }
        }

        // Etapa 2: N-gramas consecutivos exactos no solapados (longest-first hasta punto fijo)
        const trailingMatch2 = /[.,!?;:؟？。！；：]+$/.exec(current);
        const trailing2 = trailingMatch2 ? trailingMatch2[0] : '';
        let body2 = trailing2 ? current.slice(0, -trailing2.length).trim() : current;

        if (isCJK) {
            let prevBody = '';
            let iter = 0;
            while (body2 !== prevBody && iter < 8) {
                prevBody = body2;
                iter++;
                const chars = [...body2];
                const maxN = Math.min(20, Math.floor(chars.length / 2));
                for (let n = maxN; n >= 6; n--) {
                    let collapsed = false;
                    for (let i = 0; i <= chars.length - 2 * n; i++) {
                        const a = chars.slice(i, i + n).join('');
                        const b = chars.slice(i + n, i + 2 * n).join('');
                        if (a === b && !this._isNumericOrCueOnly(a)) {
                            body2 = chars.slice(0, i + n).join('') + chars.slice(i + 2 * n).join('');
                            stageApplied = stageApplied ? `${stageApplied}+cjk_ngram` : `cjk_ngram_${n}`;
                            collapsed = true;
                            break;
                        }
                    }
                    if (collapsed) break;
                }
            }
            current = body2.trim() + trailing2;
        } else {
            let prevBody = '';
            let iter = 0;
            while (body2 !== prevBody && iter < 8) {
                prevBody = body2;
                iter++;
                const words = body2.split(/\s+/).filter(Boolean);
                const dynamicCap = words.length > 150 ? 12 : 20;
                const maxN = Math.min(dynamicCap, Math.floor(words.length / 2));
                for (let n = maxN; n >= 3; n--) {
                    let collapsed = false;
                    for (let i = 0; i <= words.length - 2 * n; i++) {
                        let same = true;
                        for (let k = 0; k < n; k++) {
                            if (this._normAntiLoopUnit(words[i + k]) !== this._normAntiLoopUnit(words[i + n + k])) {
                                same = false;
                                break;
                            }
                        }
                        if (same) {
                            const phrase = words.slice(i, i + n).join(' ');
                            if (!this._isNumericOrCueOnly(phrase)) {
                                words.splice(i + n, n);
                                body2 = words.join(' ');
                                stageApplied = stageApplied ? `${stageApplied}+ngram` : `word_ngram_${n}`;
                                collapsed = true;
                                break;
                            }
                        }
                    }
                    if (collapsed) break;
                }
            }
            // [v60.FASE4] Etapa 2.5: Colapso de unigramas consecutivos idénticos en salida (n=1, >=2 repeticiones)
            // Ej: "Please change this please please please" -> "Please change this please"
            // Protege tokens numéricos/cues y repeticiones consecutivas presentes en el origen ("Vamos vamos vamos").
            const origUniWords = (originalInput || '').trim().split(/\s+/).filter(Boolean);
            let hasOriginUnigramRep = false;
            for (let oi = 1; oi < origUniWords.length; oi++) {
                const pOrig = this._normAntiLoopUnit(origUniWords[oi - 1]);
                const cOrig = this._normAntiLoopUnit(origUniWords[oi]);
                if (cOrig && cOrig === pOrig) {
                    hasOriginUnigramRep = true;
                    break;
                }
            }
            const uniWords = body2.split(/\s+/).filter(Boolean);
            if (!hasOriginUnigramRep && uniWords.length >= 2) {
                const deduped = [uniWords[0]];
                let uniChanged = false;
                for (let i = 1; i < uniWords.length; i++) {
                    const prevNorm = this._normAntiLoopUnit(deduped[deduped.length - 1]);
                    const currNorm = this._normAntiLoopUnit(uniWords[i]);
                    if (currNorm && currNorm === prevNorm && !this._isNumericOrCueOnly(uniWords[i])) {
                        uniChanged = true;
                        continue;
                    }
                    deduped.push(uniWords[i]);
                }
                if (uniChanged) {
                    body2 = deduped.join(' ');
                    stageApplied = stageApplied ? `${stageApplied}+unigram` : 'word_unigram_1';
                }
            }
            current = body2.trim() + trailing2;
        }

        if (stageApplied && current !== translatedText) {
            try {
                const elapsedMs = Date.now() - t0;
                console.log(`[ANTI-LOOP] ts=${new Date().toISOString()} stage=${stageApplied} lang=${targetLang || '?'} uIn=${uIn} uOut=${uOutBefore}->${this.countUnits(current)} ms=${elapsedMs}`);
            } catch (_) { }
        }

        return current;
    }

    /**
     * [v60.FASE4] Recorte de segunda oración inventada o parafraseada por MADLAD en fragmentos cortos.
     * - count <= 6 (sin puntos internos): recorta siempre la segunda oración inventada.
     * - 7 <= count <= 14 (sin puntos internos): recorta la segunda oración solo si es paráfrasis/repetición
     *   de la primera (>= 2 prefijos de 4 letras compartidos y >= 40% de las palabras >= 4 letras de S2).
     * Blindado contra decimales (5.0, 2.5), siglas (U.S.A., A.I.), abreviaturas (No. 5, Núm. 5, Dr., etc.)
     * y Unicode en 24 idiomas (incluidas lenguas aglutinantes como el euskera).
     */
    trimHallucinatedSecondSentence(translatedText, originalText, wordCount) {
        if (!translatedText || typeof translatedText !== 'string') return translatedText || '';
        try {
            const orig = (originalText || '').trim();
            const count = typeof wordCount === 'number'
                ? wordCount
                : orig.split(/\s+/).filter(Boolean).length;
            if (count > 14) return translatedText;

            const hasInternalSentenceBreak = /(?<!\b(?:núm|num|no|dr|mr|mrs|ms|st|vs|etc))[.!?。？！؟]\s+\p{L}/iu.test(orig);
            if (hasInternalSentenceBreak) return translatedText;

            const trimmed = translatedText.trim();
            const firstSentenceMatch = trimmed.match(
                /^.*?(?<!\b(?:No|Núm|núm|Num|num|Dr|Mr|Mrs|Ms|St|vs|etc))(?<!\b\p{Lu})[.!?。？！؟](?=\s+\p{L}|\p{Lu}\p{Ll}|$)/u
            );
            if (!firstSentenceMatch || firstSentenceMatch[0].trim().length < 2) {
                return translatedText;
            }

            const firstSentence = firstSentenceMatch[0].trim();
            if (count <= 6) {
                return firstSentence;
            }

            const rest = trimmed.slice(firstSentenceMatch[0].length).trim();
            if (rest.length < 2) return translatedText;

            const getPrefixes = (s) => (s.toLowerCase().match(/\p{L}{4,}/gu) || []).map((w) => w.slice(0, 4));
            const p1 = new Set(getPrefixes(firstSentence));
            const p2 = getPrefixes(rest);
            if (p2.length === 0) return translatedText;

            const shared = p2.filter((px) => p1.has(px)).length;
            if (shared >= 2 && (shared / p2.length) >= 0.4) {
                return firstSentence;
            }
            return translatedText;
        } catch (_) {
            return translatedText;
        }
    }

    /**
     * Limpia la caché en RAM
     */
    clearCache() {
        this.cache.clear();
    }

    /**
     * Inicializa el demonio neuronal CTranslate2.
     */
    async init() {
        if (this.initializing || this.isReady) return;
        this.initializing = true;
        
        console.log(`🧠 [BABEL-ENGINE] Conectando con demonio CTranslate2: ${this.modelName}...`);
        
        try {
            await madladDaemon.init();
            this.isReady = true;
            this.initializing = false;
            console.log('✅ [BABEL-ENGINE] Modelo MADLAD-400 (INT8) listo para inferencia local ultrarrápida.');
        } catch (error) {
            this.initializing = false;
            console.error('❌ [BABEL-ENGINE] Error crítico inicializando demonio MADLAD:', error);
            throw error;
        }
    }

    /**
     * Normaliza código de idioma a su base ISO-639 (ej. 'es-ES' -> 'es', 'en_US' -> 'en')
     */
    normalizeBaseLang(lang) {
        return (lang || '').toString().trim().toLowerCase().split(/[-_]/)[0];
    }

    /**
     * Traduce un texto con protección de jergas y nombres propios.
     */
    async translate(text, sourceLang, targetLang, protectedWords = []) {
        if (!text || typeof text !== 'string' || text.trim().length === 0) {
            return '';
        }

        // [v60.FASE1] Cortocircuito defensivo para mismo idioma base (ej. 'es'==='es', 'es-ES'==='es'); nunca en 'auto'
        const baseSrc = this.normalizeBaseLang(sourceLang);
        const baseTgt = this.normalizeBaseLang(targetLang);
        if (baseSrc && baseTgt && baseSrc !== 'auto' && baseTgt !== 'auto' && baseSrc === baseTgt) {
            return text.trim();
        }

        // [v60.ANTI-MURPHY-CAP] Contención preventiva: máx 300 caracteres (~50 palabras)
        let processedText = text.trim();
        const MAX_INPUT_CHARS = 300;
        if (processedText.length > MAX_INPUT_CHARS) {
            processedText = processedText.substring(0, MAX_INPUT_CHARS).replace(/\s+\S*$/, '') + '...';
        }
        const fallbackReturnText = processedText;

        // [v60.ANTI-RESONANCE] Colapso preventivo de duplicados léxicos consecutivos (evita bucles en el decoder)
        // Ej: "okay okay recibido" -> "okay recibido"
        processedText = this.collapseConsecutiveDuplicates(processedText);

        // 🚀 FASE 1: FAST-PATH INMUTABLE (0 ms, 100% Determinista en 24 idiomas)
        // Solo aplica si NO contiene delimitadores de jergas protegidas
        const cleanKey = this.normalizeFastPath(processedText);
        if (!processedText.includes('[[_W') && cleanKey) {
            const concept = this.FAST_INDEX[cleanKey];
            if (concept && this.CANONICAL_WORDS[concept] && this.CANONICAL_WORDS[concept][targetLang]) {
                return this.CANONICAL_WORDS[concept][targetLang];
            }
        }

        // ⚡ CONSULTA CACHÉ VERSIONADA v60.3
        const cacheKey = `${this.CACHE_VERSION}:${sourceLang}->${targetLang}:${cleanKey}`;
        if (this.cache.has(cacheKey)) {
            return this.cache.get(cacheKey);
        }

        if (!this.isReady) {
            await this.init();
        }
        
        try {
            const tgtPrefix = this.langMapping[targetLang] || `<2${targetLang}>`;
            const replacements = [];

            // Pre-procesamiento: Proteger palabras técnicas / jergas (Máximo 6 para no agotar tokens de decodificación)
            if (Array.isArray(protectedWords) && protectedWords.length > 0) {
                const safeWords = protectedWords.slice(0, 6);
                safeWords.forEach((word, index) => {
                    if (!word) return;
                    const placeholder = `[[_W${index}_]]`;
                    const regex = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi');
                    if (regex.test(processedText)) {
                        processedText = processedText.replace(regex, placeholder);
                        replacements.push({ placeholder, original: word });
                    }
                });
            }

            // 🎯 FASE 2 + FASE 4: CLAUSURA SINTÁCTICA SELECTIVA (Pre-inferencia)
            // - wIn <= 2: clausura atómica con restauración simétrica de punto (evita alucinaciones en 1-2 palabras).
            // - 3 <= wIn <= 6: cierre de titular (evita que MADLAD invente predicado en sintagmas nominales como "El canal número 5").
            const hasPunct = /[.!?؟？。！]$/.test(processedText.trim());
            const wIn = this.countUnits(processedText);
            const needsClosure = (wIn <= 2) && !hasPunct;
            const needsHeadlineClosure = (wIn > 2 && wIn <= 6) && !hasPunct;
            const rawTextToInfer = (needsClosure || needsHeadlineClosure) ? (processedText + '.') : processedText;
            const textToInfer = rawTextToInfer.replace(/^\p{Ll}/u, (ch) => ch.toUpperCase());

            // Inferencia en demonio persistente con contrato estructurado (Fase 1)
            const daemonRes = (typeof madladDaemon.translateWithMeta === 'function')
                ? await madladDaemon.translateWithMeta(tgtPrefix, textToInfer)
                : { text: await madladDaemon.translate(tgtPrefix, textToInfer), ok: true, fromFallback: false, reason: 'ok' };

            // [v60.FASE1] Si es fallback/timeout/error: NUNCA cachear, NUNCA correr anti-loop, NUNCA fugar placeholders [[_W0_]]
            if (!daemonRes || !daemonRes.ok || daemonRes.fromFallback) {
                console.warn('[BABEL-FALLBACK]', JSON.stringify({
                    ts: new Date().toISOString(),
                    reason: (daemonRes && daemonRes.reason) ? daemonRes.reason : 'unknown',
                    sourceLang: sourceLang || '',
                    targetLang: targetLang || ''
                }));
                return fallbackReturnText;
            }

            let translatedText = daemonRes.text;

            // Post-procesamiento: Restaurar palabras protegidas con regex elástica
            if (replacements.length > 0) {
                translatedText = translatedText.replace(this.JARGON_RESTORE_REGEX, (match, tagIndex) => {
                    const idx = parseInt(tagIndex, 10);
                    if (replacements[idx] && replacements[idx].original) {
                        return replacements[idx].original;
                    }
                    return match; // Fallback defensivo si el índice difiere
                });
            }

            // 🎯 FASE 2: RESTAURACIÓN SIMÉTRICA (Post-inferencia)
            // Si se aplicó clausura artificial, remover simétricamente el punto final devuelto
            if (needsClosure && translatedText) {
                translatedText = translatedText.replace(/[.!?؟？。！]+$/, '').trim();
            }

            // [v60.4 + FASE4 ANTI-LOOP] Saneamiento unificado e idempotente (Cláusulas p=1..6 + N-gramas + Unigramas)
            translatedText = this.sanitizeAntiLoop(translatedText, text.trim(), targetLang);

            // [v60.FASE4] Recorte de segunda oración inventada en fragmentos cortos (<= 6 palabras)
            translatedText = this.trimHallucinatedSecondSentence(translatedText, text.trim(), wIn);

            // 🛡️ FASE 3: HIGIENE DE CACHÉ ANTI-ENVENENAMIENTO CON countUnits Y TELEMETRÍA MÍNIMA
            const isShort = processedText.split(/\s+/).length <= 10 || processedText.length <= 80;
            const uIn = this.countUnits(processedText);
            const uOut = this.countUnits(translatedText);
            const isOutCJK = /[\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7af]/.test(translatedText);
            const limIn = 2;
            const limOut = isOutCJK ? 8 : 4;
            const noCachear = (uIn <= limIn && uOut > limOut);

            const isUnchanged = Boolean(
                baseSrc && baseTgt && baseSrc !== 'auto' && baseTgt !== 'auto' && baseSrc !== baseTgt &&
                translatedText.trim().toLowerCase() === processedText.trim().toLowerCase()
            );

            if (noCachear) {
                global.babelStats = global.babelStats || { blocked: 0 };
                global.babelStats.blocked++;
                console.warn(`⚠️ [BABEL-GUARD] Bloqueado en caché por alucinación: "${processedText}" -> "${translatedText}"`);
            } else if (isShort && !isUnchanged) {
                if (this.cache.size >= this.MAX_CACHE_SIZE) {
                    const firstKey = this.cache.keys().next().value;
                    this.cache.delete(firstKey);
                }
                this.cache.set(cacheKey, translatedText);
            }

            return translatedText;

        } catch (error) {
            console.error('❌ [BABEL-ENGINE] Error en inferencia MADLAD-400:', error);
            // Ley de Murphy: Garantía Incondicional al Emisor (devolver texto original)
            return text;
        }
    }
}

// Singleton retrocompatible para todo el ecosistema de Talk.me
const instance = new TranslationEngine();
module.exports = instance;
