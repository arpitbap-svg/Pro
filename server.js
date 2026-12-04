const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const API_30S = 'https://draw.ar-lottery01.com/WinGo/WinGo_30S/GetHistoryIssuePage.json';
const LOGICS = ['S1', 'S2', 'S3', 'PRO', 'AI'];

const sseClients = new Set();

function createEmptyLogicStore() {
  return {
    predictionsMap: {},
    winCount: 0,
    lossCount: 0,
    curWinStreak: 0,
    curLossStreak: 0,
    maxWinStreak: 0,
    maxLossStreak: 0
  };
}

const state = {
  selectedLogic: 'PRO',
  currentTargetPeriod: '',
  latestApiList: [],
  logicStores: {
    S1: createEmptyLogicStore(),
    S2: createEmptyLogicStore(),
    S3: createEmptyLogicStore(),
    PRO: createEmptyLogicStore(),
    AI: createEmptyLogicStore()
  },
  lastTickAt: null,
  lastApiSyncAt: null,
  isSyncing: false
};

function getUtc30sClock() {
  const now = Date.now();
  const d = new Date(now);
  const totalMsToday =
    (d.getUTCHours() * 3600000) +
    (d.getUTCMinutes() * 60000) +
    (d.getUTCSeconds() * 1000) +
    d.getUTCMilliseconds();
  const remainingMs = 30000 - (totalMsToday % 30000);
  const remaining = Math.max(1, Math.ceil(remainingMs / 1000));
  return { remaining, remainingMs, serverNowMs: now };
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

function calculateAllLogics(periodStr, dataList) {
  const periodNum = parseInt(String(periodStr).slice(-4), 10) || 0;
  const n1 = dataList[0] ? (parseInt(dataList[0].number, 10) || 0) : 0;
  const n2 = dataList[1] ? (parseInt(dataList[1].number, 10) || 0) : 0;
  const n3 = dataList[2] ? (parseInt(dataList[2].number, 10) || 0) : 0;

  // S1: Pattern + Momentum
  const s1Big = ((n1 + n2 + n3) + periodNum) % 2 === 0;

  // S2: Reversal Logic
  const s2Big = (((periodNum * 2) + n1 - n2) % 2 !== 0);

  // S3: Digit Sum Matrix
  const sumDigits = String(periodNum).split('').reduce((a, b) => a + parseInt(b, 10), 0);
  const prevSum = String(n1 + n2).split('').reduce((a, b) => a + parseInt(b, 10), 0);
  const s3Big = ((sumDigits + prevSum) % 2 === 0);

  // PRO REX: High Accuracy Weighted Formula
  const weightedSum = (n1 * 4) + (n2 * 2) + n3 + (periodNum * 3);
  const proBig = (weightedSum % 2 !== 0);

  // AI Hash Engine
  const aiHash = (periodNum * 13 + 4 * 7) % 100;
  const aiBig = aiHash > 49;

  const getNumAndColor = (isBig, useAiHash = false) => {
    const idx = useAiHash
      ? (aiHash % 5)
      : ((periodNum * 3 + n1 * 5 + n2) % 5);
    const num = isBig ? [5, 6, 7, 8, 9][idx] : [0, 1, 2, 3, 4][idx];
    let color = '';
    if (num === 0) color = 'RED-VIOLET';
    else if (num === 5) color = 'GREEN-VIOLET';
    else if (num % 2 === 0) color = 'RED';
    else color = 'GREEN';
    return { bs: isBig ? 'BIG' : 'SMALL', num, color };
  };

  return {
    S1: getNumAndColor(s1Big, false),
    S2: getNumAndColor(s2Big, false),
    S3: getNumAndColor(s3Big, false),
    PRO: getNumAndColor(proBig, false),
    AI: getNumAndColor(aiBig, true)
  };
}

function broadcastState() {
  if (sseClients.size === 0) return;
  const payload = JSON.stringify(buildPayload());
  for (const res of sseClients) {
    try {
      res.write(`data: ${payload}\n\n`);
    } catch (e) {
      sseClients.delete(res);
    }
  }
}

async function fetch30sHistory() {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(`${API_30S}?ts=${Date.now()}&page=1&size=25`, {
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
      const prevTopIssue = state.latestApiList[0]?.issueNumber;
      const newTopIssue = list[0]?.issueNumber;
      state.latestApiList = list;
      state.lastApiSyncAt = new Date().toISOString();
      return { list, isNewResult: String(prevTopIssue || '') !== String(newTopIssue || '') };
    }
    return { list: state.latestApiList, isNewResult: false };
  } catch (err) {
    return { list: state.latestApiList, isNewResult: false };
  }
}

function recalculateLogicStats(logicKey) {
  const store = state.logicStores[logicKey];
  if (!store) return;

  let wins = 0;
  let losses = 0;
  let curW = 0;
  let curL = 0;
  let maxW = 0;
  let maxL = 0;

  const sortedPeriods = Object.keys(store.predictionsMap).sort(comparePeriodAsc);

  for (const p of sortedPeriods) {
    const rec = store.predictionsMap[p];
    if (!rec) continue;
    if (rec.status === 'WIN') {
      wins++;
      curW++;
      curL = 0;
      if (curW > maxW) maxW = curW;
    } else if (rec.status === 'LOSS') {
      losses++;
      curL++;
      curW = 0;
      if (curL > maxL) maxL = curL;
    }
  }

  store.winCount = wins;
  store.lossCount = losses;
  store.curWinStreak = curW;
  store.curLossStreak = curL;
  store.maxWinStreak = maxW;
  store.maxLossStreak = maxL;
}

function reconcileAllLogicsWithApi(apiList) {
  if (!Array.isArray(apiList) || apiList.length === 0) return false;

  const apiMap = {};
  for (const item of apiList) {
    if (item && item.issueNumber !== undefined) {
      const numVal = parseInt(item.number, 10);
      if (!Number.isNaN(numVal)) {
        apiMap[String(item.issueNumber)] = numVal;
      }
    }
  }

  let anyChanged = false;
  const nowMs = Date.now();

  for (const logicKey of LOGICS) {
    const store = state.logicStores[logicKey];
    let storeChanged = false;

    for (const [p, rec] of Object.entries(store.predictionsMap)) {
      const strP = String(p);
      if (!rec) continue;

      if (apiMap[strP] !== undefined) {
        const actualNum = apiMap[strP];
        const actualBS = actualNum >= 5 ? 'BIG' : 'SMALL';
        const newStatus = rec.predBS === actualBS ? 'WIN' : 'LOSS';
        if (rec.status !== newStatus || rec.actualNum !== actualNum || rec.actualBS !== actualBS) {
          rec.actualNum = actualNum;
          rec.actualBS = actualBS;
          rec.status = newStatus;
          storeChanged = true;
        }
      } else if (
        rec.status === 'PENDING' &&
        strP !== state.currentTargetPeriod &&
        rec.createdAtMs &&
        (nowMs - rec.createdAtMs > 10 * 60 * 1000)
      ) {
        delete store.predictionsMap[strP];
        storeChanged = true;
      }
    }

    const allKeys = Object.keys(store.predictionsMap).sort(comparePeriodAsc);
    if (allKeys.length > 300) {
      const removeCount = allKeys.length - 300;
      for (let i = 0; i < removeCount; i++) {
        delete store.predictionsMap[allKeys[i]];
        storeChanged = true;
      }
    }

    if (storeChanged) {
      recalculateLogicStats(logicKey);
      anyChanged = true;
    }
  }

  return anyChanged;
}

function ensureAllLogicsPredictions(periodStr) {
  if (!periodStr) return false;
  const targetStr = String(periodStr);
  const allResults = calculateAllLogics(targetStr, state.latestApiList);
  let anyChanged = false;

  for (const logicKey of LOGICS) {
    const store = state.logicStores[logicKey];
    if (!store.predictionsMap[targetStr]) {
      const chosen = allResults[logicKey];
      store.predictionsMap[targetStr] = {
        period: targetStr,
        logic: logicKey,
        predBS: chosen.bs,
        predNum: chosen.num,
        predCol: chosen.color,
        actualNum: null,
        actualBS: null,
        status: 'PENDING',
        createdAt: new Date().toISOString(),
        createdAtMs: Date.now()
      };
      anyChanged = true;
    }
  }

  return anyChanged;
}

async function runBackgroundCycle() {
  if (state.isSyncing) return;
  state.isSyncing = true;
  try {
    state.lastTickAt = new Date().toISOString();
    const { list, isNewResult } = await fetch30sHistory();

    // Only run once we have the real 17-digit official issueNumber from WinGo 30s API
    if (!Array.isArray(list) || list.length === 0 || !list[0].issueNumber) {
      return;
    }

    // 1. Resolve all saved predictions against latest official API results first
    const recChanged = reconcileAllLogicsWithApi(list);

    // 2. Next period is strictly official latestApiIssue + 1 (exact 17-digit format)
    let nextPeriod = '';
    try {
      nextPeriod = (BigInt(String(list[0].issueNumber)) + 1n).toString();
    } catch (e) {
      return;
    }

    const periodChanged = state.currentTargetPeriod !== nextPeriod;
    state.currentTargetPeriod = nextPeriod;

    // 3. Create & save prediction for nextPeriod across all 5 logics (never overwrites existing)
    const predCreated = ensureAllLogicsPredictions(nextPeriod);

    if (isNewResult || recChanged || periodChanged || predCreated) {
      broadcastState();
    }
  } finally {
    state.isSyncing = false;
  }
}

function getFormattedStatsForLogic(logicKey) {
  const store = state.logicStores[logicKey] || createEmptyLogicStore();
  const totalEvaluated = store.winCount + store.lossCount;
  const accuracy = totalEvaluated > 0 ? Math.round((store.winCount / totalEvaluated) * 100) : 0;

  return {
    logic: logicKey,
    win: store.winCount,
    loss: store.lossCount,
    accuracy,
    maxWin: store.maxWinStreak,
    maxLoss: store.maxLossStreak,
    curWinStreak: store.curWinStreak,
    curLossStreak: store.curLossStreak
  };
}

function buildPayload() {
  const { remaining, remainingMs, serverNowMs } = getUtc30sClock();
  const targetPeriod = String(state.currentTargetPeriod || '');
  const activeLogic = LOGICS.includes(state.selectedLogic) ? state.selectedLogic : 'PRO';
  const activeStore = state.logicStores[activeLogic];

  const allResults = targetPeriod
    ? calculateAllLogics(targetPeriod, state.latestApiList)
    : {
        S1: { bs: '--', num: '--', color: '--' },
        S2: { bs: '--', num: '--', color: '--' },
        S3: { bs: '--', num: '--', color: '--' },
        PRO: { bs: '--', num: '--', color: '--' },
        AI: { bs: '--', num: '--', color: '--' }
      };

  const rawActive = targetPeriod ? activeStore.predictionsMap[targetPeriod] : null;
  const activePred = rawActive
    ? { ...rawActive }
    : {
        period: targetPeriod || 'Syncing...',
        logic: activeLogic,
        predBS: allResults[activeLogic].bs,
        predNum: allResults[activeLogic].num,
        predCol: allResults[activeLogic].color,
        actualNum: null,
        actualBS: null,
        status: 'PENDING'
      };

  // History shows strictly saved predictions for the selected logic:
  // Current targetPeriod as single PENDING on top, followed by all saved WIN/LOSS rows
  const rows = Object.keys(activeStore.predictionsMap)
    .sort((a, b) => comparePeriodAsc(b, a))
    .map((p) => ({
      ...activeStore.predictionsMap[p],
      period: String(p),
      logic: activeLogic
    }))
    .filter((r) => {
      if (r.status === 'PENDING' && String(r.period) !== targetPeriod) {
        return false;
      }
      return true;
    });

  const allLogicStats = {};
  for (const k of LOGICS) {
    allLogicStats[k] = getFormattedStatsForLogic(k);
  }

  return {
    ok: true,
    serverTime: new Date(serverNowMs).toISOString(),
    serverNowMs,
    remainingSeconds: remaining,
    remainingMs,
    lastTickAt: state.lastTickAt,
    lastApiSyncAt: state.lastApiSyncAt,
    selectedLogic: activeLogic,
    currentPeriod: targetPeriod || 'Syncing...',
    prediction: activePred,
    allLogics: allResults,
    stats: allLogicStats[activeLogic],
    allLogicStats,
    history: rows.slice(0, 100)
  };
}

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/ping', (req, res) => {
  res.status(200).json({ status: 'alive', time: new Date().toISOString() });
});

app.get('/api/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  sseClients.add(res);
  res.write(`data: ${JSON.stringify(buildPayload())}\n\n`);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch (e) {
      clearInterval(heartbeat);
      sseClients.delete(res);
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
});

app.get('/api/state', async (req, res) => {
  if (!state.currentTargetPeriod) {
    await runBackgroundCycle();
  }
  res.json(buildPayload());
});

app.post('/api/logic', (req, res) => {
  const logic = String(req.body?.logic || '').toUpperCase();
  if (!LOGICS.includes(logic)) {
    return res.status(400).json({ ok: false, error: 'Invalid logic' });
  }
  state.selectedLogic = logic;
  if (state.currentTargetPeriod) {
    ensureAllLogicsPredictions(state.currentTargetPeriod);
  }
  broadcastState();
  res.json(buildPayload());
});

app.post('/api/reset', (req, res) => {
  const resetAll = Boolean(req.body?.all);
  const targets = resetAll ? LOGICS : [state.selectedLogic];

  for (const k of targets) {
    state.logicStores[k] = createEmptyLogicStore();
  }

  if (state.currentTargetPeriod) {
    ensureAllLogicsPredictions(state.currentTargetPeriod);
  }

  broadcastState();
  res.json(buildPayload());
});

// Boot immediate sync
runBackgroundCycle();

// High-speed polling around the 30s rollover (400ms bursts) and 1.2s steady sync
let tickCounter = 0;
setInterval(() => {
  tickCounter++;
  const { remaining } = getUtc30sClock();
  if (remaining <= 2 || remaining >= 26) {
    runBackgroundCycle();
  } else if (tickCounter % 3 === 0) {
    runBackgroundCycle();
  }
}, 400);

app.listen(PORT, () => {
  console.log(`Zero-Delay 24/7 Per-Logic WinGo 30s Predictor server running on port ${PORT}`);
});
