// Globaler 10m-Wind (U- & V-Komponente, m/s) aus dem NOAA GFS 0.25°-Modell (heruntergestuft auf 1.0° = 360x181).
// Nutzt denselben UCAR THREDDS Server wie fetch_gfs_0p25.js / fetch_pressure.js.
// Zeitfenster: 36 Schritte à 3h (-24h bis +81h) + 16 Schritte à 6h (+87h bis +177h) = 52 Schritte (7 Tage + Puffer).
// Schreibt wind_data.js mit 2-Komponenten-Int16 (u danach v je Schritt, scale: 0.1 m/s) für pack_grid_data.js.
//
// CLI-Override für schnelle Tests: `node fetch_wind_timeline.js --steps=3`
const fs = require('fs');
const https = require('https');

const BASE_URL = 'https://thredds.ucar.edu/thredds/dodsC/grib/NCEP/GFS/Global_0p25deg/Best';
const VAR_U = 'u-component_of_wind_height_above_ground';
const VAR_V = 'v-component_of_wind_height_above_ground';

const argv = Object.fromEntries(process.argv.slice(2).map(a => {
    const m = a.match(/^--([^=]+)=(.*)$/);
    return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true];
}));

const STRIDE = 4; // 0.25° * 4 = 1.0° (181x360) - reicht für Strömungslinien & hält wind_data.bin kompakt
const FULL_NX = 1440, FULL_NY = 721;
const LON_IDX = `0:${STRIDE}:${FULL_NX - 1}`; // 0:4:1439 -> 360 Punkte (0..359°)
const LAT_IDX = `0:${STRIDE}:${FULL_NY - 1}`; // 0:4:720  -> 181 Punkte (90..-90°)
const NX = Math.ceil(FULL_NX / STRIDE);       // 360
const NY = Math.ceil(FULL_NY / STRIDE);       // 181
const PTS_PER_STEP = NX * NY;                 // 65,160

const BACK_STEPS = 8; // 8 * 3h = 24h zurück
const FINE_3H_STEPS = argv.steps ? parseInt(argv.steps, 10) : 36; // -24h .. +81h (3h-Takt)
const EXT_6H_STEPS = argv.steps ? 0 : 16;                           // +87h .. +177h (6h-Takt, 7 Tage + Puffer)

function fetchText(url, retries = 4) {
    return new Promise((resolve, reject) => {
        const attempt = (n) => {
            const req = https.get(url, { timeout: 45000 }, (res) => {
                if (res.statusCode !== 200) {
                    if (n > 1) {
                        const delay = (5 - n) * 2000;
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
                    const delay = (5 - n) * 2000;
                    setTimeout(() => attempt(n - 1), delay);
                } else {
                    reject(new Error(`Timeout für ${url}`));
                }
            });
            req.on('error', (err) => {
                if (n > 1) {
                    const delay = (5 - n) * 2000;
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
    console.log('Ermittle Referenzdatum und Zeitachse (time) für den 10m-Wind...');
    const das = await fetchText(`${BASE_URL}.das`);
    const timeBlockMatch = das.match(/\btime\s*\{[^}]*units\s+"Hour since ([^"]+)"/);
    if (!timeBlockMatch) throw new Error('Konnte Referenzdatum für time nicht aus .das lesen');
    const baseDate = new Date(timeBlockMatch[1]).getTime();
    console.log(`Referenzdatum time: ${timeBlockMatch[1]}`);

    const text = await fetchText(`${BASE_URL}.ascii?time`);
    const lines = text.split('\n').filter(l => /^\d/.test(l.trim()));
    const times = lines.join(',').split(',').map(s => parseFloat(s.trim())).filter(n => !isNaN(n));

    const nowHours = (Date.now() - baseDate) / 3600000;
    let bestIdx = 0, minDiff = Infinity;
    for (let i = 0; i < times.length; i++) {
        const diff = Math.abs(times[i] - nowHours);
        if (diff < minDiff) { minDiff = diff; bestIdx = i; }
    }

    const startIdx = Math.max(0, bestIdx - BACK_STEPS);
    const liveHourVal = times[bestIdx];
    const steps = [];

    // 1. Nahbereich: 36 Schritte im 3h-Takt (-24h bis +81h)
    for (let i = 0; i < FINE_3H_STEPS; i++) {
        const targetIdx = startIdx + i;
        if (targetIdx >= times.length) break;
        const stepDate = new Date(baseDate + times[targetIdx] * 3600000);
        steps.push({
            threddsIdx: targetIdx,
            hour: Math.round(times[targetIdx] - liveHourVal),
            timestamp: stepDate.toISOString(),
            timeMs: stepDate.getTime()
        });
    }

    // 2. Erweiterter 7-Tage-Bereich: 16 Schritte im 6h-Takt (+87h bis +177h)
    const last3hIdx = startIdx + FINE_3H_STEPS - 1;
    for (let k = 1; k <= EXT_6H_STEPS; k++) {
        const targetIdx = last3hIdx + k * 2;
        if (targetIdx >= times.length) break;
        const stepDate = new Date(baseDate + times[targetIdx] * 3600000);
        steps.push({
            threddsIdx: targetIdx,
            hour: Math.round(times[targetIdx] - liveHourVal),
            timestamp: stepDate.toISOString(),
            timeMs: stepDate.getTime()
        });
    }

    console.log(`Live-Index: ${bestIdx}. Zeitfenster: ${steps[0].timestamp} (${steps[0].hour}h) bis ${steps[steps.length - 1].timestamp} (+${steps[steps.length - 1].hour}h) (${steps.length} Schritte)`);
    return steps;
}

function parseAsciiGrid(text, varName) {
    const marker = `${varName}.${varName}`;
    const parts = text.split(marker);
    if (parts.length < 2) throw new Error(`Parse-Fehler bei ${varName}`);
    const dataBlock = parts[1].split(`${varName}.time`)[0];

    const out = new Int16Array(PTS_PER_STEP);
    let count = 0;
    const lines = dataBlock.split('\n').filter(l => l.includes(','));
    for (const line of lines) {
        const cols = line.split(',').slice(1);
        for (const p of cols) {
            const v = parseFloat(p.trim());
            if (isNaN(v) || count >= PTS_PER_STEP) continue;
            const clamped = Math.max(-150, Math.min(150, v)); // m/s Sicherheitsgrenze
            out[count++] = Math.round(clamped * 10); // 0.1 m/s Genauigkeit (scale = 0.1)
        }
    }
    if (count < PTS_PER_STEP * 0.95) {
        throw new Error(`Unvollständige ${varName}-Daten: nur ${count}/${PTS_PER_STEP} Punkte`);
    }
    return out;
}

async function fetchSingleWindStep(threddsIdx, stepNum, totalSteps) {
    const t0 = Date.now();
    // Kombinierter DODS-Abruf von U und V in 10m Höhe (height_above_ground2[0] = 10.0m) in einem Request!
    const url = `${BASE_URL}.ascii?${VAR_U}[${threddsIdx}][0][${LAT_IDX}][${LON_IDX}],${VAR_V}[${threddsIdx}][0][${LAT_IDX}][${LON_IDX}]`;
    const text = await fetchText(url);
    const u = parseAsciiGrid(text, VAR_U);
    const v = parseAsciiGrid(text, VAR_V);
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`[${stepNum}/${totalSteps}] Wind-Schritt ${threddsIdx} (U+V 1.0°) in ${sec}s geladen`);
    return { u, v };
}

async function run() {
    try {
        const steps = await fetchTimeIndices();
        // Je Schritt erst alle PTS_PER_STEP u-Werte, danach alle PTS_PER_STEP v-Werte
        const masterInt16 = new Int16Array(steps.length * PTS_PER_STEP * 2);
        const validSteps = new Array(steps.length).fill(false);

        console.log(`Starte Download von ${steps.length} Wind-Schritten (1.0° Raster ${NX}x${NY}, 10m U+V)...`);
        const startTime = Date.now();

        const CONCURRENCY = 3;
        for (let i = 0; i < steps.length; i += CONCURRENCY) {
            const batch = [];
            for (let j = 0; j < CONCURRENCY && (i + j) < steps.length; j++) {
                const stepIdx = i + j;
                const p = fetchSingleWindStep(steps[stepIdx].threddsIdx, stepIdx + 1, steps.length)
                    .then(({ u, v }) => {
                        const base = stepIdx * PTS_PER_STEP * 2;
                        masterInt16.set(u, base);
                        masterInt16.set(v, base + PTS_PER_STEP);
                        validSteps[stepIdx] = true;
                    })
                    .catch(e => {
                        console.error(`Wind-Schritt ${stepIdx} (${steps[stepIdx].timestamp}) fehlgeschlagen:`, e.message);
                    });
                batch.push(p);
            }
            await Promise.all(batch);
            if (i + CONCURRENCY < steps.length) {
                await new Promise(r => setTimeout(r, 250));
            }
        }

        // Zeitliche LERP-Rekonstruktion für einzelne fehlgeschlagene Schritte
        for (let i = 0; i < steps.length; i++) {
            if (!validSteps[i]) {
                let prevIdx = i - 1;
                while (prevIdx >= 0 && !validSteps[prevIdx]) prevIdx--;
                let nextIdx = i + 1;
                while (nextIdx < steps.length && !validSteps[nextIdx]) nextIdx++;
                const stride = PTS_PER_STEP * 2;
                const dst = masterInt16.subarray(i * stride, (i + 1) * stride);
                if (prevIdx >= 0 && nextIdx < steps.length) {
                    const t0 = steps[prevIdx].timeMs, t1 = steps[nextIdx].timeMs, tc = steps[i].timeMs;
                    const f = t1 !== t0 ? (tc - t0) / (t1 - t0) : 0.5;
                    const a = masterInt16.subarray(prevIdx * stride, (prevIdx + 1) * stride);
                    const b = masterInt16.subarray(nextIdx * stride, (nextIdx + 1) * stride);
                    for (let k = 0; k < stride; k++) dst[k] = Math.round((1 - f) * a[k] + f * b[k]);
                    validSteps[i] = true;
                } else if (prevIdx >= 0) {
                    dst.set(masterInt16.subarray(prevIdx * stride, (prevIdx + 1) * stride));
                    validSteps[i] = true;
                } else if (nextIdx < steps.length) {
                    dst.set(masterInt16.subarray(nextIdx * stride, (nextIdx + 1) * stride));
                    validSteps[i] = true;
                }
            }
        }

        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        console.log(`Wind-Download in ${elapsed}s abgeschlossen!`);

        const buffer = Buffer.from(masterInt16.buffer);
        const base64Str = buffer.toString('base64');

        const metadata = {
            nx: NX, ny: NY,
            dx: 1.0, dy: 1.0,
            la1: 90, lo1: 0,
            components: 2,
            scale: 0.1,
            unit: 'm/s',
            steps: steps.map(s => ({ hour: s.hour, timestamp: s.timestamp, timeMs: s.timeMs }))
        };

        const fileContent = `// Globaler 10m-Wind (U & V, 1.0° GFS)
// Automatisch generiert von fetch_wind_timeline.js
var windMetadata = ${JSON.stringify(metadata)};
var windB64 = "${base64Str}";
`;
        fs.writeFileSync('wind_data.js', fileContent);
        console.log(`ERFOLG: wind_data.js geschrieben (${(base64Str.length / 1024 / 1024).toFixed(2)} MB Base64, ${steps.length} Schritte)!`);
    } catch (e) {
        console.error('Fehler:', e);
        process.exitCode = 1;
    }
}

run();
