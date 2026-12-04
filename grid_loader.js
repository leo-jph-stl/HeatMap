// Laedt die globalen Gitterdaten (Temperatur, Einstrahlung, Wolken) Zeitschritt fuer Zeitschritt.
// Format siehe pack_grid_data.js: <layer>_index.json + <layer>_data.bin (gzip-Bloecke, HTTP-Range) auf dem
// feinen 0.25deg-Gitter, dazu <layer>_c_index.json + <layer>_c_data.bin auf dem groben 0.5deg-Gitter.
// Standard ist das grobe Gitter (~0.2 MB je Schritt statt ~0.6 MB); es wird in der App auf das feine Raster
// interpoliert, damit Texturen und Shader unveraendert bleiben. Erst wenn man naeher heranzoomt
// (gridNoteZoom) oder ein Vorhersage-Popup offen ist, kommen die feinen Schritte nach.
// Fehlt das grobe Level (aeltere Daten), laeuft alles wie bisher nur auf dem feinen Gitter.
(function () {
    'use strict';
    const LAYERS = ['temp', 'solar', 'cloud'];
    const PREFETCH_AROUND_ACTIVE = 2;   // Schritte beiderseits des angezeigten Zeitpunkts
    const KEEP_FINE_AROUND_ACTIVE = 8;  // feine Schritte weiter weg vom aktiven Zeitpunkt werden wieder freigegeben
    const DETAIL_DISTANCE = 200;        // Kameraabstand (Erdradius = 100), unter dem das feine Gitter geladen wird
    const UPSAMPLED_CACHE = 16;         // so viele auf fein hochgerechnete Schritte je Ebene bleiben im Speicher
    const gridLayers = {};              // layer -> { layer, index, cindex, steps[], loadedCount, ... }
    const status = { loaded: 0, total: 0, complete: false };
    let detail = false;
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

    // 0.5deg -> 0.25deg: Knoten bleiben exakt, dazwischen wird linear interpoliert (wie die GPU-Filterung).
    function upsample2(c, cnx, cny, nx, ny) {
        const out = new Int16Array(nx * ny);
        for (let r = 0; r < ny; r++) {
            const r0 = r >> 1, r1 = Math.min(r0 + 1, cny - 1), oddR = r & 1;
            for (let x = 0; x < nx; x++) {
                const x0 = x >> 1, x1 = (x0 + 1) % cnx, oddX = x & 1;
                const a = c[r0 * cnx + x0];
                let v;
                if (!oddR && !oddX) v = a;
                else if (!oddR) v = (a + c[r0 * cnx + x1] + 1) >> 1;
                else if (!oddX) v = (a + c[r1 * cnx + x0] + 1) >> 1;
                else v = (a + c[r0 * cnx + x1] + c[r1 * cnx + x0] + c[r1 * cnx + x1] + 2) >> 2;
                out[r * nx + x] = v;
            }
        }
        return out;
    }

    function makeLayer(layer, index, cindex) {
        const L = { layer, index, cindex: cindex || null, steps: [], loadedCount: 0, wantAll: false, running: false, upList: [], active: [0, 0] };
        const header = { nx: index.nx, ny: index.ny, dx: index.dx, dy: index.dy, la1: index.la1, lo1: index.lo1 };
        L.steps = index.steps.map((s, i) => {
            const st = { hour: s.hour, timestamp: s.timestamp, timeMs: stepTimeMs(s), header, scale: index.scale,
                loaded: false, fineLoaded: false, pinned: false, _data: null, _cdata: null, _up: null, _ver: 0, _idx: i, _p: null, _pf: null };
            Object.defineProperty(st, 'data', {
                enumerable: true, configurable: true,
                get() {
                    if (st._data) return st._data;
                    if (st._cdata) {
                        if (!st._up) {
                            st._up = upsample2(st._cdata, L.cindex.nx, L.cindex.ny, index.nx, index.ny);
                            L.upList.push(st);
                            while (L.upList.length > UPSAMPLED_CACHE) { const old = L.upList.shift(); if (old !== st) old._up = null; }
                        }
                        return st._up;
                    }
                    const n = nearestLoaded(L, i);
                    return n && n !== st ? n.data : null;
                },
                set(v) { st._data = v; st._ver++; }
            });
            return st;
        });
        return L;
    }

    async function fetchRange(layer, ix, prefix, i) {
        const st = ix.steps[i];
        const url = `${layer}${prefix}_data.bin?_v=${ix.version || ''}`;
        const res = await fetch(url, { headers: { Range: `bytes=${st.offset}-${st.offset + st.length - 1}` } });
        if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const block = res.status === 206 ? new Uint8Array(buf) : new Uint8Array(buf, st.offset, st.length);
        const raw = new Uint8Array(await new Response(new Blob([block]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
        const pts = ix.pts;
        if (raw.length !== pts * 2) throw new Error(`${layer}${prefix} Schritt ${i}: ${raw.length} Bytes statt ${pts * 2}`);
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

    function markLoaded(L, st) {
        if (st.loaded) return;
        st.loaded = true;
        L.loadedCount++;
        status.loaded++;
    }

    async function withRetry(what, fn) {
        let lastErr;
        for (let attempt = 0; attempt < 3; attempt++) {
            try { return await fn(); } catch (e) { lastErr = e; await new Promise(r => setTimeout(r, 400 * (attempt + 1))); }
        }
        console.error('Zeitschritt konnte nicht geladen werden:', what, lastErr);
        return null;
    }

    // Standard-Level eines Schritts: grob, sonst fein.
    function loadStep(L, i) {
        const st = L.steps[i];
        if (!st || st.loaded) return Promise.resolve();
        if (!L.cindex) return loadFine(L, i);
        if (st._p) return st._p;
        st._p = (async () => {
            const d = await withRetry(`${L.layer} grob ${i}`, () => fetchRange(L.layer, L.cindex, '_c', i));
            if (d && !st.loaded) { st._cdata = d; markLoaded(L, st); scheduleRefresh(); }
        })().finally(() => { st._p = null; });
        return st._p;
    }

    // Feines 0.25deg-Level eines Schritts.
    function loadFine(L, i) {
        const st = L.steps[i];
        if (!st || st.fineLoaded) return Promise.resolve();
        if (st._pf) return st._pf;
        st._pf = (async () => {
            const d = await withRetry(`${L.layer} fein ${i}`, () => fetchRange(L.layer, L.index, '', i));
            if (d) { st._data = d; st._ver++; st.fineLoaded = true; st._up = null; markLoaded(L, st); scheduleRefresh(); }
        })().finally(() => { st._pf = null; });
        return st._pf;
    }

    // Reihenfolge: aktueller Schritt, dann abwechselnd vorwaerts/rueckwaerts.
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

    // Laedt alle noch fehlenden Schritte einer Ebene (sequenziell, 3 Ebenen laufen parallel) - im Standard-Level.
    async function runAll(L) {
        if (L.running) return;
        L.running = true;
        for (const i of orderAround(L.steps.length, nowIndex(L.steps))) await loadStep(L, i);
        L.running = false;
        checkComplete();
    }

    // Wird von Funktionen aufgerufen, die viele Zeitschritte brauchen (PV-Rechnung, Zeitleisten-Interpolation).
    window.gridWantAll = function () {
        wantAllFlag = true;
        if (status.complete) return;
        LAYERS.forEach(l => { if (gridLayers[l] && !gridLayers[l].wantAll) { gridLayers[l].wantAll = true; runAll(gridLayers[l]); } });
    };

    // Stellt sicher, dass die Schritte [a, b] einer Ebene geladen sind. Mit opts.fine im feinen Level (und
    // vor dem Freigeben geschuetzt, z.B. fuer Vorhersage-Popups). Fehlt etwas, wird nachgeladen und danach
    // einmal onReady aufgerufen. Rueckgabe: true, wenn etwas fehlte.
    window.gridEnsureRange = function (layer, a, b, onReady, opts) {
        const L = gridLayers[layer];
        if (!L) return false;
        const fine = !!(opts && opts.fine) && !!L.cindex;
        const lo = Math.max(0, Math.min(a, b)), hi = Math.min(L.steps.length - 1, Math.max(a, b));
        const missing = [];
        for (let i = lo; i <= hi; i++) {
            if (fine) L.steps[i].pinned = true;
            if (fine ? !L.steps[i].fineLoaded : !L.steps[i].loaded) missing.push(i);
        }
        if (!missing.length) return false;
        (async () => {
            for (const i of missing) { if (fine) await loadFine(L, i); else await loadStep(L, i); }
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
        L.active = [Math.min(idx0, idx1), Math.max(idx0, idx1)];
        for (let i = lo; i <= hi; i++) if (!L.steps[i].loaded) loadStep(L, i);
        if (detail && L.cindex) {
            for (let i = Math.min(idx0, idx1); i <= Math.max(idx0, idx1); i++) loadFine(L, i);
            for (let i = lo; i <= hi; i++) loadFine(L, i);
            // weit entfernte feine Schritte wieder freigeben (das grobe Level bleibt)
            const keepLo = lo - KEEP_FINE_AROUND_ACTIVE, keepHi = hi + KEEP_FINE_AROUND_ACTIVE;
            L.steps.forEach((st, i) => {
                if (st.fineLoaded && !st.pinned && (i < keepLo || i > keepHi) && st._cdata) {
                    st._data = null; st.fineLoaded = false; st._ver++;
                }
            });
        }
    };

    // Feines Gitter einschalten (nach dem Heranzoomen). Bleibt danach an.
    window.gridSetDetail = function (on) {
        on = !!on;
        if (on === detail) return;
        detail = on;
        if (detail) LAYERS.forEach(l => { const L = gridLayers[l]; if (L) window.gridNoteActive(l, L.active[0], L.active[1]); });
    };

    // Von der App bei jeder Kamerabewegung aufgerufen (Kameraabstand zum Erdmittelpunkt, Erdradius = 100).
    window.gridNoteZoom = function (dist) { if (!detail && dist < DETAIL_DISTANCE) window.gridSetDetail(true); };

    // Texturen erst beim ersten Zugriff bauen; ein noch nicht geladener Schritt liefert die Textur des
    // naechstgelegenen geladenen Schritts. Aendert sich die Datenversion (feines Level kam an), wird neu gebaut.
    // build(step) erzeugt die Textur (liegt in der App).
    window.gridMakeTextureArray = function (layer, build) {
        const L = gridLayers[layer];
        const n = L.steps.length;
        const cache = new Array(n).fill(null);   // { tex, ver }
        const arr = new Array(n).fill(null);
        for (let i = 0; i < n; i++) {
            Object.defineProperty(arr, i, {
                enumerable: true, configurable: true,
                get() {
                    const src = L.steps[i].loaded ? L.steps[i] : nearestLoaded(L, i);
                    if (!src) return null;
                    const j = src._idx;
                    const c = cache[j];
                    if (c && c.ver === src._ver) return c.tex;
                    if (c && c.tex && c.tex.dispose) c.tex.dispose();
                    cache[j] = { tex: build(src), ver: src._ver };
                    return cache[j].tex;
                }
            });
        }
        arr.disposeAll = () => { cache.forEach(c => { if (c && c.tex && c.tex.dispose) c.tex.dispose(); }); cache.fill(null); };
        return arr;
    };

    async function fetchIndex(layer, prefix, bust) {
        const res = await fetch(`${layer}${prefix}_index.json${bust ? '?_t=' + bust : ''}`, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`${layer}${prefix}_index.json: HTTP ${res.status}`);
        return res.json();
    }

    // Grobes Level nur verwenden, wenn es zum feinen passt (gleiche Zeitschritte, halbe Aufloesung).
    async function fetchCoarse(layer, fine, bust) {
        try {
            const c = await fetchIndex(layer, '_c', bust);
            const ok = c.steps.length === fine.steps.length && c.nx * 2 === fine.nx && (c.ny - 1) * 2 === fine.ny - 1 &&
                c.steps.every((s, i) => s.timestamp === fine.steps[i].timestamp);
            return ok ? c : null;
        } catch (e) { return null; }
    }

    function publish(layer, L) {
        gridLayers[layer] = L;
        window[layer + 'Data'] = L.steps;
        if (layer === 'temp') {
            window.tempMetadata = { nx: L.index.nx, ny: L.index.ny, dx: L.index.dx, dy: L.index.dy, la1: L.index.la1, lo1: L.index.lo1, scale: L.index.scale };
        }
    }

    async function loadIndexes(bust) {
        const fine = await Promise.all(LAYERS.map(l => fetchIndex(l, '', bust)));
        const coarse = await Promise.all(LAYERS.map((l, k) => fetchCoarse(l, fine[k], bust)));
        return { fine, coarse };
    }

    // Start: Index + aktueller Zeitschritt jeder Ebene. Die App startet danach.
    window.gridDataReady = (async () => {
        const { fine, coarse } = await loadIndexes();
        status.total = fine.reduce((s, ix) => s + ix.steps.length, 0);
        LAYERS.forEach((l, k) => publish(l, makeLayer(l, fine[k], coarse[k])));
        await Promise.all(LAYERS.map(l => loadStep(gridLayers[l], nowIndex(gridLayers[l].steps))));
    })().catch(e => { console.error('Gitterdaten konnten nicht geladen werden:', e); });

    // Live-Aktualisierung einer Ebene (neuer GFS-Lauf): neuer Index, aktueller Schritt zuerst.
    window.gridReloadLayer = async function (layer) {
        const fine = await fetchIndex(layer, '', Date.now());
        const coarse = await fetchCoarse(layer, fine, Date.now());
        const L = makeLayer(layer, fine, coarse);
        const cur = nowIndex(L.steps);
        L.active = [cur, cur];
        await loadStep(L, cur);
        publish(layer, L);
        status.complete = false;
        status.loaded = LAYERS.reduce((s, l) => s + gridLayers[l].loadedCount, 0);
        if (detail) window.gridNoteActive(layer, cur, cur);
        if (wantAllFlag) { L.wantAll = true; runAll(L); }
    };
})();
