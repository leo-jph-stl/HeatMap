// Laedt die globalen Gitterdaten (Temperatur, Einstrahlung, Wolken, Wind) Zeitschritt fuer Zeitschritt.
// Format siehe pack_grid_data.js: <layer>_index.json + <layer>_data.bin (gzip-Bloecke, HTTP-Range) auf dem
// feinen 0.25deg-Gitter, dazu <layer>_c_index.json + <layer>_c_data.bin auf dem groben 0.5deg-Gitter.
// Erweiterte Schritte (Tage 4-7, coarseOnly: true) liegen ausschliesslich im groben 0.5deg-Level vor.
// Standard ist das grobe Gitter (~0.2 MB je Schritt statt ~0.6 MB); es wird in der App auf das feine Raster
// interpoliert, damit Texturen und Shader unveraendert bleiben. Erst wenn man naeher heranzoomt
// (gridNoteZoom) oder ein Vorhersage-Popup offen ist, kommen die feinen Schritte nach (sofern vorhanden).
// Wind (components: 2) nutzt 1.0deg-Vektorpaare (u, v in m/s) in wind_data.bin / wind_index.json.
(function () {
    'use strict';
    const REQUIRED_LAYERS = ['temp', 'solar', 'cloud'];
    const ALL_LAYERS = ['temp', 'solar', 'cloud', 'wind'];
    const PREFETCH_AROUND_ACTIVE = 2;   // Schritte beiderseits des angezeigten Zeitpunkts
    const KEEP_FINE_AROUND_ACTIVE = 8;  // feine Schritte weiter weg vom aktiven Zeitpunkt werden wieder freigegeben
    const DETAIL_DISTANCE = 200;        // Kameraabstand (Erdradius = 100), unter dem das feine Gitter geladen wird
    const UPSAMPLED_CACHE = 16;         // so viele auf fein hochgerechnete Schritte je Ebene bleiben im Speicher
    const MAX_GPU_TEXTURES = 16;        // LRU-Obergrenze für gebaute WebGL-Texturen je Ebene (schützt Mobil-VRAM bei 52+ Schritten)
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
        const L = { layer, index, cindex: cindex || null, components: index.components || 1, steps: [], loadedCount: 0, wantAll: false, running: false, upList: [], active: [0, 0] };
        const header = { nx: index.nx, ny: index.ny, dx: index.dx, dy: index.dy, la1: index.la1, lo1: index.lo1 };
        const isVec = L.components === 2;
        L.steps = index.steps.map((s, i) => {
            const st = {
                hour: s.hour, timestamp: s.timestamp, timeMs: stepTimeMs(s), header, scale: index.scale,
                coarseOnly: !!s.coarseOnly,
                loaded: false, fineLoaded: false, pinned: false,
                _data: null, _cdata: null, _vec: null, _up: null, _ver: 0, _idx: i, _p: null, _pf: null
            };
            if (isVec) {
                st.u = { header: Object.assign({}, header, { parameterCategory: 2, parameterNumber: 2 }) };
                st.v = { header: Object.assign({}, header, { parameterCategory: 2, parameterNumber: 3 }) };
                Object.defineProperty(st.u, 'data', {
                    enumerable: true, configurable: true,
                    get() {
                        if (st._vec) return st._vec.u;
                        const n = nearestLoaded(L, i);
                        return n && n._vec ? n._vec.u : null;
                    }
                });
                Object.defineProperty(st.v, 'data', {
                    enumerable: true, configurable: true,
                    get() {
                        if (st._vec) return st._vec.v;
                        const n = nearestLoaded(L, i);
                        return n && n._vec ? n._vec.v : null;
                    }
                });
            } else {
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
            }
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
        const components = ix.components || 1;
        const valCount = pts * components;
        if (raw.length !== valCount * 2) throw new Error(`${layer}${prefix} Schritt ${i}: ${raw.length} Bytes statt ${valCount * 2}`);
        const out = new Int16Array(valCount);
        for (let k = 0; k < valCount; k++) out[k] = (raw[valCount + k] << 8) | raw[k];
        if (components === 2) {
            const sc = ix.scale || 1.0;
            const u = new Float32Array(pts);
            const v = new Float32Array(pts);
            for (let k = 0; k < pts; k++) {
                u[k] = out[k] * sc;
                v[k] = out[pts + k] * sc;
            }
            return { u, v };
        }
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

    // Standard-Level eines Schritts: grob (sofern vorhanden), sonst direkt fein/einziges Level.
    function loadStep(L, i) {
        const st = L.steps[i];
        if (!st || st.loaded) return Promise.resolve();
        if (!L.cindex) return loadFine(L, i);
        if (st._p) return st._p;
        st._p = (async () => {
            const d = await withRetry(`${L.layer} grob ${i}`, () => fetchRange(L.layer, L.cindex, '_c', i));
            if (d && !st.loaded) {
                if (L.components === 2) st._vec = d;
                else st._cdata = d;
                markLoaded(L, st);
                scheduleRefresh();
            }
        })().finally(() => { st._p = null; });
        return st._p;
    }

    // Feines 0.25deg-Level (oder einziges Level bei Wind 1.0deg) eines Schritts.
    function loadFine(L, i) {
        const st = L.steps[i];
        if (!st || st.fineLoaded) return Promise.resolve();
        if (st.coarseOnly) return loadStep(L, i);
        if (st._pf) return st._pf;
        st._pf = (async () => {
            const d = await withRetry(`${L.layer} fein ${i}`, () => fetchRange(L.layer, L.index, '', i));
            if (d) {
                if (L.components === 2) st._vec = d;
                else { st._data = d; st._up = null; }
                st._ver++;
                st.fineLoaded = true;
                markLoaded(L, st);
                scheduleRefresh();
            }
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
        const activeLayers = ALL_LAYERS.filter(l => gridLayers[l]);
        if (!REQUIRED_LAYERS.every(l => gridLayers[l])) return;
        if (!activeLayers.every(l => gridLayers[l].loadedCount === gridLayers[l].steps.length)) return;
        status.complete = true;
        window.dispatchEvent(new CustomEvent('griddatacomplete'));
    }

    // Laedt alle noch fehlenden Schritte einer Ebene (sequenziell, Ebenen laufen parallel) - im Standard-Level.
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
        ALL_LAYERS.forEach(l => { if (gridLayers[l] && !gridLayers[l].wantAll) { gridLayers[l].wantAll = true; runAll(gridLayers[l]); } });
    };

    // Stellt sicher, dass die Schritte [a, b] einer Ebene geladen sind. Mit opts.fine im feinen Level (und
    // vor dem Freigeben geschuetzt, z.B. fuer Vorhersage-Popups). Schritte mit coarseOnly: true bleiben
    // sauber auf dem groben Level. Fehlt etwas, wird nachgeladen und danach einmal onReady aufgerufen.
    window.gridEnsureRange = function (layer, a, b, onReady, opts) {
        const L = gridLayers[layer];
        if (!L) return false;
        const requestFine = !!(opts && opts.fine) && !!L.cindex;
        const lo = Math.max(0, Math.min(a, b)), hi = Math.min(L.steps.length - 1, Math.max(a, b));
        const missing = [];
        for (let i = lo; i <= hi; i++) {
            const st = L.steps[i];
            const useFine = requestFine && !st.coarseOnly;
            if (useFine) st.pinned = true;
            if (useFine ? !st.fineLoaded : !st.loaded) missing.push({ i, useFine });
        }
        if (!missing.length) return false;
        (async () => {
            for (const m of missing) {
                if (m.useFine) await loadFine(L, m.i);
                else await loadStep(L, m.i);
            }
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
            for (let i = Math.min(idx0, idx1); i <= Math.max(idx0, idx1); i++) {
                if (!L.steps[i].coarseOnly) loadFine(L, i);
            }
            for (let i = lo; i <= hi; i++) {
                if (!L.steps[i].coarseOnly) loadFine(L, i);
            }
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
        if (detail) ALL_LAYERS.forEach(l => { const L = gridLayers[l]; if (L) window.gridNoteActive(l, L.active[0], L.active[1]); });
    };

    // Von der App bei jeder Kamerabewegung aufgerufen (Kameraabstand zum Erdmittelpunkt, Erdradius = 100).
    window.gridNoteZoom = function (dist) { if (!detail && dist < DETAIL_DISTANCE) window.gridSetDetail(true); };

    // Texturen erst beim ersten Zugriff bauen; ein noch nicht geladener Schritt liefert die Textur des
    // naechstgelegenen geladenen Schritts. Aendert sich die Datenversion (feines Level kam an), wird neu gebaut.
    // Mit LRU-Verdraengung (MAX_GPU_TEXTURES), damit der Handy-VRAM bei 52+ Schritten (7 Tage) nicht ueberlaeuft.
    window.gridMakeTextureArray = function (layer, build) {
        const L = gridLayers[layer];
        if (!L) return [];
        const n = L.steps.length;
        const cache = new Array(n).fill(null);   // { tex, ver }
        const lru = [];
        const arr = new Array(n).fill(null);

        function touchLru(j) {
            const pos = lru.indexOf(j);
            if (pos !== -1) lru.splice(pos, 1);
            lru.push(j);
            for (let k = 0; k < lru.length && lru.length > MAX_GPU_TEXTURES;) {
                const candidate = lru[k];
                if (candidate === j || candidate === L.active[0] || candidate === L.active[1]) {
                    k++;
                    continue;
                }
                lru.splice(k, 1);
                const old = cache[candidate];
                if (old && old.tex && old.tex.dispose) old.tex.dispose();
                cache[candidate] = null;
            }
        }

        for (let i = 0; i < n; i++) {
            Object.defineProperty(arr, i, {
                enumerable: true, configurable: true,
                get() {
                    const src = L.steps[i].loaded ? L.steps[i] : nearestLoaded(L, i);
                    if (!src) return null;
                    const j = src._idx;
                    const c = cache[j];
                    if (c && c.ver === src._ver) {
                        touchLru(j);
                        return c.tex;
                    }
                    if (c && c.tex && c.tex.dispose) c.tex.dispose();
                    cache[j] = { tex: build(src), ver: src._ver };
                    touchLru(j);
                    return cache[j].tex;
                }
            });
        }
        arr.disposeAll = () => {
            cache.forEach(c => { if (c && c.tex && c.tex.dispose) c.tex.dispose(); });
            cache.fill(null);
            lru.length = 0;
        };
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
        const results = await Promise.all(ALL_LAYERS.map(async l => {
            try {
                const fine = await fetchIndex(l, '', bust);
                const coarse = await fetchCoarse(l, fine, bust);
                return { layer: l, fine, coarse };
            } catch (e) {
                if (l === 'wind') {
                    console.warn('Wind-Index (wind_index.json) noch nicht verfuegbar:', e.message);
                    return null;
                }
                throw e;
            }
        }));
        return results.filter(Boolean);
    }

    // Start: Index + aktueller Zeitschritt jeder Ebene. Die App startet danach.
    window.gridDataReady = (async () => {
        const loaded = await loadIndexes();
        status.total = loaded.reduce((s, item) => s + item.fine.steps.length, 0);
        loaded.forEach(item => publish(item.layer, makeLayer(item.layer, item.fine, item.coarse)));
        await Promise.all(loaded.map(item => loadStep(gridLayers[item.layer], nowIndex(gridLayers[item.layer].steps))));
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
        status.loaded = ALL_LAYERS.reduce((s, l) => s + (gridLayers[l] ? gridLayers[l].loadedCount : 0), 0);
        if (detail) window.gridNoteActive(layer, cur, cur);
        if (wantAllFlag) { L.wantAll = true; runAll(L); }
    };
})();
