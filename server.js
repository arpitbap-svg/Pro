const express = require('express');
const path = require('path');
const fs = require('fs');
const { ALL_TRACKED_KEYS, evaluateAllLogics, getColorForNumber } = require('./engines/logicEngine');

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
  for (const key of ALL_TRACKED_KEYS) {
    stores[key] = createLogicStore();
  }
  return {
    mode,
    durationSec: mode === '30S' ? 30 : 60,
    latestApiList: [],
    liveChronoDigits: [],
    liveIssueSet: new Set(),
    currentTargetPeriod: '',
    lastApiSyncAt: null,
    isSyncing: false,
    // Mode Settings
    pairUseLiveHistory: true,
    dualReverseOrder: false,
    // CSV Data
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
    pairMatrix: {},
    index3D: {},
    index4D: {},
    // Independent 24/7 History & Stats Store for EVERY logic
    stores,
    latestEvaluation: null
  };
}

const appState = {
  modes: {
    '30S': createModeState('30S'),
    '1M': createModeState('1M')
  }
};

// ======================================================
// HELPERS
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

// ======================================================
// RFC-4180 CSV PARSER & DUAL + PAIR INDEXER
// ======================================================
function parseRFC4180CSV(rawText) {
  let text = String(rawText || '');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);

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
  const m = s.match(/(\d{1,2}):(\d{2}):(\d{2})/);
  if (m) return (parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10)) * 1000;
  return null;
}

function parseAndIndexCSV(csvText, mode, fileName = 'uploaded.csv') {
  const rows = parseRFC4180CSV(csvText);
  if (rows.length === 0) throw new Error('CSV file is empty.');

  const firstRow = rows[0];
  const hasHeader = firstRow.some(cell => /[a-zA-Z]/.test(cell));

  let actualColIdx = -1;
  let periodColIdx = -1;
  let timeColIdx = -1;
  let startRow = 0;

  if (hasHeader) {
    startRow = 1;
    const headers = firstRow.map(h => h.toLowerCase().replace(/\s+/g, ' ').trim());

    headers.forEach((h, idx) => {
      if ((h.includes('period') || h.includes('issue')) && periodColIdx === -1) periodColIdx = idx;
      if ((h.includes('time') || h.includes('date') || h.includes('timestamp')) && timeColIdx === -1) timeColIdx = idx;
    });

    headers.forEach((h, idx) => {
      if (actualColIdx !== -1) return;
      if (h.includes('prediction') || h.includes('period') || h.includes('issue')) return;
      if (h.includes('actual') && (h.includes('num') || h.includes('digit') || h.includes('val') || h === 'actual')) {
        actualColIdx = idx;
      }
    });

    if (actualColIdx === -1) {
      headers.forEach((h, idx) => {
        if (actualColIdx !== -1) return;
        if (h.includes('prediction') || h.includes('period') || h.includes('issue') || h.includes('size') || h.includes('color')) return;
        if (h === 'number' || h === 'result' || h === 'digit' || h.includes('number') || h.includes('outcome')) {
          actualColIdx = idx;
        }
      });
    }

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
      colScores.forEach((sc, idx) => {
        if (sc > bestScore) {
          bestScore = sc;
          actualColIdx = idx;
        }
      });
    }
  } else {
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

  if (actualColIdx === -1) throw new Error('Could not detect Actual Number (0-9) column in CSV.');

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
    if (timeColIdx !== -1 && r[timeColIdx]) timeMs = parseTimestampMs(r[timeColIdx]);

    parsedRecords.push({ origIdx: i, periodBig, timeMs, digit });
  }

  if (parsedRecords.length < 3) {
    throw new Error(`Not enough valid 0-9 rows found in CSV (found ${parsedRecords.length}).`);
  }

  const hasPeriods = parsedRecords.filter(x => x.periodBig !== null).length >= parsedRecords.length * 0.6;
  if (hasPeriods) {
    parsedRecords.sort((a, b) => {
      if (a.periodBig !== null && b.periodBig !== null && a.periodBig !== b.periodBig) {
        return a.periodBig > b.periodBig ? 1 : -1;
      }
      return a.origIdx - b.origIdx;
    });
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

  const minGapMs = mode === '1M' ? 45000 : 20000;
  const maxGapMs = mode === '1M' ? 75000 : 45000;

  function isConsec(a, b) {
    if (a.periodBig !== null && b.periodBig !== null && (b.periodBig - a.periodBig === 1n)) return true;
    if (a.timeMs !== null && b.timeMs !== null) {
      let diff = b.timeMs - a.timeMs;
      if (diff < 0) diff += 86400000;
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

    for (let i = 0; i <= parsedRecords.length - 3; i++) {
      const r1 = parsedRecords[i], r2 = parsedRecords[i + 1], r3 = parsedRecords[i + 2];
      if (strictMode && (!isConsec(r1, r2) || !isConsec(r2, r3))) continue;
      const key = `${r1.digit}-${r2.digit}`;
      if (!pairMatrix[key]) pairMatrix[key] = { big: 0, small: 0 };
      if (r3.digit >= 5) pairMatrix[key].big++;
      else pairMatrix[key].small++;
      pairCount++;
    }

    for (let i = 0; i <= parsedRecords.length - 4; i++) {
      const r1 = parsedRecords[i], r2 = parsedRecords[i + 1], r3 = parsedRecords[i + 2], r4 = parsedRecords[i + 3];
      const ok3 = !strictMode || (isConsec(r1, r2) && isConsec(r2, r3) && isConsec(r3, r4));
      if (ok3) {
        const key3 = `${r1.digit}${r2.digit}${r3.digit}`;
        if (!index3D[key3]) index3D[key3] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        index3D[key3][r4.digit]++;
        count3D++;

        if (i <= parsedRecords.length - 5) {
          const r5 = parsedRecords[i + 4];
          const ok4 = !strictMode || isConsec(r4, r5);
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
// DISK PERSISTENCE FOR HISTORY (DELETEABLE FROM SERVER)
// ======================================================
function getHistoryFilePath(mode) {
  return path.join(DATA_DIR, `history_${mode}.json`);
}

function saveModeHistoryToDisk(mode) {
  try {
    const mState = appState.modes[mode];
    fs.writeFileSync(getHistoryFilePath(mode), JSON.stringify({ stores: mState.stores }), 'utf-8');
  } catch (e) {}
}

function loadModeHistoryFromDisk(mode) {
  try {
    const p = getHistoryFilePath(mode);
    if (!fs.existsSync(p)) return;
    const saved = JSON.parse(fs.readFileSync(p, 'utf-8'));
    const mState = appState.modes[mode];
    if (saved && saved.stores) {
      for (const key of ALL_TRACKED_KEYS) {
        if (saved.stores[key]) {
          mState.stores[key] = saved.stores[key];
          recalculateStoreStats(mState.stores[key]);
        }
      }
    }
  } catch (e) {}
}

// ======================================================
// BACKGROUND SYNC & SETTLEMENT
// ======================================================
async function fetchApiList(mode) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(`${APIS[mode]}?ts=${Date.now()}&page=1&size=10`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', 'Cache-Control': 'no-cache' }
    });
    clearTimeout(timeout);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const list = json?.data?.list || [];
    return Array.isArray(list) && list.length > 0 ? list.slice(0, 10) : null;
  } catch (e) {
    return null;
  }
}

function updateLiveChronoDigits(mState, apiList) {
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
  let win = 0, loss = 0, exactHit = 0, curW = 0, curL = 0, maxW = 0, maxL = 0;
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
      if (!Number.isNaN(n)) apiMap[String(item.issueNumber)] = n;
    }
  }

  let anyChanged = false;
  for (const key of ALL_TRACKED_KEYS) {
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
        if (rec.status !== newStatus || rec.actualNum !== actualNum || rec.actualBS !== actualBS || rec.exactHit !== isExact) {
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

  if (anyChanged) {
    saveModeHistoryToDisk(mState.mode);
  }
  return anyChanged;
}

function logActivePredictionsForPeriod(mState, targetPeriod, forceRecalc = false) {
  if (!targetPeriod) return false;
  const evaluation = evaluateAllLogics(mState, targetPeriod);
  mState.latestEvaluation = evaluation;
  let anyChanged = false;

  for (const key of ALL_TRACKED_KEYS) {
    const store = mState.stores[key];
    const item = evaluation.byId[key];
    if (!item) continue;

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

    const settled = settlePendingPredictions(mState, list);

    let nextPeriod = '';
    try {
      nextPeriod = (BigInt(String(list[0].issueNumber)) + 1n).toString();
    } catch (e) {
      return;
    }

    const periodChanged = mState.currentTargetPeriod !== nextPeriod;
    mState.currentTargetPeriod = nextPeriod;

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

  for (const key of ALL_TRACKED_KEYS) {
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

    // Strictly 1 active PENDING row at top + all settled history rows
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
    breakdown: mState.latestEvaluation ? mState.latestEvaluation.byId : null,
    groupSummary: mState.latestEvaluation ? mState.latestEvaluation.groupSummary : null,
    vars: mState.latestEvaluation ? mState.latestEvaluation.vars : null,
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
// ROUTES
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

      try {
        fs.writeFileSync(path.join(DATA_DIR, `dataset_${m}.csv`), csvText, 'utf-8');
        fs.writeFileSync(path.join(DATA_DIR, `meta_${m}.json`), JSON.stringify({ fileName: parsed.meta.fileName }), 'utf-8');
      } catch (e) {}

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

app.post('/api/clear-csv', (req, res) => {
  const mode = MODES.includes(req.body?.mode) ? req.body.mode : '30S';
  const mState = appState.modes[mode];
  mState.pairMatrix = {};
  mState.index3D = {};
  mState.index4D = {};
  mState.csvMeta = {
    loaded: false, fileName: '', uploadedAt: null, totalRows: 0,
    validDigits: 0, pairTransitions: 0, transitions3D: 0, transitions4D: 0, strictModeUsed: true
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

app.post('/api/settings', (req, res) => {
  const mode = MODES.includes(req.body?.mode) ? req.body.mode : '30S';
  const mState = appState.modes[mode];
  if (typeof req.body?.pairUseLiveHistory === 'boolean') mState.pairUseLiveHistory = req.body.pairUseLiveHistory;
  if (typeof req.body?.dualReverseOrder === 'boolean') mState.dualReverseOrder = req.body.dualReverseOrder;

  if (mState.currentTargetPeriod) {
    logActivePredictionsForPeriod(mState, mState.currentTargetPeriod, true);
  }
  broadcastAll();
  res.json(buildFullPayload());
});

// Reset single logic or single mode
app.post('/api/reset', (req, res) => {
  const mode = MODES.includes(req.body?.mode) ? req.body.mode : '30S';
  const logic = req.body?.logic ? String(req.body.logic).toUpperCase() : 'ALL';
  const mState = appState.modes[mode];

  if (logic === 'ALL') {
    for (const k of ALL_TRACKED_KEYS) mState.stores[k] = createLogicStore();
    try {
      const hf = getHistoryFilePath(mode);
      if (fs.existsSync(hf)) fs.unlinkSync(hf);
    } catch (e) {}
  } else if (ALL_TRACKED_KEYS.includes(logic)) {
    mState.stores[logic] = createLogicStore();
    saveModeHistoryToDisk(mode);
  }

  if (mState.currentTargetPeriod) {
    logActivePredictionsForPeriod(mState, mState.currentTargetPeriod, true);
  }

  broadcastAll();
  res.json(buildFullPayload());
});

// DELETE ALL PREDICTION HISTORY FROM SERVER (BOTH 30S & 1M MEMORY + DISK)
app.post('/api/delete-all-history', (req, res) => {
  for (const m of MODES) {
    const mState = appState.modes[m];
    for (const k of ALL_TRACKED_KEYS) {
      mState.stores[k] = createLogicStore();
    }
    mState.liveChronoDigits = [];
    mState.liveIssueSet = new Set();

    try {
      const hf = getHistoryFilePath(m);
      if (fs.existsSync(hf)) fs.unlinkSync(hf);
    } catch (e) {}

    if (mState.latestApiList.length > 0) {
      updateLiveChronoDigits(mState, mState.latestApiList);
    }
    if (mState.currentTargetPeriod) {
      logActivePredictionsForPeriod(mState, mState.currentTargetPeriod, true);
    }
  }

  broadcastAll();
  res.json(buildFullPayload());
});

// Auto-load persisted CSVs & history on boot
for (const m of MODES) {
  loadModeHistoryFromDisk(m);
  try {
    const csvPath = path.join(DATA_DIR, `dataset_${m}.csv`);
    if (fs.existsSync(csvPath)) {
      const raw = fs.readFileSync(csvPath, 'utf-8');
      let fname = `dataset_${m}.csv`;
      const metaPath = path.join(DATA_DIR, `meta_${m}.json`);
      if (fs.existsSync(metaPath)) fname = JSON.parse(fs.readFileSync(metaPath, 'utf-8')).fileName || fname;
      const parsed = parseAndIndexCSV(raw, m, fname);
      const mState = appState.modes[m];
      mState.pairMatrix = parsed.pairMatrix;
      mState.index3D = parsed.index3D;
      mState.index4D = parsed.index4D;
      mState.csvMeta = parsed.meta;
      console.log(`Loaded saved CSV for ${m}: ${fname}`);
    }
  } catch (e) {}
}

// Start 24/7 background polling for BOTH 30S and 1M
syncMode('30S');
syncMode('1M');

setInterval(() => {
  syncMode('30S');
  syncMode('1M');
}, 2000);

setInterval(() => {
  const c30 = getUtcClock(30);
  if (c30.remainingSec <= 1 || c30.remainingSec >= 28) syncMode('30S');
  const c60 = getUtcClock(60);
  if (c60.remainingSec <= 1 || c60.remainingSec >= 58) syncMode('1M');
}, 500);

app.listen(PORT, () => {
  console.log(`Master 24/7 WinGo 30s & 1m Predictor (RSA + CSV + 10 New Arithmetic Logics) running on port ${PORT}`);
});
