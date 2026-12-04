const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const API_30S = 'https://draw.ar-lottery01.com/WinGo/WinGo_30S/GetHistoryIssuePage.json';

const sseClients = new Set();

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
  const totalMsToday =
    (d.getUTCHours() * 3600000) +
    (d.getUTCMinutes() * 60000) +
    (d.getUTCSeconds() * 1000) +
    d.getUTCMilliseconds();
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

  const s1Big = ((n1 + n2 + n3) + periodNum) % 2 === 0;
  const s2Big = (((periodNum * 2) + n1 - n2) % 2 !== 0);

  const sumDigits = String(periodNum).split('').reduce((a, b) => a + parseInt(b, 10), 0);
  const prevSum = String(n1 + n2).split('').reduce((a, b) => a + parseInt(b, 10), 0);
  const s3Big = ((sumDigits + prevSum) % 2 === 0);

  const weightedSum = (n1 * 4) + (n2 * 2) + n3 + (periodNum * 3);
  const proBig = (weightedSum % 2 !== 0);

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

function recalculateStatsFromMap() {
  let wins = 0;
  let losses = 0;
  let curW = 0;
  let curL = 0;
  let maxW = 0;
  let maxL = 0;

  const sortedPeriods = Object.keys(state.predictionsMap).sort();
  for (const p of sortedPeriods) {
    const rec = state.predictionsMap[p];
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

  state.winCount = wins;
  state.lossCount = losses;
  state.curWinStreak = curW;
  state.curLossStreak = curL;
  state.maxWinStreak = maxW;
  state.maxLossStreak = maxL;
}

function reconcileWithApi(apiList, activePeriod = '') {
  let changed = false;
  const activeStr = String(activePeriod || '');

  const apiMap = {};
  if (Array.isArray(apiList)) {
    for (const item of apiList) {
      if (item && item.issueNumber !== undefined) {
        const numVal = parseInt(item.number, 10);
        if (!Number.isNaN(numVal)) {
          apiMap[String(item.issueNumber)] = numVal;
        }
      }
    }
  }

  for (const [p, rec] of Object.entries(state.predictionsMap)) {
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
        changed = true;
      }
    } else if (strP !== activeStr) {
      delete state.predictionsMap[strP];
      changed = true;
    }
  }

  const allKeys = Object.keys(state.predictionsMap).sort();
  if (allKeys.length > 200) {
    const removeCount = allKeys.length - 200;
    for (let i = 0; i < removeCount; i++) {
      delete state.predictionsMap[allKeys[i]];
      changed = true;
    }
  }

  if (changed) {
    recalculateStatsFromMap();
  }

  return changed;
}

function setOnlyCurrentPendingPrediction(periodStr, forceRecalc = false) {
  if (!periodStr) return false;
  const targetStr = String(periodStr);
  let changed = false;

  for (const [p, rec] of Object.entries(state.predictionsMap)) {
    const strP = String(p);
    if (strP !== targetStr && rec && rec.status === 'PENDING') {
      delete state.predictionsMap[strP];
      changed = true;
    }
  }

  const allResults = calculateAllLogics(targetStr, state.latestApiList);
  const chosen = allResults[state.selectedLogic] || allResults.PRO;
  const existing = state.predictionsMap[targetStr];

  if (!existing || (existing.status === 'PENDING' && forceRecalc)) {
    state.predictionsMap[targetStr] = {
      period: targetStr,
      logic: state.selectedLogic,
      predBS: chosen.bs,
      predNum: chosen.num,
      predCol: chosen.color,
      actualNum: null,
      actualBS: null,
      status: 'PENDING',
      createdAt: new Date().toISOString()
    };
    changed = true;
  }

  return changed;
}

function computeAuthoritativePeriod(list) {
  const { utcPeriod } = getUtc30sClock();
  if (Array.isArray(list) && list.length > 0 && list[0].issueNumber) {
    try {
      const apiNext = (BigInt(String(list[0].issueNumber)) + 1n).toString();
      const diff = Number(BigInt(apiNext) - BigInt(utcPeriod));
      if (diff >= -1 && diff <= 1) {
        return apiNext;
      }
    } catch (e) {}
  }
  return utcPeriod;
}

function handleInstantRollover(utcPeriod) {
  const nextPeriod = computeAuthoritativePeriod(state.latestApiList) || utcPeriod;
  const finalPeriod = BigInt(nextPeriod) >= BigInt(utcPeriod) ? nextPeriod : utcPeriod;

  if (state.currentTargetPeriod !== finalPeriod) {
    state.currentTargetPeriod = finalPeriod;
    reconcileWithApi(state.latestApiList, finalPeriod);
    setOnlyCurrentPendingPrediction(finalPeriod, false);
    broadcastState();
  }
}

async function runBackgroundCycle() {
  if (state.isSyncing) return;
  state.isSyncing = true;
  try {
    state.lastTickAt = new Date().toISOString();
    const { list, isNewResult } = await fetch30sHistory();
    const nextPeriod = computeAuthoritativePeriod(list);
    const recChanged = reconcileWithApi(list, nextPeriod);

    const periodChanged = state.currentTargetPeriod !== nextPeriod;
    state.currentTargetPeriod = nextPeriod;
    const predChanged = setOnlyCurrentPendingPrediction(nextPeriod, isNewResult);

    if (isNewResult || recChanged || periodChanged || predChanged) {
      broadcastState();
    }
  } finally {
    state.isSyncing = false;
  }
}

function buildPayload() {
  const { utcPeriod, remaining, remainingMs, serverNowMs } = getUtc30sClock();
  const targetPeriod = String(state.currentTargetPeriod || utcPeriod);
  const allResults = calculateAllLogics(targetPeriod, state.latestApiList);

  const rawActive = state.predictionsMap[targetPeriod];
  const activePred = {
    period: targetPeriod,
    logic: rawActive?.logic || state.selectedLogic,
    predBS: rawActive?.predBS || allResults[state.selectedLogic].bs,
    predNum: rawActive?.predNum !== undefined ? rawActive.predNum : allResults[state.selectedLogic].num,
    predCol: rawActive?.predCol || allResults[state.selectedLogic].color,
    actualNum: null,
    actualBS: null,
    status: 'PENDING'
  };

  const rows = [];
  const seen = new Set();

  seen.add(targetPeriod);
  rows.push(activePred);

  Object.keys(state.predictionsMap)
    .sort((a, b) => {
      try {
        return BigInt(b) > BigInt(a) ? 1 : BigInt(b) < BigInt(a) ? -1 : 0;
      } catch (e) {
        return b.localeCompare(a);
      }
    })
    .forEach((p) => {
      const strP = String(p);
      if (seen.has(strP)) return;
      const rec = state.predictionsMap[strP];
      if (!rec || rec.status === 'PENDING') return;
      seen.add(strP);
      rows.push(rec);
    });

  state.latestApiList.forEach((item) => {
    const p = String(item.issueNumber);
    if (!seen.has(p)) {
      seen.add(p);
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
    setOnlyCurrentPendingPrediction(state.currentTargetPeriod, true);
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

  const activePeriod = state.currentTargetPeriod || computeAuthoritativePeriod(state.latestApiList);
  state.currentTargetPeriod = activePeriod;
  setOnlyCurrentPendingPrediction(activePeriod, true);

  broadcastState();
  res.json(buildPayload());
});

state.lastUtcPeriod = getUtc30sClock().utcPeriod;
runBackgroundCycle();

setInterval(() => {
  const { utcPeriod } = getUtc30sClock();
  if (utcPeriod !== state.lastUtcPeriod) {
    state.lastUtcPeriod = utcPeriod;
    handleInstantRollover(utcPeriod);
    setTimeout(() => runBackgroundCycle(), 300);
    setTimeout(() => runBackgroundCycle(), 1000);
    setTimeout(() => runBackgroundCycle(), 2000);
  }
}, 200);

setInterval(() => {
  runBackgroundCycle();
}, 1500);

app.listen(PORT, () => {
  console.log(`Zero-Delay 24/7 WinGo 30s Predictor server running on port ${PORT}`);
});
