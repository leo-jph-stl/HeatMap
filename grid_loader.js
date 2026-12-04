// Lädt die globalen Gitterdaten (Temperatur, Einstrahlung, Wolken) Zeitschritt für Zeitschritt.
// Format siehe pack_grid_data.js: <layer>_index.json + <layer>_data.bin (gzip-Blöcke, HTTP-Range).
// Beim Start wird nur der aktuelle Zeitschritt je Ebene geladen (~2 MB statt ~70 MB); weitere Schritte
// kommen bei Bedarf (Zeitleiste, Vorhersage-Popup, PV-Berechnung) nach. Bis ein Schritt da ist, zeigt
// er die Werte des nächstgelegenen geladenen Schritts (Persistenz-Näherung), damit nichts abstürzt.
(function () {
    'use strict';
    const LAYERS = ['temp', 'solar', 'cloud'];
    const PREFETCH_AROUND_ACTIVE = 2;   // Schritte beiderseits des angezeigten Zeitpunkts
    const gridLayers = {};              // layer -> { layer, index, steps[], loadedCount, queue }
    const status = { loaded: 0, total: 0, complete: false };
    window.gridLayers = gridLayers;
    window.gridStatus = status;

    function stepTimeMs(s) { return s.timeMs || Date.parse(s.timestamp) || 0; }

    function nowIndex(steps) {
        const now = Date.now();
        let best = 0, bestD = Infinity;
        steps.forEach((s, i) => { const d = Math.abs(stepTimeMs(s) - now); if (d < bestD) { bestD = d; best = i; } });
        return best;
    }

    function nearestLoaded(L, i) {
        for (let d = 0; d < L.steps.length; d++) {
            const a = L.steps[i - d], b = L.steps[i + d];
            if (a && a.loaded) return a;
            if (b && b.loaded) return b;
        }
        return null;
    }

    function makeLayer(layer, index) {
        const L = { layer, index, steps: [], loadedCount: 0, wantAll: false, running: false };
        const header = { nx: index.nx, ny: index.ny, dx: index.dx, dy: index.dy, la1: index.la1, lo1: index.lo1 };
        L.steps = index.steps.map((s, i) => {
            const st = { hour: s.hour, timestamp: s.timestamp, timeMs: stepTimeMs(s), header, scale: index.scale, loaded: false, _data: null, _idx: i, _p: null };
            Object.defineProperty(st, 'data', {
                enumerable: true, configurable: true,
                get() { if (st._data) return st._data; const n = nearestLoaded(L, i); return n ? n._data : null; },
                set(v) { st._data = v; }
            });
            return st;
        });
        return L;
    }

    async function fetchStep(L, i) {
        const st = L.index.steps[i];
        const url = `${L.layer}_data.bin?_v=${L.index.version || ''}`;
        const res = await fetch(url, { headers: { Range: `bytes=${st.offset}-${st.offset + st.length - 1}` } });
        if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const block = res.status === 206 ? new Uint8Array(buf) : new Uint8Array(buf, st.offset, st.length);
        const raw = new Uint8Array(await new Response(new Blob([block]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
        const pts = L.index.pts;
        if (raw.length !== pts * 2) throw new Error(`${L.layer} Schritt ${i}: ${raw.length} Bytes statt ${pts * 2}`);
        const out = new Int16Array(pts);
        for (let k = 0; k < pts; k++) out[k] = (raw[pts + k] << 8) | raw[k];
        return out;
    }

    let wantAllFlag = false;
    let refreshTimer = null;
    function scheduleRefresh() {
        if (refreshTimer) return;
        refreshTimer = setTimeout(() => {
            refreshTimer = null;
            if (typeof window.updateActiveData === 'function') window.updateActiveData();
        }, 250);
    }

    function loadStep(L, i) {
        const st = L.steps[i];
        if (!st || st.loaded) return Promise.resolve();
        if (st._p) return st._p;
        st._p = (async () => {
            let lastErr;
            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    st._data = await fetchStep(L, i);
                    st.loaded = true;
                    L.loadedCount++;
                    status.loaded++;
                    scheduleRefresh();
                    return;
                } catch (e) { lastErr = e; await new Promise(r => setTimeout(r, 400 * (attempt + 1))); }
            }
            console.error('Zeitschritt konnte nicht geladen werden:', L.layer, i, lastErr);
        })().finally(() => { st._p = null; });
        return st._p;
    }

    // Reihenfolge: aktueller Schritt, dann abwechselnd vorwärts/rückwärts.
    function orderAround(n, center) {
        const out = [center];
        for (let d = 1; out.length < n; d++) {
            if (center + d < n) out.push(center + d);
            if (center - d >= 0) out.push(center - d);
        }
        return out;
    }

    function checkComplete() {
        if (status.complete) return;
        if (!LAYERS.every(l => gridLayers[l] && gridLayers[l].loadedCount === gridLayers[l].steps.length)) return;
        status.complete = true;
        window.dispatchEvent(new CustomEvent('griddatacomplete'));
    }

    // Lädt alle noch fehlenden Schritte einer Ebene (sequenziell, 3 Ebenen laufen parallel).
    async function runAll(L) {
        if (L.running) return;
        L.running = true;
        for (const i of orderAround(L.steps.length, nowIndex(L.steps))) await loadStep(L, i);
        L.running = false;
        checkComplete();
    }

    // Wird von Funktionen aufgerufen, die viele Zeitschritte brauchen (Vorhersage-Popup, PV-Rechnung).
    window.gridWantAll = function () {
        wantAllFlag = true;
        if (status.complete) return;
        LAYERS.forEach(l => { if (gridLayers[l] && !gridLayers[l].wantAll) { gridLayers[l].wantAll = true; runAll(gridLayers[l]); } });
    };

    // Stellt sicher, dass die Schritte [a, b] einer Ebene geladen sind. Fehlt etwas, wird nachgeladen und
    // danach einmal onReady aufgerufen (z.B. um ein Popup neu zu zeichnen). Rückgabe: true, wenn etwas fehlte.
    window.gridEnsureRange = function (layer, a, b, onReady) {
        const L = gridLayers[layer];
        if (!L) return false;
        const lo = Math.max(0, Math.min(a, b)), hi = Math.min(L.steps.length - 1, Math.max(a, b));
        const missing = [];
        for (let i = lo; i <= hi; i++) if (!L.steps[i].loaded) missing.push(i);
        if (!missing.length) return false;
        (async () => {
            for (const i of missing) await loadStep(L, i);
            checkComplete();
            if (typeof onReady === 'function') onReady();
        })();
        return true;
    };

    // Wird beim Anzeigen eines Zeitpunkts aufgerufen: holt die Schritte rund um den aktiven Index.
    window.gridNoteActive = function (layer, idx0, idx1) {
        const L = gridLayers[layer];
        if (!L) return;
        const lo = Math.max(0, Math.min(idx0, idx1) - PREFETCH_AROUND_ACTIVE);
        const hi = Math.min(L.steps.length - 1, Math.max(idx0, idx1) + PREFETCH_AROUND_ACTIVE);
        for (let i = lo; i <= hi; i++) if (!L.steps[i].loaded) loadStep(L, i);
    };

    // Texturen erst beim ersten Zugriff bauen; ein noch nicht geladener Schritt liefert die Textur des
    // nächstgelegenen geladenen Schritts. build(step) erzeugt die Textur (liegt in der App).
    window.gridMakeTextureArray = function (layer, build) {
        const L = gridLayers[layer];
        const n = L.steps.length;
        const cache = new Array(n).fill(null);
        const arr = new Array(n).fill(null);
        for (let i = 0; i < n; i++) {
            Object.defineProperty(arr, i, {
                enumerable: true, configurable: true,
                get() {
                    const src = L.steps[i].loaded ? L.steps[i] : nearestLoaded(L, i);
                    if (!src) return null;
                    const j = src._idx;
                    if (!cache[j]) cache[j] = build(src);
                    return cache[j];
                }
            });
        }
        arr.disposeAll = () => { cache.forEach(t => { if (t && t.dispose) t.dispose(); }); cache.fill(null); };
        return arr;
    };

    async function fetchIndex(layer, bust) {
        const res = await fetch(`${layer}_index.json${bust ? '?_t=' + bust : ''}`, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`${layer}_index.json: HTTP ${res.status}`);
        return res.json();
    }

    function publish(layer, L) {
        gridLayers[layer] = L;
        window[layer + 'Data'] = L.steps;
        if (layer === 'temp') {
            window.tempMetadata = { nx: L.index.nx, ny: L.index.ny, dx: L.index.dx, dy: L.index.dy, la1: L.index.la1, lo1: L.index.lo1, scale: L.index.scale };
        }
    }

    // Start: Index + aktueller Zeitschritt jeder Ebene. Die App startet danach.
    window.gridDataReady = (async () => {
        const indexes = await Promise.all(LAYERS.map(l => fetchIndex(l)));
        status.total = indexes.reduce((s, ix) => s + ix.steps.length, 0);
        LAYERS.forEach((l, k) => publish(l, makeLayer(l, indexes[k])));
        await Promise.all(LAYERS.map(l => loadStep(gridLayers[l], nowIndex(gridLayers[l].steps))));
    })().catch(e => { console.error('Gitterdaten konnten nicht geladen werden:', e); });

    // Live-Aktualisierung einer Ebene (neuer GFS-Lauf): neuer Index, aktueller Schritt zuerst.
    window.gridReloadLayer = async function (layer) {
        const L = makeLayer(layer, await fetchIndex(layer, Date.now()));
        await loadStep(L, nowIndex(L.steps));
        publish(layer, L);
        status.complete = false;
        status.loaded = LAYERS.reduce((s, l) => s + gridLayers[l].loadedCount, 0);
        if (wantAllFlag) { L.wantAll = true; runAll(L); }
    };
})();
