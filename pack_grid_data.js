// Packt die von fetch_*_timeline.js / fetch_gfs_0p25.js erzeugten <layer>_data.js (Base64-Int16-Gitter,
// alle Zeitschritte) in ein Format, bei dem der Browser einzelne Zeitschritte per HTTP-Range laden kann:
//   <layer>_data.bin   = aneinandergehängte gzip-Blöcke, ein Block je Zeitschritt
//                        (Block-Inhalt: Int16-Gitter, Byte-Ebenen getrennt: erst alle Low-Bytes, dann alle High-Bytes)
//   Zusätzlich <layer>_c_data.bin / <layer>_c_index.json: gleiches Format auf dem groben 0.5deg-Gitter.
//   Optional <layer>_ext_data.js: zusätzliche 0.5deg-Zeitschritte (z. B. Tage 4-7 ab +87h), die nur im
//   groben Level gepackt werden; in <layer>_index.json erhalten sie { coarseOnly: true }.
//   Für Vektor-Ebenen (z. B. wind mit components: 2) liegen je Schritt u und v hintereinander (pts * 2 Werte).
// Aufruf: node pack_grid_data.js temp solar cloud wind   (liest <layer>_data.js im aktuellen Ordner)
const fs = require('fs');
const zlib = require('zlib');

// Kodiert einen einzelnen Zeitschritt (Int16-LE Buffer mit valCount Werten) als byte-plane-getrennten gzip-Block.
function encodeStepBlock(stepBuf, valCount) {
    const shuffled = Buffer.alloc(valCount * 2);
    for (let i = 0; i < valCount; i++) {
        shuffled[i] = stepBuf[2 * i];
        shuffled[valCount + i] = stepBuf[2 * i + 1];
    }
    return zlib.gzipSync(shuffled, { level: 9 });
}

// Schreibt ein Auflösungs-Level:
// fineSteps / fineBuf enthalten entweder alle Schritte oder bei coarseOnly-Erweiterung nur die feinen Schritte,
// gefolgt von extSteps (ohne Bytes im feinen .bin, markiert als coarseOnly: true).
function writeLevel(layer, dir, meta, steps, buf, suffix, extra, extMeta, extBuf) {
    const components = meta.components || 1;
    const pts = meta.nx * meta.ny;
    const valCount = pts * components;
    const stepBytes = valCount * 2;
    if (buf.length !== steps.length * stepBytes) {
        throw new Error(`${layer}${suffix}: Datenlänge ${buf.length} passt nicht zu ${steps.length} Schritten à ${valCount} Werten`);
    }
    const blocks = [];
    const outSteps = [];
    let offset = 0;

    for (let s = 0; s < steps.length; s++) {
        const sub = buf.subarray(s * stepBytes, (s + 1) * stepBytes);
        const gz = encodeStepBlock(sub, valCount);
        blocks.push(gz);
        outSteps.push(Object.assign({}, steps[s], { offset, length: gz.length }));
        offset += gz.length;
    }

    if (extMeta && extMeta.steps && extMeta.steps.length > 0) {
        if (suffix === '_c') {
            const extStepBytes = valCount * 2;
            if (!extBuf || extBuf.length !== extMeta.steps.length * extStepBytes) {
                throw new Error(`${layer}${suffix} ext: Datenlänge passt nicht zu ${extMeta.steps.length} Schritten`);
            }
            for (let s = 0; s < extMeta.steps.length; s++) {
                const sub = extBuf.subarray(s * extStepBytes, (s + 1) * extStepBytes);
                const gz = encodeStepBlock(sub, valCount);
                blocks.push(gz);
                outSteps.push(Object.assign({}, extMeta.steps[s], { offset, length: gz.length }));
                offset += gz.length;
            }
        } else {
            for (let s = 0; s < extMeta.steps.length; s++) {
                outSteps.push(Object.assign({}, extMeta.steps[s], { coarseOnly: true, offset: 0, length: 0 }));
            }
        }
    }

    const bin = Buffer.concat(blocks);
    const version = require('crypto').createHash('sha1').update(bin).digest('hex').slice(0, 10);
    const index = Object.assign({}, meta, extra || {}, { layer, pts, components, version, format: 'gzip-blocks-int16-byteplanes-v1', steps: outSteps });
    fs.writeFileSync(`${dir}/${layer}${suffix}_data.bin`, bin);
    fs.writeFileSync(`${dir}/${layer}${suffix}_index.json`, JSON.stringify(index));
    return { offset, totalSteps: outSteps.length };
}

// Grobes Gitter (Faktor 2, Punktabtastung auf den Gitterknoten: 0.25deg -> 0.5deg).
function coarsen2(buf, nx, ny, nSteps) {
    const cnx = nx / 2, cny = (ny - 1) / 2 + 1;
    const out = Buffer.alloc(nSteps * cnx * cny * 2);
    for (let s = 0; s < nSteps; s++) {
        const src = s * nx * ny * 2, dst = s * cnx * cny * 2;
        for (let r = 0; r < cny; r++) {
            for (let x = 0; x < cnx; x++) {
                const si = src + ((r * 2) * nx + x * 2) * 2, di = dst + (r * cnx + x) * 2;
                out[di] = buf[si];
                out[di + 1] = buf[si + 1];
            }
        }
    }
    return { out, cnx, cny };
}

function readLayerJs(path, varPrefix) {
    const text = fs.readFileSync(path, 'utf8');
    const metaMatch = text.match(new RegExp(`(?:const|var) ${varPrefix}Metadata = (\\{[\\s\\S]*?\\});`));
    const b64Match = text.match(new RegExp(`(?:const|var) ${varPrefix}B64 = "([^"]*)"`));
    if (!metaMatch || !b64Match) throw new Error(`${path}: Metadata/B64 nicht gefunden (Format geändert?)`);
    return {
        meta: JSON.parse(metaMatch[1]),
        buf: Buffer.from(b64Match[1], 'base64')
    };
}

function packLayer(layer, dir) {
    const srcPath = `${dir}/${layer}_data.js`;
    const { meta, buf } = readLayerJs(srcPath, layer);
    const steps = meta.steps;

    const extPath = `${dir}/${layer}_ext_data.js`;
    let extMeta = null, extBuf = null;
    if (fs.existsSync(extPath)) {
        const ext = readLayerJs(extPath, `${layer}Ext`);
        extMeta = ext.meta;
        extBuf = ext.buf;
    }

    const fineRes = writeLevel(layer, dir, meta, steps, buf, '', null, extMeta, extBuf);
    let coarseBytes = 0;
    if ((meta.components || 1) === 1 && meta.nx % 2 === 0 && (meta.ny - 1) % 2 === 0) {
        const { out, cnx, cny } = coarsen2(buf, meta.nx, meta.ny, steps.length);
        const cmeta = Object.assign({}, meta, { nx: cnx, ny: cny, dx: meta.dx * 2, dy: meta.dy * 2 });
        if (extMeta && (extMeta.nx !== cnx || extMeta.ny !== cny)) {
            throw new Error(`${extPath}: Gittergröße ${extMeta.nx}x${extMeta.ny} passt nicht zu grob ${cnx}x${cny}`);
        }
        const coarseRes = writeLevel(layer, dir, cmeta, steps, out, '_c', { factor: 2 }, extMeta, extBuf);
        coarseBytes = coarseRes.offset;
    }
    return { layer, steps: fineRes.totalSteps, fineSteps: steps.length, bytes: fineRes.offset, coarseBytes };
}

module.exports = { packLayer };

if (require.main === module) {
    const layers = process.argv.slice(2);
    if (!layers.length) { console.error('Usage: node pack_grid_data.js temp solar cloud wind'); process.exit(2); }
    for (const l of layers) {
        const r = packLayer(l, '.');
        console.log(`${r.layer}: ${r.steps} Schritte (${r.fineSteps} fein), fein ${(r.bytes / 1048576).toFixed(1)} MB, grob ${(r.coarseBytes / 1048576).toFixed(1)} MB`);
    }
}
