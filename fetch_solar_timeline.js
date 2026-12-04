// Globale Sonneneinstrahlung (Global Horizontal Irradiance) aus dem GFS 0.25°-Modell.
// Nutzt denselben THREDDS-Server wie fetch_gfs_0p25.js, Variable
// "Downward_Short-Wave_Radiation_Flux_surface_Mixed_intervals_Average" (W/m^2).
//
// Wichtig: Diese Radiations-Variable liegt auf der "time3"-Achse.
// Im GFS GRIB2-Modell sind Strahlungsflüsse Intervall-Mittelwerte bezüglich des
// jeweiligen 6-stündigen Zyklus (00Z, 06Z, 12Z, 18Z):
// - Gerader Index 2k: Intervall [6k, 6k+3] -> direkter 3h-Mittelwert A_0-3 (Midpoint: +1.5h)
// - Ungerader Index 2k+1: Intervall [6k, 6k+6] -> 6h-Mittelwert A_0-6
// Um ein lückenloses 3h-Raster zu erhalten, wird der zweite 3h-Schritt [6k+3, 6k+6]
// per Dekonvolution berechnet: A_3-6 = max(0, 2 * A_0-6 - A_0-3) (Midpoint: +4.5h).
//
// ZEITSTEMPEL-AUSRICHTUNG (WICHTIG):
// Da GFS-Strahlungsflüsse zeitliche Intervall-Mittelwerte sind und keine Momentanwerte,
// entspricht der berechnete Fluss physikalisch dem Mittelpunkt des jeweiligen 3h-Fensters
// (z.B. für das Intervall [18Z, 21Z] dem Sonnenstand um 19:30Z). timeMs und timestamp
// werden daher exakt auf den Intervall-Mittelpunkt (+1.5h bzw. +4.5h nach Zyklusbeginn)
// gesetzt, damit die lineare Shader- und Kurven-Interpolation zur aktuellen Uhrzeit (Date.now())
// astronomisch exakt mit dem wahren Sonnenstand (Subsolar-Punkt) übereinstimmt.
//
// CLI-Override für schnelle Tests: `node fetch_solar_timeline.js --steps=3 --stride=4`
const fs = require('fs');
const https = require('https');

const BASE_URL = 'https://thredds.ucar.edu/thredds/dodsC/grib/NCEP/GFS/Global_0p25deg/Best';
let VAR = 'Downward_Shortwave_Radiation_Flux_surface_Mixed_intervals_Average';

const argv = Object.fromEntries(process.argv.slice(2).map(a => {
    const m = a.match(/^--([^=]+)=(.*)$/);
    return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true];
}));

const STRIDE = parseInt(argv.stride || '1', 10);      // 1 = volle 0.25°-Auflösung, 2 = 0.5°, 4 = 1.0° ...
// 36 Schritte: -24h bis +81h (9h Puffer über +72h hinaus für 6h-Pull-Staleness)
const NUM_STEPS = parseInt(argv.steps || '36', 10);
const EXT_6H_STEPS = argv.steps ? 0 : 17; // +85.5h .. +181.5h im 6h-Takt bei 0.5° (sichere >= +168h Abdeckung)
const BACK_STEPS = parseInt(argv.back || '8', 10);     // 8*3h = 24h zurück

const FULL_NX = 1440, FULL_NY = 721;
const LON_IDX = `0:${STRIDE}:${FULL_NX - 1}`;
const LAT_IDX = `0:${STRIDE}:${FULL_NY - 1}`;
const NX = Math.ceil(FULL_NX / STRIDE);
const NY = Math.ceil(FULL_NY / STRIDE);
const PTS_PER_STEP = NX * NY;
const EXT_STRIDE = Math.max(2, STRIDE);
const EXT_NX = Math.ceil(FULL_NX / EXT_STRIDE);
const EXT_NY = Math.ceil(FULL_NY / EXT_STRIDE);
const EXT_PTS_PER_STEP = EXT_NX * EXT_NY;

function fetchText(url, retries = 5) {
    return new Promise((resolve, reject) => {
        const attempt = (n) => {
            const req = https.get(url, { timeout: 60000 }, (res) => {
                if (res.statusCode !== 200) {
                    if (n > 1) {
                        const delay = (6 - n) * 3000;
                        console.warn(`HTTP ${res.statusCode} für ${url}. Wiederhole in ${delay/1000}s (${n - 1} Versuche übrig)...`);
                        return setTimeout(() => attempt(n - 1), delay);
                    }
                    return reject(new Error(`HTTP ${res.statusCode} für ${url}`));
                }
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => resolve(data));
            });
            req.on('timeout', () => {
                req.destroy();
                if (n > 1) {
                    const delay = (6 - n) * 3000;
                    console.warn(`Timeout für ${url}. Wiederhole in ${delay/1000}s (${n - 1} Versuche übrig)...`);
                    setTimeout(() => attempt(n - 1), delay);
                } else {
                    reject(new Error(`Timeout für ${url}`));
                }
            });
            req.on('error', (err) => {
                if (n > 1) {
                    const delay = (6 - n) * 3000;
                    console.warn(`Netzwerkfehler (${err.message}) für ${url}. Wiederhole in ${delay/1000}s...`);
                    setTimeout(() => attempt(n - 1), delay);
                } else {
                    reject(err);
                }
            });
        };
        attempt(retries);
    });
}

async function fetchTimeIndices() {
    console.log('Ermittle Referenzdatum und Zeitachse (time3) für die Strahlungsdaten...');
    const das = await fetchText(`${BASE_URL}.das`);
    if (das.includes('Downward_Shortwave_Radiation_Flux_surface_Mixed_intervals_Average')) {
        VAR = 'Downward_Shortwave_Radiation_Flux_surface_Mixed_intervals_Average';
    } else if (das.includes('Downward_Short-Wave_Radiation_Flux_surface_Mixed_intervals_Average')) {
        VAR = 'Downward_Short-Wave_Radiation_Flux_surface_Mixed_intervals_Average';
    }
    console.log(`Verwende Strahlungsvariable: ${VAR}`);
    const timeBlockMatch = das.match(/time3\s*\{[^}]*units\s+"Hour since ([^"]+)"/);
    if (!timeBlockMatch) throw new Error('Konnte Referenzdatum für time3 nicht aus .das lesen');
    const baseDate = new Date(timeBlockMatch[1]).getTime();
    console.log(`Referenzdatum time3: ${timeBlockMatch[1]}`);

    const text = await fetchText(`${BASE_URL}.ascii?time3`);
    const lines = text.split('\n').filter(l => /^\d/.test(l.trim()));
    const times = lines.join(',').split(',').map(s => parseFloat(s.trim())).filter(n => !isNaN(n));

    const nowHours = (Date.now() - baseDate) / 3600000;
    const now3h = Math.round(nowHours / 3) * 3;
    const startHour = now3h - BACK_STEPS * 3;

    // Ein GFS-6h-Zyklus k deckt [6k, 6k+6] ab.
    const startCycle = Math.floor(startHour / 6);
    const numCycles = Math.ceil(NUM_STEPS / 2) + 2;

    const rawSteps = [];
    for (let c = 0; c < numCycles; c++) {
        const cycle = startCycle + c;
        const cycleStartHour = cycle * 6;
        const idxA = cycle * 2;
        const idxB = cycle * 2 + 1;
        if (idxB >= times.length) break;

        // Da GFS-Flüsse 3h-Mittelwerte [cycleStartHour, cycleStartHour + 3] sind, liegt der
        // physikalische Mittelpunkt bei +1.5h. timeMs/timestamp müssen diesen Mittelpunkt
        // abbilden, damit die lineare Interpolation exakt zur astronomischen Sonnenposition passt.
        const midHour0 = cycleStartHour + 1.5;
        rawSteps.push({
            cycle,
            substep: 0,
            threddsIdxA: idxA,
            forecastHour: cycleStartHour,
            midpointHour: midHour0,
            timestamp: new Date(baseDate + midHour0 * 3600000).toISOString(),
            timeMs: baseDate + midHour0 * 3600000
        });
        const midHour1 = cycleStartHour + 4.5;
        rawSteps.push({
            cycle,
            substep: 1,
            threddsIdxA: idxA,
            threddsIdxB: idxB,
            forecastHour: cycleStartHour + 3,
            midpointHour: midHour1,
            timestamp: new Date(baseDate + midHour1 * 3600000).toISOString(),
            timeMs: baseDate + midHour1 * 3600000
        });
    }

    const startIdx = rawSteps.findIndex(s => s.forecastHour === startHour);
    if (startIdx === -1) throw new Error(`Konnte Start-Schritt für forecastHour=${startHour} nicht finden`);
    const selectedSteps = rawSteps.slice(startIdx, startIdx + NUM_STEPS);

    selectedSteps.forEach((s, idx) => {
        s.hour = (idx - BACK_STEPS) * 3;
    });

    // Erweiterte 6h-Schritte (Tage 4-7) ab dem nächsten vollen 6h-Zyklus nach den 3h-Schritten.
    // Hier wird direkt der GFS-6h-Mittelwert (idxB = cycle * 2 + 1) geladen (Mittelpunkt = +3.0h),
    // sodass pro 6h-Schritt nur 1 grober 0.5°-Request statt 2 feine nötig ist.
    const extSteps = [];
    if (EXT_6H_STEPS > 0 && selectedSteps.length > 0) {
        const last3h = selectedSteps[selectedSteps.length - 1];
        const firstExtCycle = last3h.cycle + 1;
        for (let k = 0; k < EXT_6H_STEPS; k++) {
            const cycle = firstExtCycle + k;
            const cycleStartHour = cycle * 6;
            const idxB = cycle * 2 + 1;
            if (idxB >= times.length) break;
            const midHour = cycleStartHour + 3.0;
            extSteps.push({
                cycle,
                threddsIdxB: idxB,
                forecastHour: cycleStartHour,
                hour: midHour - now3h - 1.5,
                timestamp: new Date(baseDate + midHour * 3600000).toISOString(),
                timeMs: baseDate + midHour * 3600000
            });
        }
    }

    const lastEnd = extSteps.length ? extSteps[extSteps.length - 1].timestamp : selectedSteps[selectedSteps.length - 1].timestamp;
    console.log(`Zeitfenster: ${selectedSteps[0].timestamp} bis ${lastEnd} (${selectedSteps.length} Schritte à 3h + ${extSteps.length} Schritte à 6h)`);
    return { selectedSteps, extSteps, baseDate };
}

async function fetchSingleStep(threddsIdx, stepNumber, totalSteps, stride = STRIDE) {
    const t0 = Date.now();
    const lonIdx = `0:${stride}:${FULL_NX - 1}`;
    const latIdx = `0:${stride}:${FULL_NY - 1}`;
    const ptsExpected = stride === STRIDE ? PTS_PER_STEP : EXT_PTS_PER_STEP;
    const url = `${BASE_URL}.ascii?${VAR}[${threddsIdx}][${latIdx}][${lonIdx}]`;
    const text = await fetchText(url);

    const marker = `${VAR}.${VAR}`;
    const parts = text.split(marker);
    if (parts.length < 2) throw new Error(`Parse-Fehler bei Schritt ${threddsIdx}`);
    const dataBlock = parts[1].split(`${VAR}.time3`)[0];

    const int16Array = new Int16Array(ptsExpected);
    let count = 0;
    // Jede Zeile ist "[i][j], val1, val2, ..." - das erste Feld ist der Zeilenindex, kein Messwert.
    const lines = dataBlock.split('\n').filter(l => l.includes(','));
    for (const line of lines) {
        const parts2 = line.split(',').slice(1);
        for (const p of parts2) {
            const v = parseFloat(p.trim());
            if (isNaN(v) || count >= ptsExpected) continue;
            const clamped = Math.max(0, v); // negative Werte auf 0 klemmen
            int16Array[count++] = Math.round(clamped * 10); // 0.1 W/m^2 Genauigkeit
        }
    }

    const duration = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`[${stepNumber}/${totalSteps}] THREDDS-Index ${threddsIdx} (${stride * 0.25}°) geladen in ${duration}s (${count.toLocaleString()} Messpunkte)`);
    if (count !== ptsExpected) {
        console.warn(`  WARNUNG: erwartet ${ptsExpected} Punkte, erhalten ${count}`);
    }
    return int16Array;
}

const REF_LAT = 50.008, REF_LNG = 8.350; // Hochheim am Main - selber Punkt wie in log_pv_forecast.js
function checkPlausibility(masterInt16, steps) {
    const lon360 = REF_LNG < 0 ? REF_LNG + 360 : REF_LNG;
    const yIdx = Math.round((90 - REF_LAT) / (0.25 * STRIDE));
    const xIdx = Math.round(lon360 / (0.25 * STRIDE));
    if (yIdx < 0 || yIdx >= NY || xIdx < 0 || xIdx >= NX) return { ok: true };

    let middaySum = 0, middayN = 0, nightSum = 0, nightN = 0;
    steps.forEach((s, idx) => {
        const utcHour = new Date(s.timeMs).getUTCHours();
        const val = masterInt16[idx * PTS_PER_STEP + yIdx * NX + xIdx] * 0.1;
        // 09-15 UTC / 21-03 UTC deckt für Hochheim (8.35°O, CET/CEST) ganzjährig sicher Mittag bzw.
        // tiefe Nacht ab, unabhängig von der genauen Jahreszeit.
        if (utcHour >= 9 && utcHour <= 15) { middaySum += val; middayN++; }
        if (utcHour >= 21 || utcHour <= 3) { nightSum += val; nightN++; }
    });
    if (middayN < 3 || nightN < 3) return { ok: true };

    const middayAvg = middaySum / middayN, nightAvg = nightSum / nightN;
    return { ok: middayAvg > nightAvg, middayAvg, nightAvg };
}

async function run() {
    try {
        const { selectedSteps, extSteps } = await fetchTimeIndices();

        // Ermittle alle eindeutigen THREDDS-Indizes, die heruntergeladen werden müssen (3h Nahbereich)
        const neededIndices = new Set();
        selectedSteps.forEach(s => {
            neededIndices.add(s.threddsIdxA);
            if (s.threddsIdxB !== undefined) neededIndices.add(s.threddsIdxB);
        });
        const sortedIndices = Array.from(neededIndices).sort((a, b) => a - b);
        const totalDownloads = sortedIndices.length + extSteps.length;

        console.log(`Benötige ${sortedIndices.length} feine + ${extSteps.length} erweiterte THREDDS-Indizes (${selectedSteps.length} 3h- + ${extSteps.length} 6h-Schritte)...`);
        const startTime = Date.now();

        const gridCache = new Map();
        const CONCURRENCY = 2;
        for (let i = 0; i < sortedIndices.length; i += CONCURRENCY) {
            const batch = [];
            for (let j = 0; j < CONCURRENCY && (i + j) < sortedIndices.length; j++) {
                const idxNum = i + j;
                const threddsIdx = sortedIndices[idxNum];
                const p = fetchSingleStep(threddsIdx, idxNum + 1, totalDownloads, STRIDE).then(arr => {
                    gridCache.set(threddsIdx, arr);
                });
                batch.push(p);
            }
            await Promise.all(batch);
            if (i + CONCURRENCY < sortedIndices.length) {
                await new Promise(r => setTimeout(r, 400));
            }
        }

        // Erweiterte 6h-Schritte (Tage 4-7) im 0.5°-Raster herunterladen
        const extMasterInt16 = new Int16Array(extSteps.length * EXT_PTS_PER_STEP);
        for (let i = 0; i < extSteps.length; i += CONCURRENCY) {
            const batch = [];
            for (let j = 0; j < CONCURRENCY && (i + j) < extSteps.length; j++) {
                const extIdx = i + j;
                const threddsIdx = extSteps[extIdx].threddsIdxB;
                const p = fetchSingleStep(threddsIdx, sortedIndices.length + extIdx + 1, totalDownloads, EXT_STRIDE).then(arr => {
                    extMasterInt16.set(arr, extIdx * EXT_PTS_PER_STEP);
                });
                batch.push(p);
            }
            await Promise.all(batch);
            if (i + CONCURRENCY < extSteps.length) {
                await new Promise(r => setTimeout(r, 400));
            }
        }

        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        console.log(`Alle ${totalDownloads} THREDDS-Indizes erfolgreich in ${elapsed}s heruntergeladen!`);

        // Dekonvolution der 3h-Schritte
        const totalPoints = selectedSteps.length * PTS_PER_STEP;
        const masterInt16 = new Int16Array(totalPoints);

        selectedSteps.forEach((s, stepIdx) => {
            const arrA = gridCache.get(s.threddsIdxA);
            const destOffset = stepIdx * PTS_PER_STEP;
            if (s.substep === 0) {
                // Direkter 3h-Mittelwert [6k, 6k+3]
                masterInt16.set(arrA, destOffset);
            } else {
                // Dekonvolution von [6k+3, 6k+6]: A_3-6 = max(0, 2 * A_0-6 - A_0-3)
                const arrB = gridCache.get(s.threddsIdxB);
                for (let p = 0; p < PTS_PER_STEP; p++) {
                    const v = 2 * arrB[p] - arrA[p];
                    masterInt16[destOffset + p] = v > 0 ? (v > 32767 ? 32767 : v) : 0;
                }
            }
        });

        const plausibility = checkPlausibility(masterInt16, selectedSteps);
        if (!plausibility.ok) {
            console.error(`FEHLER: Plausibilitätsprüfung fehlgeschlagen - Referenzpunkt Hochheim zeigt nachts (Ø ${plausibility.nightAvg.toFixed(1)} W/m²) heller als mittags (Ø ${plausibility.middayAvg.toFixed(1)} W/m²). solar_data.js wird NICHT überschrieben.`);
            process.exitCode = 1;
            return;
        } else if (plausibility.middayAvg !== undefined) {
            console.log(`Plausibilitätsprüfung bestanden: Mittag Ø ${plausibility.middayAvg.toFixed(1)} W/m² vs. Nacht Ø ${plausibility.nightAvg.toFixed(1)} W/m².`);
        } else {
            console.log('Plausibilitätsprüfung: Zu wenige Schritte für statistische Mittelwertprüfung (Kurzlauf).');
        }

        const buffer = Buffer.from(masterInt16.buffer);
        const base64Str = buffer.toString('base64');
        console.log(`Base64-Größe: ${(base64Str.length / 1024 / 1024).toFixed(2)} MB`);

        const metadata = {
            nx: NX, ny: NY,
            dx: 0.25 * STRIDE, dy: 0.25 * STRIDE,
            la1: 90, lo1: 0,
            scale: 0.1,
            unit: 'W/m^2',
            steps: selectedSteps.map(s => ({ hour: s.hour, timestamp: s.timestamp, timeMs: s.timeMs }))
        };

        const fileContent = `// Globale Sonneneinstrahlung (GHI, Downward Shortwave Radiation) aus GFS 0.25°.
// Automatisch generiert von fetch_solar_timeline.js
var solarMetadata = ${JSON.stringify(metadata)};
var solarB64 = "${base64Str}";

var solarData = (() => {
    const raw = typeof atob !== 'undefined' ? atob(solarB64) : Buffer.from(solarB64, 'base64').toString('binary');
    const len = raw.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = raw.charCodeAt(i);
    const int16 = new Int16Array(bytes.buffer);
    const ptsPerStep = solarMetadata.nx * solarMetadata.ny;
    return solarMetadata.steps.map((s, idx) => {
        const sub = int16.subarray(idx * ptsPerStep, (idx + 1) * ptsPerStep);
        return {
            hour: s.hour,
            timestamp: s.timestamp,
            timeMs: s.timeMs,
            header: { nx: solarMetadata.nx, ny: solarMetadata.ny, dx: solarMetadata.dx, dy: solarMetadata.dy, la1: solarMetadata.la1, lo1: solarMetadata.lo1 },
            scale: solarMetadata.scale,
            data: sub
        };
    });
})();
solarB64 = null;
`;

        fs.writeFileSync('solar_data.js', fileContent);
        console.log('ERFOLG: solar_data.js geschrieben!');

        if (extSteps.length > 0) {
            const extBuffer = Buffer.from(extMasterInt16.buffer);
            const extBase64Str = extBuffer.toString('base64');
            const extMetadata = {
                nx: EXT_NX, ny: EXT_NY,
                dx: 0.25 * EXT_STRIDE, dy: 0.25 * EXT_STRIDE,
                la1: 90, lo1: 0,
                scale: 0.1,
                unit: 'W/m^2',
                steps: extSteps.map(s => ({ hour: s.hour, timestamp: s.timestamp, timeMs: s.timeMs }))
            };
            fs.writeFileSync('solar_ext_data.js', `// GFS 0.5° Einstrahlung Tage 4-7 (+87h..+181h)\nvar solarExtMetadata = ${JSON.stringify(extMetadata)};\nvar solarExtB64 = "${extBase64Str}";\n`);
            console.log(`ERFOLG: solar_ext_data.js geschrieben (${extSteps.length} Schritte à 6h, 0.5°)!`);
        }
    } catch (e) {
        console.error('Fehler:', e);
        process.exitCode = 1;
    }
}

run();
