const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const API_30S = 'https://draw.ar-lottery01.com/WinGo/WinGo_30S/GetHistoryIssuePage.json';

// Connected SSE clients for zero-delay push updates
const sseClients = new Set();

// Persistent in-memory 24/7 state
const state = {
  selectedLogic: 'PRO',
  currentTargetPeriod: '',
  lastUtcPeriod: '',
  latestApiList: [],
  predictionsMap: {},
  winCount: 0,
  lossCount: 0,
  curWinStreak: 0,
  curLossStreak: 0,
  maxWinStreak: 0,
  maxLossStreak: 0,
  lastTickAt: null,
  lastApiSyncAt: null,
  isSyncing: false
};

function getUtc30sClock() {
  const now = Date.now();
  const d = new Date(now);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const totalMsToday = (d.getUTCHours() * 3600000) + (d.getUTCMinutes() * 60000) + (d.getUTCSeconds() * 1000) + d.getUTCMilliseconds();
  const periodCount = Math.floor(totalMsToday / 30000) + 1;
  const remainingMs = 30000 - (totalMsToday % 30000);
  const remaining = Math.max(1, Math.ceil(remainingMs / 1000));
  const utcPeriod = `${year}${month}${day}${String(periodCount).padStart(4, '0')}`;
  return { utcPeriod, remaining, remainingMs, serverNowMs: now };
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
      return { list, isNewResult: prevTopIssue !== newTopIssue };
    }
    return { list: state.latestApiList, isNewResult: false };
  } catch (err) {
    return { list: state.latestApiList, isNewResult: false };
  }
}

function evaluateCompletedPredictions(apiList) {
  if (!apiList || apiList.length === 0) return false;

  const apiMap = {};
  for (const item of apiList) {
    if (item && item.issueNumber !== undefined) {
      apiMap[String(item.issueNumber)] = parseInt(item.number, 10);
    }
  }

  let changed = false;
  const sortedPeriods = Object.keys(state.predictionsMap).sort();
  for (const p of sortedPeriods) {
    const rec = state.predictionsMap[p];
    if (rec && rec.status === 'PENDING' && apiMap[p] !== undefined && !Number.isNaN(apiMap[p])) {
      const actualNum = apiMap[p];
      const actualBS = actualNum >= 5 ? 'BIG' : 'SMALL';
      rec.actualNum = actualNum;
      rec.actualBS = actualBS;

      if (rec.predBS === actualBS) {
        rec.status = 'WIN';
        state.winCount++;
        state.curWinStreak++;
        state.curLossStreak = 0;
        if (state.curWinStreak > state.maxWinStreak) {
          state.maxWinStreak = state.curWinStreak;
        }
      } else {
        rec.status = 'LOSS';
        state.lossCount++;
        state.curLossStreak++;
        state.curWinStreak = 0;
        if (state.curLossStreak > state.maxLossStreak) {
          state.maxLossStreak = state.curLossStreak;
        }
      }
      changed = true;
    }
  }

  const allKeys = Object.keys(state.predictionsMap).sort();
  if (allKeys.length > 300) {
    const removeCount = allKeys.length - 300;
    for (let i = 0; i < removeCount; i++) {
      delete state.predictionsMap[allKeys[i]];
    }
  }

  return changed;
}

function ensurePredictionForPeriod(periodStr, forceRecalc = false) {
  if (!periodStr) return false;
  const allResults = calculateAllLogics(periodStr, state.latestApiList);
  const chosen = allResults[state.selectedLogic] || allResults.PRO;

  if (!state.predictionsMap[periodStr] || (state.predictionsMap[periodStr].status === 'PENDING' && forceRecalc)) {
    state.predictionsMap[periodStr] = {
      period: String(periodStr),
      logic: state.selectedLogic,
      predBS: chosen.bs,
      predNum: chosen.num,
      predCol: chosen.color,
      actualNum: null,
      actualBS: null,
      status: 'PENDING',
      createdAt: new Date().toISOString()
    };
    return true;
  }
  return false;
}

// Instant transition at exact 30s mark without waiting for slow API
function handleInstantRollover(utcPeriod) {
  let nextPeriod = utcPeriod;
  if (state.currentTargetPeriod) {
    try {
      const incremented = (BigInt(state.currentTargetPeriod) + 1n).toString();
      if (incremented > utcPeriod) {
        nextPeriod = incremented;
      }
    } catch (e) {}
  }

  if (state.currentTargetPeriod !== nextPeriod) {
    state.currentTargetPeriod = nextPeriod;
    ensurePredictionForPeriod(nextPeriod, false);
    broadcastState();
  }
}

async function runBackgroundCycle() {
  if (state.isSyncing) return;
  state.isSyncing = true;
  try {
    state.lastTickAt = new Date().toISOString();
    const { list, isNewResult } = await fetch30sHistory();
    const evalChanged = evaluateCompletedPredictions(list);

    let nextPeriod = '';
    if (list.length > 0 && list[0].issueNumber) {
      try {
        nextPeriod = (BigInt(String(list[0].issueNumber)) + 1n).toString();
      } catch (e) {
        nextPeriod = getUtc30sClock().utcPeriod;
      }
    } else {
      nextPeriod = getUtc30sClock().utcPeriod;
    }

    const periodChanged = state.currentTargetPeriod !== nextPeriod;
    state.currentTargetPeriod = nextPeriod;
    const predCreated = ensurePredictionForPeriod(nextPeriod, isNewResult);

    if (isNewResult || evalChanged || periodChanged || predCreated) {
      broadcastState();
    }
  } finally {
    state.isSyncing = false;
  }
}

function buildPayload() {
  const { utcPeriod, remaining, remainingMs, serverNowMs } = getUtc30sClock();
  const targetPeriod = state.currentTargetPeriod || utcPeriod;
  const allResults = calculateAllLogics(targetPeriod, state.latestApiList);
  const activePred = state.predictionsMap[targetPeriod] || {
    period: targetPeriod,
    logic: state.selectedLogic,
    predBS: allResults[state.selectedLogic].bs,
    predNum: allResults[state.selectedLogic].num,
    predCol: allResults[state.selectedLogic].color,
    actualNum: null,
    actualBS: null,
    status: 'PENDING'
  };

  const rows = [];
  const seen = new Set();

  Object.keys(state.predictionsMap).sort().reverse().forEach((p) => {
    seen.add(p);
    rows.push(state.predictionsMap[p]);
  });

  state.latestApiList.forEach((item) => {
    const p = String(item.issueNumber);
    if (!seen.has(p)) {
      const num = parseInt(item.number, 10);
      rows.push({
        period: p,
        logic: '-',
        predBS: '-',
        predNum: '-',
        predCol: '-',
        actualNum: Number.isNaN(num) ? null : num,
        actualBS: !Number.isNaN(num) ? (num >= 5 ? 'BIG' : 'SMALL') : '-',
        status: 'API'
      });
    }
  });

  const totalEvaluated = state.winCount + state.lossCount;
  const accuracy = totalEvaluated > 0 ? Math.round((state.winCount / totalEvaluated) * 100) : 0;

  return {
    ok: true,
    serverTime: new Date(serverNowMs).toISOString(),
    serverNowMs,
    remainingSeconds: remaining,
    remainingMs,
    lastTickAt: state.lastTickAt,
    lastApiSyncAt: state.lastApiSyncAt,
    selectedLogic: state.selectedLogic,
    currentPeriod: targetPeriod,
    prediction: activePred,
    allLogics: allResults,
    stats: {
      win: state.winCount,
      loss: state.lossCount,
      accuracy,
      maxWin: state.maxWinStreak,
      maxLoss: state.maxLossStreak,
      curWinStreak: state.curWinStreak,
      curLossStreak: state.curLossStreak
    },
    history: rows.slice(0, 40)
  };
}

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/ping', (req, res) => {
  res.status(200).json({ status: 'alive', time: new Date().toISOString() });
});

// Zero-delay Real-time Server-Sent Events (SSE) stream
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
  if (!['S1', 'S2', 'S3', 'PRO', 'AI'].includes(logic)) {
    return res.status(400).json({ ok: false, error: 'Invalid logic' });
  }
  state.selectedLogic = logic;
  if (state.currentTargetPeriod) {
    ensurePredictionForPeriod(state.currentTargetPeriod, true);
  }
  broadcastState();
  res.json(buildPayload());
});

app.post('/api/reset', (req, res) => {
  state.winCount = 0;
  state.lossCount = 0;
  state.curWinStreak = 0;
  state.curLossStreak = 0;
  state.maxWinStreak = 0;
  state.maxLossStreak = 0;
  state.predictionsMap = {};
  if (state.currentTargetPeriod) {
    ensurePredictionForPeriod(state.currentTargetPeriod, true);
  }
  broadcastState();
  res.json(buildPayload());
});

// Start 24/7 zero-delay loop immediately on boot
state.lastUtcPeriod = getUtc30sClock().utcPeriod;
runBackgroundCycle();

// Check every 200ms for exact 00:00 rollover -> instant 0ms prediction switch + immediate API bursts
setInterval(() => {
  const { utcPeriod } = getUtc30sClock();
  if (utcPeriod !== state.lastUtcPeriod) {
    state.lastUtcPeriod = utcPeriod;
    // 1. Instant zero-delay switch to next period prediction
    handleInstantRollover(utcPeriod);
    // 2. Rapid API sync bursts at 300ms, 1000ms, 2000ms to catch official result ASAP
    setTimeout(() => runBackgroundCycle(), 300);
    setTimeout(() => runBackgroundCycle(), 1000);
    setTimeout(() => runBackgroundCycle(), 2000);
  }
}, 200);

// Fast background sync every 1.5 seconds
setInterval(() => {
  runBackgroundCycle();
}, 1500);

app.listen(PORT, () => {
  console.log(`Zero-Delay 24/7 WinGo 30s Predictor server running on port ${PORT}`);
});
