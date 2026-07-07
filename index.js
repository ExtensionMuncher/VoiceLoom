// Voice Loom — multi-character TTS for SillyTavern via Voicebox or Chatterbox TTS Server
// Author: ExtensionMuncher
// v0.9.1: Repair malformed sidecar JSON tags and fuzzy-map short speaker names to cast voices.
// v0.8.4: Fix stale unknown attribution cache, restore v0.5.x-visible sidecar path, and add safer local Chatterbox playback.
// v0.8.3: Add master enable/disable toggle and hide/remove message action buttons when disabled.
// v0.8.2: Restore terminal-visible sidecar routing through ST context ConnectionManagerRequestService while preserving no-think/json overrides.
// v0.4.0: LLM speaker attribution (on demand, cached per message), multi-voice
// segment playback with prefetch, unified quote-tap, Narrator support.

(function () {
    'use strict';

    const MODULE = 'voiceLoom';
    const NARRATOR = 'narrator';
    const DEFAULT_SIDECAR_MAX_TOKENS = 1500;
    const SIDECAR_MAX_TOKENS = 6000; // absolute ceiling; user setting chooses the actual cap

    const DEFAULTS = {
        enabled: true,
        ttsProvider: 'voicebox', // 'voicebox' | 'chatterbox_server'
        voiceboxUrl: 'http://localhost:17493',
        chatterboxServerUrl: 'http://localhost:8004', // devnen/Chatterbox-TTS-Server API base
        chatterboxServerModel: 'chatterbox-turbo', // 'chatterbox-turbo' | 'chatterbox' | 'chatterbox-multilingual'
        chatterboxServerOutputFormat: 'wav',
        chatterboxServerSplitText: true,
        chatterboxServerChunkSize: 120,
        chatterboxServerSpeed: 1.0,
        // Slider defaults mirror the server's normal generation defaults.
        chatterboxServerTemperature: 0.8,
        chatterboxServerExaggeration: 0.5,
        chatterboxServerCfgWeight: 0.5,
        chatterboxServerSeed: 0,
        dynamicDelivery: false, // Original only: scale sliders per line from sidecar tone
        stitchFullMessage: false, // combine full-message playback into one WAV file
        prefetchNextSegment: false, // keep off for local TTS; background generation can stutter playback
        ttsEngine: 'chatterbox_turbo', // Voicebox engine for generation
        qwenModelSize: '1.7B', // only used when ttsEngine is qwen/qwen_custom_voice
        language: 'en',
        mode: 'dialogue', // 'dialogue' | 'full'
        quoteTap: true,
        tagProfile: '',   // connection profile id for the attribution sidecar
        autoTag: false,   // run attribution automatically on new messages
        cleanupVoiceboxHistory: true, // delete Voicebox history rows after audio is cached locally
        tapLineCacheLimit: 15, // separate cache for tap-to-read quote lines
        chatterboxTurboTags: false, // EXPERIMENTAL: prepend supported paralinguistic tags when sidecar selects one
        sidecarMaxTokens: DEFAULT_SIDECAR_MAX_TOKENS, // keep sidecar responses short; 6000 is only there as an emergency ceiling
        forceSidecarJson: true, // send JSON-mode hints to Ollama/OpenAI-compatible endpoints when supported
        // RST-stable no-think controls for local reasoning models. Soft appends /no_think;
        // hard also sends think/enable_thinking=false in the request payload. Per-profile
        // maps are keyed by the SillyTavern Connection Manager profile ID.
        noThink: false,
        noThinkHard: false,
        noThinkProfiles: {},
        noThinkHardProfiles: {},
    };

    let profiles = [];
    let currentAudio = null;
    let currentMesId = null;
    let currentQuoteEl = null;
    let queueToken = 0;
    const activeStreams = new Set();
    const audioBlobUrls = new Map();
    let audioDbPromise = null;
    let cleanupWarned = false;
    let appliedChatterboxServerModelKey = '';

    // ---------------------------------------------------------------
    // Context and storage (always fresh — never cache the context)
    // ---------------------------------------------------------------

    function cx() {
        return SillyTavern.getContext();
    }

    function getSettings() {
        const store = cx().extensionSettings;
        if (!store[MODULE]) store[MODULE] = {};
        const s = store[MODULE];
        for (const key of Object.keys(DEFAULTS)) {
            if (s[key] === undefined) s[key] = DEFAULTS[key];
        }
        return s;
    }

    function saveSettings() {
        cx().saveSettingsDebounced();
    }

    function isExtensionEnabled() {
        return getSettings().enabled !== false;
    }

    function getCast() {
        const meta = cx().chatMetadata;
        if (!meta) return [];
        if (!meta[MODULE]) meta[MODULE] = {};
        if (!Array.isArray(meta[MODULE].cast)) meta[MODULE].cast = [];
        return meta[MODULE].cast;
    }

    function saveCast() {
        const c = cx();
        const fn = c.saveMetadataDebounced || c.saveMetadata;
        if (typeof fn === 'function') fn.call(c);
    }

    function saveChat() {
        const c = cx();
        const fn = c.saveChatDebounced || c.saveChat;
        if (typeof fn === 'function') fn.call(c);
    }

    function ttsProvider() {
        const value = String(getSettings().ttsProvider || DEFAULTS.ttsProvider).trim();
        return value === 'chatterbox_server' ? 'chatterbox_server' : 'voicebox';
    }

    function voiceboxBaseUrl() {
        return String(getSettings().voiceboxUrl || DEFAULTS.voiceboxUrl).replace(/\/+$/, '');
    }

    function chatterboxServerBaseUrl() {
        return String(getSettings().chatterboxServerUrl || DEFAULTS.chatterboxServerUrl).replace(/\/+$/, '');
    }

    function normalizeChatterboxServerModel(value) {
        const v = String(value || DEFAULTS.chatterboxServerModel).trim().toLowerCase().replace(/_/g, '-');
        if (v === 'turbo' || v === 'chatterbox-turbo' || v === 'chatterboxturbo') return 'chatterbox-turbo';
        if (v === 'original' || v === 'chatterbox-original' || v === 'chatterbox') return 'chatterbox';
        if (v === 'multilingual' || v === 'chatterbox-multilingual' || v === 'chatterboxmultilingual') return 'chatterbox-multilingual';
        return DEFAULTS.chatterboxServerModel;
    }

    function chatterboxServerModel() {
        const settings = getSettings();
        const normalized = normalizeChatterboxServerModel(settings.chatterboxServerModel);
        if (settings.chatterboxServerModel !== normalized) {
            settings.chatterboxServerModel = normalized;
            saveSettings();
        }
        return normalized;
    }

    function isChatterboxServerTurbo() {
        return ttsProvider() === 'chatterbox_server' && chatterboxServerModel() === 'chatterbox-turbo';
    }

    function selectedTtsNeedsToneSidecar() {
        // Backward-compatible helper name. It now means "this TTS mode can benefit
        // from sidecar metadata" rather than "Turbo only". Actual decisions use
        // shouldRunAttributionSidecar() so Original/Multilingual still get speaker
        // detection while Turbo alone gets inline tags.
        return ttsProvider() === 'chatterbox_server' || generationEngine() === 'chatterbox_turbo';
    }

    function shouldRunAttributionSidecar(names, wantsTags) {
        // The sidecar pass IS the extension's core behavior: one attribution pass
        // per message, always, whenever a sidecar profile is configured. Earlier
        // builds skipped it for single-character casts as an optimization, which
        // silently replaced real attribution with local guessing. The local path
        // is now strictly a fallback for "no profile configured" or a failed call.
        return !!String(getSettings().tagProfile || '').trim();
    }

    function finiteNumberOrNull(value) {
        if (value === undefined || value === null || String(value).trim() === '') return null;
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
    }

    // ---------------------------------------------------------------
    // Dynamic delivery (Chatterbox Original only)
    // Scales the generation sliders per line based on the sidecar's tone
    // description. Offsets are applied to the user's base slider values and
    // clamped to the server's accepted ranges. Neutral tones return null so
    // the base sliders (and their cache identity) are reused unchanged.
    // ---------------------------------------------------------------

    const DELIVERY_BUCKETS = [
        {
            name: 'intense',
            words: ['angry', 'furious', 'rage', 'shout', 'yell', 'scream', 'threat', 'menacing', 'cruel', 'commanding', 'harsh', 'aggressive', 'snarl', 'growl', 'venom', 'dangerous', 'sharp', 'cold fury', 'seething', 'demanding'],
            offsets: { exaggeration: 0.35, cfgWeight: -0.15, temperature: 0.1 },
        },
        {
            name: 'soft',
            words: ['whisper', 'soft', 'gentle', 'tender', 'quiet', 'hushed', 'murmur', 'hesitant', 'timid', 'shaky', 'trembling', 'sad', 'mournful', 'somber', 'broken', 'tearful', 'weary', 'tired', 'resigned', 'fragile', 'low'],
            offsets: { exaggeration: -0.15, cfgWeight: 0.1, temperature: -0.1 },
        },
        {
            name: 'playful',
            words: ['playful', 'teasing', 'smug', 'amused', 'mischievous', 'excited', 'giddy', 'joyful', 'cheerful', 'laughing', 'grin', 'sing-song', 'flirt', 'taunting', 'mocking', 'lilting'],
            offsets: { exaggeration: 0.2, cfgWeight: 0, temperature: 0.1 },
        },
    ];

    function clampNumber(n, min, max) {
        return Math.min(max, Math.max(min, n));
    }

    function dynamicDeliveryActive() {
        return getSettings().dynamicDelivery === true
            && ttsProvider() === 'chatterbox_server'
            && chatterboxServerModel() === 'chatterbox';
    }

    function toneToDeliveryParams(tone) {
        const t = String(tone || '').toLowerCase();
        if (!t) return null;

        let best = null;
        let bestCount = 0;
        DELIVERY_BUCKETS.forEach(function (bucket) {
            let count = 0;
            bucket.words.forEach(function (w) {
                if (t.indexOf(w) !== -1) count++;
            });
            if (count > bestCount) {
                bestCount = count;
                best = bucket;
            }
        });
        if (!best) return null;

        const settings = getSettings();
        const baseTemp = finiteNumberOrNull(settings.chatterboxServerTemperature);
        const baseEx = finiteNumberOrNull(settings.chatterboxServerExaggeration);
        const baseCfg = finiteNumberOrNull(settings.chatterboxServerCfgWeight);

        return {
            bucket: best.name,
            temperature: clampNumber((baseTemp === null ? DEFAULTS.chatterboxServerTemperature : baseTemp) + best.offsets.temperature, 0, 1.5),
            exaggeration: clampNumber((baseEx === null ? DEFAULTS.chatterboxServerExaggeration : baseEx) + best.offsets.exaggeration, 0.25, 2),
            cfgWeight: clampNumber((baseCfg === null ? DEFAULTS.chatterboxServerCfgWeight : baseCfg) + best.offsets.cfgWeight, 0.2, 1),
        };
    }

    function deliverySignature(delivery) {
        if (!delivery) return '';
        return 'dd=' + delivery.bucket + ',' + delivery.temperature.toFixed(2) + ',' + delivery.exaggeration.toFixed(2) + ',' + delivery.cfgWeight.toFixed(2);
    }

    // Historical alias used by the Voicebox-only code paths. Keep this pointed
    // at Voicebox so history cleanup/status SSE never accidentally call a
    // Chatterbox server endpoint with the same path.
    function baseUrl() {
        return voiceboxBaseUrl();
    }

    function generationEngine() {
        return String(getSettings().ttsEngine || DEFAULTS.ttsEngine).trim() || DEFAULTS.ttsEngine;
    }

    function generationSignature() {
        const settings = getSettings();
        const provider = ttsProvider();
        const engine = generationEngine();
        let sig = 'provider=' + provider + '|lang=' + String(settings.language || DEFAULTS.language);
        if (provider === 'voicebox') {
            sig += '|engine=' + engine;
            if (engine === 'qwen' || engine === 'qwen_custom_voice') {
                sig += '|model=' + String(settings.qwenModelSize || DEFAULTS.qwenModelSize);
            }
        } else if (provider === 'chatterbox_server') {
            sig += '|engine=chatterbox_server';
            sig += '|model=' + chatterboxServerModel();
            sig += '|format=' + String(settings.chatterboxServerOutputFormat || DEFAULTS.chatterboxServerOutputFormat);
            sig += '|split=' + (settings.chatterboxServerSplitText === true ? 'on' : 'off');
            sig += '|chunk=' + String(settings.chatterboxServerChunkSize || DEFAULTS.chatterboxServerChunkSize);
            sig += '|speed=' + String(settings.chatterboxServerSpeed || DEFAULTS.chatterboxServerSpeed);
            ['Temperature', 'Exaggeration', 'CfgWeight', 'Seed'].forEach(function (suffix) {
                const key = 'chatterboxServer' + suffix;
                const value = settings[key];
                if (value !== undefined && value !== null && String(value).trim() !== '') sig += '|' + key + '=' + String(value).trim();
            });
        }
        if (provider === 'chatterbox_server' || engine === 'chatterbox_turbo') {
            sig += '|tags=' + (settings.chatterboxTurboTags === true ? 'on' : 'off');
        }
        return sig;
    }

    function attributionSignature(names, wantsTags) {
        const list = Array.isArray(names) ? names : castNames();
        const settings = getSettings();
        return [
            'attr-v8-repair-fuzzy-speakers',
            'profile=' + String(settings.tagProfile || ''),
            'tags=' + (wantsTags ? 'on' : 'off'),
            'delivery=' + (dynamicDeliveryActive() ? 'on' : 'off'),
            'tagSet=turbo-supported-v2',
            'cast=' + list.map(function (n) { return normalizeNameForCompare(n); }).sort().join(',')
        ].join('|');
    }

    function attributionSpeakersUsable(speakers, expectedLength) {
        if (!Array.isArray(speakers) || speakers.length !== expectedLength) return false;
        return speakers.some(function (speaker) {
            const n = normalizeNameForCompare(speaker);
            return n && n !== 'unknown';
        });
    }

    function getChatCacheKey() {
        const meta = cx().chatMetadata;
        if (meta) {
            if (!meta[MODULE]) meta[MODULE] = {};
            if (!meta[MODULE].cacheId) {
                meta[MODULE].cacheId = 'vl_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2);
                saveCast();
            }
            return meta[MODULE].cacheId;
        }
        return 'no_meta_' + textHash(String(cx().name2 || '') + '|' + String(cx().chatId || '') + '|' + location.pathname);
    }

    function audioTextHash(text) {
        return textHash(normalizeForMatch(String(text || '')));
    }

    function messageAudioKey(kind, mesId, message, seg) {
        const msgHash = message ? textHash(String(message.mes || '')) : 'no_message';
        return textHash([
            getChatCacheKey(),
            String(kind || 'message'),
            String(mesId),
            msgHash,
            generationSignature(),
            String(seg.deliverySig || ''),
            String(seg.profileId || ''),
            String(seg.text || '')
        ].join('|'));
    }

    function openAudioDb() {
        if (typeof indexedDB === 'undefined') return Promise.reject(new Error('IndexedDB is not available.'));
        if (audioDbPromise) return audioDbPromise;
        audioDbPromise = new Promise(function (resolve, reject) {
            const req = indexedDB.open('VoiceLoomAudioCache', 3);
            req.onupgradeneeded = function () {
                const db = req.result;
                let store = null;
                if (!db.objectStoreNames.contains('audio')) {
                    store = db.createObjectStore('audio', { keyPath: 'id' });
                } else {
                    store = req.transaction.objectStore('audio');
                }
                if (!store.indexNames.contains('chatKey')) {
                    store.createIndex('chatKey', 'chatKey', { unique: false });
                }
            };
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(req.error || new Error('Could not open Voice Loom audio cache.')); };
        });
        return audioDbPromise;
    }

    function txStore(db, mode) {
        return db.transaction('audio', mode).objectStore('audio');
    }

    async function readAudioRecord(id) {
        const db = await openAudioDb();
        return await new Promise(function (resolve, reject) {
            const req = txStore(db, 'readonly').get(id);
            req.onsuccess = function () { resolve(req.result || null); };
            req.onerror = function () { reject(req.error); };
        });
    }

    async function writeAudioRecord(record) {
        const db = await openAudioDb();
        return await new Promise(function (resolve, reject) {
            const req = txStore(db, 'readwrite').put(record);
            req.onsuccess = function () { resolve(); };
            req.onerror = function () { reject(req.error); };
        });
    }

    async function deleteAudioRecord(id) {
        const db = await openAudioDb();
        return await new Promise(function (resolve, reject) {
            const req = txStore(db, 'readwrite').delete(id);
            req.onsuccess = function () { resolve(); };
            req.onerror = function () { reject(req.error); };
        });
    }

    async function listAudioRecordsForChat(chatKey) {
        const db = await openAudioDb();
        return await new Promise(function (resolve, reject) {
            const req = txStore(db, 'readonly').index('chatKey').getAll(chatKey);
            req.onsuccess = function () { resolve(Array.isArray(req.result) ? req.result : []); };
            req.onerror = function () { reject(req.error); };
        });
    }

    async function listAllAudioRecords() {
        const db = await openAudioDb();
        return await new Promise(function (resolve, reject) {
            const req = txStore(db, 'readonly').getAll();
            req.onsuccess = function () { resolve(Array.isArray(req.result) ? req.result : []); };
            req.onerror = function () { reject(req.error); };
        });
    }

    function recordBelongsToCurrentChat(record, chatKey) {
        const r = record || {};
        if (String(r.chatKey || '') === String(chatKey || '')) return true;

        // Legacy/orphan records can survive when the chat metadata cacheId was
        // recreated, or from pre-split cache builds. If the message index and
        // message hash still match the current chat, treat it as this chat.
        const chat = cx().chat || [];
        const msg = chat[Number(r.mesId)];
        if (msg && r.msgHash && String(r.msgHash) === textHash(String(msg.mes || ''))) return true;

        // Records with no chatKey are from a broken/old cache shape; include
        // them in the scoped clear so the user has a way to get rid of them.
        if (!r.chatKey) return true;
        return false;
    }

    function normalizedCacheKind(record) {
        const r = record || {};
        if (r.kind === 'quote' || r.quoteHash) return 'quote';
        return 'message';
    }

    function makeBlobUrl(id, blob) {
        const old = audioBlobUrls.get(id);
        if (old) URL.revokeObjectURL(old);
        const url = URL.createObjectURL(blob);
        audioBlobUrls.set(id, url);
        return url;
    }

    async function getCachedAudioUrl(id) {
        const existing = audioBlobUrls.get(id);
        if (existing) return existing;
        const record = await readAudioRecord(id);
        if (!record || !record.blob) return null;
        record.lastUsed = Date.now();
        writeAudioRecord(record).catch(function () { /* best effort */ });
        return makeBlobUrl(id, record.blob);
    }

    async function cacheAudioBlob(id, blob, mesId, message, kind, seg) {
        const cacheKind = kind === 'quote' ? 'quote' : 'message';
        const sourceText = String((seg && (seg.sourceText || seg.originalText || seg.text)) || '');
        const generatedText = String((seg && seg.text) || sourceText);
        const record = {
            id: id,
            kind: cacheKind,
            chatKey: getChatCacheKey(),
            mesId: Number(mesId),
            isUser: Boolean(message && message.is_user),
            blob: blob,
            mimeType: blob.type || 'audio/wav',
            msgHash: textHash(String((message && message.mes) || '')),
            generationSig: generationSignature(),
            profileId: String((seg && seg.profileId) || ''),
            textHash: textHash(generatedText),
            quoteHash: cacheKind === 'quote' ? audioTextHash(sourceText) : '',
            chatterboxTag: String((seg && seg.chatterboxTag) || ''),
            createdAt: Date.now(),
            lastUsed: Date.now(),
        };
        await writeAudioRecord(record);
        return makeBlobUrl(id, blob);
    }

    async function deleteGenerationHistory(generationId) {
        if (!getSettings().cleanupVoiceboxHistory || !generationId) return;
        try {
            const res = await fetch(baseUrl() + '/history/' + encodeURIComponent(generationId), { method: 'DELETE' });
            if (!res.ok && !cleanupWarned) {
                cleanupWarned = true;
                console.warn('[Voice Loom] Voicebox history cleanup failed with status', res.status);
            }
        } catch (err) {
            if (!cleanupWarned) {
                cleanupWarned = true;
                console.warn('[Voice Loom] Voicebox history cleanup failed:', err);
            }
        }
    }

    async function deleteAudioForMessage(chatKey, mesId) {
        const records = await listAudioRecordsForChat(chatKey);
        await Promise.all(records.filter(function (r) {
            return Number(r.mesId) === Number(mesId);
        }).map(function (r) {
            const url = audioBlobUrls.get(r.id);
            if (url) URL.revokeObjectURL(url);
            audioBlobUrls.delete(r.id);
            return deleteAudioRecord(r.id);
        }));
    }

    function removeAudioRecords(records) {
        return Promise.all(records.map(function (r) {
            const url = audioBlobUrls.get(r.id);
            if (url) URL.revokeObjectURL(url);
            audioBlobUrls.delete(r.id);
            return deleteAudioRecord(r.id);
        }));
    }

    async function clearAudioCacheScope(scope, allChats) {
        const chatKey = getChatCacheKey();
        const records = await listAllAudioRecords();
        const scoped = allChats ? records : records.filter(function (r) { return recordBelongsToCurrentChat(r, chatKey); });
        let remove = [];
        if (scope === 'user') {
            remove = scoped.filter(function (r) { return normalizedCacheKind(r) === 'message' && r.isUser === true; });
        } else if (scope === 'assistant') {
            remove = scoped.filter(function (r) { return normalizedCacheKind(r) === 'message' && r.isUser !== true; });
        } else if (scope === 'quote') {
            remove = scoped.filter(function (r) { return normalizedCacheKind(r) === 'quote'; });
        } else if (scope === 'all') {
            remove = scoped;
        } else {
            remove = [];
        }
        await removeAudioRecords(remove);
        return remove.length;
    }

    function isRecordStaleForCurrentMessage(r, chat) {
        const id = Number(r.mesId);
        const message = chat[id];
        if (!message) return true;
        if (r.msgHash && r.msgHash !== textHash(String(message.mes || ''))) return true;
        return false;
    }

    async function findCachedQuoteAudioUrl(mesId, message, quoteText) {
        if (!message) return null;
        const records = await listAudioRecordsForChat(getChatCacheKey());
        const msgHash = textHash(String(message.mes || ''));
        const quoteHash = audioTextHash(quoteText);
        const generationSig = generationSignature();
        const matches = records.filter(function (r) {
            return r && r.kind === 'quote' &&
                Number(r.mesId) === Number(mesId) &&
                r.msgHash === msgHash &&
                r.quoteHash === quoteHash &&
                r.generationSig === generationSig;
        }).sort(function (a, b) {
            return Number(b.lastUsed || b.createdAt || 0) - Number(a.lastUsed || a.createdAt || 0);
        });
        if (!matches.length) return null;
        return await getCachedAudioUrl(matches[0].id);
    }

    async function pruneAudioDb() {
        const chat = cx().chat || [];
        const chatKey = getChatCacheKey();
        const keepUser = new Set();
        const keepAi = new Set();
        for (let i = chat.length - 1, u = 0, a = 0; i >= 0; i--) {
            const m = chat[i];
            if (!m) continue;
            if (m.is_user) {
                u++;
                if (u <= 5) keepUser.add(i);
            } else {
                a++;
                if (a <= 5) keepAi.add(i);
            }
        }
        const records = await listAudioRecordsForChat(chatKey);
        const remove = [];

        const quoteRecords = [];
        records.forEach(function (r) {
            if (isRecordStaleForCurrentMessage(r, chat)) {
                remove.push(r);
                return;
            }
            if (r.kind === 'quote') {
                quoteRecords.push(r);
                return;
            }
            const id = Number(r.mesId);
            if (r.isUser ? !keepUser.has(id) : !keepAi.has(id)) remove.push(r);
        });

        const limit = Math.max(1, Math.min(15, Number(getSettings().tapLineCacheLimit || DEFAULTS.tapLineCacheLimit)));
        quoteRecords.sort(function (a, b) {
            return Number(b.lastUsed || b.createdAt || 0) - Number(a.lastUsed || a.createdAt || 0);
        });
        quoteRecords.slice(limit).forEach(function (r) { remove.push(r); });

        await removeAudioRecords(remove);
    }

    function resolveVoice(speakerName) {
        const canonical = canonicalSpeakerName(speakerName);
        const target = normalizeNameForCompare(canonical || speakerName);
        if (!target) return null;
        const cast = getCast();
        for (let i = 0; i < cast.length; i++) {
            const entry = cast[i];
            if (!entry || !entry.profileId) continue;
            const names = [entry.name].concat(String(entry.aliases || '').split(','));
            for (let j = 0; j < names.length; j++) {
                if (normalizeNameForCompare(names[j]) === target) return entry.profileId;
            }
        }
        return null;
    }

    function castNames() {
        return getCast()
            .map(function (e) { return String(e.name || '').trim(); })
            .filter(function (n) { return n && n.toLowerCase() !== NARRATOR; });
    }

    function normalizeChatterboxTag(tag) {
        const t = String(tag || '').trim().toLowerCase();
        if (!t || t === 'none' || t === 'null' || t === 'neutral') return '';
        if (t === '[laugh]' || t === 'laugh' || t === 'laughter') return '[laugh]';
        if (t === '[chuckle]' || t === 'chuckle' || t === 'chuckled' || t === 'giggle') return '[chuckle]';
        if (t === '[gasp]' || t === 'gasp') return '[gasp]';
        if (t === '[cough]' || t === 'cough') return '[cough]';
        if (t === '[sigh]' || t === 'sigh') return '[sigh]';
        if (t === '[groan]' || t === 'groan') return '[groan]';
        if (t === '[sniff]' || t === 'sniff') return '[sniff]';
        if (t === '[shush]' || t === 'shush' || t === 'shh') return '[shush]';
        if (t === '[clear throat]' || t === 'clear throat' || t === 'clears throat') return '[clear throat]';
        return '';
    }

    function providerCanUseInlineTags() {
        if (ttsProvider() === 'chatterbox_server') return chatterboxServerModel() === 'chatterbox-turbo';
        return ttsProvider() === 'voicebox' && generationEngine() === 'chatterbox_turbo';
    }

    function shouldUseChatterboxTags() {
        return providerCanUseInlineTags() && getSettings().chatterboxTurboTags === true;
    }

    function stripLeadingChatterboxTags(text) {
        return String(text || '').replace(/^\s*(?:\[(?:chuckle|laugh|sigh|gasp|cough|groan|sniff|shush|clear throat|whisper|breath)\]\s*)+/i, '').trim();
    }

    function ttsTextForSegment(seg) {
        const sourceText = stripLeadingChatterboxTags(String((seg && seg.text) || ''));
        const tag = shouldUseChatterboxTags() ? normalizeChatterboxTag(seg && seg.chatterboxTag) : '';
        if (!tag) return sourceText;
        return tag + ' ' + sourceText;
    }

    // ---------------------------------------------------------------
    // TTS provider API
    // ---------------------------------------------------------------

    async function fetchJsonOrNull(url) {
        try {
            const res = await fetch(url, { method: 'GET' });
            if (!res.ok) return null;
            return await res.json();
        } catch (_) {
            return null;
        }
    }

    function normalizeChatterboxVoiceList(predefinedData, referenceData, initialData) {
        const list = [];
        const seen = new Set();

        function add(id, name) {
            const cleanId = String(id || '').trim();
            if (!cleanId || seen.has(cleanId)) return;
            seen.add(cleanId);
            list.push({ id: cleanId, name: String(name || cleanId) });
        }

        function addPredefined(item) {
            if (!item) return;
            if (typeof item === 'string') {
                add('predefined:' + item, '[Predefined] ' + item);
                return;
            }
            const filename = item.filename || item.id || item.name || item.voice || item.value;
            const label = item.display_name || item.displayName || item.name || filename;
            if (filename) add('predefined:' + filename, '[Predefined] ' + label);
        }

        function addReference(item) {
            if (!item) return;
            if (typeof item === 'string') {
                add('clone:' + item, '[Clone] ' + item);
                return;
            }
            const filename = item.filename || item.id || item.name || item.voice || item.value;
            const label = item.display_name || item.displayName || item.name || filename;
            if (filename) add('clone:' + filename, '[Clone] ' + label);
        }

        const predefined = Array.isArray(predefinedData) ? predefinedData :
            (predefinedData && Array.isArray(predefinedData.voices) ? predefinedData.voices : []);
        predefined.forEach(addPredefined);

        const refs = Array.isArray(referenceData) ? referenceData :
            (referenceData && Array.isArray(referenceData.reference_files) ? referenceData.reference_files : []);
        refs.forEach(addReference);

        if (initialData && typeof initialData === 'object') {
            const preKeys = ['predefined_voices', 'predefinedVoices', 'predefinedVoicesList', 'voices', 'available_voices'];
            const refKeys = ['reference_files', 'referenceFiles', 'referenceAudioFiles', 'references', 'available_reference_files'];
            function scan(obj, depth) {
                if (!obj || typeof obj !== 'object' || depth > 3) return;
                preKeys.forEach(function (k) { if (Array.isArray(obj[k])) obj[k].forEach(addPredefined); });
                refKeys.forEach(function (k) { if (Array.isArray(obj[k])) obj[k].forEach(addReference); });
                Object.keys(obj).forEach(function (k) {
                    if (obj[k] && typeof obj[k] === 'object' && !Array.isArray(obj[k])) scan(obj[k], depth + 1);
                });
            }
            scan(initialData, 0);
        }

        return list;
    }

    async function fetchVoiceboxProfiles() {
        const res = await fetch(voiceboxBaseUrl() + '/profiles', { method: 'GET' });
        if (!res.ok) throw new Error('Voicebox responded with status ' + res.status);
        const data = await res.json();
        return (Array.isArray(data) ? data : []).map(function (p) {
            return { id: p.id, name: p.name || p.id };
        });
    }

    async function fetchChatterboxServerProfiles() {
        const base = chatterboxServerBaseUrl();
        const initialData = await fetchJsonOrNull(base + '/api/ui/initial-data');
        const predefinedData = await fetchJsonOrNull(base + '/get_predefined_voices');
        const referenceData = await fetchJsonOrNull(base + '/get_reference_files');
        const openAiVoices = await fetchJsonOrNull(base + '/v1/audio/voices');
        const list = normalizeChatterboxVoiceList(predefinedData || openAiVoices, referenceData, initialData);
        if (!list.length) {
            throw new Error('Chatterbox TTS Server connected, but no predefined or reference voices were returned. Add files to voices/ or reference_audio/, then test again.');
        }
        return list;
    }

    async function fetchProfiles() {
        return ttsProvider() === 'chatterbox_server' ? await fetchChatterboxServerProfiles() : await fetchVoiceboxProfiles();
    }

    async function requestVoiceboxGeneration(text, profileId) {
        const settings = getSettings();
        const engine = generationEngine();
        const payload = {
            text: text,
            profile_id: profileId,
            language: settings.language || DEFAULTS.language,
            engine: engine,
        };

        // Voicebox only uses model_size for Qwen/Qwen CustomVoice. Do not send
        // a Qwen-flavored size for Chatterbox Turbo, or Voicebox may route the
        // request through the wrong model family.
        if (engine === 'qwen' || engine === 'qwen_custom_voice') {
            payload.model_size = settings.qwenModelSize || DEFAULTS.qwenModelSize;
        }

        const res = await fetch(voiceboxBaseUrl() + '/generate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        if (!res.ok) {
            let detail = '';
            try { detail = (await res.json()).detail || ''; } catch (e) { /* ignore */ }
            throw new Error('Generation request failed (' + res.status + ') ' + detail);
        }
        return await res.json();
    }

    function chatterboxModelAliases(model) {
        const m = normalizeChatterboxServerModel(model);
        if (m === 'chatterbox-turbo') return ['chatterbox-turbo', 'turbo', 'chatterboxturbo'];
        if (m === 'chatterbox-multilingual') return ['chatterbox-multilingual', 'multilingual', 'chatterboxmultilingual'];
        return ['chatterbox', 'original', 'chatterbox-original'];
    }

    function modelInfoMatchesSelection(info, model) {
        if (!info || typeof info !== 'object') return false;
        const haystack = normalizeNameForCompare(JSON.stringify(info));
        return chatterboxModelAliases(model).some(function (alias) {
            return haystack.indexOf(normalizeNameForCompare(alias)) !== -1;
        });
    }

    async function ensureChatterboxServerModelActive(force) {
        // Retained only for backward compatibility with older internal calls.
        // Voice Loom no longer saves settings or restarts/reloads the Chatterbox
        // server during playback. Set the actual model in the Chatterbox server.
        return;
    }

    function parseChatterboxServerVoiceId(profileId) {
        const raw = String(profileId || '').trim();
        if (raw.indexOf('clone:') === 0) return { mode: 'clone', filename: raw.slice('clone:'.length) };
        if (raw.indexOf('predefined:') === 0) return { mode: 'predefined', filename: raw.slice('predefined:'.length) };
        // Manual/backward-compatible fallback: assume a clone reference filename.
        return { mode: 'clone', filename: raw };
    }

    async function requestChatterboxServerAudioBlob(text, profileId, delivery) {
        // Do not restart/reload the Chatterbox server during playback. The model
        // selector below is a Voice Loom routing/capability hint; set the actual
        // loaded model in the Chatterbox server UI/config.
        const settings = getSettings();
        const voice = parseChatterboxServerVoiceId(profileId);
        const payload = {
            text: text,
            voice_mode: voice.mode,
            output_format: settings.chatterboxServerOutputFormat || DEFAULTS.chatterboxServerOutputFormat,
            stream: false,
            split_text: settings.chatterboxServerSplitText === true,
            chunk_size: Number(settings.chatterboxServerChunkSize || DEFAULTS.chatterboxServerChunkSize),
            speed_factor: Number(settings.chatterboxServerSpeed || DEFAULTS.chatterboxServerSpeed),
            language: settings.language || DEFAULTS.language,
        };
        const temperature = delivery ? delivery.temperature : finiteNumberOrNull(settings.chatterboxServerTemperature);
        const exaggeration = delivery ? delivery.exaggeration : finiteNumberOrNull(settings.chatterboxServerExaggeration);
        const cfgWeight = delivery ? delivery.cfgWeight : finiteNumberOrNull(settings.chatterboxServerCfgWeight);
        const seed = finiteNumberOrNull(settings.chatterboxServerSeed);
        if (temperature !== null) payload.temperature = temperature;
        if (exaggeration !== null) payload.exaggeration = exaggeration;
        if (cfgWeight !== null) payload.cfg_weight = cfgWeight;
        if (seed !== null) payload.seed = Math.trunc(seed);

        if (voice.mode === 'predefined') payload.predefined_voice_id = voice.filename;
        else payload.reference_audio_filename = voice.filename;

        let res = await fetch(chatterboxServerBaseUrl() + '/tts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });

        // If a fork only exposes the OpenAI-compatible endpoint, fall back once.
        if (res.status === 404 || res.status === 405) {
            res = await fetch(chatterboxServerBaseUrl() + '/v1/audio/speech', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: chatterboxServerModel(),
                    input: text,
                    voice: voice.filename,
                    response_format: settings.chatterboxServerOutputFormat || DEFAULTS.chatterboxServerOutputFormat,
                    speed: Number(settings.chatterboxServerSpeed || DEFAULTS.chatterboxServerSpeed),
                    seed: 0,
                }),
            });
        }

        if (!res.ok) {
            let detail = '';
            try {
                const ctype = String(res.headers.get('content-type') || '');
                if (ctype.indexOf('application/json') !== -1) detail = JSON.stringify(await res.json());
                else detail = await res.text();
            } catch (e) { /* ignore */ }
            throw new Error('Chatterbox TTS Server generation failed (' + res.status + ') ' + detail);
        }
        const blob = await res.blob();
        if (blob.type) return blob;
        return new Blob([blob], { type: 'audio/' + (settings.chatterboxServerOutputFormat || DEFAULTS.chatterboxServerOutputFormat) });
    }

    async function requestAudioBlob(text, profileId, delivery) {
        if (ttsProvider() === 'chatterbox_server') {
            return { blob: await requestChatterboxServerAudioBlob(text, profileId, delivery), generationId: '' };
        }

        const generation = await requestVoiceboxGeneration(text, profileId);
        await waitForCompletion(generation.id);
        const audioRes = await fetch(voiceboxBaseUrl() + '/audio/' + encodeURIComponent(generation.id));
        if (!audioRes.ok) throw new Error('Audio fetch failed with status ' + audioRes.status);
        return { blob: await audioRes.blob(), generationId: generation.id };
    }

    function waitForCompletion(generationId, timeoutMs) {
        return new Promise(function (resolve, reject) {
            let settled = false;
            const es = new EventSource(baseUrl() + '/generate/' + generationId + '/status');
            activeStreams.add(es);

            const timer = setTimeout(function () {
                finish(new Error('Timed out waiting for Voicebox.'));
            }, timeoutMs || 300000);

            function finish(err) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { es.close(); } catch (e) { /* ignore */ }
                activeStreams.delete(es);
                if (err) reject(err); else resolve();
            }

            es.onmessage = function (event) {
                let payload = null;
                try { payload = JSON.parse(event.data); } catch (e) { return; }
                if (!payload) return;
                if (payload.status === 'completed') finish(null);
                else if (payload.status === 'failed') finish(new Error(payload.error || 'Voicebox generation failed.'));
                else if (payload.status === 'not_found') finish(new Error('Voicebox lost track of the generation.'));
            };

            es.onerror = function () {
                if (es.readyState === EventSource.CLOSED) {
                    finish(new Error('Lost connection to Voicebox status stream.'));
                }
            };
        });
    }

    function getMsgCache(message) {
        if (!message.extra) message.extra = {};
        if (!message.extra[MODULE]) message.extra[MODULE] = {};
        return message.extra[MODULE];
    }

    // Request + wait, returns a playable URL. Generated audio is cached in
    // IndexedDB, then the Voicebox history row can be deleted so ST playback
    // does not fill Voicebox's own history/storage.
    async function prepareSegment(seg, mesId, kind) {
        const cacheKind = kind === 'quote' ? 'quote' : 'message';
        const message = (mesId !== undefined && mesId !== null) ? cx().chat[mesId] : null;
        const delivery = (dynamicDeliveryActive() && seg && seg.tone) ? toneToDeliveryParams(seg.tone) : null;
        const requestSeg = Object.assign({}, seg, {
            sourceText: String((seg && seg.text) || ''),
            text: ttsTextForSegment(seg),
            chatterboxTag: normalizeChatterboxTag(seg && seg.chatterboxTag),
            delivery: delivery,
            deliverySig: deliverySignature(delivery),
        });
        const key = message ? messageAudioKey(cacheKind, mesId, message, requestSeg) : textHash(cacheKind + '|' + generationSignature() + '|' + requestSeg.deliverySig + '|' + String(requestSeg.profileId) + '|' + String(requestSeg.text));

        if (message) {
            try {
                const cachedUrl = await getCachedAudioUrl(key);
                if (cachedUrl) return cachedUrl;
            } catch (err) {
                console.warn('[Voice Loom] audio cache read failed; regenerating:', err);
            }
        }

        let audioResult = null;
        try {
            audioResult = await requestAudioBlob(requestSeg.text, requestSeg.profileId, requestSeg.delivery);
        } catch (err) {
            throw err;
        }

        if (!message) {
            const tempUrl = makeBlobUrl(key, audioResult.blob);
            if (audioResult.generationId) await deleteGenerationHistory(audioResult.generationId);
            return tempUrl;
        }

        try {
            const cachedUrl = await cacheAudioBlob(key, audioResult.blob, mesId, message, cacheKind, requestSeg);
            if (audioResult.generationId) await deleteGenerationHistory(audioResult.generationId);
            pruneAudioDb().catch(function (err) { console.warn('[Voice Loom] audio cache prune failed:', err); });
            return cachedUrl;
        } catch (err) {
            console.warn('[Voice Loom] could not cache generated audio; using a temporary audio URL for this playback:', err);
            const tempUrl = makeBlobUrl(key, audioResult.blob);
            if (audioResult.generationId) await deleteGenerationHistory(audioResult.generationId);
            return tempUrl;
        }
    }

    // Keep sidecar attribution on the last 5 user and last 5 AI messages.
    // Audio storage is pruned separately: full-message audio follows the same
    // 5/5 message window, while tap-to-read lines use their own recent-line pool.
    function pruneCaches() {
        const chat = cx().chat || [];
        let userKept = 0;
        let aiKept = 0;
        let changed = false;
        for (let i = chat.length - 1; i >= 0; i--) {
            const m = chat[i];
            if (!m) continue;
            if (m.is_user) userKept++; else aiKept++;
            const overLimit = m.is_user ? userKept > 5 : aiKept > 5;
            if (overLimit && m.extra && m.extra[MODULE]) {
                delete m.extra[MODULE];
                changed = true;
            }
        }
        if (changed) saveChat();
        pruneAudioDb().catch(function (err) { console.warn('[Voice Loom] audio cache prune failed:', err); });
    }

    // ---------------------------------------------------------------
    // Segmentation (deterministic — quotes are dialogue, the rest is narration)
    // ---------------------------------------------------------------

    function stripMarkup(text) {
        let t = String(text || '');
        t = t.replace(/<think>[\s\S]*?<\/think>/gi, ' ');
        t = t.replace(/```[\s\S]*?```/g, ' ');
        t = t.replace(/<[^>]+>/g, ' ');
        t = t.replace(/[*_~`#]+/g, '');
        t = t.replace(/\s+/g, ' ').trim();
        return t;
    }

    function segmentMessage(rawText) {
        const raw = String(rawText || '');
        const segments = [];
        const quoteRegex = /"([^"]*)"|\u201C([^\u201D]*)\u201D/g;
        let lastEnd = 0;
        let quoteIndex = 0;
        let match;

        function pushNarration(chunk) {
            const clean = stripMarkup(chunk);
            if (clean) segments.push({ type: 'narration', text: clean });
        }

        while ((match = quoteRegex.exec(raw)) !== null) {
            if (match.index > lastEnd) pushNarration(raw.slice(lastEnd, match.index));
            const inner = stripMarkup(match[1] !== undefined ? match[1] : match[2]);
            const quoteStart = match.index;
            const quoteEnd = match.index + match[0].length;
            if (inner) segments.push({ type: 'dialogue', text: inner, quoteIndex: quoteIndex++, rawStart: quoteStart, rawEnd: quoteEnd });
            lastEnd = quoteEnd;
        }
        if (lastEnd < raw.length) pushNarration(raw.slice(lastEnd));

        return segments;
    }

    // ---------------------------------------------------------------
    // Attribution sidecar (on demand, cached in the message itself)
    // ---------------------------------------------------------------

    function textHash(str) {
        let h = 5381;
        for (let i = 0; i < str.length; i++) {
            h = ((h << 5) + h + str.charCodeAt(i)) | 0;
        }
        return String(h);
    }

    function stripJsonFences(text) {
        return String(text || '')
            .replace(/```(?:json)?\s*/gi, '')
            .replace(/\s*```/g, '')
            .trim();
    }

    function findJsonArrayCandidates(text) {
        const raw = String(text || '');
        const candidates = [];
        let start = -1;
        let depth = 0;
        let inString = false;
        let quote = '';
        let escaped = false;

        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];

            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (ch === '\\') {
                    escaped = true;
                } else if (ch === quote) {
                    inString = false;
                    quote = '';
                }
                continue;
            }

            if (ch === '"' || ch === "'") {
                inString = true;
                quote = ch;
                escaped = false;
                continue;
            }

            if (ch === '[') {
                if (depth === 0) start = i;
                depth++;
            } else if (ch === ']') {
                if (depth > 0) depth--;
                if (depth === 0 && start !== -1) {
                    candidates.push(raw.slice(start, i + 1));
                    start = -1;
                }
            }
        }
        return candidates;
    }

    function findJsonObjectCandidates(text) {
        const raw = String(text || '');
        const candidates = [];
        let start = -1;
        let depth = 0;
        let inString = false;
        let quote = '';
        let escaped = false;

        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];

            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (ch === '\\') {
                    escaped = true;
                } else if (ch === quote) {
                    inString = false;
                    quote = '';
                }
                continue;
            }

            if (ch === '"' || ch === "'") {
                inString = true;
                quote = ch;
                escaped = false;
                continue;
            }

            if (ch === '{') {
                if (depth === 0) start = i;
                depth++;
            } else if (ch === '}') {
                if (depth > 0) depth--;
                if (depth === 0 && start !== -1) {
                    candidates.push(raw.slice(start, i + 1));
                    start = -1;
                }
            }
        }
        return candidates;
    }

    function normalizeNameForCompare(name) {
        return String(name || '')
            .normalize('NFKD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/┼ì/g, 'o')
            .replace(/ō/g, 'o')
            .replace(/[^a-z0-9]+/gi, ' ')
            .trim()
            .toLowerCase();
    }

    function coerceAttributionArray(parsed) {
        if (Array.isArray(parsed)) return parsed;
        if (parsed && typeof parsed === 'object') {
            if (Array.isArray(parsed.lines)) return parsed.lines;
            if (Array.isArray(parsed.results)) return parsed.results;
            if (Array.isArray(parsed.attribution)) return parsed.attribution;
            if (Array.isArray(parsed.attributions)) return parsed.attributions;
        }
        return null;
    }

    function castNamesAndAliases() {
        const out = [];
        getCast().forEach(function (e) {
            if (!e) return;
            if (e.name) out.push(String(e.name));
            String(e.aliases || '').split(',').forEach(function (a) {
                if (a && a.trim()) out.push(a.trim());
            });
        });
        return out;
    }

    function canonicalSpeakerName(speakerName, allowedNames) {
        const original = String(speakerName || '').trim();
        const target = normalizeNameForCompare(original);
        if (!target || target === 'unknown') return target === 'unknown' ? 'unknown' : original;

        const entries = [];
        getCast().forEach(function (e) {
            if (!e || !e.name) return;
            const name = String(e.name || '').trim();
            if (!name || normalizeNameForCompare(name) === NARRATOR) return;
            const variants = [name].concat(String(e.aliases || '').split(',').map(function (a) { return a.trim(); }).filter(Boolean));
            entries.push({ name: name, variants: variants });
        });

        // Exact normalized hit against cast names or aliases. This handles Gojo/Gojō
        // mojibake/diacritic issues and explicit aliases.
        for (let i = 0; i < entries.length; i++) {
            for (let j = 0; j < entries[i].variants.length; j++) {
                if (normalizeNameForCompare(entries[i].variants[j]) === target) return entries[i].name;
            }
        }

        // If the sidecar gives a short prose name like "Satoru" or "Hoshino",
        // map it back to the single unambiguous cast entry that contains that token.
        const targetTokens = target.split(/\s+/).filter(function (t) { return t && t.length > 1; });
        if (!targetTokens.length) return original;

        let best = null;
        let bestScore = 0;
        let tie = false;
        entries.forEach(function (entry) {
            let score = 0;
            entry.variants.forEach(function (variant) {
                const norm = normalizeNameForCompare(variant);
                if (!norm) return;
                const variantTokens = norm.split(/\s+/).filter(Boolean);
                if (norm === target) score += 20;
                if (norm.indexOf(target) !== -1 || target.indexOf(norm) !== -1) score += 5;
                targetTokens.forEach(function (tok) {
                    if (variantTokens.indexOf(tok) !== -1) score += 4;
                });
            });
            if (score > bestScore) {
                best = entry.name;
                bestScore = score;
                tie = false;
            } else if (score > 0 && score === bestScore) {
                tie = true;
            }
        });
        if (best && !tie && bestScore >= 4) return best;

        // Last resort: allowedNames may include a cast name list passed in by the
        // parser before the settings panel has fully rebuilt. Return that spelling
        // when it is an exact normalized match.
        for (const name of (allowedNames || [])) {
            if (normalizeNameForCompare(name) === target) return String(name).trim();
        }
        return original;
    }

    function attributionArrayLooksValid(arr, expectedLength, allowedNames) {
        arr = coerceAttributionArray(arr);
        if (!Array.isArray(arr)) return false;
        // Tolerate replies truncated by up to two trailing lines; the missing
        // entries become "unknown" downstream and skip at playback.
        if (arr.length < Math.max(1, expectedLength - 2)) return false;
        const allowed = new Set(
            (allowedNames || [])
                .concat(castNamesAndAliases())
                .map(normalizeNameForCompare)
                .filter(Boolean)
        );
        allowed.add('unknown');

        let validItems = 0;
        let objectItems = 0;
        let stringItems = 0;
        for (let i = 0; i < expectedLength; i++) {
            const item = arr[i];
            if (item && typeof item === 'object' && !Array.isArray(item)) {
                const speaker = normalizeNameForCompare(item.speaker || item.name || item.character || 'unknown');
                // Replies matching the requested schema (speaker plus tone/tag keys)
                // are trusted even when the model answers with a prose name that is
                // not in the cast: unmapped speakers are skipped safely downstream.
                const hasSchemaKeys = ('tone' in item) || ('chatterbox_tag' in item) || ('chatterboxTag' in item) || ('delivery' in item);
                if (speaker && (allowed.has(speaker) || speaker === 'unknown' || hasSchemaKeys)) validItems++;
                objectItems++;
            } else if (typeof item === 'string') {
                const speaker = normalizeNameForCompare(item);
                if (allowed.has(speaker)) validItems++;
                stringItems++;
            }
        }

        // Prefer the new object shape. Legacy string arrays are accepted only if
        // the strings are real cast names/unknown, not sidecar prompt debris such
        // as [chuckle]/[whisper] tag lists found inside thinking traces.
        if (objectItems > 0) return validItems >= Math.max(1, expectedLength - 1);
        if (stringItems >= expectedLength) return validItems === expectedLength;
        return false;
    }

    // Repairs the specific ways small local models mangle the requested JSON:
    // a dropped "chatterbox_tag" key label, trailing commas, and replies that
    // stop before closing the array/object.
    function repairAttributionJson(text) {
        let t = String(text || '').trim();
        if (!t) return t;
        // {"speaker": X, "tone": Y, "" } -> restore the missing key label
        t = t.replace(/("tone"\s*:\s*"(?:[^"\\]|\\.)*")\s*,\s*("(?:[^"\\]|\\.)*")\s*}/g, '$1, "chatterbox_tag": $2}');
        // Fix Qwen/Mistral-style clipped tag strings such as
        // "chatterbox_tag":"[chuckle]} where the closing quote is missing
        // right before an object/array closer.
        t = t.replace(/("chatterbox_tag"\s*:\s*")(\[(?:laugh|chuckle|gasp|cough|sigh|groan|sniff|shush|clear throat)\])(?=\s*[}\],])/gi, '$1$2"');
        // strip a dangling comma at the very end of a truncated reply
        t = t.replace(/,\s*$/, '');
        // remove trailing commas before closers
        t = t.replace(/,\s*([\]}])/g, '$1');
        // close unbalanced brackets/braces from truncation (order: arrays, then objects)
        const openBrackets = (t.match(/\[/g) || []).length - (t.match(/\]/g) || []).length;
        const openBraces = (t.match(/\{/g) || []).length - (t.match(/\}/g) || []).length;
        for (let i = 0; i < openBrackets; i++) t += ']';
        for (let i = 0; i < openBraces; i++) t += '}';
        return t;
    }

    function extractAttributionArray(responseText, expectedLength, allowedNames) {
        const raw = String(responseText || '').trim();
        if (!raw) throw new Error('Sidecar returned an empty reply.');

        const variants = [raw, stripJsonFences(raw), repairAttributionJson(raw), repairAttributionJson(stripJsonFences(raw))];
        for (const text of variants) {
            try {
                const parsed = JSON.parse(text);
                if (attributionArrayLooksValid(parsed, expectedLength, allowedNames)) return coerceAttributionArray(parsed);
            } catch (_) {}
        }

        const fencedMatches = raw.match(/```(?:json)?\s*([\s\S]*?)```/gi) || [];
        for (let i = fencedMatches.length - 1; i >= 0; i--) {
            const fenced = stripJsonFences(fencedMatches[i]);
            try {
                const parsed = JSON.parse(fenced);
                if (attributionArrayLooksValid(parsed, expectedLength, allowedNames)) return coerceAttributionArray(parsed);
            } catch (_) {}
        }

        // Thinking models often echo the allowed Chatterbox tags as [chuckle],
        // [whisper], etc. Scan every bracketed candidate and accept only a real
        // attribution array. Work backwards because the final answer, if present,
        // usually appears near the end of a reasoning dump.
        const candidates = findJsonArrayCandidates(raw)
            .concat(findJsonObjectCandidates(raw))
            .concat(findJsonArrayCandidates(stripJsonFences(raw)))
            .concat(findJsonObjectCandidates(stripJsonFences(raw)));
        for (let i = candidates.length - 1; i >= 0; i--) {
            try {
                const parsed = JSON.parse(candidates[i]);
                if (attributionArrayLooksValid(parsed, expectedLength, allowedNames)) return coerceAttributionArray(parsed);
            } catch (_) {}
        }

        throw new Error('Sidecar reply did not contain a parseable speaker/tone JSON object or array. The model may still be thinking instead of answering.');
    }

    function parseAttributionResponse(responseText, expectedLength, allowedNames) {
        const arr = extractAttributionArray(responseText, expectedLength, allowedNames);

        const speakers = [];
        const tones = [];
        const toneTags = [];
        const voiceClasses = [];
        for (let i = 0; i < expectedLength; i++) {
            const item = arr[i];
            if (item && typeof item === 'object' && !Array.isArray(item)) {
                speakers.push(canonicalSpeakerName(item.speaker || item.name || item.character || 'unknown', allowedNames));
                tones.push(String(item.tone || item.delivery || item.direction || '').trim());
                toneTags.push(normalizeChatterboxTag(item.chatterbox_tag || item.chatterboxTag || item.tone_tag || item.toneTag || item.tag || ''));
                voiceClasses.push(String(item.voice || item.voice_class || item.voiceClass || item.gender || '').trim());
            } else {
                speakers.push(canonicalSpeakerName(item || 'unknown', allowedNames));
                tones.push('');
                toneTags.push('');
                voiceClasses.push('');
            }
        }
        return { speakers: speakers, tones: tones, toneTags: toneTags, voiceClasses: voiceClasses };
    }



    function escapeRegex(text) {
        return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function nameMatchTokens(name) {
        return normalizeNameForCompare(name)
            .split(/\s+/)
            .filter(function (t) { return t && t.length > 1; });
    }

    function normalizedTextHasToken(normText, token) {
        if (!token) return false;
        return new RegExp('(^|\\s)' + escapeRegex(token) + '(\\s|$)', 'i').test(normText);
    }

    function nameMentionedInText(text, name) {
        const normText = normalizeNameForCompare(text);
        const full = normalizeNameForCompare(name);
        if (!normText || !full) return false;
        if (normText.indexOf(full) !== -1) return true;
        const tokens = nameMatchTokens(name);
        // First/last name hits are enough for fallback only. This is deliberately
        // conservative and is only used if the LLM failed to return JSON at all.
        return tokens.some(function (tok) { return normalizedTextHasToken(normText, tok); });
    }

    function quoteContext(rawText, seg, beforeChars, afterChars) {
        const raw = String(rawText || '');
        const start = Number.isFinite(seg && seg.rawStart) ? seg.rawStart : raw.indexOf('"' + String(seg && seg.text || '') + '"');
        const end = Number.isFinite(seg && seg.rawEnd) ? seg.rawEnd : (start >= 0 ? start + String(seg && seg.text || '').length : start);
        const safeStart = start >= 0 ? Math.max(0, start - (beforeChars || 360)) : 0;
        const safeEnd = end >= 0 ? Math.min(raw.length, end + (afterChars || 220)) : Math.min(raw.length, 600);
        return raw.slice(safeStart, safeEnd);
    }

    function inferSpeakerFromContext(rawText, seg, names) {
        const context = quoteContext(rawText, seg, 420, 160);
        const quoteText = String(seg && seg.text || '');

        // Strong pattern: a line addresses one cast member by first/last name;
        // with a two-person cast, the other person is usually the speaker.
        const addressed = (names || []).filter(function (name) {
            return nameMentionedInText(quoteText, name);
        });
        if (addressed.length && names.length > addressed.length) {
            const remaining = names.filter(function (name) {
                return !addressed.some(function (a) { return normalizeNameForCompare(a) === normalizeNameForCompare(name); });
            });
            if (remaining.length === 1) return remaining[0];
        }

        // Local narration attribution: "Name said", "Name murmured", etc.
        const normContext = normalizeNameForCompare(context);
        const speechVerbs = '(said|asked|replied|muttered|murmured|mocked|taunted|teased|whispered|snapped|hissed|growled|continued|called|laughed|chuckled)';
        for (const name of names || []) {
            const full = normalizeNameForCompare(name);
            const tokens = nameMatchTokens(name);
            const variants = [full].concat(tokens);
            for (const v of variants) {
                if (!v) continue;
                const pat1 = new RegExp('(^|\\s)' + escapeRegex(v) + '\\s+' + speechVerbs + '(\\s|$)', 'i');
                const pat2 = new RegExp(speechVerbs + '\\s+(^|\\s)?' + escapeRegex(v) + '(\\s|$)', 'i');
                if (pat1.test(normContext) || pat2.test(normContext)) return name;
            }
        }

        return 'unknown';
    }

    function inferSpeakerFromReasoning(responseText, names) {
        const norm = normalizeNameForCompare(responseText);
        if (!norm) return '';
        let best = '';
        let bestScore = 0;
        for (const name of names || []) {
            const full = normalizeNameForCompare(name);
            if (!full) continue;
            let score = 0;
            const escaped = escapeRegex(full);
            const strongPatterns = [
                new RegExp('speaker\\s*(?:=|is|:)?\\s*' + escaped, 'g'),
                new RegExp('speaker\\s+(?:must\\s+be|should\\s+be)\\s+' + escaped, 'g'),
                new RegExp('all\\s+lines\\s+(?:as|are|=|:)\\s*' + escaped, 'g'),
            ];
            strongPatterns.forEach(function (re) {
                const matches = norm.match(re);
                if (matches) score += matches.length * 5;
            });
            const allMentions = norm.match(new RegExp('(^|\\s)' + escaped + '(\\s|$)', 'g'));
            if (allMentions) score += allMentions.length;
            if (score > bestScore) {
                bestScore = score;
                best = name;
            }
        }
        return bestScore >= 5 ? best : '';
    }

    function heuristicToneAndTag(rawText, seg) {
        const context = stripMarkup(quoteContext(rawText, seg, 260, 220) + ' ' + String(seg && seg.text || '')).toLowerCase();
        let tone = 'natural and direct';
        let tag = '';

        if (/near[-\s]?whisper|whispered|whispering|murmured|murmur/.test(context)) {
            tone = 'low and intimate';
        } else if (/dead|kill|curse|threat|danger|dangerous|menace|menacing|loom|trapped|cage|blocked|hostage/.test(context)) {
            tone = 'low and threatening';
        } else if (/mock|taunt|teas|smug|grin|smirk|feisty|house cat|disgruntled/.test(context)) {
            tone = 'mocking and smug';
        } else if (/sharp|snapped|irritated|annoyed|cold|clipped/.test(context)) {
            tone = 'sharp and irritated';
        } else if (/soft|gentle|warm|tender/.test(context)) {
            tone = 'soft and warm';
        }

        if (/laughed|laughing/.test(context)) tag = '[laugh]';
        else if (/chuckled|chuckle/.test(context)) tag = '[chuckle]';
        else if (/sighed|sighing|exasperated|weary/.test(context)) tag = '[sigh]';
        else if (/gasped|gasping|shock|shocked|fear|startled/.test(context)) tag = '[gasp]';
        else if (/coughed|coughing/.test(context)) tag = '[cough]';
        else if (/groaned|groaning/.test(context)) tag = '[groan]';
        else if (/sniffed|sniffling|crying/.test(context)) tag = '[sniff]';

        return { tone: tone, tag: normalizeChatterboxTag(tag) };
    }

    function fallbackAttribution(rawText, segments, names, responseText) {
        const quotes = (segments || []).filter(function (s) { return s.type === 'dialogue'; });
        const speakers = [];
        const tones = [];
        const toneTags = [];
        const knownCounts = {};

        quotes.forEach(function (seg, i) {
            const inferred = inferSpeakerFromContext(rawText, seg, names || []);
            speakers[i] = inferred ? canonicalSpeakerName(inferred, names) : 'unknown';
            if (speakers[i] !== 'unknown') knownCounts[speakers[i]] = (knownCounts[speakers[i]] || 0) + 1;
            const tt = heuristicToneAndTag(rawText, seg);
            tones[i] = tt.tone;
            toneTags[i] = tt.tag;
        });

        let majority = '';
        let majorityCount = 0;
        Object.keys(knownCounts).forEach(function (name) {
            if (knownCounts[name] > majorityCount) {
                majority = name;
                majorityCount = knownCounts[name];
            }
        });

        // If the thinking trace clearly states a speaker, use that as a fallback
        // signal. This salvages Qwen/Gemma replies that reason correctly forever
        // and then hit the token limit before emitting JSON.
        const reasoningSpeaker = inferSpeakerFromReasoning(responseText, names || []);
        if (reasoningSpeaker) majority = canonicalSpeakerName(reasoningSpeaker, names);

        if (majority) {
            for (let i = 0; i < speakers.length; i++) {
                if (!speakers[i] || speakers[i] === 'unknown') speakers[i] = majority;
            }
        }

        return { speakers: speakers, tones: tones, toneTags: toneTags, usedFallback: true };
    }

    function extractSidecarResponseText(response) {
        if (typeof response === 'string') return response;
        if (!response || typeof response !== 'object') return '';

        // ST/OpenAI-compatible chat completion shape. Some thinking models expose
        // the requested JSON in reasoning instead of content, or vice versa.
        if (response.choices && Array.isArray(response.choices) && response.choices[0] && response.choices[0].message) {
            const msg = response.choices[0].message;
            const content = String(msg.content || '');
            const reasoning = String(msg.reasoning || '');
            const contentLooksJson = /^\s*[\[{]/.test(content.trim());
            const reasoningLooksJson = /^\s*[\[{]/.test(reasoning.trim());
            if (!content && reasoning) return reasoning;
            if (content && reasoning && !contentLooksJson && reasoningLooksJson) return reasoning;
            return content || reasoning;
        }

        if (response.content !== undefined || response.reasoning !== undefined) {
            const content = String(response.content || '');
            const reasoning = String(response.reasoning || '');
            const contentLooksJson = /^\s*[\[{]/.test(content.trim());
            const reasoningLooksJson = /^\s*[\[{]/.test(reasoning.trim());
            if (!content && reasoning) return reasoning;
            if (content && reasoning && !contentLooksJson && reasoningLooksJson) return reasoning;
            return content || reasoning;
        }

        if (response.response !== undefined) return String(response.response || '');
        return '';
    }

    function sidecarNoThinkState(profileId) {
        const settings = getSettings();
        const pid = String(profileId || '');
        const softMap = (settings.noThinkProfiles && typeof settings.noThinkProfiles === 'object') ? settings.noThinkProfiles : null;
        const hardMap = (settings.noThinkHardProfiles && typeof settings.noThinkHardProfiles === 'object') ? settings.noThinkHardProfiles : null;
        return {
            soft: softMap ? !!softMap[pid] : !!settings.noThink,
            hard: hardMap ? !!hardMap[pid] : !!settings.noThinkHard,
        };
    }

    function sidecarTokenLimit() {
        const raw = Number(getSettings().sidecarMaxTokens || DEFAULTS.sidecarMaxTokens || DEFAULT_SIDECAR_MAX_TOKENS);
        return Math.max(256, Math.min(SIDECAR_MAX_TOKENS, Number.isFinite(raw) ? raw : DEFAULT_SIDECAR_MAX_TOKENS));
    }

    function sidecarJsonModeOn() {
        return getSettings().forceSidecarJson !== false;
    }

    async function getConnectionRequestService() {
        // Use the same live-context service path as the older visible builds
        // (v0.5.x). This is the path that normally prints ST terminal
        // "Chat Completion request/response" lines.
        const contextService = cx().ConnectionManagerRequestService;
        if (contextService && typeof contextService.sendRequest === 'function') {
            return { service: contextService, source: 'context' };
        }

        try {
            const mod = await import('../../shared.js');
            if (mod && mod.ConnectionManagerRequestService && typeof mod.ConnectionManagerRequestService.sendRequest === 'function') {
                console.warn('[Voice Loom] context ConnectionManagerRequestService unavailable; using shared.js fallback. ST terminal request/response visibility may not appear with this fallback.');
                return { service: mod.ConnectionManagerRequestService, source: 'shared.js fallback' };
            }
        } catch (err) {
            console.warn('[Voice Loom] shared ConnectionManagerRequestService fallback import failed:', err);
        }

        throw new Error('ConnectionManagerRequestService is unavailable in this SillyTavern version.');
    }

    function buildNoThinkOverridePayload(maxTokens, hardOn) {
        const payload = { max_tokens: maxTokens || sidecarTokenLimit() };

        if (sidecarJsonModeOn()) {
            // Ollama-native JSON mode plus OpenAI-compatible structured output hints.
            // Backends that do not support these usually ignore them; if one errors,
            // turn off "Force JSON mode for sidecar" in settings.
            payload.format = 'json';
            payload.response_format = {
                type: 'json_schema',
                json_schema: {
                    name: 'voice_loom_attribution',
                    strict: false,
                    schema: {
                        type: 'object',
                        properties: {
                            lines: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {
                                        speaker: { type: 'string' },
                                        tone: { type: 'string' },
                                        chatterbox_tag: { type: 'string' }
                                    },
                                    required: ['speaker', 'tone', 'chatterbox_tag'],
                                    additionalProperties: false
                                }
                            }
                        },
                        required: ['lines'],
                        additionalProperties: false
                    }
                }
            };
        }

        if (hardOn) {
            // Top-level flags for OpenAI-compatible local endpoints.
            payload.think = false;
            payload.enable_thinking = false;
            payload.chat_template_kwargs = Object.assign(
                {}, payload.chat_template_kwargs, { enable_thinking: false }
            );

            // Extra locations used/forwarded by some local/ST/Ollama-compatible
            // stacks. These are only sent when Hard is explicitly enabled.
            payload.extra_body = Object.assign({}, payload.extra_body, {
                think: false,
                enable_thinking: false,
                chat_template_kwargs: { enable_thinking: false },
            });
            payload.options = Object.assign({}, payload.options, { think: false, enable_thinking: false });
        }

        return payload;
    }

    function normalizeVoiceClass(voiceClass) {
        const c = String(voiceClass || '').toLowerCase().trim();
        if (!c) return '';
        if (c.indexOf('boy') !== -1) return 'boy';
        if (c.indexOf('girl') !== -1) return 'girl';
        if (c.indexOf('child') !== -1 || c.indexOf('kid') !== -1) return 'child';
        if (c.indexOf('woman') !== -1 || c.indexOf('female') !== -1) return 'woman';
        if (c.indexOf('man') !== -1 || c.indexOf('male') !== -1) return 'man';
        return '';
    }

    // Named cast always wins. Unmapped speakers fall back to a generic voice by
    // type via reserved cast rows: "Fallback: Man", "Fallback: Woman",
    // "Fallback: Boy", "Fallback: Girl", "Fallback: Child", and plain "Fallback"
    // as the last resort. No matching fallback row means the line skips, as before.
    function resolveVoiceWithFallback(speaker, voiceClass) {
        const direct = resolveVoice(speaker);
        if (direct) return direct;
        const cls = normalizeVoiceClass(voiceClass);
        if (cls) {
            const typed = resolveVoice('fallback: ' + cls);
            if (typed) return typed;
            if (cls === 'boy' || cls === 'girl') {
                const child = resolveVoice('fallback: child');
                if (child) return child;
            }
        }
        return resolveVoice('fallback');
    }

    function nowTime() {
        try { return new Date().toLocaleTimeString(); } catch (e) { return ''; }
    }

    function setSidecarStatus(text, isWarn) {
        const el = $('#vl_sidecar_status');
        if (!el.length) return;
        el.text('Sidecar: ' + text);
        el.toggleClass('vl-status-warn', !!isWarn);
    }

    async function sendSidecarRequest(profileId, prompt, maxTokens) {
        const svcInfo = await getConnectionRequestService();
        const svc = svcInfo.service || svcInfo;
        const nt = sidecarNoThinkState(profileId);

        let finalPrompt = String(prompt || '');
        if (nt.soft) {
            // Keep this close to the v0.5.x visible path: one user message, with
            // /no_think plainly visible in the request body.
            finalPrompt = 'Do not think. Do not output reasoning. Return only the final JSON object.\n\n' + finalPrompt + '\n\n/no_think';
        }

        const limit = maxTokens || sidecarTokenLimit();
        const overridePayload = buildNoThinkOverridePayload(limit, nt.hard);
        const customOptions = { includePreset: true, includeInstruct: true, stream: false };

        console.info('[Voice Loom] Sending sidecar request via ' + (svcInfo.source || 'unknown') + ' profile=' + profileId + ' maxTokens=' + limit + ' softNoThink=' + (!!nt.soft) + ' hardNoThink=' + (!!nt.hard));

        // IMPORTANT: one user message only. This mirrors v0.5.6, which was known
        // to show the sidecar payload in the ST terminal logs. The strict JSON
        // instruction is embedded in the prompt itself instead of a separate system
        // message so local chat templates cannot hide/drop it.
        const messages = [{ role: 'user', content: finalPrompt }];
        const task = function () {
            return svc.sendRequest(
                profileId,
                messages,
                limit,
                customOptions,
                overridePayload
            );
        };
        setSidecarStatus('call in progress at ' + nowTime() + '\u2026 (visible in Ollama / ST server terminal)');
        let response;
        if (typeof window !== 'undefined' && window.Conductor && typeof window.Conductor.run === 'function') {
            try {
                response = await window.Conductor.run({ name: 'Voice Loom', priority: 90, lane: 'local', task: task });
            } catch (err) {
                console.warn('[Voice Loom] Conductor handoff failed; running sidecar directly:', err);
                response = await task();
            }
        } else {
            response = await task();
        }
        console.info('[Voice Loom] Sidecar response received:', response);
        return response;
    }

    function localAttributionWithoutSidecar(rawText, segments, names, wantsTags) {
        const parsed = fallbackAttribution(String(rawText || ''), segments, names, '');
        const quotes = (segments || []).filter(function (s) { return s.type === 'dialogue'; });
        if ((names || []).length === 1) {
            parsed.speakers = quotes.map(function () { return names[0]; });
        }
        if (!wantsTags) {
            parsed.toneTags = quotes.map(function () { return ''; });
        }
        return parsed;
    }

    async function ensureAttribution(mesId) {
        const message = cx().chat[mesId];
        if (!message) throw new Error('Message not found.');

        const segments = segmentMessage(message.mes);
        const quotes = segments.filter(function (s) { return s.type === 'dialogue'; });
        if (!quotes.length) return { segments: segments, speakers: [] };

        const h = textHash(String(message.mes));
        const cached = message.extra && message.extra[MODULE];
        const wantsTags = shouldUseChatterboxTags();
        const names = castNames();
        const attrSig = attributionSignature(names, wantsTags);
        if (cached && cached.hash === h && cached.attributionSig === attrSig && attributionSpeakersUsable(cached.speakers, quotes.length)) {
            // Never let an old all-unknown fallback cache short-circuit the sidecar.
            // That was the cause of instant "speaker is unknown" errors with no
            // visible sidecar request.
            if (!wantsTags || (Array.isArray(cached.toneTags) && cached.toneTags.length === quotes.length)) {
                return {
                    segments: segments,
                    speakers: cached.speakers,
                    tones: Array.isArray(cached.tones) ? cached.tones : [],
                    toneTags: Array.isArray(cached.toneTags) ? cached.toneTags : [],
                    voiceClasses: Array.isArray(cached.voiceClasses) ? cached.voiceClasses : []
                };
            }
        }

        if (!names.length) throw new Error('Cast list is empty. Add characters in Voice Loom settings.');

        const settings = getSettings();
        if (!shouldRunAttributionSidecar(names, wantsTags)) {
            setSidecarStatus('skipped \u2014 no sidecar profile selected, local guessing used.', true);
            const parsed = localAttributionWithoutSidecar(String(message.mes || ''), segments, names, wantsTags);
            const cache = getMsgCache(message);
            if (cache.hash !== h) {
                cache.audio = {};
                deleteAudioForMessage(getChatCacheKey(), mesId).catch(function (err) {
                    console.warn('[Voice Loom] old audio cleanup failed:', err);
                });
            }
            cache.hash = h;
            cache.attributionSig = attrSig;
            cache.attributionSource = 'local';
            cache.speakers = parsed.speakers;
            cache.tones = parsed.tones;
            cache.toneTags = parsed.toneTags;
            cache.voiceClasses = parsed.voiceClasses || [];
            saveChat();
            return { segments: segments, speakers: parsed.speakers, tones: parsed.tones, toneTags: parsed.toneTags, voiceClasses: parsed.voiceClasses || [] };
        }
        if (!settings.tagProfile) throw new Error('No sidecar connection profile selected in Voice Loom settings.');

        let prompt = 'You are labeling speakers and minimal TTS delivery in a roleplay message.\n';
        prompt += 'CRITICAL: Do not include thinking, reasoning, analysis, explanations, markdown, or prose. Return only JSON. Prefer {\"lines\":[...]} if JSON mode is active; a raw array is also accepted.\n';
        prompt += 'Characters: ' + names.join(', ') + '\n\n';
        prompt += 'Task:\n';
        prompt += '- For each numbered spoken line, identify the speaker from the character list or use "unknown".\n';
        prompt += '- Add a short tone label, 2-6 words, such as "mocking and smug", "low and threatening", "soft but guarded", or "dryly amused".\n';
        if (shouldUseChatterboxTags()) {
            prompt += '- Choose one Chatterbox Turbo tag from exactly these values: "", "[laugh]", "[chuckle]", "[gasp]", "[cough]", "[sigh]", "[groan]", "[sniff]", "[shush]", "[clear throat]". Use tags sparingly. Use "[laugh]" only for actual laughter, "[chuckle]" for restrained amusement, "[gasp]" for shock or sudden fear, "[cough]" for coughing, "[sigh]" for weary/exasperated resignation, "[groan]" for pained frustration, "[sniff]" for sniffing/crying cues, "[shush]" for shushing, and "[clear throat]" only when throat clearing is implied. Otherwise use "".\n';
        } else {
            prompt += '- Do not use Chatterbox bracket tags. Set chatterbox_tag to "" for every line; the tone label is metadata only.\n';
        }
        prompt += '- Do not rewrite the spoken lines.\n\n';
        prompt += 'Message:\n' + String(message.mes) + '\n\n';
        prompt += 'Numbered spoken lines:\n';
        quotes.forEach(function (q, i) {
            prompt += (i + 1) + '. "' + q.text + '"\n';
        });
        prompt += '\nReply with JSON only in this exact shape: {"lines":[{"speaker":"Character Name or unknown","voice":"man, woman, boy, or girl","tone":"short tone","chatterbox_tag":""}]}. The "voice" field is your best guess at the speaker\u2019s voice type. Include exactly ' + quotes.length + ' line objects. Do not add any text before or after the JSON.';

        const response = await sendSidecarRequest(settings.tagProfile, prompt, sidecarTokenLimit());
        const responseText = extractSidecarResponseText(response);
        let parsed;
        try {
            parsed = parseAttributionResponse(responseText, quotes.length, names);
            console.info('[Voice Loom] Sidecar parsed attribution:', parsed);
        } catch (err) {
            console.warn('[Voice Loom] sidecar JSON parse failed; using deterministic fallback attribution instead:', err);
            toastr.warning('Sidecar reply was unusable \u2014 local guessing was used for this message.', 'Voice Loom');
            setSidecarStatus('replied at ' + nowTime() + ' but reply was unusable \u2014 local guessing used.', true);
            parsed = fallbackAttribution(String(message.mes || ''), segments, names, responseText);
            parsed.usedFallback = true;
        }
        if (!parsed.usedFallback) {
            setSidecarStatus('OK at ' + nowTime() + ' \u2014 ' + quotes.length + ' line(s) attributed via LLM.');
        } else if (!$('#vl_sidecar_status').hasClass('vl-status-warn')) {
            setSidecarStatus('replied at ' + nowTime() + ' \u2014 partial reply, fallback filled the gaps.', true);
        }
        const speakers = parsed.speakers;
        const tones = parsed.tones;
        const toneTags = parsed.toneTags;
        const voiceClasses = parsed.voiceClasses || [];
        const attributionSource = parsed.usedFallback ? 'fallback' : 'sidecar';

        const cache = getMsgCache(message);
        if (cache.hash !== h) {
            cache.audio = {};
            deleteAudioForMessage(getChatCacheKey(), mesId).catch(function (err) {
                console.warn('[Voice Loom] old audio cleanup failed:', err);
            });
        }
        cache.hash = h;
        cache.attributionSig = attrSig;
        cache.attributionSource = attributionSource;
        cache.speakers = speakers;
        cache.tones = tones;
        cache.toneTags = toneTags;
        cache.voiceClasses = voiceClasses;
        saveChat();

        return { segments: segments, speakers: speakers, tones: tones, toneTags: toneTags, voiceClasses: voiceClasses };
    }

    // Build the playable list: resolve voices, apply mode, drop unknowns.
    function buildPlaylist(segments, speakers, toneTags, tones, voiceClasses) {
        const settings = getSettings();
        const narratorVoice = resolveVoice(NARRATOR);
        const list = [];
        segments.forEach(function (seg) {
            if (seg.type === 'narration') {
                if (settings.mode === 'full' && narratorVoice) {
                    list.push({ text: seg.text, profileId: narratorVoice });
                }
                return;
            }
            const speaker = speakers[seg.quoteIndex] || 'unknown';
            const voice = resolveVoiceWithFallback(speaker, voiceClasses && voiceClasses[seg.quoteIndex]);
            if (voice) list.push({
                text: seg.text,
                profileId: voice,
                quoteIndex: seg.quoteIndex,
                chatterboxTag: toneTags && toneTags[seg.quoteIndex] ? toneTags[seg.quoteIndex] : '',
                tone: tones && tones[seg.quoteIndex] ? tones[seg.quoteIndex] : ''
            });
        });
        return list;
    }

    // ---------------------------------------------------------------
    // Playback
    // ---------------------------------------------------------------

    function stopPlayback() {
        queueToken++;
        hidePlayer();
        setPlayerDownload(null);
        activeStreams.forEach(function (es) {
            try { es.close(); } catch (e) { /* ignore */ }
        });
        activeStreams.clear();
        if (currentAudio) {
            try { currentAudio.pause(); } catch (e) { /* ignore */ }
            currentAudio = null;
        }
        if (currentQuoteEl) {
            setQuoteState(currentQuoteEl, 'idle');
            currentQuoteEl = null;
        }
        if (currentMesId !== null) {
            setButtonState(currentMesId, 'idle');
            currentMesId = null;
        }
    }

    function setButtonState(mesId, state) {
        const btn = $('#chat .mes[mesid="' + mesId + '"] .vl-speak');
        btn.removeClass('fa-volume-high fa-spinner fa-spin fa-stop vl-active');
        if (state === 'loading') btn.addClass('fa-spinner fa-spin vl-active');
        else if (state === 'playing') btn.addClass('fa-stop vl-active');
        else btn.addClass('fa-volume-high');
    }

    function setQuoteState(el, state) {
        $(el).removeClass('vl-q-loading vl-q-playing');
        if (state === 'loading') $(el).addClass('vl-q-loading');
        else if (state === 'playing') $(el).addClass('vl-q-playing');
    }

    let playerResolve = null;
    let playerIndex = 0;
    let playerTotal = 0;
    let seekDragging = false;

    function playGeneration(audioUrl, token) {
        return new Promise(function (resolve, reject) {
            if (token !== queueToken) return resolve({ action: 'ended' });
            const audio = new Audio(audioUrl);
            currentAudio = audio;
            playerResolve = function (result) {
                playerResolve = null;
                try { audio.pause(); } catch (e) { /* ignore */ }
                resolve(result);
            };
            audio.onended = function () {
                if (playerResolve) playerResolve({ action: 'ended' });
            };
            audio.onerror = function () {
                playerResolve = null;
                reject(new Error('Could not play the generated audio.'));
            };
            audio.ontimeupdate = function () {
                if (seekDragging || !audio.duration) return;
                $('#vl_p_seek').val(Math.round((audio.currentTime / audio.duration) * 100));
            };
            $('#vl_p_playpause').removeClass('fa-play').addClass('fa-pause');
            audio.play().catch(function (err) {
                playerResolve = null;
                reject(err);
            });
        });
    }

    function updatePlayerLabel() {
        $('#vl_p_label').text(playerIndex + 1 + ' / ' + playerTotal);
    }

    function showPlayer(total) {
        playerTotal = total;
        $('#vl_p_seek').val(0);
        $('#vl_player').show();
    }

    function hidePlayer() {
        $('#vl_player').hide();
        setPlayerDownload(null);
        playerResolve = null;
    }

    async function playSegments(playlist, mesId) {
        const token = ++queueToken;
        currentMesId = mesId;
        setButtonState(mesId, 'loading');
        showPlayer(playlist.length);

        const prepared = {};
        function prep(idx) {
            if (!prepared[idx]) prepared[idx] = prepareSegment(playlist[idx], mesId, 'message');
            return prepared[idx];
        }

        try {
            let i = 0;
            while (i >= 0 && i < playlist.length) {
                playerIndex = i;
                updatePlayerLabel();
                setButtonState(mesId, 'loading');
                const audioUrl = await prep(i);
                if (token !== queueToken) return;
                // Local TTS generation can starve audio playback if the next line
                // is generated in the background while the current line is playing.
                // Keep prefetch off by default; users can re-enable it from settings.
                if (getSettings().prefetchNextSegment === true && i + 1 < playlist.length) prep(i + 1);
                setButtonState(mesId, 'playing');
                const result = await playGeneration(audioUrl, token);
                if (token !== queueToken) return;
                if (result && result.action === 'jump') i = result.to;
                else i++;
            }
            if (token === queueToken) stopPlayback();
        } catch (err) {
            if (token !== queueToken) return;
            console.error('[Voice Loom]', err);
            toastr.error(String(err && err.message ? err.message : err), 'Voice Loom');
            stopPlayback();
        }
    }

    // ---------------------------------------------------------------
    // Stitching: combine per-segment audio into one WAV file
    // ---------------------------------------------------------------

    const SEGMENT_GAP_SECONDS = 0.25;

    function encodeWav(channelData, sampleRate) {
        const channels = channelData.length;
        const frames = channelData[0].length;
        const bytesPerSample = 2;
        const blockAlign = channels * bytesPerSample;
        const dataSize = frames * blockAlign;
        const buffer = new ArrayBuffer(44 + dataSize);
        const view = new DataView(buffer);

        function writeString(offset, str) {
            for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
        }

        writeString(0, 'RIFF');
        view.setUint32(4, 36 + dataSize, true);
        writeString(8, 'WAVE');
        writeString(12, 'fmt ');
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true); // PCM
        view.setUint16(22, channels, true);
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * blockAlign, true);
        view.setUint16(32, blockAlign, true);
        view.setUint16(34, 16, true);
        writeString(36, 'data');
        view.setUint32(40, dataSize, true);

        let offset = 44;
        for (let frame = 0; frame < frames; frame++) {
            for (let ch = 0; ch < channels; ch++) {
                let sample = channelData[ch][frame];
                sample = Math.max(-1, Math.min(1, sample));
                view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7FFF, true);
                offset += 2;
            }
        }
        return new Blob([buffer], { type: 'audio/wav' });
    }

    async function stitchAudioUrls(urls) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) throw new Error('Web Audio is unavailable in this browser.');
        const actx = new AC();
        try {
            const buffers = [];
            for (let i = 0; i < urls.length; i++) {
                const res = await fetch(urls[i]);
                if (!res.ok) throw new Error('Could not read cached segment audio.');
                const arr = await res.arrayBuffer();
                buffers.push(await actx.decodeAudioData(arr));
            }

            const sampleRate = actx.sampleRate;
            const channels = buffers.reduce(function (max, b) { return Math.max(max, b.numberOfChannels); }, 1);
            const gapFrames = Math.round(SEGMENT_GAP_SECONDS * sampleRate);
            let totalFrames = 0;
            buffers.forEach(function (b, i) {
                totalFrames += b.length + (i < buffers.length - 1 ? gapFrames : 0);
            });

            const out = [];
            for (let ch = 0; ch < channels; ch++) out.push(new Float32Array(totalFrames));

            let cursor = 0;
            buffers.forEach(function (b, i) {
                for (let ch = 0; ch < channels; ch++) {
                    const src = b.getChannelData(Math.min(ch, b.numberOfChannels - 1));
                    out[ch].set(src, cursor);
                }
                cursor += b.length + (i < buffers.length - 1 ? gapFrames : 0);
            });

            return encodeWav(out, sampleRate);
        } finally {
            try { actx.close(); } catch (e) { /* ignore */ }
        }
    }

    function stitchKeyFor(mesId, message, playlist) {
        const parts = ['stitched-v1', getChatCacheKey(), String(mesId), textHash(String(message.mes || '')), generationSignature(), String(getSettings().mode)];
        playlist.forEach(function (item) {
            const delivery = (dynamicDeliveryActive() && item.tone) ? toneToDeliveryParams(item.tone) : null;
            parts.push(String(item.profileId) + '~' + deliverySignature(delivery) + '~' + normalizeChatterboxTag(item.chatterboxTag) + '~' + audioTextHash(item.text));
        });
        return textHash(parts.join('|'));
    }

    function setPlayerStatusText(text) {
        $('#vl_p_label').text(text);
    }

    function setPlayerDownload(url, mesId) {
        const btn = $('#vl_p_download');
        if (!btn.length) return;
        if (url) {
            btn.attr('href', url).attr('download', 'VoiceLoom-message-' + String(mesId) + '.wav').show();
        } else {
            btn.removeAttr('href').hide();
        }
    }

    async function playStitchedMessage(playlist, mesId) {
        const message = cx().chat[mesId];
        const token = ++queueToken;
        currentMesId = mesId;
        setButtonState(mesId, 'loading');
        showPlayer(1);
        playerIndex = 0;
        setPlayerDownload(null);

        const sKey = stitchKeyFor(mesId, message, playlist);

        let url = null;
        try {
            url = await getCachedAudioUrl(sKey);
        } catch (err) {
            console.warn('[Voice Loom] stitched cache read failed; regenerating:', err);
        }

        if (!url) {
            const segmentUrls = [];
            for (let i = 0; i < playlist.length; i++) {
                if (token !== queueToken) return;
                setPlayerStatusText('Preparing ' + (i + 1) + ' / ' + playlist.length);
                segmentUrls.push(await prepareSegment(playlist[i], mesId, 'message'));
            }
            if (token !== queueToken) return;
            setPlayerStatusText('Stitching\u2026');
            const wavBlob = await stitchAudioUrls(segmentUrls);
            if (token !== queueToken) return;
            try {
                url = await cacheAudioBlob(sKey, wavBlob, mesId, message, 'message', { text: '[stitched full message]' });
            } catch (err) {
                console.warn('[Voice Loom] could not cache stitched audio; playing from a temporary URL:', err);
                url = makeBlobUrl(sKey, wavBlob);
            }
        }

        if (token !== queueToken) return;
        setPlayerStatusText('1 / 1');
        setPlayerDownload(url, mesId);
        setButtonState(mesId, 'playing');
        await playGeneration(url, token);
        if (token === queueToken) stopPlayback();
    }

    async function speakMessage(mesId) {
        if (!isExtensionEnabled()) {
            stopPlayback();
            removeMessageButtons();
            return;
        }
        currentMesId = mesId;
        setButtonState(mesId, 'loading');
        try {
            const result = await ensureAttribution(mesId);
            const playlist = buildPlaylist(result.segments, result.speakers, result.toneTags, result.tones, result.voiceClasses);
            if (!playlist.length) {
                toastr.info('Nothing speakable: no mapped speakers were found in this message.');
                stopPlayback();
                return;
            }
            if (getSettings().stitchFullMessage !== false && playlist.length > 1) {
                try {
                    await playStitchedMessage(playlist, mesId);
                    return;
                } catch (err) {
                    console.warn('[Voice Loom] stitching failed; falling back to sequential playback:', err);
                    toastr.warning('Could not build the combined audio file; playing segments one by one instead.');
                }
            }
            await playSegments(playlist, mesId);
        } catch (err) {
            console.error('[Voice Loom]', err);
            toastr.error(String(err && err.message ? err.message : err), 'Voice Loom');
            stopPlayback();
        }
    }

    function normalizeForMatch(text) {
        return stripMarkup(text)
            .replace(/\u2026/g, '...')            // typographic ellipsis -> three dots
            .replace(/[\u2018\u2019]/g, "'")      // curly apostrophes -> straight
            .replace(/[\u201C\u201D"]/g, '')       // quote marks removed entirely
            .replace(/[\u2013\u2014]/g, '-')       // en/em dashes -> hyphen
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }

    async function playQuoteAudio(audioUrl, token, el) {
        if (token !== queueToken) return;
        setQuoteState(el, 'playing');
        const audio = new Audio(audioUrl);
        currentAudio = audio;
        await new Promise(function (resolve, reject) {
            audio.onended = resolve;
            audio.onerror = function () { reject(new Error('Could not play the generated audio.')); };
            audio.play().catch(reject);
        });
    }

    async function speakQuote(mesId, el) {
        if (!isExtensionEnabled()) {
            stopPlayback();
            removeMessageButtons();
            return;
        }
        currentQuoteEl = el;
        setQuoteState(el, 'loading');
        try {
            const token = ++queueToken;

            // Always resolve attribution before tap-to-read playback. This is what lets
            // Original, Multilingual, Turbo, and Voicebox all switch to the correct
            // speaker voice from prose. Cached attribution is reused when valid, so this
            // does not mean a fresh sidecar call every time. Turbo adds tags after the
            // same attribution pass when tag mode is enabled.
            const result = await ensureAttribution(mesId);
            const target = normalizeForMatch($(el).text());
            let seg = null;
            for (let i = 0; i < result.segments.length; i++) {
                const s = result.segments[i];
                if (s.type === 'dialogue' && normalizeForMatch(s.text) === target) { seg = s; break; }
            }
            if (!seg) {
                // Fallback: partial match (rendered text can differ slightly from raw)
                for (let i = 0; i < result.segments.length; i++) {
                    const s = result.segments[i];
                    if (s.type === 'dialogue' && (target.indexOf(normalizeForMatch(s.text)) !== -1 || normalizeForMatch(s.text).indexOf(target) !== -1)) { seg = s; break; }
                }
            }
            if (!seg) {
                toastr.info('Could not match that line to the message text.');
                stopPlayback();
                return;
            }
            const speaker = result.speakers[seg.quoteIndex] || 'unknown';
            const voice = resolveVoiceWithFallback(speaker, (result.voiceClasses || [])[seg.quoteIndex]);
            if (!voice) {
                toastr.info('Speaker for that line is ' + (speaker === 'unknown' ? 'unknown' : 'not in the cast list') + ' — skipped.');
                stopPlayback();
                return;
            }

            const audioUrl = await prepareSegment({
                text: seg.text,
                profileId: voice,
                chatterboxTag: result.toneTags && result.toneTags[seg.quoteIndex] ? result.toneTags[seg.quoteIndex] : '',
                tone: result.tones && result.tones[seg.quoteIndex] ? result.tones[seg.quoteIndex] : ''
            }, mesId, 'quote');
            if (token !== queueToken) return;
            await playQuoteAudio(audioUrl, token, el);
            if (token === queueToken) stopPlayback();
        } catch (err) {
            console.error('[Voice Loom]', err);
            toastr.error(String(err && err.message ? err.message : err), 'Voice Loom');
            stopPlayback();
        }
    }

    // ---------------------------------------------------------------
    // Message buttons
    // ---------------------------------------------------------------

    function removeMessageButtons() {
        $('#chat .mes .vl-speak').remove();
    }

    function addMessageButtons() {
        if (!isExtensionEnabled()) {
            removeMessageButtons();
            return;
        }
        $('#chat .mes').each(function () {
            const holder = $(this).find('.extraMesButtons');
            if (!holder.length || holder.find('.vl-speak').length) return;
            holder.prepend('<div class="mes_button vl-speak fa-solid fa-volume-high" title="Voice Loom: speak this message"></div>');
        });
    }

    function refreshMessageButtons() {
        if (isExtensionEnabled()) addMessageButtons();
        else removeMessageButtons();
    }

    function onSpeakClicked() {
        if (!isExtensionEnabled()) {
            stopPlayback();
            removeMessageButtons();
            return;
        }
        const mesId = Number($(this).closest('.mes').attr('mesid'));
        if (Number.isNaN(mesId)) return;
        if (currentMesId === mesId) {
            stopPlayback();
            return;
        }
        stopPlayback();
        speakMessage(mesId);
    }

    // ---------------------------------------------------------------
    // Settings UI
    // ---------------------------------------------------------------

    function detectedNames() {
        const c = cx();
        const names = [];
        const seen = {};
        function push(n) {
            const v = String(n || '').trim();
            if (v && !seen[v.toLowerCase()]) { seen[v.toLowerCase()] = true; names.push(v); }
        }
        push(c.name1);
        push(c.name2);
        (c.chat || []).forEach(function (m) { push(m.name); });
        return names;
    }

    function profileOptions(selectedId) {
        let html = '<option value="">\u2014 none \u2014</option>';
        const selected = String(selectedId || '');
        const hasSelected = profiles.some(function (p) { return String(p.id) === selected; });
        if (selected && !hasSelected) {
            html += '<option value="' + $('<span>').text(selected).html() + '" selected>[Current/manual] ' + $('<span>').text(selected).html() + '</option>';
        }
        profiles.forEach(function (p) {
            const sel = String(p.id) === selected ? ' selected' : '';
            html += '<option value="' + $('<span>').text(p.id).html() + '"' + sel + '>' + $('<span>').text(p.name).html() + '</option>';
        });
        return html;
    }

    function connectionProfileOptions(selectedId) {
        let html = '<option value="">\u2014 select a profile \u2014</option>';
        const cm = cx().extensionSettings.connectionManager;
        const list = (cm && Array.isArray(cm.profiles)) ? cm.profiles : [];
        list.forEach(function (p) {
            const sel = p.id === selectedId ? ' selected' : '';
            html += '<option value="' + p.id + '"' + sel + '>' + $('<span>').text(p.name || p.id).html() + '</option>';
        });
        return html;
    }

    function renderTagProfileSelect() {
        $('#vl_tagprofile').html(connectionProfileOptions(getSettings().tagProfile));
    }

    function renderNoThinkControls() {
        const settings = getSettings();
        const pid = String(settings.tagProfile || '');
        const softMap = (settings.noThinkProfiles && typeof settings.noThinkProfiles === 'object') ? settings.noThinkProfiles : {};
        const hardMap = (settings.noThinkHardProfiles && typeof settings.noThinkHardProfiles === 'object') ? settings.noThinkHardProfiles : {};
        $('#vl_nothink_soft').prop('disabled', !pid).prop('checked', pid ? !!softMap[pid] : false);
        $('#vl_nothink_hard').prop('disabled', !pid).prop('checked', pid ? !!hardMap[pid] : false);
        $('#vl_nothink_profile_hint').text(pid ? ('Current sidecar profile: ' + pid) : 'Select a sidecar profile first.');
    }

    function setNoThinkForCurrentProfile(kind, enabled) {
        const settings = getSettings();
        const pid = String(settings.tagProfile || '');
        if (!pid) return;
        const key = kind === 'hard' ? 'noThinkHardProfiles' : 'noThinkProfiles';
        if (!settings[key] || typeof settings[key] !== 'object') settings[key] = {};
        if (enabled) settings[key][pid] = true;
        else delete settings[key][pid];
        saveSettings();
        renderNoThinkControls();
    }

    function runMigrations() {
        const settings = getSettings();
        if (!settings.migrations || typeof settings.migrations !== 'object') settings.migrations = {};

        // v0.6.0: earlier builds could leave this enabled from the old default.
        // If a local Voicebox/Chatterbox build reads [laugh]/[sigh] literally,
        // the safest default is to keep tone metadata for caching/direction but
        // not inject bracket tags into the spoken text.
        if (!settings.migrations.v060DisableSpokenBracketTags) {
            settings.chatterboxTurboTags = false;
            settings.migrations.v060DisableSpokenBracketTags = true;
            saveSettings();
        }

        // v0.6.1: direct Chatterbox Server mode exists specifically to restore
        // Turbo tag behavior outside Voicebox. If the provider is already set
        // before this migration exists, make that path tag-ready once.
        if (!settings.migrations.v061ChatterboxServerTagsDefault) {
            if (settings.ttsProvider === 'chatterbox_server') settings.chatterboxTurboTags = true;
            settings.migrations.v061ChatterboxServerTagsDefault = true;
            saveSettings();
        }

        if (!settings.migrations.v063ChatterboxModelAndSliderDefaults) {
            settings.chatterboxServerModel = normalizeChatterboxServerModel(settings.chatterboxServerModel || DEFAULTS.chatterboxServerModel);
            if (settings.chatterboxServerTemperature === '' || settings.chatterboxServerTemperature === undefined) settings.chatterboxServerTemperature = DEFAULTS.chatterboxServerTemperature;
            if (settings.chatterboxServerExaggeration === '' || settings.chatterboxServerExaggeration === undefined) settings.chatterboxServerExaggeration = DEFAULTS.chatterboxServerExaggeration;
            if (settings.chatterboxServerCfgWeight === '' || settings.chatterboxServerCfgWeight === undefined) settings.chatterboxServerCfgWeight = DEFAULTS.chatterboxServerCfgWeight;
            if (settings.chatterboxServerSeed === '' || settings.chatterboxServerSeed === undefined) settings.chatterboxServerSeed = DEFAULTS.chatterboxServerSeed;
            if (settings.chatterboxServerSpeed === '' || settings.chatterboxServerSpeed === undefined) settings.chatterboxServerSpeed = DEFAULTS.chatterboxServerSpeed;
            settings.chatterboxTurboTags = providerCanUseInlineTags() && settings.chatterboxTurboTags === true;
            settings.migrations.v063ChatterboxModelAndSliderDefaults = true;
            saveSettings();
        }

        if (!settings.migrations.v084SafeChatterboxPlayback) {
            // v0.8.4: local Chatterbox can stutter if Voice Loom generates the
            // next line while audio is playing, and long unsplit lines can skip
            // words. Apply safe defaults once; the user can turn them back on.
            settings.prefetchNextSegment = false;
            settings.chatterboxServerSplitText = true;
            if (settings.stitchFullMessage === true) settings.stitchFullMessage = false;
            settings.migrations.v084SafeChatterboxPlayback = true;
            saveSettings();
        }
    }

    function renderCast() {
        const container = $('#vl_cast');
        if (!container.length) return;
        container.empty();

        const cast = getCast();

        if (!profiles.length) {
            container.append('<div class="vl-hint">Press "Test Connection" to load voices from the selected TTS provider first.</div>');
        }

        if (!cast.length) {
            container.append('<div class="vl-hint">No cast yet for this chat. Add characters below or seed from the chat.</div>');
        }

        cast.forEach(function (entry, idx) {
            const row = $('<div class="vl-cast-row"></div>').attr('data-idx', idx);
            const nameInput = $('<input class="text_pole vl-cast-name" type="text" placeholder="Name" />').val(entry.name || '');
            const aliasInput = $('<input class="text_pole vl-cast-aliases" type="text" placeholder="Aliases (comma-separated)" />').val(entry.aliases || '');
            const select = $('<select class="text_pole vl-cast-voice"></select>').html(profileOptions(entry.profileId));
            const remove = $('<div class="menu_button vl-cast-remove fa-solid fa-trash-can" title="Remove"></div>');
            row.append(nameInput).append(aliasInput).append(select).append(remove);
            container.append(row);
        });
    }


    function toggleProviderVisibility() {
        const provider = String($('#vl_provider').val() || ttsProvider());
        const engine = String($('#vl_engine').val() || generationEngine());
        const cbModel = normalizeChatterboxServerModel($('#vl_chatterbox_model').val() || getSettings().chatterboxServerModel);
        const tagCapable = provider === 'chatterbox_server' ? cbModel === 'chatterbox-turbo' : engine === 'chatterbox_turbo';
        $('.vl-voicebox-only').toggle(provider === 'voicebox');
        $('.vl-chatterbox-server-only').toggle(provider === 'chatterbox_server');
        $('.vl-qwen-only').toggle(provider === 'voicebox' && (engine === 'qwen' || engine === 'qwen_custom_voice'));
        $('#vl_chatterbox_tags').prop('disabled', !tagCapable);
        if (!tagCapable) $('#vl_chatterbox_tags').prop('checked', false);
        const tagHint = provider === 'chatterbox_server'
            ? (cbModel === 'chatterbox-turbo'
                ? 'All Chatterbox models use the sidecar for speaker detection; Turbo can also inject supported bracket tags.'
                : 'All Chatterbox models use the sidecar for speaker detection. Original/Multilingual keep tone as metadata and do not inject Turbo tags.')
            : 'Voicebox mode uses the sidecar for speaker detection when needed; Chatterbox tags stay off by default because your Voicebox build may read them aloud.';
        $('#vl_tags_hint').text(tagHint);

        const originalActive = provider === 'chatterbox_server' && cbModel === 'chatterbox';
        $('#vl_dynamic_delivery').prop('disabled', !originalActive);
        $('#vl_dynamic_delivery_hint').text(originalActive
            ? 'Intense lines get more exaggeration, soft lines get less, playful lines sit in between \u2014 all relative to your base sliders. Neutral lines use the base sliders unchanged.'
            : 'Available when the Chatterbox model mode is set to Original. Your preference is kept while disabled.');
    }

    function toggleQwenSizeVisibility() {
        toggleProviderVisibility();
    }

    function sliderDisplayValue(value, isSeed) {
        if (isSeed && Number(value) === 0) return '0 / random';
        return String(value);
    }

    function setSliderValue(inputSelector, labelSelector, value, fallback, isSeed) {
        const n = finiteNumberOrNull(value);
        const finalValue = n === null ? fallback : n;
        $(inputSelector).val(String(finalValue));
        $(labelSelector).text(sliderDisplayValue(finalValue, isSeed));
    }

    function bindSlider(inputSelector, labelSelector, settingsKey, isSeed) {
        $(inputSelector).on('input change', function () {
            const raw = String($(this).val()).trim();
            const n = Number(raw);
            getSettings()[settingsKey] = Number.isFinite(n) ? n : DEFAULTS[settingsKey];
            $(labelSelector).text(sliderDisplayValue(getSettings()[settingsKey], isSeed));
            saveSettings();
        });
    }

    function buildSettingsPanel() {
        const html =
            '<div id="vl_settings" class="vl-extension-settings">' +
            '  <div class="inline-drawer">' +
            '    <div class="inline-drawer-toggle inline-drawer-header">' +
            '      <b>Voice Loom</b>' +
            '      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>' +
            '    </div>' +
            '    <div class="inline-drawer-content">' +
            '    <label class="checkbox_label vl-master-toggle" for="vl_enabled">' +
            '      <input id="vl_enabled" type="checkbox" />' +
            '      <span>Enable Voice Loom</span>' +
            '    </label>' +
            '    <div class="vl-hint">When disabled, Voice Loom removes the speaker buttons and blocks tap-to-read/playback/auto-attribution without deleting settings.</div>' +
            '<div class="inline-drawer vl-section">' +
            '  <div class="inline-drawer-toggle inline-drawer-header vl-section-header">' +
            '    <b>Cast list (this chat)</b>' +
            '    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>' +
            '  </div>' +
            '  <div class="inline-drawer-content">' +
            '    <div class="vl-hint">Characters who speak in this chat. Aliases let prose names resolve to the same voice. Reserved rows: "Narrator" voices narration in full-message mode; "Fallback: Man / Woman / Boy / Girl / Child" and plain "Fallback" voice any unmapped speaker by the sidecar\u2019s voice-type guess.</div>' +
            '    <div id="vl_cast"></div>' +
            '    <div class="vl-row">' +
            '      <div id="vl_add_cast" class="menu_button">+ Add character</div>' +
            '      <div id="vl_seed_cast" class="menu_button">Seed from chat</div>' +
            '      <div id="vl_add_fallbacks" class="menu_button">Add fallback rows</div>' +
            '    </div>' +
            '  </div>' +
            '</div>' +
            '<div class="inline-drawer vl-section">' +
            '  <div class="inline-drawer-toggle inline-drawer-header vl-section-header">' +
            '    <b>Playback</b>' +
            '    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>' +
            '  </div>' +
            '  <div class="inline-drawer-content">' +
            '    <label for="vl_mode">What to read aloud</label>' +
            '    <select id="vl_mode" class="text_pole">' +
            '      <option value="dialogue">Dialogue only (quoted lines)</option>' +
            '      <option value="full">Full message (narration via a "Narrator" cast entry)</option>' +
            '    </select>' +
            '    <label for="vl_language">Language</label>' +
            '    <input id="vl_language" class="text_pole" type="text" placeholder="en" />' +
            '    <label class="checkbox_label" for="vl_quotetap">' +
            '      <input id="vl_quotetap" type="checkbox" />' +
            '      <span>Tap a quoted line to speak just that line</span>' +
            '    </label>' +
            '    <label class="checkbox_label" for="vl_autotag">' +
            '      <input id="vl_autotag" type="checkbox" />' +
            '      <span>Auto-run speaker/tone attribution on new messages</span>' +
            '    </label>' +
            '    <label class="checkbox_label" for="vl_stitch">' +
            '      <input id="vl_stitch" type="checkbox" />' +
            '      <span>Combine full-message playback into a single WAV (with download button)</span>' +
            '    </label>' +
            '    <label class="checkbox_label" for="vl_prefetch">' +
            '      <input id="vl_prefetch" type="checkbox" />' +
            '      <span>Prefetch the next voice line while the current one plays</span>' +
            '    </label>' +
            '    <div class="vl-hint">Keep prefetch off for local Chatterbox if playback stutters.</div>' +
            '  </div>' +
            '</div>' +
            '<div class="inline-drawer vl-section">' +
            '  <div class="inline-drawer-toggle inline-drawer-header vl-section-header">' +
            '    <b>Sidecar — speaker attribution</b>' +
            '    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>' +
            '  </div>' +
            '  <div class="inline-drawer-content">' +
            '    <label for="vl_tagprofile">Sidecar connection profile (speaker attribution)</label>' +
            '    <select id="vl_tagprofile" class="text_pole"></select>' +
            '    <div id="vl_sidecar_status" class="vl-hint">Sidecar: no call yet this session.</div>' +
            '    <div class="vl-nothink-box">' +
            '      <div class="vl-small-title">No-think for sidecar profile</div>' +
            '      <div id="vl_nothink_profile_hint" class="vl-hint">Select a sidecar profile first.</div>' +
            '      <label class="checkbox_label" for="vl_nothink_soft">' +
            '        <input id="vl_nothink_soft" type="checkbox" />' +
            '        <span>Soft: append <code>/no_think</code></span>' +
            '      </label>' +
            '      <label class="checkbox_label" for="vl_nothink_hard">' +
            '        <input id="vl_nothink_hard" type="checkbox" />' +
            '        <span>Hard: send <code>think=false</code> / <code>enable_thinking=false</code></span>' +
            '      </label>' +
            '    </div>' +
            '    <label for="vl_sidecar_tokens">Sidecar max tokens</label>' +
            '    <select id="vl_sidecar_tokens" class="text_pole">' +
            '      <option value="800">800 tokens</option>' +
            '      <option value="1500">1500 tokens</option>' +
            '      <option value="3000">3000 tokens</option>' +
            '      <option value="6000">6000 tokens</option>' +
            '    </select>' +
            '    <label class="checkbox_label" for="vl_force_json">' +
            '      <input id="vl_force_json" type="checkbox" />' +
            '      <span>Force JSON mode for sidecar when supported</span>' +
            '    </label>' +
            '    <div class="vl-hint">If the sidecar starts writing a dissertation in <code>reasoning</code>, keep this token cap low. Voice Loom falls back to deterministic attribution if the model still refuses JSON.</div>' +
            '    <label class="checkbox_label" for="vl_chatterbox_tags">' +
            '      <input id="vl_chatterbox_tags" type="checkbox" />' +
            '      <span>Send supported Chatterbox Turbo bracket tags in generated text</span>' +
            '    </label>' +
            '    <div id="vl_tags_hint" class="vl-hint"></div>' +
            '  </div>' +
            '</div>' +
            '<div class="inline-drawer vl-section">' +
            '  <div class="inline-drawer-toggle inline-drawer-header vl-section-header">' +
            '    <b>Connection</b>' +
            '    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>' +
            '  </div>' +
            '  <div class="inline-drawer-content">' +
            '    <label for="vl_provider">TTS provider</label>' +
            '    <select id="vl_provider" class="text_pole">' +
            '      <option value="voicebox">Voicebox</option>' +
            '      <option value="chatterbox_server">Chatterbox TTS Server</option>' +
            '    </select>' +
            '    <label for="vl_chatterbox_url" class="vl-chatterbox-server-only">Chatterbox TTS Server address</label>' +
            '    <input id="vl_chatterbox_url" class="text_pole vl-chatterbox-server-only" type="text" placeholder="http://localhost:8004" />' +
            '    <label for="vl_chatterbox_model" class="vl-chatterbox-server-only">Chatterbox model mode (match server)</label>' +
            '    <select id="vl_chatterbox_model" class="text_pole vl-chatterbox-server-only">' +
            '      <option value="chatterbox-turbo">Turbo</option>' +
            '      <option value="chatterbox">Original</option>' +
            '      <option value="chatterbox-multilingual">Multilingual</option>' +
            '    </select>' +
            '    <div class="vl-hint vl-chatterbox-server-only">Set this to match the model currently loaded in the Chatterbox server. Voice Loom does not restart or swap the server during playback.</div>' +
            '    <label for="vl_url" class="vl-voicebox-only">Voicebox address</label>' +
            '    <input id="vl_url" class="text_pole vl-voicebox-only" type="text" placeholder="http://localhost:17493" />' +
            '    <label for="vl_engine" class="vl-voicebox-only">Voicebox TTS engine</label>' +
            '    <select id="vl_engine" class="text_pole vl-voicebox-only">' +
            '      <option value="chatterbox_turbo">Chatterbox Turbo (English)</option>' +
            '      <option value="chatterbox">Chatterbox Multilingual</option>' +
            '      <option value="luxtts">LuxTTS</option>' +
            '      <option value="qwen">Qwen3-TTS</option>' +
            '      <option value="qwen_custom_voice">Qwen CustomVoice</option>' +
            '      <option value="tada">TADA</option>' +
            '      <option value="kokoro">Kokoro</option>' +
            '    </select>' +
            '    <label for="vl_qwen_size" class="vl-qwen-only">Qwen model size</label>' +
            '    <select id="vl_qwen_size" class="text_pole vl-qwen-only">' +
            '      <option value="0.6B">0.6B</option>' +
            '      <option value="1.7B">1.7B</option>' +
            '    </select>' +
            '    <div class="vl-hint vl-voicebox-only">Voice Loom sends this engine with every Voicebox generation request, so Voicebox should not fall back to Qwen unless you choose Qwen here.</div>' +
            '    <div class="vl-row">' +
            '      <div id="vl_test" class="menu_button">Test Connection</div>' +
            '      <div id="vl_status" class="vl-status"></div>' +
            '    </div>' +
            '  </div>' +
            '</div>' +
            '<div class="inline-drawer vl-section vl-chatterbox-server-only">' +
            '  <div class="inline-drawer-toggle inline-drawer-header vl-section-header">' +
            '    <b>Voice tuning (Chatterbox Server)</b>' +
            '    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>' +
            '  </div>' +
            '  <div class="inline-drawer-content">' +
            '    <div class="vl-hint">Slider values override the server defaults for Voice Loom generations only.</div>' +
            '    <label class="checkbox_label" for="vl_cb_split">' +
            '      <input id="vl_cb_split" type="checkbox" />' +
            '      <span>Use server text splitting for long lines</span>' +
            '    </label>' +
            '    <label class="vl-slider-label" for="vl_cb_chunk">Chunk size <span id="vl_cb_chunk_val" class="vl-slider-value"></span></label>' +
            '    <input id="vl_cb_chunk" class="vl-range" type="range" min="60" max="300" step="10" />' +
            '    <label class="checkbox_label" for="vl_dynamic_delivery">' +
            '      <input id="vl_dynamic_delivery" type="checkbox" />' +
            '      <span>Dynamic delivery (Original only): scale sliders per line from sidecar tone</span>' +
            '    </label>' +
            '    <div id="vl_dynamic_delivery_hint" class="vl-hint"></div>' +
            '    <label class="vl-slider-label" for="vl_cb_temperature">Temperature <span id="vl_cb_temperature_val" class="vl-slider-value"></span></label>' +
            '    <input id="vl_cb_temperature" class="vl-range" type="range" min="0" max="1.5" step="0.05" />' +
            '    <label class="vl-slider-label" for="vl_cb_exaggeration">Exaggeration <span id="vl_cb_exaggeration_val" class="vl-slider-value"></span></label>' +
            '    <input id="vl_cb_exaggeration" class="vl-range" type="range" min="0.25" max="2" step="0.05" />' +
            '    <label class="vl-slider-label" for="vl_cb_cfg_weight">CFG weight <span id="vl_cb_cfg_weight_val" class="vl-slider-value"></span></label>' +
            '    <input id="vl_cb_cfg_weight" class="vl-range" type="range" min="0.2" max="1" step="0.05" />' +
            '    <label class="vl-slider-label" for="vl_cb_speed">Speed <span id="vl_cb_speed_val" class="vl-slider-value"></span></label>' +
            '    <input id="vl_cb_speed" class="vl-range" type="range" min="0.25" max="4" step="0.05" />' +
            '    <label class="vl-slider-label" for="vl_cb_seed">Seed <span id="vl_cb_seed_val" class="vl-slider-value"></span></label>' +
            '    <input id="vl_cb_seed" class="vl-range" type="range" min="0" max="999999" step="1" />' +
            '  </div>' +
            '</div>' +
            '<div class="inline-drawer vl-section">' +
            '  <div class="inline-drawer-toggle inline-drawer-header vl-section-header">' +
            '    <b>Audio cache</b>' +
            '    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>' +
            '  </div>' +
            '  <div class="inline-drawer-content">' +
            '    <div class="vl-hint">Full-message playback keeps audio for the last 5 user messages and last 5 assistant messages. Tap-to-read keeps its own recent line cache.</div>' +
            '    <label for="vl_tap_cache_limit">Tap-to-read cached voice lines</label>' +
            '    <select id="vl_tap_cache_limit" class="text_pole">' +
            '      <option value="10">10 lines</option>' +
            '      <option value="15">15 lines</option>' +
            '    </select>' +
            '    <label class="checkbox_label vl-voicebox-only" for="vl_cleanup_history">' +
            '      <input id="vl_cleanup_history" type="checkbox" />' +
            '      <span>Delete Voicebox history entries after local caching</span>' +
            '    </label>' +
            '    <div class="vl-cache-tools">' +
            '      <div class="vl-small-title">Clear local audio cache for this chat</div>' +
            '      <div class="vl-row vl-wrap">' +
            '        <div id="vl_clear_user_cache" class="menu_button">Clear user message audio</div>' +
            '        <div id="vl_clear_assistant_cache" class="menu_button">Clear assistant message audio</div>' +
            '        <div id="vl_clear_tap_cache" class="menu_button">Clear tap-to-read lines</div>' +
            '        <div id="vl_clear_all_cache" class="menu_button vl-danger-button">Clear all Voice Loom audio</div>' +
            '      </div>' +
            '    </div>' +
            '  </div>' +
            '</div>' +
            '    </div>' +
            '  </div>' +
            '</div>';

        const target = $('#extensions_settings2').length ? $('#extensions_settings2') : $('#extensions_settings');
        target.append(html);

        const settings = getSettings();
        $('#vl_enabled').prop('checked', settings.enabled !== false);
        $('#vl_provider').val(settings.ttsProvider || DEFAULTS.ttsProvider);
        $('#vl_url').val(settings.voiceboxUrl);
        $('#vl_chatterbox_url').val(settings.chatterboxServerUrl || DEFAULTS.chatterboxServerUrl);
        $('#vl_chatterbox_model').val(chatterboxServerModel());
        setSliderValue('#vl_cb_chunk', '#vl_cb_chunk_val', settings.chatterboxServerChunkSize, DEFAULTS.chatterboxServerChunkSize);
        setSliderValue('#vl_cb_temperature', '#vl_cb_temperature_val', settings.chatterboxServerTemperature, DEFAULTS.chatterboxServerTemperature);
        setSliderValue('#vl_cb_exaggeration', '#vl_cb_exaggeration_val', settings.chatterboxServerExaggeration, DEFAULTS.chatterboxServerExaggeration);
        setSliderValue('#vl_cb_cfg_weight', '#vl_cb_cfg_weight_val', settings.chatterboxServerCfgWeight, DEFAULTS.chatterboxServerCfgWeight);
        setSliderValue('#vl_cb_speed', '#vl_cb_speed_val', settings.chatterboxServerSpeed, DEFAULTS.chatterboxServerSpeed);
        setSliderValue('#vl_cb_seed', '#vl_cb_seed_val', settings.chatterboxServerSeed, DEFAULTS.chatterboxServerSeed, true);
        $('#vl_dynamic_delivery').prop('checked', settings.dynamicDelivery === true);
        $('#vl_dynamic_delivery').on('change', function () {
            getSettings().dynamicDelivery = $(this).prop('checked');
            saveSettings();
        });
        $('#vl_engine').val(settings.ttsEngine || DEFAULTS.ttsEngine);
        $('#vl_qwen_size').val(settings.qwenModelSize || DEFAULTS.qwenModelSize);
        toggleProviderVisibility();
        $('#vl_mode').val(settings.mode);
        $('#vl_language').val(settings.language);
        $('#vl_quotetap').prop('checked', settings.quoteTap !== false);
        $('#vl_tap_cache_limit').val(String(settings.tapLineCacheLimit || DEFAULTS.tapLineCacheLimit));
        $('#vl_chatterbox_tags').prop('checked', settings.chatterboxTurboTags === true);
        $('#vl_autotag').prop('checked', settings.autoTag === true);
        $('#vl_stitch').prop('checked', settings.stitchFullMessage === true);
        $('#vl_stitch').on('change', function () {
            getSettings().stitchFullMessage = $(this).prop('checked');
            saveSettings();
        });
        $('#vl_prefetch').prop('checked', settings.prefetchNextSegment === true);
        $('#vl_prefetch').on('change', function () {
            getSettings().prefetchNextSegment = $(this).prop('checked');
            saveSettings();
        });
        $('#vl_cleanup_history').prop('checked', settings.cleanupVoiceboxHistory !== false);
        $('#vl_sidecar_tokens').val(String(settings.sidecarMaxTokens || DEFAULTS.sidecarMaxTokens));
        $('#vl_force_json').prop('checked', settings.forceSidecarJson !== false);
        renderTagProfileSelect();
        renderNoThinkControls();

        $('#vl_enabled').on('change', function () {
            const enabled = $(this).prop('checked');
            getSettings().enabled = enabled;
            saveSettings();
            if (!enabled) {
                stopPlayback();
                removeMessageButtons();
                toastr.info('Voice Loom disabled. Message speaker buttons are hidden.', 'Voice Loom');
            } else {
                refreshMessageButtons();
                toastr.success('Voice Loom enabled.', 'Voice Loom');
            }
        });

        $('#vl_provider').on('change', function () {
            const settings = getSettings();
            settings.ttsProvider = String($(this).val()) || DEFAULTS.ttsProvider;
            if (settings.ttsProvider === 'chatterbox_server') {
                settings.chatterboxServerModel = normalizeChatterboxServerModel(settings.chatterboxServerModel || DEFAULTS.chatterboxServerModel);
                settings.chatterboxTurboTags = settings.chatterboxServerModel === 'chatterbox-turbo';
            }
            $('#vl_chatterbox_model').val(chatterboxServerModel());
            $('#vl_chatterbox_tags').prop('checked', settings.chatterboxTurboTags === true);
            profiles = [];
            renderCast();
            toggleProviderVisibility();
            saveSettings();
        });
        $('#vl_url').on('input', function () {
            getSettings().voiceboxUrl = String($(this).val()).trim();
            saveSettings();
        });
        $('#vl_chatterbox_url').on('input', function () {
            getSettings().chatterboxServerUrl = String($(this).val()).trim();
            appliedChatterboxServerModelKey = '';
            saveSettings();
        });
        $('#vl_chatterbox_model').on('change', function () {
            const settings = getSettings();
            settings.chatterboxServerModel = normalizeChatterboxServerModel($(this).val());
            settings.chatterboxTurboTags = settings.chatterboxServerModel === 'chatterbox-turbo';
            $('#vl_chatterbox_tags').prop('checked', settings.chatterboxTurboTags === true);
            appliedChatterboxServerModelKey = '';
            toggleProviderVisibility();
            saveSettings();
            $('#vl_status').text('Voice Loom model mode set: ' + settings.chatterboxServerModel + '. Change/restart the actual Chatterbox server model separately if needed.');
        });
        $('#vl_cb_split').prop('checked', settings.chatterboxServerSplitText === true);
        $('#vl_cb_split').on('change', function () {
            getSettings().chatterboxServerSplitText = $(this).prop('checked');
            saveSettings();
        });
        bindSlider('#vl_cb_chunk', '#vl_cb_chunk_val', 'chatterboxServerChunkSize', false);
        bindSlider('#vl_cb_temperature', '#vl_cb_temperature_val', 'chatterboxServerTemperature', false);
        bindSlider('#vl_cb_exaggeration', '#vl_cb_exaggeration_val', 'chatterboxServerExaggeration', false);
        bindSlider('#vl_cb_cfg_weight', '#vl_cb_cfg_weight_val', 'chatterboxServerCfgWeight', false);
        bindSlider('#vl_cb_speed', '#vl_cb_speed_val', 'chatterboxServerSpeed', false);
        bindSlider('#vl_cb_seed', '#vl_cb_seed_val', 'chatterboxServerSeed', true);
        $('#vl_engine').on('change', function () {
            getSettings().ttsEngine = String($(this).val()) || DEFAULTS.ttsEngine;
            toggleQwenSizeVisibility();
            saveSettings();
        });
        $('#vl_qwen_size').on('change', function () {
            getSettings().qwenModelSize = String($(this).val()) || DEFAULTS.qwenModelSize;
            saveSettings();
        });
        $('#vl_mode').on('change', function () {
            getSettings().mode = String($(this).val());
            saveSettings();
        });
        $('#vl_language').on('input', function () {
            getSettings().language = String($(this).val()).trim() || 'en';
            saveSettings();
        });
        $('#vl_quotetap').on('change', function () {
            getSettings().quoteTap = $(this).prop('checked');
            saveSettings();
        });
        $('#vl_tap_cache_limit').on('change', function () {
            getSettings().tapLineCacheLimit = Number($(this).val()) || DEFAULTS.tapLineCacheLimit;
            saveSettings();
            pruneAudioDb().catch(function (err) { console.warn('[Voice Loom] audio cache prune failed:', err); });
        });
        $('#vl_chatterbox_tags').on('change', function () {
            getSettings().chatterboxTurboTags = $(this).prop('checked');
            saveSettings();
        });
        $('#vl_autotag').on('change', function () {
            getSettings().autoTag = $(this).prop('checked');
            saveSettings();
        });
        $('#vl_cleanup_history').on('change', function () {
            getSettings().cleanupVoiceboxHistory = $(this).prop('checked');
            saveSettings();
        });
        $('#vl_sidecar_tokens').on('change', function () {
            const value = Number($(this).val()) || DEFAULTS.sidecarMaxTokens;
            getSettings().sidecarMaxTokens = Math.max(256, Math.min(SIDECAR_MAX_TOKENS, value));
            saveSettings();
        });
        $('#vl_force_json').on('change', function () {
            getSettings().forceSidecarJson = $(this).prop('checked');
            saveSettings();
        });
        $('#vl_clear_user_cache').on('click', async function () {
            try {
                const count = await clearAudioCacheScope('user');
                toastr.success('Cleared ' + count + ' cached user message audio line(s).', 'Voice Loom');
            } catch (err) {
                console.error('[Voice Loom]', err);
                toastr.error(String(err && err.message ? err.message : err), 'Voice Loom');
            }
        });
        $('#vl_clear_assistant_cache').on('click', async function () {
            try {
                const count = await clearAudioCacheScope('assistant');
                toastr.success('Cleared ' + count + ' cached assistant message audio line(s).', 'Voice Loom');
            } catch (err) {
                console.error('[Voice Loom]', err);
                toastr.error(String(err && err.message ? err.message : err), 'Voice Loom');
            }
        });
        $('#vl_clear_tap_cache').on('click', async function () {
            try {
                const count = await clearAudioCacheScope('quote');
                toastr.success('Cleared ' + count + ' cached tap-to-read line(s).', 'Voice Loom');
            } catch (err) {
                console.error('[Voice Loom]', err);
                toastr.error(String(err && err.message ? err.message : err), 'Voice Loom');
            }
        });
        $('#vl_clear_all_cache').on('click', async function () {
            try {
                const ok = window.confirm ? window.confirm('Clear every Voice Loom cached audio blob in this browser, including legacy records from older builds?') : true;
                if (!ok) return;
                const count = await clearAudioCacheScope('all', true);
                toastr.success('Cleared ' + count + ' cached Voice Loom audio line(s).', 'Voice Loom');
            } catch (err) {
                console.error('[Voice Loom]', err);
                toastr.error(String(err && err.message ? err.message : err), 'Voice Loom');
            }
        });
        $('#vl_nothink_soft').on('change', function () {
            setNoThinkForCurrentProfile('soft', $(this).prop('checked'));
        });
        $('#vl_nothink_hard').on('change', function () {
            setNoThinkForCurrentProfile('hard', $(this).prop('checked'));
        });
        $('#vl_tagprofile').on('change', function () {
            getSettings().tagProfile = String($(this).val());
            saveSettings();
            renderNoThinkControls();
        });
        $('#vl_settings .inline-drawer-toggle').on('click', function () {
            renderTagProfileSelect();
            renderNoThinkControls();
        });
        $('#vl_test').on('click', testConnection);

        $('#vl_add_cast').on('click', function () {
            getCast().push({ name: '', aliases: '', profileId: '' });
            saveCast();
            renderCast();
        });

        $('#vl_add_fallbacks').on('click', function () {
            const reserved = ['Narrator', 'Fallback: Man', 'Fallback: Woman', 'Fallback: Boy', 'Fallback: Girl', 'Fallback'];
            const cast = getCast();
            let added = 0;
            reserved.forEach(function (name) {
                const exists = cast.some(function (e) {
                    return String((e && e.name) || '').trim().toLowerCase() === name.toLowerCase();
                });
                if (!exists) {
                    cast.push({ name: name, aliases: '', profileId: '' });
                    added++;
                }
            });
            saveCast();
            renderCast();
            toastr.info(added + ' reserved row(s) added. Assign a voice to each one you want active; empty rows stay inactive.');
        });

        $('#vl_seed_cast').on('click', function () {
            const cast = getCast();
            let added = 0;
            detectedNames().forEach(function (name) {
                if (!resolveVoice(name) && !cast.some(function (e) {
                    return String(e.name || '').trim().toLowerCase() === name.toLowerCase();
                })) {
                    cast.push({ name: name, aliases: '', profileId: '' });
                    added++;
                }
            });
            saveCast();
            renderCast();
            toastr.info(added + ' name(s) added from this chat.');
        });

        $(document).on('input', '.vl-cast-name', function () {
            const idx = Number($(this).closest('.vl-cast-row').attr('data-idx'));
            const cast = getCast();
            if (cast[idx]) { cast[idx].name = String($(this).val()); saveCast(); }
        });
        $(document).on('input', '.vl-cast-aliases', function () {
            const idx = Number($(this).closest('.vl-cast-row').attr('data-idx'));
            const cast = getCast();
            if (cast[idx]) { cast[idx].aliases = String($(this).val()); saveCast(); }
        });
        $(document).on('change', '.vl-cast-voice', function () {
            const idx = Number($(this).closest('.vl-cast-row').attr('data-idx'));
            const cast = getCast();
            if (cast[idx]) { cast[idx].profileId = String($(this).val()); saveCast(); }
        });
        $(document).on('click', '.vl-cast-remove', function () {
            const idx = Number($(this).closest('.vl-cast-row').attr('data-idx'));
            const cast = getCast();
            if (cast[idx]) { cast.splice(idx, 1); saveCast(); renderCast(); }
        });
    }

    async function quietConnect(retryLeft) {
        if (!isExtensionEnabled()) {
            $('#vl_status').text('Disabled.');
            return;
        }
        try {
            profiles = await fetchProfiles();
            $('#vl_status').text('Connected \u2014 ' + profiles.length + ' voice(s) found.');
            renderCast();
            console.log('[Voice Loom] auto-connected, ' + profiles.length + ' profile(s)');
        } catch (err) {
            if (retryLeft > 0) {
                setTimeout(function () { quietConnect(retryLeft - 1); }, 10000);
            } else {
                $('#vl_status').text('Not connected \u2014 open Voicebox, then press Test Connection.');
                console.warn('[Voice Loom] auto-connect failed', err);
            }
        }
    }

    async function testConnection() {
        const status = $('#vl_status');
        status.text('Connecting\u2026');
        try {
            profiles = await fetchProfiles();
            status.text('Connected \u2014 ' + profiles.length + ' voice(s) found.');
            toastr.success('Selected TTS provider connected. ' + profiles.length + ' voice profile(s) available.');
            renderCast();
        } catch (err) {
            console.error('[Voice Loom]', err);
            status.text('Connection failed.');
            toastr.error(
                'Could not reach the selected TTS provider. Check that the app/server is open, the API server is on, ' +
                'and that SillyTavern\u2019s address was added to VOICEBOX_CORS_ORIGINS (see README).',
                'Voice Loom'
            );
        }
    }

    // ---------------------------------------------------------------
    // Init
    // ---------------------------------------------------------------

    function buildPlayer() {
        const html =
            '<div id="vl_player" style="display:none">' +
            '  <div id="vl_p_back" class="vl-p-btn fa-solid fa-backward-step" title="Rewind / previous segment"></div>' +
            '  <div id="vl_p_playpause" class="vl-p-btn fa-solid fa-pause" title="Pause / resume"></div>' +
            '  <div id="vl_p_fwd" class="vl-p-btn fa-solid fa-forward-step" title="Next segment"></div>' +
            '  <input id="vl_p_seek" type="range" min="0" max="100" value="0" />' +
            '  <div id="vl_p_label">0 / 0</div>' +
            '  <a id="vl_p_download" class="vl-p-btn fa-solid fa-download" title="Download this message as WAV" style="display:none"></a>' +
            '  <div id="vl_p_stop" class="vl-p-btn fa-solid fa-xmark" title="Stop"></div>' +
            '</div>';
        const target = $('#movingDivs').length ? $('#movingDivs') : $('body');
        target.append(html);

        $('#vl_p_playpause').on('click', function () {
            if (!currentAudio) return;
            if (currentAudio.paused) {
                currentAudio.play();
                $(this).removeClass('fa-play').addClass('fa-pause');
            } else {
                currentAudio.pause();
                $(this).removeClass('fa-pause').addClass('fa-play');
            }
        });
        $('#vl_p_back').on('click', function () {
            if (!currentAudio) return;
            if (currentAudio.currentTime > 2 || playerIndex === 0) {
                currentAudio.currentTime = 0;
            } else if (playerResolve) {
                playerResolve({ action: 'jump', to: playerIndex - 1 });
            }
        });
        $('#vl_p_fwd').on('click', function () {
            if (playerResolve) playerResolve({ action: 'jump', to: playerIndex + 1 });
        });
        $('#vl_p_stop').on('click', function () {
            stopPlayback();
        });
        $('#vl_p_seek').on('mousedown touchstart', function () { seekDragging = true; });
        $('#vl_p_seek').on('change', function () {
            if (currentAudio && currentAudio.duration) {
                currentAudio.currentTime = (Number($(this).val()) / 100) * currentAudio.duration;
            }
            seekDragging = false;
        });
    }

    jQuery(function () {
        runMigrations();
        buildSettingsPanel();
        buildPlayer();
        refreshMessageButtons();

        $(document).on('click', '.vl-speak', onSpeakClicked);

        $(document).on('click', '#chat .mes_text q', function (e) {
            if (!isExtensionEnabled()) return;
            if (!getSettings().quoteTap) return;
            if (window.getSelection && String(window.getSelection())) return;
            e.stopPropagation();
            const mesId = Number($(this).closest('.mes').attr('mesid'));
            if (Number.isNaN(mesId)) return;
            if (currentQuoteEl === this) {
                stopPlayback();
                return;
            }
            stopPlayback();
            speakQuote(mesId, this);
        });

        const c = cx();
        const events = c.eventTypes || c.event_types || {};
        const rebuild = function () {
            stopPlayback();
            refreshMessageButtons();
            renderCast();
        };
        if (events.CHAT_CHANGED) c.eventSource.on(events.CHAT_CHANGED, rebuild);
        if (events.CHARACTER_MESSAGE_RENDERED) c.eventSource.on(events.CHARACTER_MESSAGE_RENDERED, function () {
            refreshMessageButtons();
            if (!isExtensionEnabled()) return;
            pruneCaches();
            const settings = getSettings();
            if (settings.autoTag && settings.tagProfile) {
                const lastId = cx().chat.length - 1;
                const names = castNames();
                const wantsTags = shouldUseChatterboxTags();
                if (lastId >= 0 && shouldRunAttributionSidecar(names, wantsTags)) {
                    ensureAttribution(lastId).catch(function (err) {
                        console.warn('[Voice Loom] auto-tag skipped:', err && err.message);
                    });
                }
            }
        });
        if (events.USER_MESSAGE_RENDERED) c.eventSource.on(events.USER_MESSAGE_RENDERED, function () { refreshMessageButtons(); if (isExtensionEnabled()) pruneCaches(); });
        if (events.MESSAGE_SWIPED) c.eventSource.on(events.MESSAGE_SWIPED, refreshMessageButtons);

        setTimeout(function () { quietConnect(2); }, 2000);

        console.log('[Voice Loom] v0.8.4 loaded');
    });
})();
