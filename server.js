const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, 'data');
try {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
} catch (e) {}

const APIS = {
  '30S': 'https://draw.ar-lottery01.com/WinGo/WinGo_30S/GetHistoryIssuePage.json',
  '1M': 'https://draw.ar-lottery01.com/WinGo/WinGo_1M/GetHistoryIssuePage.json'
};

const MODES = ['30S', '1M'];
const LOGIC_KEYS = ['MASTER', 'S1', 'S2', 'S3', 'PRO', 'AI', 'PAIR', 'PAT3D', 'PAT4D', 'DUAL'];
const VOTING_LOGICS = ['S1', 'S2', 'S3', 'PRO', 'AI', 'PAIR', 'PAT3D', 'PAT4D'];

const sseClients = new Set();

function createLogicStore() {
  return {
    historyMap: {}, // periodStr -> record
    win: 0,
    loss: 0,
    exactHit: 0,
    curWinStreak: 0,
    curLossStreak: 0,
    maxWinStreak: 0,
    maxLossStreak: 0
  };
}

function createModeState(mode) {
  const stores = {};
  for (const key of LOGIC_KEYS) {
    stores[key] = createLogicStore();
  }
  return {
    mode,
    durationSec: mode === '30S' ? 30 : 60,
    latestApiList: [],       // latest 10 results from API (index 0 = most recent)
    liveChronoDigits: [],    // chronological unique { issue, number } observed live
    liveIssueSet: new Set(),
    currentTargetPeriod: '',
    lastApiSyncAt: null,
    isSyncing: false,
    // Settings
    pairUseLiveHistory: true,
    dualReverseOrder: false, // false = direct top-to-bottom (list[0], list[1], list[2], list[3])
    // CSV Data & Indexes
    csvMeta: {
      loaded: false,
      fileName: '',
      uploadedAt: null,
      totalRows: 0,
      validDigits: 0,
      pairTransitions: 0,
      transitions3D: 0,
      transitions4D: 0,
      strictModeUsed: true
    },
    pairMatrix: {},  // "a-b" -> { big: n, small: n }
    index3D: {},     // "d1d2d3" -> [c0..c9]
    index4D: {},     // "d1d2d3d4" -> [c0..c9]
    // Per-logic 24/7 independent tracking
    stores,
    // Snapshot of latest prediction breakdown for UI
    latestBreakdown: null
  };
}

const appState = {
  modes: {
    '30S': createModeState('30S'),
    '1M': createModeState('1M')
  }
};

// ======================================================
// HELPERS: CLOCK & BIGINT SORT
// ======================================================
function getUtcClock(durationSec) {
  const now = Date.now();
  const d = new Date(now);
  const totalMsToday =
    (d.getUTCHours() * 3600000) +
    (d.getUTCMinutes() * 60000) +
    (d.getUTCSeconds() * 1000) +
    d.getUTCMilliseconds();
  const periodMs = durationSec * 1000;
  const remainingMs = periodMs - (totalMsToday % periodMs);
  const remainingSec = Math.max(1, Math.ceil(remainingMs / 1000));
  return { remainingSec, remainingMs, serverNowMs: now };
}

function comparePeriodAsc(a, b) {
  try {
    const ba = BigInt(String(a));
    const bb = BigInt(String(b));
    return ba > bb ? 1 : ba < bb ? -1 : 0;
  } catch (e) {
    return String(a).localeCompare(String(b));
  }
}

function getColorForNumber(num) {
  if (num === 0) return 'RED-VIOLET';
  if (num === 5) return 'GREEN-VIOLET';
  if (num % 2 === 0) return 'RED';
  return 'GREEN';
}

// ======================================================
// RFC-4180 CSV PARSER & DUAL + PAIR INDEXER
// ======================================================
function parseRFC4180CSV(rawText) {
  let text = String(rawText || '');
  // Strip UTF-8 BOM
  if (text.charCodeAt(0) === 0xFEFF) {
    text = text.slice(1);
  }

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field.trim());
        field = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        row.push(field.trim());
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }

  return rows.filter(r => r.some(cell => cell !== ''));
}

function parseDigitClean(val) {
  if (val === null || val === undefined) return null;
  const str = String(val).trim();
  if (!str || /^pending$/i.test(str) || str === '-' || str === '--') return null;
  // Handle float-formatted digits like "4.0", "0.0", "7.0"
  if (!/^-?\d+(\.\d+)?$/.test(str)) return null;
  const num = Number(str);
  if (!Number.isFinite(num)) return null;
  const rounded = Math.round(num);
  if (Math.abs(num - rounded) > 1e-6) return null;
  if (rounded >= 0 && rounded <= 9) return rounded;
  return null;
}

function parseTimestampMs(val) {
  if (!val) return null;
  const s = String(val).trim();
  if (!s) return null;
  const parsed = Date.parse(s.replace(' ', 'T'));
  if (!Number.isNaN(parsed)) return parsed;
  // Fallback for DD/MM/YYYY HH:mm:ss or HH:mm:ss
  const timeMatch = s.match(/(\d{1,2}):(\d{2}):(\d{2})/);
  if (timeMatch) {
    return (parseInt(timeMatch[1], 10) * 3600 + parseInt(timeMatch[2], 10) * 60 + parseInt(timeMatch[3], 10)) * 1000;
  }
  return null;
}

function parseAndIndexCSV(csvText, mode, fileName = 'uploaded.csv') {
  const rows = parseRFC4180CSV(csvText);
  if (rows.length === 0) {
    throw new Error('CSV file is empty.');
  }

  const firstRow = rows[0];
  const hasHeader = firstRow.some(cell => /[a-zA-Z]/.test(cell));

  let actualColIdx = -1;
  let periodColIdx = -1;
  let timeColIdx = -1;
  let startRow = 0;

  if (hasHeader) {
    startRow = 1;
    const headers = firstRow.map(h => h.toLowerCase().replace(/\s+/g, ' ').trim());

    // Auto-detect Actual Number column (strictly ignore Period Number and Number Prediction)
    headers.forEach((h, idx) => {
      if (h.includes('period') || h.includes('issue')) {
        if (periodColIdx === -1) periodColIdx = idx;
      }
      if (h.includes('time') || h.includes('date') || h.includes('timestamp')) {
        if (timeColIdx === -1) timeColIdx = idx;
      }
    });

    // Priority 1: Explicit "actual number" or "actual"
    headers.forEach((h, idx) => {
      if (actualColIdx !== -1) return;
      if (h.includes('prediction') || h.includes('period') || h.includes('issue')) return;
      if (h.includes('actual') && (h.includes('num') || h.includes('digit') || h.includes('val') || h === 'actual')) {
        actualColIdx = idx;
      }
    });

    // Priority 2: "result number" / "number" / "digit" / "outcome" (ignoring prediction & period)
    if (actualColIdx === -1) {
      headers.forEach((h, idx) => {
        if (actualColIdx !== -1) return;
        if (h.includes('prediction') || h.includes('period') || h.includes('issue') || h.includes('size') || h.includes('color')) return;
        if (h === 'number' || h === 'result' || h === 'digit' || h.includes('number') || h.includes('outcome')) {
          actualColIdx = idx;
        }
      });
    }

    // Priority 3: Scan data rows for column containing 0-9 digits (skipping period & prediction columns)
    if (actualColIdx === -1) {
      const colScores = new Array(headers.length).fill(0);
      const sampleEnd = Math.min(rows.length, 40);
      for (let r = 1; r < sampleEnd; r++) {
        for (let c = 0; c < headers.length; c++) {
          if (c === periodColIdx || headers[c].includes('prediction') || headers[c].includes('period')) continue;
          if (parseDigitClean(rows[r][c]) !== null) colScores[c]++;
        }
      }
      let bestScore = 0;
      colScores.forEach((score, idx) => {
        if (score > bestScore) {
          bestScore = score;
          actualColIdx = idx;
        }
      });
    }
  } else {
    // Headerless CSV: find first column with 0-9 digits
    for (let c = 0; c < firstRow.length; c++) {
      if (parseDigitClean(firstRow[c]) !== null) {
        actualColIdx = c;
        break;
      }
    }
    if (firstRow.length >= 2 && /^\d{10,}$/.test(firstRow[0])) {
      periodColIdx = 0;
      if (actualColIdx === 0) actualColIdx = 1;
    }
  }

  if (actualColIdx === -1) {
    throw new Error('Could not detect Actual Number (0-9) column in CSV.');
  }

  const parsedRecords = [];
  for (let i = startRow; i < rows.length; i++) {
    const r = rows[i];
    if (!r || actualColIdx >= r.length) continue;
    const digit = parseDigitClean(r[actualColIdx]);
    if (digit === null) continue;

    let periodBig = null;
    if (periodColIdx !== -1 && r[periodColIdx]) {
      const pClean = String(r[periodColIdx]).trim().replace(/\.0+$/, '');
      if (/^\d+$/.test(pClean)) {
        try { periodBig = BigInt(pClean); } catch (e) {}
      }
    }

    let timeMs = null;
    if (timeColIdx !== -1 && r[timeColIdx]) {
      timeMs = parseTimestampMs(r[timeColIdx]);
    }

    parsedRecords.push({
      origIdx: i,
      periodBig,
      timeMs,
      digit
    });
  }

  if (parsedRecords.length < 3) {
    throw new Error(`Not enough valid 0-9 rows found in CSV (found ${parsedRecords.length}).`);
  }

  // Sort chronologically (oldest to newest) using BigInt period comparison if available
  const hasPeriods = parsedRecords.filter(x => x.periodBig !== null).length >= parsedRecords.length * 0.6;
  if (hasPeriods) {
    parsedRecords.sort((a, b) => {
      if (a.periodBig !== null && b.periodBig !== null) {
        if (a.periodBig !== b.periodBig) return a.periodBig > b.periodBig ? 1 : -1;
      }
      return a.origIdx - b.origIdx;
    });

    // Deduplicate identical periods
    const deduped = [];
    let lastP = null;
    for (const rec of parsedRecords) {
      if (rec.periodBig !== null && rec.periodBig === lastP) continue;
      deduped.push(rec);
      if (rec.periodBig !== null) lastP = rec.periodBig;
    }
    parsedRecords.length = 0;
    parsedRecords.push(...deduped);
  }

  // Time gap thresholds for strict consecutive check
  const minGapMs = mode === '1M' ? 45000 : 20000;
  const maxGapMs = mode === '1M' ? 75000 : 45000;

  function isAdjacentConsecutive(a, b) {
    if (a.periodBig !== null && b.periodBig !== null) {
      if (b.periodBig - a.periodBig === 1n) return true;
    }
    if (a.timeMs !== null && b.timeMs !== null) {
      let diff = b.timeMs - a.timeMs;
      if (diff < 0) diff += 86400000; // midnight rollover
      if (diff >= minGapMs && diff <= maxGapMs) return true;
    }
    return false;
  }

  function buildIndexes(strictMode) {
    const pairMatrix = {};
    const index3D = {};
    const index4D = {};
    let pairCount = 0;
    let count3D = 0;
    let count4D = 0;

    // 1. Pair Matrix (2 consecutive -> 3rd digit BIG/SMALL)
    for (let i = 0; i <= parsedRecords.length - 3; i++) {
      const r1 = parsedRecords[i];
      const r2 = parsedRecords[i + 1];
      const r3 = parsedRecords[i + 2];
      if (strictMode && (!isAdjacentConsecutive(r1, r2) || !isAdjacentConsecutive(r2, r3))) {
        continue;
      }
      const key = `${r1.digit}-${r2.digit}`;
      if (!pairMatrix[key]) pairMatrix[key] = { big: 0, small: 0 };
      if (r3.digit >= 5) pairMatrix[key].big++;
      else pairMatrix[key].small++;
      pairCount++;
    }

    // 2. Dual Pattern Index (3-Digit & 4-Digit in single pass)
    for (let i = 0; i <= parsedRecords.length - 4; i++) {
      const r1 = parsedRecords[i];
      const r2 = parsedRecords[i + 1];
      const r3 = parsedRecords[i + 2];
      const r4 = parsedRecords[i + 3];

      const ok3 = !strictMode || (
        isAdjacentConsecutive(r1, r2) &&
        isAdjacentConsecutive(r2, r3) &&
        isAdjacentConsecutive(r3, r4)
      );

      if (ok3) {
        const key3 = `${r1.digit}${r2.digit}${r3.digit}`;
        if (!index3D[key3]) index3D[key3] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        index3D[key3][r4.digit]++;
        count3D++;

        if (i <= parsedRecords.length - 5) {
          const r5 = parsedRecords[i + 4];
          const ok4 = !strictMode || isAdjacentConsecutive(r4, r5);
          if (ok4) {
            const key4 = `${r1.digit}${r2.digit}${r3.digit}${r4.digit}`;
            if (!index4D[key4]) index4D[key4] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
            index4D[key4][r5.digit]++;
            count4D++;
          }
        }
      }
    }

    return { pairMatrix, index3D, index4D, pairCount, count3D, count4D };
  }

  let strictUsed = true;
  let built = buildIndexes(true);

  // Auto-fallback to row-consecutive mode if strict yields 0 transitions
  if (built.count3D === 0 && built.pairCount === 0) {
    strictUsed = false;
    built = buildIndexes(false);
  }

  return {
    pairMatrix: built.pairMatrix,
    index3D: built.index3D,
    index4D: built.index4D,
    meta: {
      loaded: true,
      fileName: String(fileName || 'uploaded.csv'),
      uploadedAt: new Date().toISOString(),
      totalRows: rows.length - startRow,
      validDigits: parsedRecords.length,
      pairTransitions: built.pairCount,
      transitions3D: built.count3D,
      transitions4D: built.count4D,
      strictModeUsed: strictUsed
    }
  };
}

// ======================================================
// ALL PREDICTION LOGICS + MASTER VOTING ENGINE
// ======================================================
function evaluateCountArray(counts) {
  if (!counts) {
    return {
      predBS: 'NO DATA',
      bigCount: 0,
      smallCount: 0,
      total: 0,
      bigPct: 0,
      smallPct: 0,
      confidence: 0,
      topNumbers: [],
      topNumber: null
    };
  }
  const smallCount = counts[0] + counts[1] + counts[2] + counts[3] + counts[4];
  const bigCount = counts[5] + counts[6] + counts[7] + counts[8] + counts[9];
  const total = bigCount + smallCount;

  if (total === 0) {
    return {
      predBS: 'NO DATA',
      bigCount: 0,
      smallCount: 0,
      total: 0,
      bigPct: 0,
      smallPct: 0,
      confidence: 0,
      topNumbers: [],
      topNumber: null
    };
  }

  let predBS = 'TIE';
  if (bigCount > smallCount) predBS = 'BIG';
  else if (smallCount > bigCount) predBS = 'SMALL';

  const bigPct = Math.round((bigCount / total) * 100);
  const smallPct = Math.round((smallCount / total) * 100);
  const confidence = Math.max(bigPct, smallPct);

  let maxFreq = 0;
  for (let d = 0; d <= 9; d++) {
    if (counts[d] > maxFreq) maxFreq = counts[d];
  }
  const topNumbers = [];
  if (maxFreq > 0) {
    for (let d = 0; d <= 9; d++) {
      if (counts[d] === maxFreq) topNumbers.push(d);
    }
  }

  return {
    predBS,
    bigCount,
    smallCount,
    total,
    bigPct,
    smallPct,
    confidence,
    topNumbers,
    topNumber: topNumbers.length > 0 ? topNumbers[0] : null
  };
}

function computeAllPredictionsForMode(mState, targetPeriod) {
  const list = mState.latestApiList;
  const periodNum = parseInt(String(targetPeriod).slice(-4), 10) || 0;

  const n0 = list[0] ? (parseInt(list[0].number, 10) || 0) : 0; // most recent
  const n1 = list[1] ? (parseInt(list[1].number, 10) || 0) : 0; // 2nd most recent
  const n2 = list[2] ? (parseInt(list[2].number, 10) || 0) : 0; // 3rd most recent
  const n3 = list[3] ? (parseInt(list[3].number, 10) || 0) : 0; // 4th most recent

  // --- A. 5 RSA ALGORITHMIC LOGICS ---
  const s1Big = ((n0 + n1 + n2) + periodNum) % 2 === 0;
  const s2Big = (((periodNum * 2) + n0 - n1) % 2 !== 0);

  const sumDigits = String(periodNum).split('').reduce((a, b) => a + parseInt(b, 10), 0);
  const prevSum = String(n0 + n1).split('').reduce((a, b) => a + parseInt(b, 10), 0);
  const s3Big = ((sumDigits + prevSum) % 2 === 0);

  const weightedSum = (n0 * 4) + (n1 * 2) + n2 + (periodNum * 3);
  const proBig = (weightedSum % 2 !== 0);

  const aiHash = (periodNum * 13 + 4 * 7) % 100;
  const aiBig = aiHash > 49;

  const buildAlgoResult = (key, isBig, useAiHash = false) => {
    const idx = useAiHash
      ? (aiHash % 5)
      : ((periodNum * 3 + n0 * 5 + n1) % 5);
    const num = isBig ? [5, 6, 7, 8, 9][idx] : [0, 1, 2, 3, 4][idx];
    return {
      key,
      predBS: isBig ? 'BIG' : 'SMALL',
      predNum: num,
      topNumbers: [num],
      predCol: getColorForNumber(num),
      confidence: 55,
      detail: 'Algorithmic'
    };
  };

  const S1 = buildAlgoResult('S1', s1Big, false);
  const S2 = buildAlgoResult('S2', s2Big, false);
  const S3 = buildAlgoResult('S3', s3Big, false);
  const PRO = buildAlgoResult('PRO', proBig, false);
  const AI = buildAlgoResult('AI', aiBig, true);

  // --- B. 2-DIGIT CSV PAIR VOTING PREDICTOR ---
  // Latest 2 chronological numbers: prev_num -> latest_num (n1 -> n0)
  const pairKey = `${n1}-${n0}`;
  let pairResult;
  if (!mState.csvMeta.loaded) {
    pairResult = {
      key: 'PAIR',
      pairKey,
      predBS: 'UPLOAD CSV',
      predNum: null,
      topNumbers: [],
      predCol: '--',
      bigVotes: 0,
      smallVotes: 0,
      totalMatches: 0,
      confidence: 0,
      detail: 'Upload CSV to activate'
    };
  } else {
    const csvCounts = mState.pairMatrix[pairKey] || { big: 0, small: 0 };
    let bigVotes = csvCounts.big;
    let smallVotes = csvCounts.small;

    // Live History ON: add actual results following same pair from live history
    if (mState.pairUseLiveHistory && mState.liveChronoDigits.length >= 3) {
      const liveArr = mState.liveChronoDigits;
      for (let i = 0; i <= liveArr.length - 3; i++) {
        if (liveArr[i].number === n1 && liveArr[i + 1].number === n0) {
          if (liveArr[i + 2].number >= 5) bigVotes++;
          else smallVotes++;
        }
      }
    }

    const totalMatches = bigVotes + smallVotes;
    if (totalMatches === 0) {
      pairResult = {
        key: 'PAIR',
        pairKey,
        predBS: 'NO MATCH',
        predNum: null,
        topNumbers: [],
        predCol: '--',
        bigVotes: 0,
        smallVotes: 0,
        totalMatches: 0,
        confidence: 0,
        detail: `Pair ${pairKey}: 0 matches`
      };
    } else {
      // BIG votes >= SMALL votes -> BIG; SMALL votes > BIG votes -> SMALL
      const predBS = bigVotes >= smallVotes ? 'BIG' : 'SMALL';
      const conf = Math.round((Math.max(bigVotes, smallVotes) / totalMatches) * 100);
      const numPick = predBS === 'BIG' ? [5, 6, 7, 8, 9][(periodNum + n0) % 5] : [0, 1, 2, 3, 4][(periodNum + n0) % 5];
      pairResult = {
        key: 'PAIR',
        pairKey,
        predBS,
        predNum: numPick,
        topNumbers: [numPick],
        predCol: getColorForNumber(numPick),
        bigVotes,
        smallVotes,
        totalMatches,
        confidence: conf,
        detail: `Pair ${pairKey} (${bigVotes}B / ${smallVotes}S)`
      };
    }
  }

  // --- C. DUAL PATTERN PREDICTOR (3-DIGIT + 4-DIGIT CSV INDEX) ---
  // Default direct top-to-bottom: list[0], list[1], list[2], list[3]
  const pat3Key = mState.dualReverseOrder
    ? `${n2}${n1}${n0}`
    : `${n0}${n1}${n2}`;
  const pat4Key = mState.dualReverseOrder
    ? `${n3}${n2}${n1}${n0}`
    : `${n0}${n1}${n2}${n3}`;

  let pat3Eval = mState.csvMeta.loaded ? evaluateCountArray(mState.index3D[pat3Key]) : evaluateCountArray(null);
  let pat4Eval = mState.csvMeta.loaded ? evaluateCountArray(mState.index4D[pat4Key]) : evaluateCountArray(null);

  const PAT3D = {
    key: 'PAT3D',
    pattern: pat3Key,
    predBS: mState.csvMeta.loaded ? pat3Eval.predBS : 'UPLOAD CSV',
    predNum: pat3Eval.topNumber,
    topNumbers: pat3Eval.topNumbers,
    predCol: pat3Eval.topNumber !== null ? getColorForNumber(pat3Eval.topNumber) : '--',
    bigCount: pat3Eval.bigCount,
    smallCount: pat3Eval.smallCount,
    totalMatches: pat3Eval.total,
    bigPct: pat3Eval.bigPct,
    smallPct: pat3Eval.smallPct,
    confidence: pat3Eval.confidence,
    detail: mState.csvMeta.loaded
      ? (pat3Eval.total > 0 ? `${pat3Key} (${pat3Eval.bigCount}B/${pat3Eval.smallCount}S • ${pat3Eval.confidence}%)` : `${pat3Key}: NO DATA`)
      : 'Upload CSV'
  };

  const PAT4D = {
    key: 'PAT4D',
    pattern: pat4Key,
    predBS: mState.csvMeta.loaded ? pat4Eval.predBS : 'UPLOAD CSV',
    predNum: pat4Eval.topNumber,
    topNumbers: pat4Eval.topNumbers,
    predCol: pat4Eval.topNumber !== null ? getColorForNumber(pat4Eval.topNumber) : '--',
    bigCount: pat4Eval.bigCount,
    smallCount: pat4Eval.smallCount,
    totalMatches: pat4Eval.total,
    bigPct: pat4Eval.bigPct,
    smallPct: pat4Eval.smallPct,
    confidence: pat4Eval.confidence,
    detail: mState.csvMeta.loaded
      ? (pat4Eval.total > 0 ? `${pat4Key} (${pat4Eval.bigCount}B/${pat4Eval.smallCount}S • ${pat4Eval.confidence}%)` : `${pat4Key}: NO DATA`)
      : 'Upload CSV'
  };

  // Dual Consensus Signal
  const valid3 = PAT3D.predBS === 'BIG' || PAT3D.predBS === 'SMALL';
  const valid4 = PAT4D.predBS === 'BIG' || PAT4D.predBS === 'SMALL';
  let dualSignal = 'NO DATA';
  let dualBS = mState.csvMeta.loaded ? 'NO DATA' : 'UPLOAD CSV';
  let dualTopNums = [];
  let dualConf = 0;

  if (valid3 && valid4) {
    if (PAT3D.predBS === PAT4D.predBS) {
      dualSignal = 'STRONG CONSENSUS';
      dualBS = PAT3D.predBS;
      dualTopNums = Array.from(new Set([...PAT4D.topNumbers, ...PAT3D.topNumbers]));
      dualConf = Math.round((PAT3D.confidence + PAT4D.confidence) / 2);
    } else {
      dualSignal = 'SPLIT SIGNAL';
      dualBS = 'SPLIT';
      dualTopNums = PAT4D.confidence >= PAT3D.confidence ? PAT4D.topNumbers : PAT3D.topNumbers;
      dualConf = Math.max(PAT3D.confidence, PAT4D.confidence);
    }
  } else if (valid3) {
    dualSignal = '3D ONLY';
    dualBS = PAT3D.predBS;
    dualTopNums = PAT3D.topNumbers;
    dualConf = PAT3D.confidence;
  } else if (valid4) {
    dualSignal = '4D ONLY';
    dualBS = PAT4D.predBS;
    dualTopNums = PAT4D.topNumbers;
    dualConf = PAT4D.confidence;
  }

  const DUAL = {
    key: 'DUAL',
    signal: dualSignal,
    predBS: dualBS,
    predNum: dualTopNums.length > 0 ? dualTopNums[0] : null,
    topNumbers: dualTopNums,
    predCol: dualTopNums.length > 0 ? getColorForNumber(dualTopNums[0]) : '--',
    confidence: dualConf,
    detail: dualSignal
  };

  // --- D. MASTER VOTING ENGINE (COMBINES ALL LOGICS INTO ONE FINAL PREDICTION) ---
  const allLogicMap = { S1, S2, S3, PRO, AI, PAIR: pairResult, PAT3D, PAT4D, DUAL };

  let bigVotes = 0;
  let smallVotes = 0;
  let bigWeightedScore = 0;
  let smallWeightedScore = 0;
  const voteBreakdown = [];
  const digitScores = new Array(10).fill(0);

  // Dynamic weighting: CSV pattern matches with high confidence get higher weight when available,
  // plus every logic gets a base vote weighted by its live accuracy performance.
  for (const k of VOTING_LOGICS) {
    const item = allLogicMap[k];
    if (!item || (item.predBS !== 'BIG' && item.predBS !== 'SMALL')) continue;

    const store = mState.stores[k];
    const evalTotal = store.win + store.loss;
    const liveAcc = evalTotal >= 3 ? (store.win / evalTotal) : 0.52;

    let baseWeight = 1.0;
    if (k === 'PAIR') baseWeight = 1.6;
    if (k === 'PAT3D') baseWeight = 1.8;
    if (k === 'PAT4D') baseWeight = 2.0;
    if (k === 'PRO') baseWeight = 1.2;

    const confFactor = item.confidence ? (0.5 + item.confidence / 100) : 1.0;
    const finalWeight = Number((baseWeight * (0.6 + liveAcc) * confFactor).toFixed(2));

    if (item.predBS === 'BIG') {
      bigVotes++;
      bigWeightedScore += finalWeight;
    } else {
      smallVotes++;
      smallWeightedScore += finalWeight;
    }

    if (Array.isArray(item.topNumbers)) {
      for (const d of item.topNumbers) {
        if (d >= 0 && d <= 9) digitScores[d] += finalWeight;
      }
    }

    voteBreakdown.push({
      logic: k,
      vote: item.predBS,
      weight: finalWeight,
      confidence: item.confidence || 0
    });
  }

  // Last 10 API results trend check (streak & distribution comparison for tie-break & display)
  const last10Nums = list.slice(0, 10).map(item => parseInt(item.number, 10)).filter(n => !Number.isNaN(n));
  const last10Big = last10Nums.filter(n => n >= 5).length;
  const last10Small = last10Nums.length - last10Big;

  let masterBS = 'BIG';
  if (bigVotes > smallVotes) {
    masterBS = 'BIG';
  } else if (smallVotes > bigVotes) {
    masterBS = 'SMALL';
  } else if (bigWeightedScore !== smallWeightedScore) {
    masterBS = bigWeightedScore > smallWeightedScore ? 'BIG' : 'SMALL';
  } else {
    masterBS = PRO.predBS;
  }

  const totalVotes = bigVotes + smallVotes;
  const winningVotes = masterBS === 'BIG' ? bigVotes : smallVotes;
  const masterVotePct = totalVotes > 0 ? Math.round((winningVotes / totalVotes) * 100) : 50;

  // Pick best top number(s) within the winning BIG/SMALL side
  const sideDigits = masterBS === 'BIG' ? [5, 6, 7, 8, 9] : [0, 1, 2, 3, 4];
  let bestDigit = sideDigits[0];
  let bestDigitScore = -1;
  for (const d of sideDigits) {
    if (digitScores[d] > bestDigitScore) {
      bestDigitScore = digitScores[d];
      bestDigit = d;
    }
  }
  const masterTopNumbers = sideDigits
    .filter(d => digitScores[d] === bestDigitScore && bestDigitScore > 0);
  if (masterTopNumbers.length === 0) masterTopNumbers.push(bestDigit);

  const MASTER = {
    key: 'MASTER',
    predBS: masterBS,
    predNum: masterTopNumbers[0],
    topNumbers: masterTopNumbers,
    predCol: getColorForNumber(masterTopNumbers[0]),
    bigVotes,
    smallVotes,
    totalVotes,
    bigWeightedScore: Number(bigWeightedScore.toFixed(2)),
    smallWeightedScore: Number(smallWeightedScore.toFixed(2)),
    confidence: masterVotePct,
    last10Big,
    last10Small,
    voteBreakdown,
    detail: `${bigVotes} BIG vs ${smallVotes} SMALL (${masterVotePct}% Consensus)`
  };

  return {
    MASTER,
    S1,
    S2,
    S3,
    PRO,
    AI,
    PAIR: pairResult,
    PAT3D,
    PAT4D,
    DUAL
  };
}

// ======================================================
// BACKGROUND 24/7 SYNC, SETTLEMENT & STREAK ENGINE
// ======================================================
async function fetchApiList(mode) {
  const url = APIS[mode];
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(`${url}?ts=${Date.now()}&page=1&size=10`, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0',
        'Cache-Control': 'no-cache'
      }
    });
    clearTimeout(timeout);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const list = json?.data?.list || [];
    if (Array.isArray(list) && list.length > 0) {
      return list.slice(0, 10);
    }
    return null;
  } catch (e) {
    return null;
  }
}

function updateLiveChronoDigits(mState, apiList) {
  // apiList is newest-first; append unseen issues chronologically
  const reversed = [...apiList].reverse();
  for (const item of reversed) {
    if (!item || item.issueNumber === undefined) continue;
    const issueStr = String(item.issueNumber);
    const num = parseInt(item.number, 10);
    if (Number.isNaN(num)) continue;
    if (!mState.liveIssueSet.has(issueStr)) {
      mState.liveIssueSet.add(issueStr);
      mState.liveChronoDigits.push({ issue: issueStr, number: num });
    }
  }
}

function recalculateStoreStats(store) {
  let win = 0;
  let loss = 0;
  let exactHit = 0;
  let curW = 0;
  let curL = 0;
  let maxW = 0;
  let maxL = 0;

  const sortedPeriods = Object.keys(store.historyMap).sort(comparePeriodAsc);
  for (const p of sortedPeriods) {
    const rec = store.historyMap[p];
    if (!rec) continue;
    if (rec.exactHit) exactHit++;
    if (rec.status === 'WIN') {
      win++;
      curW++;
      curL = 0;
      if (curW > maxW) maxW = curW;
    } else if (rec.status === 'LOSS') {
      loss++;
      curL++;
      curW = 0;
      if (curL > maxL) maxL = curL;
    }
  }

  store.win = win;
  store.loss = loss;
  store.exactHit = exactHit;
  store.curWinStreak = curW;
  store.curLossStreak = curL;
  store.maxWinStreak = maxW;
  store.maxLossStreak = maxL;
}

function settlePendingPredictions(mState, apiList) {
  if (!Array.isArray(apiList) || apiList.length === 0) return false;

  const apiMap = {};
  for (const item of apiList) {
    if (item && item.issueNumber !== undefined) {
      const n = parseInt(item.number, 10);
      if (!Number.isNaN(n)) {
        apiMap[String(item.issueNumber)] = n;
      }
    }
  }

  let anyChanged = false;
  for (const key of LOGIC_KEYS) {
    const store = mState.stores[key];
    let storeChanged = false;

    for (const [p, rec] of Object.entries(store.historyMap)) {
      if (!rec) continue;
      if (apiMap[p] !== undefined) {
        const actualNum = apiMap[p];
        const actualBS = actualNum >= 5 ? 'BIG' : 'SMALL';
        let newStatus = 'SKIP';
        if (rec.predBS === 'BIG' || rec.predBS === 'SMALL') {
          newStatus = rec.predBS === actualBS ? 'WIN' : 'LOSS';
        }
        const isExact = Array.isArray(rec.topNumbers) && rec.topNumbers.includes(actualNum);

        if (
          rec.status !== newStatus ||
          rec.actualNum !== actualNum ||
          rec.actualBS !== actualBS ||
          rec.exactHit !== isExact
        ) {
          rec.actualNum = actualNum;
          rec.actualBS = actualBS;
          rec.status = newStatus;
          rec.exactHit = isExact;
          storeChanged = true;
        }
      }
    }

    if (storeChanged) {
      recalculateStoreStats(store);
      anyChanged = true;
    }
  }

  return anyChanged;
}

function logActivePredictionsForPeriod(mState, targetPeriod, forceRecalc = false) {
  if (!targetPeriod) return false;
  const breakdown = computeAllPredictionsForMode(mState, targetPeriod);
  mState.latestBreakdown = breakdown;
  let anyChanged = false;

  for (const key of LOGIC_KEYS) {
    const store = mState.stores[key];
    const item = breakdown[key];
    const existing = store.historyMap[targetPeriod];

    if (!existing) {
      store.historyMap[targetPeriod] = {
        period: targetPeriod,
        logic: key,
        predBS: item.predBS,
        predNum: item.predNum,
        topNumbers: item.topNumbers || [],
        predCol: item.predCol || '--',
        confidence: item.confidence || 0,
        detail: item.detail || '',
        actualNum: null,
        actualBS: null,
        exactHit: false,
        status: 'PENDING',
        createdAt: new Date().toISOString()
      };
      anyChanged = true;
    } else if (existing.status === 'PENDING' && forceRecalc) {
      existing.predBS = item.predBS;
      existing.predNum = item.predNum;
      existing.topNumbers = item.topNumbers || [];
      existing.predCol = item.predCol || '--';
      existing.confidence = item.confidence || 0;
      existing.detail = item.detail || '';
      anyChanged = true;
    }
  }

  return anyChanged;
}

async function syncMode(mode) {
  const mState = appState.modes[mode];
  if (mState.isSyncing) return;
  mState.isSyncing = true;

  try {
    const list = await fetchApiList(mode);
    if (!list || list.length === 0 || !list[0].issueNumber) return;

    const prevTop = mState.latestApiList[0]?.issueNumber;
    const newTop = list[0]?.issueNumber;
    const isNewResult = String(prevTop || '') !== String(newTop || '');

    mState.latestApiList = list;
    mState.lastApiSyncAt = new Date().toISOString();
    updateLiveChronoDigits(mState, list);

    // 1. Settle finished periods across all logics
    const settled = settlePendingPredictions(mState, list);

    // 2. Calculate next 17-digit target period via BigInt
    let nextPeriod = '';
    try {
      nextPeriod = (BigInt(String(list[0].issueNumber)) + 1n).toString();
    } catch (e) {
      return;
    }

    const periodChanged = mState.currentTargetPeriod !== nextPeriod;
    mState.currentTargetPeriod = nextPeriod;

    // 3. Log 1 PENDING prediction entry for nextPeriod across all logics
    const logged = logActivePredictionsForPeriod(mState, nextPeriod, false);

    if (isNewResult || settled || periodChanged || logged) {
      broadcastAll();
    }
  } finally {
    mState.isSyncing = false;
  }
}

// ======================================================
// PAYLOAD BUILDER & SSE BROADCAST
// ======================================================
function formatModePayload(mode) {
  const mState = appState.modes[mode];
  const clock = getUtcClock(mState.durationSec);
  const targetPeriod = mState.currentTargetPeriod || '';

  const logicStats = {};
  const histories = {};

  for (const key of LOGIC_KEYS) {
    const store = mState.stores[key];
    const total = store.win + store.loss;
    const acc = total > 0 ? Math.round((store.win / total) * 100) : 0;
    logicStats[key] = {
      win: store.win,
      loss: store.loss,
      total,
      accuracy: acc,
      exactHit: store.exactHit,
      maxWin: store.maxWinStreak,
      maxLoss: store.maxLossStreak,
      curWinStreak: store.curWinStreak,
      curLossStreak: store.curLossStreak
    };

    // Unlimited history for each logic, strictly 1 PENDING (currentTargetPeriod only)
    const rows = Object.keys(store.historyMap)
      .sort((a, b) => comparePeriodAsc(b, a))
      .map(p => store.historyMap[p])
      .filter(r => !(r.status === 'PENDING' && String(r.period) !== String(targetPeriod)));

    histories[key] = rows;
  }

  return {
    mode,
    durationSec: mState.durationSec,
    remainingSec: clock.remainingSec,
    remainingMs: clock.remainingMs,
    serverNowMs: clock.serverNowMs,
    currentPeriod: targetPeriod || 'Syncing...',
    lastApiSyncAt: mState.lastApiSyncAt,
    latest10: mState.latestApiList.map(item => ({
      issueNumber: String(item.issueNumber),
      number: parseInt(item.number, 10),
      size: parseInt(item.number, 10) >= 5 ? 'BIG' : 'SMALL',
      color: getColorForNumber(parseInt(item.number, 10))
    })),
    settings: {
      pairUseLiveHistory: mState.pairUseLiveHistory,
      dualReverseOrder: mState.dualReverseOrder
    },
    csvMeta: mState.csvMeta,
    breakdown: mState.latestBreakdown,
    logicStats,
    histories
  };
}

function buildFullPayload() {
  return {
    ok: true,
    serverNowMs: Date.now(),
    modes: {
      '30S': formatModePayload('30S'),
      '1M': formatModePayload('1M')
    }
  };
}

function broadcastAll() {
  if (sseClients.size === 0) return;
  const payload = JSON.stringify(buildFullPayload());
  for (const res of sseClients) {
    try {
      res.write(`data: ${payload}\n\n`);
    } catch (e) {
      sseClients.delete(res);
    }
  }
}

// ======================================================
// MIDDLEWARE & ROUTES
// ======================================================
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/ping', (req, res) => {
  res.status(200).json({
    status: 'alive',
    time: new Date().toISOString(),
    period30S: appState.modes['30S'].currentTargetPeriod || null,
    period1M: appState.modes['1M'].currentTargetPeriod || null
  });
});

app.get('/api/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  sseClients.add(res);
  res.write(`data: ${JSON.stringify(buildFullPayload())}\n\n`);

  const hb = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch (e) {
      clearInterval(hb);
      sseClients.delete(res);
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(hb);
    sseClients.delete(res);
  });
});

app.get('/api/state', async (req, res) => {
  if (!appState.modes['30S'].currentTargetPeriod) await syncMode('30S');
  if (!appState.modes['1M'].currentTargetPeriod) await syncMode('1M');
  res.json(buildFullPayload());
});

// Upload CSV for 30S, 1M, or BOTH
app.post('/api/upload-csv', (req, res) => {
  try {
    const { mode, fileName, csvText } = req.body || {};
    if (!csvText || typeof csvText !== 'string') {
      return res.status(400).json({ ok: false, error: 'Missing CSV text content.' });
    }

    const targetModes = mode === 'BOTH' ? ['30S', '1M'] : (MODES.includes(mode) ? [mode] : ['30S']);

    for (const m of targetModes) {
      const parsed = parseAndIndexCSV(csvText, m, fileName || 'dataset.csv');
      const mState = appState.modes[m];
      mState.pairMatrix = parsed.pairMatrix;
      mState.index3D = parsed.index3D;
      mState.index4D = parsed.index4D;
      mState.csvMeta = parsed.meta;

      // Save CSV copy to disk if writable (best effort)
      try {
        fs.writeFileSync(path.join(DATA_DIR, `dataset_${m}.csv`), csvText, 'utf-8');
        fs.writeFileSync(path.join(DATA_DIR, `meta_${m}.json`), JSON.stringify({ fileName: parsed.meta.fileName }), 'utf-8');
      } catch (e) {}

      // Immediately recalculate active PENDING prediction with new CSV
      if (mState.currentTargetPeriod) {
        logActivePredictionsForPeriod(mState, mState.currentTargetPeriod, true);
      }
    }

    broadcastAll();
    res.json(buildFullPayload());
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || 'Failed to parse CSV.' });
  }
});

// Clear CSV for a mode
app.post('/api/clear-csv', (req, res) => {
  const mode = MODES.includes(req.body?.mode) ? req.body.mode : '30S';
  const mState = appState.modes[mode];
  mState.pairMatrix = {};
  mState.index3D = {};
  mState.index4D = {};
  mState.csvMeta = {
    loaded: false,
    fileName: '',
    uploadedAt: null,
    totalRows: 0,
    validDigits: 0,
    pairTransitions: 0,
    transitions3D: 0,
    transitions4D: 0,
    strictModeUsed: true
  };
  try {
    const f = path.join(DATA_DIR, `dataset_${mode}.csv`);
    if (fs.existsSync(f)) fs.unlinkSync(f);
  } catch (e) {}

  if (mState.currentTargetPeriod) {
    logActivePredictionsForPeriod(mState, mState.currentTargetPeriod, true);
  }
  broadcastAll();
  res.json(buildFullPayload());
});

// Update Mode Settings (pairUseLiveHistory, dualReverseOrder)
app.post('/api/settings', (req, res) => {
  const mode = MODES.includes(req.body?.mode) ? req.body.mode : '30S';
  const mState = appState.modes[mode];

  if (typeof req.body?.pairUseLiveHistory === 'boolean') {
    mState.pairUseLiveHistory = req.body.pairUseLiveHistory;
  }
  if (typeof req.body?.dualReverseOrder === 'boolean') {
    mState.dualReverseOrder = req.body.dualReverseOrder;
  }

  if (mState.currentTargetPeriod) {
    logActivePredictionsForPeriod(mState, mState.currentTargetPeriod, true);
  }

  broadcastAll();
  res.json(buildFullPayload());
});

// Reset stats/history for a mode (single logic or all logics)
app.post('/api/reset', (req, res) => {
  const mode = MODES.includes(req.body?.mode) ? req.body.mode : '30S';
  const logic = req.body?.logic ? String(req.body.logic).toUpperCase() : 'ALL';
  const mState = appState.modes[mode];

  const targets = logic === 'ALL' ? LOGIC_KEYS : (LOGIC_KEYS.includes(logic) ? [logic] : ['MASTER']);
  for (const k of targets) {
    mState.stores[k] = createLogicStore();
  }

  if (mState.currentTargetPeriod) {
    logActivePredictionsForPeriod(mState, mState.currentTargetPeriod, true);
  }

  broadcastAll();
  res.json(buildFullPayload());
});

// Auto-load persisted CSV files on boot if present
for (const m of MODES) {
  try {
    const csvPath = path.join(DATA_DIR, `dataset_${m}.csv`);
    if (fs.existsSync(csvPath)) {
      const raw = fs.readFileSync(csvPath, 'utf-8');
      let fname = `dataset_${m}.csv`;
      const metaPath = path.join(DATA_DIR, `meta_${m}.json`);
      if (fs.existsSync(metaPath)) {
        fname = JSON.parse(fs.readFileSync(metaPath, 'utf-8')).fileName || fname;
      }
      const parsed = parseAndIndexCSV(raw, m, fname);
      const mState = appState.modes[m];
      mState.pairMatrix = parsed.pairMatrix;
      mState.index3D = parsed.index3D;
      mState.index4D = parsed.index4D;
      mState.csvMeta = parsed.meta;
      console.log(`Loaded saved CSV for ${m}: ${fname} (${parsed.meta.validDigits} digits)`);
    }
  } catch (e) {}
}

// ======================================================
// START 24/7 BACKGROUND ENGINES FOR BOTH 30S & 1M
// ======================================================
syncMode('30S');
syncMode('1M');

// Poll every 2 seconds (plus instant rollover bursts) for both 30S and 1M simultaneously
setInterval(() => {
  syncMode('30S');
  syncMode('1M');
}, 2000);

// Rollover precision burst check every 500ms
setInterval(() => {
  const c30 = getUtcClock(30);
  if (c30.remainingSec <= 1 || c30.remainingSec >= 28) {
    syncMode('30S');
  }
  const c60 = getUtcClock(60);
  if (c60.remainingSec <= 1 || c60.remainingSec >= 58) {
    syncMode('1M');
  }
}, 500);

app.listen(PORT, () => {
  console.log(`Master 24/7 WinGo 30s & 1m Predictor running on port ${PORT}`);
});
