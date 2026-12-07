// Copyright (c) std-microblock and SponsorSkipperNet contributors — MIT License
// 完整许可文本见 models/sponsorskipper/LICENSE.sponsorskipper
// 以下特征提取与解码代码移植自 SponsorSkipperNet（MIT，作者 std-microblock）
// https://github.com/std-microblock/SponsorSkipperNet
// 原文件：extension/src/core/fbank.ts、extension/src/core/sponsor-decoder.ts、shared/categories.ts
// 仅做 TypeScript → JavaScript 类型擦除与模块合并，算法未改动。

/* ===== categories.ts ===== */
const CATEGORY_LIST = [
    {
        id: "sponsor",
        name: "Sponsor / Paid Promotion",
        shortName: "Sponsor",
        description: "Paid endorsements, sponsored ad reads, product placements, and promo codes",
        color: "#00d400",
        previewColor: "#007800",
        opacity: 0.78,
        defaultAction: "auto"
    },
    {
        id: "selfpromo",
        name: "Self-Promotion",
        shortName: "Self-Promo",
        description: "Creator merchandise, paid courses, newsletters, or channel membership plugs",
        color: "#facc15",
        previewColor: "#a16207",
        opacity: 0.75,
        defaultAction: "manual"
    },
    {
        id: "interaction",
        name: "Interaction Reminder",
        shortName: "Interaction",
        description: "Calls to like, subscribe, comment, share, or enable notifications",
        color: "#cc00ff",
        previewColor: "#6c0087",
        opacity: 0.75,
        defaultAction: "manual"
    },
    {
        id: "intro",
        name: "Intro / Intermission",
        shortName: "Intro",
        description: "Long opening sequences, bumpers, or non-content warm-up chatter",
        color: "#00e5ff",
        previewColor: "#007c91",
        opacity: 0.75,
        defaultAction: "manual"
    },
    {
        id: "outro",
        name: "Outro / Endcards",
        shortName: "Outro",
        description: "Closing credits, thank-you rolls, next-episode teasers, and end screens",
        color: "#3b82f6",
        previewColor: "#1d4ed8",
        opacity: 0.75,
        defaultAction: "manual"
    }
];
const MODEL_CATEGORIES = CATEGORY_LIST.map((c)=>c.id);
const CATEGORY_MAP = Object.fromEntries(CATEGORY_LIST.map((c)=>[
        c.id,
        c
    ]));
function getDefaultCategoryActions() {
    return Object.fromEntries(CATEGORY_LIST.map((c)=>[
            c.id,
            c.defaultAction
        ]));
}
const DEFAULT_SETTINGS = {
    enabled: true,
    enabledSites: [],
    inferenceBackend: "auto",
    autoAnalyzeOnOpen: true,
    speculativePrefetch: true,
    pauseOnBattery: false,
    sponsorThreshold: 0.85,
    otherThreshold: 0.65,
    skipOnSeekToSegment: false,
    showSkipNotice: true,
    advanceSkipNotice: true,
    skipNoticeDurationBeforeSec: 3,
    skipNoticeDurationSec: 4,
    noticeVisibilityMode: "faded-auto",
    cacheTtlHours: 168,
    categories: getDefaultCategoryActions()
};

/* ===== fbank.ts ===== */
const FBANK_SAMPLE_RATE = 16000;
const FBANK_NUM_MELS = 80;
const FBANK_FRAME_LENGTH_SAMPLES = 400;
const FBANK_FRAME_SHIFT_SAMPLES = 160;
const FBANK_FFT_SIZE = 512;
const FBANK_LFR_M = 7;
const FBANK_LFR_N = 6;
const FBANK_LFR_FEAT_DIM = FBANK_NUM_MELS * FBANK_LFR_M;
const ACOUSTIC_FEAT_DIM = 8;
const FBANK_SHIFT_SEC = 0.01;
const FBANK_CENTER_OFFSET_SEC = 0.0125;
const UPSCALE_FACTOR = 32768.0;
const PREEMPH_COEFF = 0.97;
const LOW_FREQ_HZ = 20.0;
const HIGH_FREQ_HZ = 8000.0;
const FLOAT32_EPSILON = 1.1920928955078125e-7;
function parseCmvnJson(raw) {
    if (!raw || typeof raw !== "object") {
        throw new Error("Invalid CMVN JSON: expected an object");
    }
    const obj = raw;
    let rawMeans;
    let rawVars;
    if (Array.isArray(obj.cmvn) && obj.cmvn.length >= 2) {
        rawMeans = obj.cmvn[0];
        rawVars = obj.cmvn[1];
    } else if (Array.isArray(obj.means) && Array.isArray(obj.vars)) {
        rawMeans = obj.means;
        rawVars = obj.vars;
    } else {
        throw new Error("Invalid CMVN JSON: expected `cmvn: [means, vars]` or `{ means, vars }`");
    }
    if (!Array.isArray(rawMeans) || !Array.isArray(rawVars)) {
        throw new Error("Invalid CMVN JSON: means and vars must be numeric arrays");
    }
    if (rawMeans.length === 0 || rawMeans.length !== rawVars.length) {
        throw new Error(`Invalid CMVN JSON: mismatched lengths (means=${rawMeans.length}, vars=${rawVars.length})`);
    }
    const dim = rawMeans.length;
    const means = new Float32Array(dim);
    const vars = new Float32Array(dim);
    for(let i = 0; i < dim; i++){
        const m = Number(rawMeans[i]);
        const v = Number(rawVars[i]);
        if (!Number.isFinite(m) || !Number.isFinite(v)) {
            throw new Error(`Invalid CMVN JSON: non-finite value at index ${i}`);
        }
        means[i] = m;
        vars[i] = v;
    }
    return {
        means,
        vars
    };
}
let cachedTables = null;
function melScale(freqHz) {
    return 1127.0 * Math.log(1.0 + freqHz / 700.0);
}
function getDspTables() {
    if (cachedTables) return cachedTables;
    const hammingWindow = new Float64Array(FBANK_FRAME_LENGTH_SAMPLES);
    const denom = FBANK_FRAME_LENGTH_SAMPLES - 1;
    for(let n = 0; n < FBANK_FRAME_LENGTH_SAMPLES; n++){
        hammingWindow[n] = 0.54 - 0.46 * Math.cos(2.0 * Math.PI * n / denom);
    }
    const n = FBANK_FFT_SIZE;
    const bits = 9;
    const bitReverse = new Uint16Array(n);
    for(let i = 0; i < n; i++){
        let x = i;
        let rev = 0;
        for(let b = 0; b < bits; b++){
            rev = rev << 1 | x & 1;
            x >>= 1;
        }
        bitReverse[i] = rev;
    }
    const stageCos = [];
    const stageSin = [];
    for(let len = 2; len <= n; len <<= 1){
        const half = len >> 1;
        const cosArr = new Float64Array(half);
        const sinArr = new Float64Array(half);
        const angleStep = -2.0 * Math.PI / len;
        for(let k = 0; k < half; k++){
            const angle = angleStep * k;
            cosArr[k] = Math.cos(angle);
            sinArr[k] = Math.sin(angle);
        }
        stageCos.push(cosArr);
        stageSin.push(sinArr);
    }
    const numFftBins = FBANK_FFT_SIZE >> 1;
    const fftBinWidth = FBANK_SAMPLE_RATE / FBANK_FFT_SIZE;
    const melLow = melScale(LOW_FREQ_HZ);
    const melHigh = melScale(HIGH_FREQ_HZ);
    const melDelta = (melHigh - melLow) / (FBANK_NUM_MELS + 1);
    const fftMel = new Float64Array(numFftBins);
    for(let k = 0; k < numFftBins; k++){
        fftMel[k] = melScale(k * fftBinWidth);
    }
    const melFilters = new Array(FBANK_NUM_MELS);
    for(let b = 0; b < FBANK_NUM_MELS; b++){
        const leftMel = melLow + b * melDelta;
        const centerMel = melLow + (b + 1) * melDelta;
        const rightMel = melLow + (b + 2) * melDelta;
        const upDenom = centerMel - leftMel;
        const downDenom = rightMel - centerMel;
        let startBin = numFftBins;
        let endBin = 0;
        const dense = new Float64Array(numFftBins);
        for(let k = 0; k < numFftBins; k++){
            const m = fftMel[k];
            const upSlope = (m - leftMel) / upDenom;
            const downSlope = (rightMel - m) / downDenom;
            const w = Math.max(0.0, Math.min(upSlope, downSlope));
            if (w > 0.0) {
                dense[k] = w;
                if (k < startBin) startBin = k;
                if (k + 1 > endBin) endBin = k + 1;
            }
        }
        if (startBin >= endBin) {
            melFilters[b] = {
                startBin: 0,
                endBin: 0,
                weights: new Float64Array(0)
            };
        } else {
            melFilters[b] = {
                startBin,
                endBin,
                weights: dense.slice(startBin, endBin)
            };
        }
    }
    cachedTables = {
        hammingWindow,
        bitReverse,
        stageCos,
        stageSin,
        melFilters
    };
    return cachedTables;
}
function fft512InPlace(re, im, tables) {
    const n = FBANK_FFT_SIZE;
    const bitRev = tables.bitReverse;
    for(let i = 0; i < n; i++){
        const j = bitRev[i];
        if (i < j) {
            const tmpRe = re[i];
            re[i] = re[j];
            re[j] = tmpRe;
            const tmpIm = im[i];
            im[i] = im[j];
            im[j] = tmpIm;
        }
    }
    let stageIdx = 0;
    for(let len = 2; len <= n; len <<= 1){
        const half = len >> 1;
        const cosArr = tables.stageCos[stageIdx];
        const sinArr = tables.stageSin[stageIdx];
        stageIdx++;
        for(let i = 0; i < n; i += len){
            for(let j = 0; j < half; j++){
                const idxA = i + j;
                const idxB = idxA + half;
                const wRe = cosArr[j];
                const wIm = sinArr[j];
                const bRe = re[idxB];
                const bIm = im[idxB];
                const tRe = wRe * bRe - wIm * bIm;
                const tIm = wRe * bIm + wIm * bRe;
                const aRe = re[idxA];
                const aIm = im[idxA];
                re[idxA] = aRe + tRe;
                im[idxA] = aIm + tIm;
                re[idxB] = aRe - tRe;
                im[idxB] = aIm - tIm;
            }
        }
    }
}
function computeKaldiFbank(waveform) {
    const numSamples = waveform.length;
    if (numSamples < FBANK_FRAME_LENGTH_SAMPLES) {
        return {
            data: new Float32Array(0),
            numFrames: 0,
            numMels: FBANK_NUM_MELS
        };
    }
    const tables = getDspTables();
    const numFrames = 1 + Math.floor((numSamples - FBANK_FRAME_LENGTH_SAMPLES) / FBANK_FRAME_SHIFT_SAMPLES);
    const out = new Float32Array(numFrames * FBANK_NUM_MELS);
    const frameBuf = new Float64Array(FBANK_FRAME_LENGTH_SAMPLES);
    const fftRe = new Float64Array(FBANK_FFT_SIZE);
    const fftIm = new Float64Array(FBANK_FFT_SIZE);
    const powerSpec = new Float64Array(FBANK_FFT_SIZE >> 1);
    const hamming = tables.hammingWindow;
    const melFilters = tables.melFilters;
    for(let f = 0; f < numFrames; f++){
        const startSample = f * FBANK_FRAME_SHIFT_SAMPLES;
        let sum = 0.0;
        for(let i = 0; i < FBANK_FRAME_LENGTH_SAMPLES; i++){
            const v = waveform[startSample + i] * UPSCALE_FACTOR;
            frameBuf[i] = v;
            sum += v;
        }
        const mean = sum / FBANK_FRAME_LENGTH_SAMPLES;
        for(let i = 0; i < FBANK_FRAME_LENGTH_SAMPLES; i++){
            frameBuf[i] -= mean;
        }
        for(let i = FBANK_FRAME_LENGTH_SAMPLES - 1; i >= 1; i--){
            frameBuf[i] -= PREEMPH_COEFF * frameBuf[i - 1];
        }
        frameBuf[0] -= PREEMPH_COEFF * frameBuf[0];
        for(let i = 0; i < FBANK_FRAME_LENGTH_SAMPLES; i++){
            fftRe[i] = frameBuf[i] * hamming[i];
        }
        fftRe.fill(0.0, FBANK_FRAME_LENGTH_SAMPLES);
        fftIm.fill(0.0);
        fft512InPlace(fftRe, fftIm, tables);
        for(let k = 0; k < 256; k++){
            const re = fftRe[k];
            const im = fftIm[k];
            powerSpec[k] = re * re + im * im;
        }
        const rowOffset = f * FBANK_NUM_MELS;
        for(let b = 0; b < FBANK_NUM_MELS; b++){
            const filter = melFilters[b];
            const weights = filter.weights;
            const startBin = filter.startBin;
            const len = weights.length;
            let energy = 0.0;
            for(let j = 0; j < len; j++){
                energy += powerSpec[startBin + j] * weights[j];
            }
            out[rowOffset + b] = Math.log(energy > FLOAT32_EPSILON ? energy : FLOAT32_EPSILON);
        }
    }
    return {
        data: out,
        numFrames,
        numMels: FBANK_NUM_MELS
    };
}
function applyLfr(fbank, numFrames, numMels = FBANK_NUM_MELS, lfrM = FBANK_LFR_M, lfrN = FBANK_LFR_N) {
    const featDim = numMels * lfrM;
    if (numFrames <= 0 || fbank.length === 0) {
        return {
            data: new Float32Array(0),
            numFrames: 0,
            featDim
        };
    }
    const outFrames = Math.ceil(numFrames / lfrN);
    const leftPad = Math.floor((lfrM - 1) / 2);
    const out = new Float32Array(outFrames * featDim);
    for(let t = 0; t < outFrames; t++){
        const baseSrc = t * lfrN - leftPad;
        const dstFrameOffset = t * featDim;
        for(let m = 0; m < lfrM; m++){
            let srcIdx = baseSrc + m;
            if (srcIdx < 0) srcIdx = 0;
            else if (srcIdx >= numFrames) srcIdx = numFrames - 1;
            const srcOffset = srcIdx * numMels;
            const dstOffset = dstFrameOffset + m * numMels;
            out.set(fbank.subarray(srcOffset, srcOffset + numMels), dstOffset);
        }
    }
    return {
        data: out,
        numFrames: outFrames,
        featDim
    };
}
function applyCmvn(lfr, numFrames, featDim, cmvn) {
    if (numFrames <= 0 || featDim <= 0) {
        return new Float32Array(0);
    }
    if (cmvn.means.length < featDim || cmvn.vars.length < featDim) {
        throw new Error(`CMVN dimension (${cmvn.means.length}) is smaller than feature dimension (${featDim})`);
    }
    const out = new Float32Array(numFrames * featDim);
    const means = cmvn.means;
    const vars = cmvn.vars;
    for(let t = 0; t < numFrames; t++){
        const rowOffset = t * featDim;
        for(let d = 0; d < featDim; d++){
            out[rowOffset + d] = (lfr[rowOffset + d] + means[d]) * vars[d];
        }
    }
    return out;
}
function extractSenseVoiceFrontendWithFbank(waveform16k, cmvn) {
    const fbank = computeKaldiFbank(waveform16k);
    if (fbank.numFrames === 0) {
        return {
            feats: new Float32Array(0),
            numFrames: 0,
            featDim: FBANK_LFR_FEAT_DIM,
            fbankData: new Float32Array(0),
            numFbankFrames: 0
        };
    }
    const lfr = applyLfr(fbank.data, fbank.numFrames, fbank.numMels, FBANK_LFR_M, FBANK_LFR_N);
    const feats = applyCmvn(lfr.data, lfr.numFrames, lfr.featDim, cmvn);
    return {
        feats,
        numFrames: lfr.numFrames,
        featDim: lfr.featDim,
        fbankData: fbank.data,
        numFbankFrames: fbank.numFrames
    };
}
function extractSenseVoiceFrontend(waveform16k, cmvn) {
    const res = extractSenseVoiceFrontendWithFbank(waveform16k, cmvn);
    return {
        feats: res.feats,
        numFrames: res.numFrames,
        featDim: res.featDim
    };
}
function clipRange(v, lo, hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}
function computeAcousticBoundaryFeaturesSlice(wavChunk, fbankChunk, numFbankFrames, chunkStartSec, keepStartSec, keepEndSec, outAcoustic, outCounts, totalBins, stepSec = 0.25, binOffset = 0) {
    if (totalBins <= 0 || wavChunk.length === 0) return;
    const bStart = Math.max(binOffset, Math.floor(keepStartSec / stepSec));
    const bEnd = Math.min(binOffset + totalBins, Math.ceil(keepEndSec / stepSec));
    const nSamples = wavChunk.length;
    const subRms = new Float64Array(10);
    const subLog = new Float64Array(10);
    const melMean = new Float64Array(FBANK_NUM_MELS);
    for(let b = bStart; b < bEnd; b++){
        const localIdx = b - binOffset;
        if (localIdx < 0 || localIdx >= totalBins) continue;
        const binT0 = b * stepSec;
        const binT1 = (b + 1) * stepSec;
        const binMid = 0.5 * (binT0 + binT1);
        if (binMid < keepStartSec - 1e-6 || binMid >= keepEndSec + 1e-6) {
            continue;
        }
        const s0 = Math.max(0, Math.round((binT0 - chunkStartSec) * FBANK_SAMPLE_RATE));
        const s1 = Math.min(nSamples, Math.round((binT1 - chunkStartSec) * FBANK_SAMPLE_RATE));
        const winLen = s1 - s0;
        if (winLen <= 0) continue;
        let sumSqAll = 0.0;
        let zcCount = 0;
        let prevNonNeg = wavChunk[s0] >= 0.0;
        for(let i = s0; i < s1; i++){
            const sample = wavChunk[i];
            sumSqAll += sample * sample;
            if (i > s0) {
                const curNonNeg = sample >= 0.0;
                if (curNonNeg !== prevNonNeg) {
                    zcCount++;
                }
                prevNonNeg = curNonNeg;
            }
        }
        const rmsAll = Math.sqrt(sumSqAll / winLen);
        const ch0 = clipRange((Math.log10(rmsAll + 1e-5) + 2.5) / 2.0, -2.0, 2.0);
        const subN = 10;
        const subLen = Math.max(1, Math.floor(winLen / subN));
        let actualSubs = 0;
        let silentSubs = 0;
        let sumSubLog = 0.0;
        for(let k = 0; k < subN; k++){
            const a = k * subLen;
            if (a >= winLen) break;
            const bIdx = k === subN - 1 ? winLen : Math.min(winLen, a + subLen);
            let sSq = 0.0;
            for(let i = s0 + a; i < s0 + bIdx; i++){
                const v = wavChunk[i];
                sSq += v * v;
            }
            const r = Math.sqrt(sSq / Math.max(1, bIdx - a));
            const lr = Math.log10(r + 1e-5);
            subRms[actualSubs] = r;
            subLog[actualSubs] = lr;
            if (r < 0.008) silentSubs++;
            sumSubLog += lr;
            actualSubs++;
        }
        const ch1 = actualSubs > 0 ? silentSubs / actualSubs : 1.0;
        let ch2 = 0.0;
        if (actualSubs > 1) {
            const meanLog = sumSubLog / actualSubs;
            let varLog = 0.0;
            for(let k = 0; k < actualSubs; k++){
                const d = subLog[k] - meanLog;
                varLog += d * d;
            }
            ch2 = clipRange(Math.sqrt(varLog / actualSubs), 0.0, 2.0);
        }
        const zcr = winLen >= 2 ? zcCount / (winLen - 1) : 0.0;
        const ch3 = clipRange(zcr * 4.0, 0.0, 2.0);
        let ch4 = 0.0;
        let ch5 = 0.0;
        let ch6 = 0.0;
        let ch7 = 0.0;
        if (numFbankFrames > 0) {
            const relT0 = binT0 - chunkStartSec;
            const relT1 = binT1 - chunkStartSec;
            const f0 = Math.max(0, Math.ceil((relT0 - FBANK_CENTER_OFFSET_SEC - 1e-9) / FBANK_SHIFT_SEC));
            const f1 = Math.min(numFbankFrames, Math.ceil((relT1 - FBANK_CENTER_OFFSET_SEC - 1e-9) / FBANK_SHIFT_SEC));
            const nf = f1 - f0;
            if (nf > 0) {
                melMean.fill(0.0);
                for(let f = f0; f < f1; f++){
                    const off = f * FBANK_NUM_MELS;
                    for(let m = 0; m < FBANK_NUM_MELS; m++){
                        melMean[m] += fbankChunk[off + m];
                    }
                }
                const invNf = 1.0 / nf;
                let overall = 0.0;
                let lowSum = 0.0;
                let highSum = 0.0;
                for(let m = 0; m < FBANK_NUM_MELS; m++){
                    const v = melMean[m] * invNf;
                    melMean[m] = v;
                    overall += v;
                    if (m < 20) lowSum += v;
                    if (m >= 55) highSum += v;
                }
                overall /= FBANK_NUM_MELS;
                ch4 = clipRange((lowSum / 20.0 - overall) / 10.0, -2.0, 2.0);
                ch5 = clipRange((highSum / 25.0 - overall) / 10.0, -2.0, 2.0);
                if (nf >= 2) {
                    let fluxSum = 0.0;
                    for(let f = f0 + 1; f < f1; f++){
                        const curOff = f * FBANK_NUM_MELS;
                        const prevOff = (f - 1) * FBANK_NUM_MELS;
                        let dSq = 0.0;
                        for(let m = 0; m < FBANK_NUM_MELS; m++){
                            const d = fbankChunk[curOff + m] - fbankChunk[prevOff + m];
                            dSq += d * d;
                        }
                        fluxSum += Math.sqrt(dSq);
                    }
                    ch6 = clipRange(fluxSum / (nf - 1) / 30.0, 0.0, 2.5);
                }
                let melVar = 0.0;
                for(let m = 0; m < FBANK_NUM_MELS; m++){
                    const d = melMean[m] - overall;
                    melVar += d * d;
                }
                ch7 = clipRange(Math.sqrt(melVar / FBANK_NUM_MELS) / 5.0, 0.0, 2.5);
            }
        }
        const dst = localIdx * ACOUSTIC_FEAT_DIM;
        outAcoustic[dst] = ch0;
        outAcoustic[dst + 1] = ch1;
        outAcoustic[dst + 2] = ch2;
        outAcoustic[dst + 3] = ch3;
        outAcoustic[dst + 4] = ch4;
        outAcoustic[dst + 5] = ch5;
        outAcoustic[dst + 6] = ch6;
        outAcoustic[dst + 7] = ch7;
        outCounts[localIdx] = 1.0;
    }
}

/* ===== sponsor-decoder.ts ===== */
const SENSEVOICE_CHUNK_SEC = 30.0;
const SENSEVOICE_OVERLAP_SEC = 2.0;
const SENSEVOICE_MIN_TAIL_SEC = 6.0;
const SENSEVOICE_LFR_FRAME_SEC = 0.06;
const SENSEVOICE_HIDDEN_DIM = 512;
const POS_FEAT_DIM = 3;
const SPONSOR_V2_HZ = 4;
const SPONSOR_V2_STEP_SEC = 0.25;
const DEFAULT_MIN_DURATION_SEC = {
    sponsor: 6.0,
    selfpromo: 5.0,
    interaction: 3.0,
    intro: 3.0,
    outro: 3.0
};
function buildOverlappingSubChunkPlan(totalSamples, sampleRate, decodeStartSec, keepStartSec, keepEndSec, chunkSec = SENSEVOICE_CHUNK_SEC, overlapSec = SENSEVOICE_OVERLAP_SEC, minTailSec = SENSEVOICE_MIN_TAIL_SEC) {
    const batchDurSec = totalSamples / sampleRate;
    if (totalSamples < 400 || batchDurSec <= 0) {
        return [];
    }
    const decodeEndSec = decodeStartSec + batchDurSec;
    const effKeepStart = Math.max(decodeStartSec, keepStartSec);
    const effKeepEnd = Math.min(decodeEndSec, keepEndSec);
    if (effKeepEnd <= effKeepStart + 1e-4) {
        return [];
    }
    const coreEdges = [];
    let cur = effKeepStart;
    while(cur < effKeepEnd - 1e-4){
        let nxt = Math.min(effKeepEnd, cur + chunkSec);
        const rem = effKeepEnd - nxt;
        if (rem > 1e-4 && rem < minTailSec) {
            nxt = effKeepEnd;
        }
        coreEdges.push([
            cur,
            nxt
        ]);
        cur = nxt;
    }
    const plan = [];
    for (const [ks, ke] of coreEdges){
        const padS = Math.max(decodeStartSec, ks - overlapSec);
        const padE = Math.min(decodeEndSec, ke + overlapSec);
        const s0 = Math.max(0, Math.round((padS - decodeStartSec) * sampleRate));
        const s1 = Math.min(totalSamples, Math.round((padE - decodeStartSec) * sampleRate));
        if (s1 - s0 < 400) continue;
        plan.push({
            padStartSample: s0,
            padEndSample: s1,
            padStartSec: decodeStartSec + s0 / sampleRate,
            keepStartSec: ks,
            keepEndSec: ke
        });
    }
    return plan;
}
function accumulateEncoderOutputToGrid(encoderOut, numLfrFrames, hiddenDim, padStartSec, keepStartSec, keepEndSec, outAccum, outCounts, totalBins, stepSec = SPONSOR_V2_STEP_SEC, binOffset = 0) {
    if (numLfrFrames <= 0 || hiddenDim <= 0 || totalBins <= 0) return;
    for(let f = 0; f < numLfrFrames; f++){
        const frameTime = padStartSec + (f + 0.5) * SENSEVOICE_LFR_FRAME_SEC;
        if (frameTime < keepStartSec - 1e-6 || frameTime >= keepEndSec + 1e-6) {
            continue;
        }
        const localIdx = Math.floor(frameTime / stepSec) - binOffset;
        if (localIdx < 0 || localIdx >= totalBins) continue;
        const srcOffset = f * hiddenDim;
        const dstOffset = localIdx * hiddenDim;
        for(let d = 0; d < hiddenDim; d++){
            outAccum[dstOffset + d] += encoderOut[srcOffset + d];
        }
        outCounts[localIdx] += 1.0;
    }
}
function downsample4HzTo1Hz(feats4Hz, numBins4Hz, hiddenDim = SENSEVOICE_HIDDEN_DIM) {
    if (numBins4Hz <= 0 || hiddenDim <= 0) {
        return {
            feats1Hz: new Float32Array(0),
            numSeconds: 0
        };
    }
    const numSeconds = Math.ceil(numBins4Hz / SPONSOR_V2_HZ);
    const out = new Float32Array(numSeconds * hiddenDim);
    for(let s = 0; s < numSeconds; s++){
        const b0 = s * SPONSOR_V2_HZ;
        const b1 = Math.min(numBins4Hz, b0 + SPONSOR_V2_HZ);
        const cnt = b1 - b0;
        if (cnt <= 0) continue;
        const inv = 1.0 / cnt;
        const dstOff = s * hiddenDim;
        for(let b = b0; b < b1; b++){
            const srcOff = b * hiddenDim;
            for(let d = 0; d < hiddenDim; d++){
                out[dstOff + d] += feats4Hz[srcOff + d];
            }
        }
        for(let d = 0; d < hiddenDim; d++){
            out[dstOff + d] *= inv;
        }
    }
    return {
        feats1Hz: out,
        numSeconds
    };
}
function poolEncoderOutputTo1Hz(encoderOut, numLfrFrames, hiddenDim, chunkDurationSec) {
    const numSeconds = Math.ceil(chunkDurationSec);
    if (numSeconds <= 0 || numLfrFrames <= 0 || hiddenDim <= 0) {
        return {
            feats1Hz: new Float32Array(0),
            numSeconds: 0
        };
    }
    const out = new Float32Array(numSeconds * hiddenDim);
    const counts = new Float32Array(numSeconds);
    accumulateEncoderOutputToGrid(encoderOut, numLfrFrames, hiddenDim, 0.0, 0.0, numSeconds, out, counts, numSeconds, 1.0);
    for(let s = 0; s < numSeconds; s++){
        const c = counts[s];
        if (c > 0) {
            const inv = 1.0 / c;
            const rowOffset = s * hiddenDim;
            for(let d = 0; d < hiddenDim; d++){
                out[rowOffset + d] *= inv;
            }
        }
    }
    for(let s = 1; s < numSeconds; s++){
        if (counts[s] === 0 && counts[s - 1] > 0) {
            const prevOffset = (s - 1) * hiddenDim;
            const curOffset = s * hiddenDim;
            out.set(out.subarray(prevOffset, prevOffset + hiddenDim), curOffset);
            counts[s] = 1.0;
        }
    }
    return {
        feats1Hz: out,
        numSeconds
    };
}
function poolChunkOutputsTo1Hz(chunks, hiddenDim, totalSec, chunkSec = SENSEVOICE_CHUNK_SEC) {
    if (totalSec <= 0 || chunks.length === 0 || hiddenDim <= 0) {
        return new Float32Array(0);
    }
    const out = new Float32Array(totalSec * hiddenDim);
    const counts = new Float32Array(totalSec);
    for(let cIdx = 0; cIdx < chunks.length; cIdx++){
        const { encoderOut, numLfrFrames } = chunks[cIdx];
        const chunkStartSec = cIdx * chunkSec;
        accumulateEncoderOutputToGrid(encoderOut, numLfrFrames, hiddenDim, chunkStartSec, chunkStartSec, chunkStartSec + chunkSec, out, counts, totalSec, 1.0);
    }
    for(let s = 0; s < totalSec; s++){
        const c = counts[s];
        if (c > 0) {
            const inv = 1.0 / c;
            const rowOffset = s * hiddenDim;
            for(let d = 0; d < hiddenDim; d++){
                out[rowOffset + d] *= inv;
            }
        }
    }
    for(let s = 1; s < totalSec; s++){
        if (counts[s] === 0 && counts[s - 1] > 0) {
            const prevOffset = (s - 1) * hiddenDim;
            const curOffset = s * hiddenDim;
            out.set(out.subarray(prevOffset, prevOffset + hiddenDim), curOffset);
            counts[s] = 1.0;
        }
    }
    return out;
}
function clamp01(v) {
    if (v <= 0.0) return 0.0;
    if (v >= 1.0) return 1.0;
    return v;
}
function clampRange(v, lo, hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
}
function buildPositionFeatures(numSteps, offsetSec, totalDuration, stepSec = 1.0) {
    if (numSteps <= 0) {
        return new Float32Array(0);
    }
    const dur = Math.max(totalDuration, offsetSec + numSteps * stepSec, 1.0);
    const out = new Float32Array(numSteps * POS_FEAT_DIM);
    for(let i = 0; i < numSteps; i++){
        const t = offsetSec + (i + 0.5) * stepSec;
        const base = i * POS_FEAT_DIM;
        out[base] = clamp01(t / dur);
        out[base + 1] = clamp01(t / 600.0);
        out[base + 2] = clamp01((dur - t) / 600.0);
    }
    return out;
}
function weightedMedian(values, weights) {
    const n = values.length;
    if (n === 0) return 0.0;
    if (n === 1) return values[0];
    const indices = new Array(n);
    for(let i = 0; i < n; i++)indices[i] = i;
    indices.sort((a, b)=>values[a] - values[b]);
    let totalW = 0.0;
    for(let i = 0; i < n; i++){
        totalW += Math.max(weights[i], 1e-6);
    }
    const half = 0.5 * totalW;
    let acc = 0.0;
    for(let i = 0; i < n; i++){
        const idx = indices[i];
        acc += Math.max(weights[idx], 1e-6);
        if (acc >= half) {
            return values[idx];
        }
    }
    return values[indices[n - 1]];
}
function centroidPeakTime(bCol, peakIdx, stepSec, offsetSec, floor = 0.12) {
    const tLen = bCol.length;
    const radius = Math.max(1, Math.round(0.5 / stepSec));
    const lo = Math.max(0, peakIdx - radius);
    const hi = Math.min(tLen, peakIdx + radius + 1);
    let wSum = 0.0;
    let weightedIdx = 0.0;
    for(let k = lo; k < hi; k++){
        const w = Math.max(0.0, bCol[k] - floor);
        wSum += w;
        weightedIdx += k * w;
    }
    if (wSum <= 1e-6) {
        return offsetSec + (peakIdx + 0.5) * stepSec;
    }
    const centerIdx = weightedIdx / wSum;
    return offsetSec + (centerIdx + 0.5) * stepSec;
}
function decodeSegmentsFromProbs(options) {
    const { frameProbs, numSeconds: tLen, boundaryProbs = null, offsetPreds = null, videoProbs = null, offsetSec = 0.0, totalDuration = 0.0, stepSec = 1.0, sponsorThreshold, otherThreshold, thresholds, minDurationSec, gapMergeSec = 2.5, videoGate = 0.25 } = options;
    const numClasses = MODEL_CATEGORIES.length;
    if (tLen <= 0 || frameProbs.length < tLen * numClasses) {
        return [];
    }
    const isHighRes = stepSec <= 0.5 + 1e-6;
    const hasBoundary = boundaryProbs !== null && boundaryProbs.length >= tLen * numClasses * 2;
    const hasOffsets = offsetPreds !== null && offsetPreds.length >= tLen * numClasses * 2;
    const loRatioStart = isHighRes || hasOffsets ? 0.8 : 0.65;
    const loRatioEnd = isHighRes || hasOffsets ? 0.68 : 0.65;
    const winStartSec = offsetSec;
    const winEndSec = offsetSec + tLen * stepSec;
    const probsCol = new Float32Array(tLen);
    const smooth = new Float32Array(tLen);
    const bStartCol = hasBoundary ? new Float32Array(tLen) : null;
    const bEndCol = hasBoundary ? new Float32Array(tLen) : null;
    const results = [];
    const gapSteps = Math.round(gapMergeSec / stepSec);
    for(let cIdx = 0; cIdx < numClasses; cIdx++){
        const cat = MODEL_CATEGORIES[cIdx];
        const baseTh = cat === "sponsor" ? sponsorThreshold : otherThreshold;
        const hiTh = thresholds?.[cat] ?? baseTh;
        const loThStart = hiTh * loRatioStart;
        const loThEnd = hiTh * loRatioEnd;
        const loTh = loThEnd;
        const minDur = minDurationSec?.[cat] ?? DEFAULT_MIN_DURATION_SEC[cat];
        const vidProb = videoProbs && videoProbs.length > cIdx ? videoProbs[cIdx] : null;
        if (vidProb !== null && vidProb < Math.min(videoGate, hiTh * 0.5)) {
            continue;
        }
        for(let t = 0; t < tLen; t++){
            probsCol[t] = frameProbs[t * numClasses + cIdx];
            if (hasBoundary && boundaryProbs && bStartCol && bEndCol) {
                const bOff = (t * numClasses + cIdx) * 2;
                bStartCol[t] = boundaryProbs[bOff];
                bEndCol[t] = boundaryProbs[bOff + 1];
            }
        }
        if (tLen >= 3) {
            const wSide = isHighRes ? 0.2 : 0.25;
            const wMid = isHighRes ? 0.6 : 0.5;
            smooth[0] = wMid * probsCol[0] + wSide * probsCol[1];
            for(let t = 1; t < tLen - 1; t++){
                smooth[t] = wSide * probsCol[t - 1] + wMid * probsCol[t] + wSide * probsCol[t + 1];
            }
            smooth[tLen - 1] = wSide * probsCol[tLen - 2] + wMid * probsCol[tLen - 1];
        } else {
            smooth.set(probsCol);
        }
        const rawSpans = [];
        let i = 0;
        while(i < tLen){
            if (smooth[i] >= hiTh) {
                let s = i;
                while(s > 0 && smooth[s - 1] >= loThStart){
                    s--;
                }
                let e = i;
                while(e + 1 < tLen && smooth[e + 1] >= loThEnd){
                    e++;
                }
                if (rawSpans.length > 0 && s <= rawSpans[rawSpans.length - 1][1] + 1) {
                    rawSpans[rawSpans.length - 1][1] = Math.max(rawSpans[rawSpans.length - 1][1], e);
                } else {
                    rawSpans.push([
                        s,
                        e
                    ]);
                }
                i = e + 1;
            } else {
                i++;
            }
        }
        const splitSpans = [];
        const minSteps = Math.max(2, Math.round(minDur / stepSec));
        const pairGapSteps = Math.max(1, Math.round(3.0 / stepSec));
        for (const [s, e] of rawSpans){
            if (bStartCol && bEndCol && e - s + 1 >= minSteps * 2 + 2) {
                let curS = s;
                let scan = s + minSteps;
                while(scan <= e - minSteps){
                    if (bEndCol[scan] >= 0.45) {
                        const nb0 = Math.max(curS + 1, scan - 2);
                        const nb1 = Math.min(e, scan + 3);
                        let nbMax = bEndCol[nb0];
                        for(let k = nb0 + 1; k < nb1; k++){
                            if (bEndCol[k] > nbMax) nbMax = bEndCol[k];
                        }
                        if (bEndCol[scan] >= nbMax - 1e-6) {
                            const ks0 = scan + 1;
                            const ks1 = Math.min(e - minSteps + 1, scan + pairGapSteps + 1);
                            if (ks1 > ks0) {
                                let kStart = ks0;
                                let bestStartVal = bStartCol[ks0];
                                for(let k = ks0 + 1; k < ks1; k++){
                                    if (bStartCol[k] > bestStartVal) {
                                        bestStartVal = bStartCol[k];
                                        kStart = k;
                                    }
                                }
                                if (bestStartVal >= 0.45) {
                                    let valley = smooth[scan];
                                    for(let k = scan + 1; k <= kStart; k++){
                                        if (smooth[k] < valley) valley = smooth[k];
                                    }
                                    const strongPair = bEndCol[scan] >= 0.65 && bestStartVal >= 0.65;
                                    if (valley < hiTh * 0.95 || strongPair) {
                                        splitSpans.push([
                                            curS,
                                            scan
                                        ]);
                                        curS = kStart;
                                        scan = curS + minSteps;
                                        continue;
                                    }
                                }
                            }
                        }
                    }
                    scan++;
                }
                splitSpans.push([
                    curS,
                    e
                ]);
            } else {
                splitSpans.push([
                    s,
                    e
                ]);
            }
        }
        const mergedSpans = [];
        for (const [s, e] of splitSpans){
            if (mergedSpans.length > 0 && s - mergedSpans[mergedSpans.length - 1][1] - 1 <= gapSteps) {
                const prevE = mergedSpans[mergedSpans.length - 1][1];
                let blocked = false;
                if (bStartCol && bEndCol) {
                    let maxEnd = 0.0;
                    const e0 = Math.max(0, prevE - 1);
                    const e1 = Math.min(tLen, s + 1);
                    for(let k = e0; k < e1; k++){
                        if (bEndCol[k] > maxEnd) maxEnd = bEndCol[k];
                    }
                    let maxStart = 0.0;
                    const s0 = Math.max(0, prevE);
                    const s1 = Math.min(tLen, s + 2);
                    for(let k = s0; k < s1; k++){
                        if (bStartCol[k] > maxStart) maxStart = bStartCol[k];
                    }
                    blocked = maxEnd >= 0.5 && maxStart >= 0.5;
                }
                if (!blocked) {
                    mergedSpans[mergedSpans.length - 1][1] = e;
                    continue;
                }
            }
            mergedSpans.push([
                s,
                e
            ]);
        }
        for (const [s, e] of mergedSpans){
            const rawStart = offsetSec + s * stepSec;
            const rawEnd = offsetSec + (e + 1) * stepSec;
            let tBStart = null;
            let peakSVal = 0.0;
            let tBEnd = null;
            let peakEVal = 0.0;
            if (bStartCol && bEndCol) {
                const sBack = Math.round(4.0 / stepSec);
                const sFwd = Math.round((isHighRes ? 10.0 : 6.0) / stepSec);
                const minGuard = Math.max(1, Math.round(2.0 / stepSec));
                const wS0 = Math.max(0, s - sBack);
                const wS1 = Math.min(tLen, Math.min(e - minGuard + 1, s + sFwd + 1));
                if (wS1 > wS0) {
                    let peakS = wS0;
                    peakSVal = bStartCol[wS0];
                    for(let t = wS0 + 1; t < wS1; t++){
                        if (bStartCol[t] > peakSVal) {
                            peakSVal = bStartCol[t];
                            peakS = t;
                        }
                    }
                    if (peakSVal >= 0.25) {
                        tBStart = centroidPeakTime(bStartCol, peakS, stepSec, offsetSec);
                    }
                }
                const eBack = Math.round((isHighRes ? 8.0 : 5.0) / stepSec);
                const eFwd = Math.round(5.0 / stepSec);
                const wE0 = Math.max(0, Math.max(s + minGuard, e - eBack));
                const wE1 = Math.min(tLen, e + eFwd + 1);
                if (wE1 > wE0) {
                    let peakE = wE0;
                    peakEVal = bEndCol[wE0];
                    for(let t = wE0 + 1; t < wE1; t++){
                        if (bEndCol[t] > peakEVal) {
                            peakEVal = bEndCol[t];
                            peakE = t;
                        }
                    }
                    if (peakEVal >= 0.25) {
                        tBEnd = centroidPeakTime(bEndCol, peakE, stepSec, offsetSec);
                    }
                }
            }
            let tOffStart = null;
            let tOffEnd = null;
            if (hasOffsets && offsetPreds) {
                const confTh = Math.max(loTh, hiTh * 0.85);
                const vStarts = [];
                const vEnds = [];
                const vWeights = [];
                for(let t = s; t <= e; t++){
                    if (probsCol[t] >= confTh) {
                        const center = offsetSec + (t + 0.5) * stepSec;
                        const oBase = (t * numClasses + cIdx) * 2;
                        vStarts.push(center - offsetPreds[oBase]);
                        vEnds.push(center + offsetPreds[oBase + 1]);
                        vWeights.push(probsCol[t]);
                    }
                }
                if (vStarts.length === 0) {
                    for(let t = s; t <= e; t++){
                        const center = offsetSec + (t + 0.5) * stepSec;
                        const oBase = (t * numClasses + cIdx) * 2;
                        vStarts.push(center - offsetPreds[oBase]);
                        vEnds.push(center + offsetPreds[oBase + 1]);
                        vWeights.push(probsCol[t]);
                    }
                }
                if (vStarts.length > 0) {
                    tOffStart = weightedMedian(vStarts, vWeights);
                    tOffEnd = weightedMedian(vEnds, vWeights);
                }
            }
            let startSec;
            if (tBStart !== null) {
                if (peakSVal >= 0.45) {
                    startSec = tOffStart !== null && Math.abs(tBStart - tOffStart) <= 6.0 ? 0.7 * tBStart + 0.3 * tOffStart : tBStart;
                } else {
                    startSec = tOffStart !== null && Math.abs(tBStart - tOffStart) <= 10.0 ? 0.55 * tBStart + 0.45 * tOffStart : tBStart;
                }
            } else if (tOffStart !== null) {
                const clampedOff = clampRange(tOffStart, rawStart - 5.0, rawEnd - minDur);
                startSec = 0.65 * clampedOff + 0.35 * rawStart;
            } else {
                startSec = rawStart;
            }
            let endSec;
            if (tBEnd !== null) {
                if (peakEVal >= 0.45) {
                    endSec = tOffEnd !== null && Math.abs(tBEnd - tOffEnd) <= 6.0 ? 0.7 * tBEnd + 0.3 * tOffEnd : tBEnd;
                } else {
                    endSec = tOffEnd !== null && Math.abs(tBEnd - tOffEnd) <= 10.0 ? 0.55 * tBEnd + 0.45 * tOffEnd : tBEnd;
                }
            } else if (tOffEnd !== null) {
                const clampedOff = clampRange(tOffEnd, startSec + minDur, rawEnd + 5.0);
                endSec = 0.65 * clampedOff + 0.35 * rawEnd;
            } else {
                endSec = rawEnd;
            }
            startSec = clampRange(startSec, winStartSec, winEndSec);
            endSec = clampRange(endSec, startSec, winEndSec);
            if (totalDuration > 0 && endSec > totalDuration) {
                endSec = totalDuration;
            }
            if (endSec - startSec < minDur) {
                continue;
            }
            const sliceS = Math.max(0, Math.floor((startSec - offsetSec) / stepSec));
            const sliceE = Math.min(tLen, Math.max(sliceS + 1, Math.ceil((endSec - offsetSec) / stepSec)));
            let sumProb = 0.0;
            for(let t = sliceS; t < sliceE; t++){
                sumProb += probsCol[t];
            }
            let conf = sumProb / Math.max(1, sliceE - sliceS);
            if (vidProb !== null) {
                conf = 0.75 * conf + 0.25 * vidProb;
            }
            const roundedStart = Math.round(startSec * 100) / 100;
            const roundedEnd = Math.round(endSec * 100) / 100;
            const roundedConf = Math.round(conf * 10000) / 10000;
            results.push({
                id: `${cat}-${Math.round(roundedStart * 10)}-${Math.round(roundedEnd * 10)}`,
                category: cat,
                start: roundedStart,
                end: roundedEnd,
                confidence: roundedConf,
                reason: `Local AI confidence ${Math.round(roundedConf * 100)}%`,
                source: "local-onnx"
            });
        }
    }
    results.sort((a, b)=>a.start - b.start || a.end - b.end);
    return results;
}

export {
  computeKaldiFbank, applyLfr, applyCmvn, parseCmvnJson,
  extractSenseVoiceFrontend, extractSenseVoiceFrontendWithFbank,
  computeAcousticBoundaryFeaturesSlice,
  buildOverlappingSubChunkPlan, accumulateEncoderOutputToGrid,
  poolChunkOutputsTo1Hz, buildPositionFeatures, decodeSegmentsFromProbs,
  MODEL_CATEGORIES, CATEGORY_LIST, DEFAULT_MIN_DURATION_SEC, getDefaultCategoryActions,
  SENSEVOICE_CHUNK_SEC, SENSEVOICE_OVERLAP_SEC, SENSEVOICE_HIDDEN_DIM,
  SPONSOR_V2_HZ, SPONSOR_V2_STEP_SEC, POS_FEAT_DIM, ACOUSTIC_FEAT_DIM,
  FBANK_LFR_FEAT_DIM, FBANK_SAMPLE_RATE
};