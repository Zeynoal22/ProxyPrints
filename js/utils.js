// ── utils.js ─────────────────────────────────────────────────────────────────
// Pure helpers: string normalization, fetch with retry, image extraction,
// concurrency limiter. No DOM access, no global state.

const LANG_NAMES = { en: 'EN', es: 'ES', fr: 'FR', de: 'DE', it: 'IT', pt: 'PT', ja: 'JA', ko: 'KO', ru: 'RU', zhs: 'ZHS', zht: 'ZHT', ph: 'PH' };
// LRU cache para blobs de imagen: evita consumo de memoria ilimitado en sesiones
// largas. Máximo 200 entradas; cuando se supera, descarta las más antiguas.
const IMAGE_BLOB_CACHE_LIMIT = 200;
const imageBlobCache = new Map();
function blobCacheGet(url) {
    if (!imageBlobCache.has(url)) return undefined;
    // Mover al final (más reciente) — LRU
    const val = imageBlobCache.get(url);
    imageBlobCache.delete(url);
    imageBlobCache.set(url, val);
    return val;
}
function blobCacheSet(url, blob) {
    if (imageBlobCache.has(url)) imageBlobCache.delete(url);
    imageBlobCache.set(url, blob);
    if (imageBlobCache.size > IMAGE_BLOB_CACHE_LIMIT) {
        // Eliminar la entrada más antigua (primera del Map)
        imageBlobCache.delete(imageBlobCache.keys().next().value);
    }
}

// ── Icon system ───────────────────────────────────────────────────────────────
// One consistent set of stroke-based SVG icons (24x24 viewBox, round caps,
// currentColor) replacing emoji/pictograph glyphs across the UI. Matches the
// stroke weight already used by the action-bar SVGs in index.html.
const ICON_PATHS = {
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>',
    moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
    card: '<rect x="4" y="2" width="16" height="20" rx="2"/><path d="M8 7h8M8 11h5"/>',
    warning: '<path d="M12 9v4M12 17h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>',
    eye: '<path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/>',
    'eye-off': '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 11 7 11 7a13.16 13.16 0 0 1-1.67 2.68M6.61 6.61C3.35 8.36 1 12 1 12s4 7 11 7a10.44 10.44 0 0 0 5.39-1.61M1 1l22 22"/>',
    lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    unlock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.2-2.4"/>',
    brush: '<path d="M7 21c-2 0-3-1-3-3 1 0 2-1 2-2 0-2 1-3 3-3s3 1 3 3-1 3-3 3c-1 0-1.5.5-2 2z"/><path d="M9.5 13.5 19 4a1.4 1.4 0 0 1 2 2l-9.5 9.5"/>',
    eraser: '<path d="M18 13 9 22H4l-1.5-1.5a2 2 0 0 1 0-2.8L13 7.2a2 2 0 0 1 2.8 0l2.2 2.2a2 2 0 0 1 0 2.8L12 18"/><path d="M8 22h12"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-3-6.7M21 3v6h-6"/>',
    link: '<path d="M9 17H7A5 5 0 0 1 7 7h2M15 7h2a5 5 0 1 1 0 10h-2M8 12h8"/>',
    pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    move: '<path d="M5 9l-3 3 3 3M9 5l3-3 3 3M15 19l-3 3-3-3M19 9l3 3-3 3M2 12h20M12 2v20"/>',
    help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
};
function svgIcon(name, size) {
    size = size || 15;
    const inner = ICON_PATHS[name];
    if (!inner) return '';
    return `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
}

// ── HTML escaping ─────────────────────────────────────────────────────────────
// Úsala siempre que insertes datos externos (nombres de cartas, mensajes de
// error de Scryfall, etc.) en innerHTML para evitar XSS.
function escHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
function normalizeCardName(name) {
    return String(name).normalize('NFKD')
        .replace(/[''`´]/g, "'")
        .replace(/[\u2010-\u2015\u2212]/g, "-")
        .replace(/\s*\/\/\s*/g, " // ")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
}

// ── Sanitize a card name for use in Scryfall API queries ──────────────────────
// Convierte comillas/guiones tipográficos a sus equivalentes ASCII para que
// fuzzy/named/search no devuelvan 404 (lo cual aparece como error CORS en consola).
function sanitizeNameForApi(name) {
    return String(name).normalize('NFKD')
        .replace(/[''`´]/g, "'")
        .replace(/[""]/g, '"')
        .replace(/[\u2010-\u2015\u2212]/g, "-")
        .trim();
}

// ── Image URL extraction ──────────────────────────────────────────────────────
function extractImageUrl(data, size = 'normal') {
    if (data.image_uris && data.image_uris[size]) return data.image_uris[size];
    if (data.card_faces?.[0]?.image_uris?.[size]) return data.card_faces[0].image_uris[size];
    return null;
}

function extractFace2Url(data, size = 'normal') {
    if (data.card_faces?.length >= 2 && data.card_faces[1]?.image_uris?.[size]) {
        return data.card_faces[1].image_uris[size];
    }
    return null;
}

function extractFace2Name(data) {
    if (data.card_faces?.length >= 2) return data.card_faces[1].name || null;
    return null;
}

function hasValidImage(card) {
    if (!card) return false;
    const s = card.image_status;
    if (s === 'placeholder' || s === 'missing') return false;
    return !!extractImageUrl(card, 'small');
}

// ── Fetch helpers ─────────────────────────────────────────────────────────────
async function fetchWithRetry(url, opts = {}, retries = 3, baseDelay = 500, timeoutMs = 15000) {
    const externalSignal = opts.signal;
    for (let attempt = 0; attempt <= retries; attempt++) {
        if (externalSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const timeoutCtrl = new AbortController();
        const timer = setTimeout(() => timeoutCtrl.abort(), timeoutMs * (attempt + 1));
        const onExtAbort = () => timeoutCtrl.abort();
        if (externalSignal) externalSignal.addEventListener('abort', onExtAbort, { once: true });
        try {
            const res = await fetch(url, { ...opts, signal: timeoutCtrl.signal });
            clearTimeout(timer);
            if (externalSignal) externalSignal.removeEventListener('abort', onExtAbort);
            if (res.status === 429) {
                const retryAfter = parseInt(res.headers.get('Retry-After') || '0', 10);
                const wait = retryAfter > 0 ? retryAfter * 1000 + 500 : baseDelay * Math.pow(2, attempt);
                await new Promise(r => setTimeout(r, wait));
                continue;
            }
            return res;
        } catch (e) {
            clearTimeout(timer);
            if (externalSignal) externalSignal.removeEventListener('abort', onExtAbort);
            if (externalSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
            if (attempt === retries) throw e;
            await new Promise(r => setTimeout(r, baseDelay * Math.pow(2, attempt)));
        }
    }
}

async function fetchImageBlob(url, retries = 3, timeoutMs = 20000) {
    const cached = blobCacheGet(url);
    if (cached) return cached;
    const fetchUrl = url + (url.includes('?') ? '&' : '?') + '_cb=' + Date.now();
    for (let attempt = 0; attempt <= retries; attempt++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetch(fetchUrl, { signal: ctrl.signal });
            clearTimeout(timer);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const blob = await res.blob();
            blobCacheSet(url, blob);
            return blob;
        } catch (e) {
            clearTimeout(timer);
            if (attempt === retries) throw new Error('Could not download image: ' + e.message);
            await new Promise(r => setTimeout(r, 500 * Math.pow(2, attempt)));
        }
    }
}

// ── Concurrency limiter ───────────────────────────────────────────────────────
async function runWithConcurrency(tasks, limit) {
    const results = [];
    let idx = 0;
    async function worker() {
        while (idx < tasks.length) {
            const i = idx++;
            results[i] = await tasks[i]();
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
    return results;
}
