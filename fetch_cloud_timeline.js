// Wolkenwassergehalt (kg/m^2, integriert über die ganze Atmosphärensäule) aus GFS 0.25°, für die
// Nachtseite der Einstrahlungs-Karte: Sonneneinstrahlung sagt nachts nichts über Bewölkung aus
// (überall ~0), daher wird dort separat echte Bewölkung eingeblendet.
//
// Bewusst NICHT "Total_cloud_cover_entire_atmosphere" (Bedeckungsgrad in %): dessen Verteilung ist
// stark bimodal (>50% der Erde meldet 90-100%, da schon dünner hoher Cirrus als "bedeckt" zählt),
// was die Nachtseite bei linearer Abbildung massiv überzeichnet wirken lässt. Der Wasser-/Eisgehalt
// korreliert dagegen direkt mit der optischen Dicke - genau das, was tagsüber als Einstrahlungs-
// Einbruch sichtbar ist - und ist kontinuierlich rechtsschief verteilt (Median ~0.006 kg/m²,
// P95 ~0.5, P99 ~1.1), wodurch dichte Sturmsysteme sich klar von dünnem Dunst absetzen.
//
// Nutzt dieselbe THREDDS-"time"-Dimension wie fetch_gfs_0p25.js (Temperature_height_above_ground
// und Cloud_water_entire_atmosphere_single_layer teilen sich exakt dieselbe Zeitachse),
// Referenzdatum wird dynamisch gelesen statt hartkodiert.
//
// CLI-Override für schnelle Tests: `node fetch_cloud_timeline.js --steps=3 --stride=4`
const fs = require('fs');
const https = require('https');

const BASE_URL = 'https://thredds.ucar.edu/thredds/dodsC/grib/NCEP/GFS/Global_0p25deg/Best';
const VAR = 'Cloud_water_entire_atmosphere_single_layer';

const argv = Object.fromEntries(process.argv.slice(2).map(a => {
    const m = a.match(/^--([^=]+)=(.*)$/);
    return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true];
}));

const STRIDE = parseInt(argv.stride || '1', 10);
// 36 statt 33 Schritte: -24h bis +81h, 9h Extra-Puffer für die Staleness zwischen zwei
// 6-stündlichen Abrufen - siehe fetch_solar_timeline.js für die ausführliche Begründung.
const NUM_STEPS = parseInt(argv.steps || '36', 10);
const EXT_6H_STEPS = argv.steps ? 0 : 16; // +87h .. +177h im 6h-Takt bei 0.5° (Tage 4-7 + Puffer)
const BACK_STEPS = parseInt(argv.back || '8', 10);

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
    console.log('Ermittle Referenzdatum und Zeitachse (time) für die Wolkendaten...');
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
    const steps = [];
    for (let i = 0; i < NUM_STEPS; i++) {
        const targetIdx = startIdx + i;
        if (targetIdx >= times.length) break;
        const stepDate = new Date(baseDate + times[targetIdx] * 3600000);
        steps.push({
            threddsIdx: targetIdx,
            hour: (i - BACK_STEPS) * 3,
            timestamp: stepDate.toISOString(),
            timeMs: stepDate.getTime()
        });
    }

    const extSteps = [];
    const last3hIdx = startIdx + NUM_STEPS - 1;
    for (let k = 1; k <= EXT_6H_STEPS; k++) {
        const targetIdx = last3hIdx + k * 2;
        if (targetIdx >= times.length) break;
        const stepDate = new Date(baseDate + times[targetIdx] * 3600000);
        extSteps.push({
            threddsIdx: targetIdx,
            hour: 81 + k * 6,
            timestamp: stepDate.toISOString(),
            timeMs: stepDate.getTime()
        });
    }

    const lastStep = extSteps.length ? extSteps[extSteps.length - 1] : steps[steps.length - 1];
    console.log(`Live-Index: ${bestIdx} von ${times.length}. Zeitfenster: ${steps[0].timestamp} bis ${lastStep.timestamp} (${steps.length} fein + ${extSteps.length} grob)`);
    return { steps, extSteps };
}

async function fetchTextWithRetry(url, retries = 2) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await fetchText(url);
        } catch (e) {
            if (attempt >= retries) throw e;
            console.warn(`  Verbindungsfehler (${e.message}), Versuch ${attempt + 2}/${retries + 1}...`);
        }
    }
}

async function fetchSingleStep(threddsIdx, stepNumber, totalSteps, stride = STRIDE) {
    const t0 = Date.now();
    const lonIdx = `0:${stride}:${FULL_NX - 1}`;
    const latIdx = `0:${stride}:${FULL_NY - 1}`;
    const ptsExpected = stride === STRIDE ? PTS_PER_STEP : EXT_PTS_PER_STEP;
    const url = `${BASE_URL}.ascii?${VAR}[${threddsIdx}][${latIdx}][${lonIdx}]`;
    const text = await fetchTextWithRetry(url);

    const marker = `${VAR}.${VAR}`;
    const parts = text.split(marker);
    if (parts.length < 2) throw new Error(`Parse-Fehler bei Schritt ${threddsIdx}`);
    const dataBlock = parts[1].split(`${VAR}.time`)[0];

    const int16Array = new Int16Array(ptsExpected);
    let count = 0;
    const lines = dataBlock.split('\n').filter(l => l.includes(','));
    for (const line of lines) {
        const parts2 = line.split(',').slice(1);
        for (const p of parts2) {
            const v = parseFloat(p.trim());
            if (isNaN(v) || count >= ptsExpected) continue;
            const clamped = Math.max(0, Math.min(20, v)); // kg/m^2, 20 als großzügige Sicherheitsobergrenze
            int16Array[count++] = Math.round(clamped * 1000); // 0.001 kg/m^2 Genauigkeit
        }
    }

    const duration = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`[${stepNumber}/${totalSteps}] Schritt ${threddsIdx} (${stride * 0.25}°) geladen in ${duration}s (${count.toLocaleString()} Messpunkte)`);
    if (count !== ptsExpected) {
        console.warn(`  WARNUNG: erwartet ${ptsExpected} Punkte, erhalten ${count}`);
    }
    return int16Array;
}

async function run() {
    try {
        const { steps, extSteps } = await fetchTimeIndices();
        const totalPoints = steps.length * PTS_PER_STEP;
        const masterInt16 = new Int16Array(totalPoints);
        const extMasterInt16 = new Int16Array(extSteps.length * EXT_PTS_PER_STEP);
        const totalDownloads = steps.length + extSteps.length;

        console.log(`Starte Download von ${steps.length} feinen (${0.25 * STRIDE}°) + ${extSteps.length} erweiterten (${0.25 * EXT_STRIDE}°, Tage 4-7) Zeitschritten...`);
        const startTime = Date.now();

        const CONCURRENCY = 2;
        for (let i = 0; i < steps.length; i += CONCURRENCY) {
            const batch = [];
            for (let j = 0; j < CONCURRENCY && (i + j) < steps.length; j++) {
                const stepIdx = i + j;
                const p = fetchSingleStep(steps[stepIdx].threddsIdx, stepIdx + 1, totalDownloads, STRIDE).then(arr => {
                    masterInt16.set(arr, stepIdx * PTS_PER_STEP);
                });
                batch.push(p);
            }
            await Promise.all(batch);
            if (i + CONCURRENCY < steps.length) {
                await new Promise(r => setTimeout(r, 400));
            }
        }

        for (let i = 0; i < extSteps.length; i += CONCURRENCY) {
            const batch = [];
            for (let j = 0; j < CONCURRENCY && (i + j) < extSteps.length; j++) {
                const extIdx = i + j;
                const p = fetchSingleStep(extSteps[extIdx].threddsIdx, steps.length + extIdx + 1, totalDownloads, EXT_STRIDE).then(arr => {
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
        console.log(`Alle ${totalDownloads} Zeitschritte erfolgreich in ${elapsed}s heruntergeladen!`);

        const buffer = Buffer.from(masterInt16.buffer);
        const base64Str = buffer.toString('base64');
        console.log(`Base64-Größe: ${(base64Str.length / 1024 / 1024).toFixed(2)} MB`);

        const metadata = {
            nx: NX, ny: NY,
            dx: 0.25 * STRIDE, dy: 0.25 * STRIDE,
            la1: 90, lo1: 0,
            scale: 0.001,
            unit: 'kg/m^2',
            steps: steps.map(s => ({ hour: s.hour, timestamp: s.timestamp, timeMs: s.timeMs }))
        };

        const fileContent = `// Globaler Wolkenwassergehalt (kg/m^2, Säule) aus GFS 0.25°.
// Automatisch generiert von fetch_cloud_timeline.js
var cloudMetadata = ${JSON.stringify(metadata)};
var cloudB64 = "${base64Str}";

var cloudData = (() => {
    const raw = typeof atob !== 'undefined' ? atob(cloudB64) : Buffer.from(cloudB64, 'base64').toString('binary');
    const len = raw.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = raw.charCodeAt(i);
    const int16 = new Int16Array(bytes.buffer);
    const ptsPerStep = cloudMetadata.nx * cloudMetadata.ny;
    return cloudMetadata.steps.map((s, idx) => {
        const sub = int16.subarray(idx * ptsPerStep, (idx + 1) * ptsPerStep);
        return {
            hour: s.hour,
            timestamp: s.timestamp,
            timeMs: s.timeMs,
            header: { nx: cloudMetadata.nx, ny: cloudMetadata.ny, dx: cloudMetadata.dx, dy: cloudMetadata.dy, la1: cloudMetadata.la1, lo1: cloudMetadata.lo1 },
            scale: cloudMetadata.scale,
            data: sub
        };
    });
})();
cloudB64 = null;
`;

        fs.writeFileSync('cloud_data.js', fileContent);
        console.log('ERFOLG: cloud_data.js geschrieben!');

        if (extSteps.length > 0) {
            const extBuffer = Buffer.from(extMasterInt16.buffer);
            const extBase64Str = extBuffer.toString('base64');
            const extMetadata = {
                nx: EXT_NX, ny: EXT_NY,
                dx: 0.25 * EXT_STRIDE, dy: 0.25 * EXT_STRIDE,
                la1: 90, lo1: 0,
                scale: 0.001,
                unit: 'kg/m^2',
                steps: extSteps.map(s => ({ hour: s.hour, timestamp: s.timestamp, timeMs: s.timeMs }))
            };
            fs.writeFileSync('cloud_ext_data.js', `// GFS 0.5° Wolken Tage 4-7 (+87h..+177h)\nvar cloudExtMetadata = ${JSON.stringify(extMetadata)};\nvar cloudExtB64 = "${extBase64Str}";\n`);
            console.log(`ERFOLG: cloud_ext_data.js geschrieben (${extSteps.length} Schritte à 6h, 0.5°)!`);
        }
    } catch (e) {
        console.error('Fehler:', e);
        process.exitCode = 1;
    }
}

run();
