const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const API_URL = process.env.WINGO_API_URL || 'https://draw.ar-lottery01.com/WinGo/WinGo_30S/GetHistoryIssuePage.json';
const DATA_FILE = path.join(__dirname, 'dataset.json');
const STATE_FILE = path.join(__dirname, 'state.json');

function getMeta(num) {
  const n = parseInt(num, 10);
  const size = n >= 5 ? 'BIG' : 'SMALL';
  // 1,3,5,7,9 = GREEN; 0,2,4,6,8 = RED
  const color = (n % 2 === 1) ? 'GREEN' : 'RED';
  return { num: n, size, color };
}

// Load CSV historical dataset
let csvHistory = [];
try {
  const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  csvHistory = raw.map(item => ({
    period: String(item[0]),
    ...getMeta(item[1])
  }));
  console.log(`[INIT] Loaded ${csvHistory.length} historical rows from dataset.json`);
} catch (err) {
  console.error('[INIT] Error loading dataset.json:', err.message);
}

// Persistent state for 3-Step, 4-Step, and 5-Step engines
function createEmptyModeState() {
  return {
    // Lifetime cumulative counters (used for all-time Streak & Win/Loss stats even after old rows are pruned)
    totalWins: 0,
    totalLoss: 0,
    colorWins: 0,
    colorLoss: 0,
    // Big/Small Streaks
    currentStreak: 0, // Positive = Win streak, Negative = Loss streak
    maxWinStreak: 0,
    maxLossStreak: 0,
    // Color Streaks
    colorCurrentStreak: 0, // Positive = Color Win streak, Negative = Color Loss streak
    maxColorWinStreak: 0,
    maxColorLossStreak: 0,
    currentPrediction: null,
    // Capped at strictly last 100 records
    history: []
  };
}

let appState = {
  matchMode: 'number', // 'number' | 'size' | 'color'
  lastProcessedPeriod: null,
  lastSyncTime: null,
  apiStatus: 'STARTING',
  liveWindow: [], // Latest 5 API draws (index 0 = latest)
  modes: {
    '3': createEmptyModeState(),
    '4': createEmptyModeState(),
    '5': createEmptyModeState()
  }
};

// Load saved state if available
try {
  if (fs.existsSync(STATE_FILE)) {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (saved && saved.modes) {
      appState = {
        ...appState,
        ...saved,
        modes: {
          '3': { ...createEmptyModeState(), ...(saved.modes['3'] || {}) },
          '4': { ...createEmptyModeState(), ...(saved.modes['4'] || {}) },
          '5': { ...createEmptyModeState(), ...(saved.modes['5'] || {}) }
        }
      };
      console.log('[INIT] Restored previous prediction state & streaks.');
    }
  }
} catch (e) {
  console.error('[INIT] Could not restore state.json:', e.message);
}

function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(appState));
  } catch (e) {
    console.error('[SAVE] Error saving state.json:', e.message);
  }
}

// Core Pattern Voting Engine for Step 3, Step 4, and Step 5
function computeVoting(stepCount, latestDraws, matchMode) {
  // latestDraws[0] is newest. We need chronological order: oldest -> newest of the window
  if (!latestDraws || latestDraws.length < stepCount) {
    return { validCount: 0, predSize: null, predColor: null, predNum: null, bigVotes: 0, smallVotes: 0, greenVotes: 0, redVotes: 0, samples: [] };
  }

  // Direct API order: w[0] = 1st (Latest), w[1] = 2nd (below 1st), w[2] = 3rd (below 2nd), w[3] = 4th, w[4] = 5th
  const w = latestDraws.slice(0, stepCount);
  const validMatches = [];

  // csvHistory is sorted oldest -> newest:
  // For a window ending at (i + stepCount - 1), the next outcome is csvHistory[i + stepCount].
  // Top-to-bottom table alignment:
  //   1st (Latest, w[0])  <--> csvHistory[i + stepCount - 1]
  //   2nd (Below 1st, w[1]) <--> csvHistory[i + stepCount - 2]
  //   3rd (Below 2nd, w[2]) <--> csvHistory[i + stepCount - 3] (Color)
  //   4th (Below 3rd, w[3]) <--> csvHistory[i + stepCount - 4] (Color)
  //   5th (Below 4th, w[4]) <--> csvHistory[i + stepCount - 5] (Color)
  for (let i = 0; i <= csvHistory.length - (stepCount + 1); i++) {
    const c1 = csvHistory[i + stepCount - 1]; // 1st (latest in sequence)
    const c2 = csvHistory[i + stepCount - 2]; // 2nd (just below 1st)

    // Step 1 & Step 2 comparison based on matchMode
    let step12Match = false;
    if (matchMode === 'number') {
      step12Match = (c1.num === w[0].num && c2.num === w[1].num);
    } else if (matchMode === 'size') {
      step12Match = (c1.size === w[0].size && c2.size === w[1].size);
    } else if (matchMode === 'color') {
      step12Match = (c1.color === w[0].color && c2.color === w[1].color);
    }

    if (!step12Match) continue;

    // Color filter for remaining positions below 1st & 2nd (k = 2 up to stepCount - 1)
    let colorsMatch = true;
    const matchedColors = [];
    for (let k = 2; k < stepCount; k++) {
      const csvRow = csvHistory[i + stepCount - 1 - k];
      if (csvRow.color !== w[k].color) {
        colorsMatch = false;
        break;
      }
      matchedColors.push({ num: csvRow.num, color: csvRow.color });
    }

    if (colorsMatch) {
      const targetOutcome = csvHistory[i + stepCount];
      validMatches.push({
        periodRange: `${c1.period.slice(-5)}..${targetOutcome.period.slice(-3)}`,
        p12: `${c1.num}→${c2.num}`,
        colors: matchedColors,
        next: targetOutcome
      });
    }
  }

  let bigVotes = 0, smallVotes = 0, greenVotes = 0, redVotes = 0;
  const numCounts = Array(10).fill(0);

  validMatches.forEach(m => {
    if (m.next.size === 'BIG') bigVotes++; else smallVotes++;
    if (m.next.color === 'GREEN') greenVotes++; else redVotes++;
    numCounts[m.next.num]++;
  });

  if (validMatches.length === 0) {
    return {
      validCount: 0,
      predSize: null,
      predColor: null,
      predNum: null,
      bigVotes: 0,
      smallVotes: 0,
      greenVotes: 0,
      redVotes: 0,
      samples: []
    };
  }

  const predSize = bigVotes >= smallVotes ? 'BIG' : 'SMALL';
  const predColor = greenVotes >= redVotes ? 'GREEN' : 'RED';
  let bestNum = 0, bestNumCount = -1;
  for (let n = 0; n <= 9; n++) {
    if (numCounts[n] > bestNumCount) {
      bestNumCount = numCounts[n];
      bestNum = n;
    }
  }

  return {
    validCount: validMatches.length,
    predSize,
    predColor,
    predNum: bestNum,
    bigVotes,
    smallVotes,
    greenVotes,
    redVotes,
    samples: validMatches.slice(-8).reverse()
  };
}

function processDraws(drawsList) {
  if (!Array.isArray(drawsList) || drawsList.length < 5) return;

  appState.liveWindow = drawsList.slice(0, 6);
  const latestDraw = drawsList[0];
  const nextPeriodStr = (BigInt(latestDraw.period) + 1n).toString();

  // Process each engine ('3', '4', '5') independently
  ['3', '4', '5'].forEach(stepKey => {
    const stepCount = parseInt(stepKey, 10);
    const modeObj = appState.modes[stepKey];

    // 1. Settle any PENDING predictions if actual result has arrived in drawsList
    modeObj.history.forEach(entry => {
      if (entry.status === 'PENDING') {
        const found = drawsList.find(d => d.period === entry.period);
        if (found) {
          entry.actualNum = found.num;
          entry.actualSize = found.size;
          entry.actualColor = found.color;
          entry.sizeWin = (entry.predSize === found.size);
          entry.colorWin = (entry.predColor === found.color);
          entry.status = entry.sizeWin ? 'WIN' : 'LOSS';

          // Update lifetime stats & all-time streak (never deleted even when history is trimmed to 100)
          if (entry.sizeWin) {
            modeObj.totalWins += 1;
            modeObj.currentStreak = modeObj.currentStreak >= 0 ? modeObj.currentStreak + 1 : 1;
            if (modeObj.currentStreak > modeObj.maxWinStreak) {
              modeObj.maxWinStreak = modeObj.currentStreak;
            }
          } else {
            modeObj.totalLoss += 1;
            modeObj.currentStreak = modeObj.currentStreak <= 0 ? modeObj.currentStreak - 1 : -1;
            if (Math.abs(modeObj.currentStreak) > modeObj.maxLossStreak) {
              modeObj.maxLossStreak = Math.abs(modeObj.currentStreak);
            }
          }

          if (entry.colorWin) {
            modeObj.colorWins += 1;
            modeObj.colorCurrentStreak = (modeObj.colorCurrentStreak || 0) >= 0 ? (modeObj.colorCurrentStreak || 0) + 1 : 1;
            if (modeObj.colorCurrentStreak > (modeObj.maxColorWinStreak || 0)) {
              modeObj.maxColorWinStreak = modeObj.colorCurrentStreak;
            }
          } else {
            modeObj.colorLoss += 1;
            modeObj.colorCurrentStreak = (modeObj.colorCurrentStreak || 0) <= 0 ? (modeObj.colorCurrentStreak || 0) - 1 : -1;
            if (Math.abs(modeObj.colorCurrentStreak) > (modeObj.maxColorLossStreak || 0)) {
              modeObj.maxColorLossStreak = Math.abs(modeObj.colorCurrentStreak);
            }
          }

          entry.streakAtSettlement = modeObj.currentStreak;
        }
      }
    });

    // 2. Compute new prediction for nextPeriodStr
    const voteRes = computeVoting(stepCount, drawsList, appState.matchMode);
    modeObj.currentPrediction = {
      nextPeriod: nextPeriodStr,
      ...voteRes
    };

    // 3. Record prediction in history if valid prediction exists
    if (voteRes.validCount > 0) {
      const existing = modeObj.history.find(h => h.period === nextPeriodStr);
      if (!existing) {
        modeObj.history.unshift({
          period: nextPeriodStr,
          predSize: voteRes.predSize,
          predColor: voteRes.predColor,
          predNum: voteRes.predNum,
          validVotes: voteRes.validCount,
          actualNum: null,
          actualSize: null,
          actualColor: null,
          sizeWin: null,
          colorWin: null,
          status: 'PENDING',
          streakAtSettlement: null,
          timestamp: new Date().toISOString()
        });

        // Strictly keep ONLY last 100 entries; older ones are automatically deleted
        if (modeObj.history.length > 100) {
          modeObj.history = modeObj.history.slice(0, 100);
        }
      } else if (existing.status === 'PENDING') {
        existing.predSize = voteRes.predSize;
        existing.predColor = voteRes.predColor;
        existing.predNum = voteRes.predNum;
        existing.validVotes = voteRes.validCount;
      }
    }
  });

  appState.lastProcessedPeriod = latestDraw.period;
  appState.lastSyncTime = new Date().toISOString();
  saveState();
}

// 24/7 Background Poller (runs every 1.5 seconds even when browser is closed)
let isPolling = false;
async function pollLiveApi() {
  if (isPolling) return;
  isPolling = true;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`${API_URL}?t=${Date.now()}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0',
        'Accept': 'application/json'
      },
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const list = json?.data?.list || json?.list || [];
    if (!Array.isArray(list) || list.length < 5) throw new Error('Invalid API payload');

    const parsed = list.map(row => ({
      period: String(row.issueNumber || row.period),
      ...getMeta(row.number)
    }));

    appState.apiStatus = 'LIVE_24X7';
    if (parsed[0].period !== appState.lastProcessedPeriod) {
      console.log(`[DRAW] New Period #${parsed[0].period} -> ${parsed[0].num} (${parsed[0].size}, ${parsed[0].color})`);
      processDraws(parsed);
    } else {
      appState.lastSyncTime = new Date().toISOString();
    }
  } catch (err) {
    appState.apiStatus = `API_WAIT (${err.message})`;
  } finally {
    isPolling = false;
  }
}

setInterval(pollLiveApi, 1500);
pollLiveApi();

// Health check & Cron Keep-Alive endpoint for Render
app.get('/ping', (req, res) => {
  res.status(200).json({
    ok: true,
    uptime: Math.floor(process.uptime()),
    apiStatus: appState.apiStatus,
    lastProcessedPeriod: appState.lastProcessedPeriod
  });
});

// Get full live state for Web UI
app.get('/api/state', (req, res) => {
  res.json({
    csvCount: csvHistory.length,
    ...appState
  });
});

// Switch 1st & 2nd matching rule ('number' | 'size' | 'color')
app.post('/api/config', (req, res) => {
  const { matchMode } = req.body;
  if (['number', 'size', 'color'].includes(matchMode)) {
    appState.matchMode = matchMode;
    if (appState.liveWindow.length >= 5) {
      processDraws(appState.liveWindow);
    }
    saveState();
  }
  res.json({ ok: true, matchMode: appState.matchMode });
});

// Simulate a draw in background (useful for testing if upstream API blocks cloud IP)
app.post('/api/simulate', (req, res) => {
  const baseP = appState.liveWindow.length > 0
    ? BigInt(appState.liveWindow[0].period) + 1n
    : 20261214100050001n;

  const newList = [...appState.liveWindow];
  if (newList.length < 5) {
    for (let i = 4; i >= 0; i--) {
      newList.unshift({
        period: (baseP + BigInt(4 - i)).toString(),
        ...getMeta(Math.floor(Math.random() * 10))
      });
    }
  } else {
    const num = (req.body && req.body.num !== undefined && req.body.num !== '')
      ? parseInt(req.body.num, 10)
      : Math.floor(Math.random() * 10);
    newList.unshift({
      period: baseP.toString(),
      ...getMeta(num)
    });
  }

  appState.apiStatus = 'SIMULATED_TICK';
  processDraws(newList.slice(0, 10));
  res.json({ ok: true });
});

// Reset history & streaks for a specific mode or all modes
app.post('/api/reset', (req, res) => {
  const { step } = req.body || {};
  if (step && ['3', '4', '5'].includes(String(step))) {
    appState.modes[String(step)] = createEmptyModeState();
  } else {
    appState.modes = {
      '3': createEmptyModeState(),
      '4': createEmptyModeState(),
      '5': createEmptyModeState()
    };
  }
  saveState();
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`WinGo 30S 3-4-5 Background Predictor running on port ${PORT}`);
});
