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

// 2-Digit through 10-Digit engines
const STEP_MODES = ['2', '3', '4', '5', '6', '7', '8', '9', '10'];

function getMeta(num) {
  const n = parseInt(num, 10);
  const size = n >= 5 ? 'BIG' : 'SMALL';
  // 1,3,5,7,9 = GREEN & ODD; 0,2,4,6,8 = RED & EVEN
  const color = (n % 2 === 1) ? 'GREEN' : 'RED';
  const parity = (n % 2 === 0) ? 'EVEN' : 'ODD';
  return { num: n, size, color, parity };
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

// Persistent state structure (shared by 'final' Master Engine and each '2'..'10' Engine)
function createEmptyModeState() {
  return {
    totalWins: 0,
    totalLoss: 0,
    colorWins: 0,
    colorLoss: 0,
    parityWins: 0,
    parityLoss: 0,
    // Big/Small Streaks
    currentStreak: 0,
    maxWinStreak: 0,
    maxLossStreak: 0,
    // Color Streaks
    colorCurrentStreak: 0,
    maxColorWinStreak: 0,
    maxColorLossStreak: 0,
    // Even/Odd Streaks
    parityCurrentStreak: 0,
    maxParityWinStreak: 0,
    maxParityLossStreak: 0,
    currentPrediction: null,
    // Capped at strictly last 100 records
    history: []
  };
}

function createInitialModes() {
  const obj = {};
  STEP_MODES.forEach(k => {
    obj[k] = createEmptyModeState();
  });
  return obj;
}

let appState = {
  matchMode: 'number', // 'number' | 'size' | 'color' | 'parity' (for 1st & 2nd digit)
  lastProcessedPeriod: null,
  lastSyncTime: null,
  apiStatus: 'STARTING',
  liveWindow: [], // Latest 10 API draws (index 0 = latest)
  finalEngine: createEmptyModeState(), // Master Final Consensus Engine with its own Last 100 History & All-Time Streaks
  modes: createInitialModes()          // Individual 2, 3, 4, 5, 6, 7, 8, 9, 10 Digit Engines
};

// Load saved state if available
try {
  if (fs.existsSync(STATE_FILE)) {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (saved) {
      const restoredModes = createInitialModes();
      if (saved.modes) {
        STEP_MODES.forEach(k => {
          if (saved.modes[k]) {
            restoredModes[k] = { ...createEmptyModeState(), ...saved.modes[k] };
          }
        });
      } else if (saved.groups && saved.groups.all3) {
        STEP_MODES.forEach(k => {
          if (saved.groups.all3[k]) {
            restoredModes[k] = { ...createEmptyModeState(), ...saved.groups.all3[k] };
          }
        });
      }

      appState = {
        ...appState,
        matchMode: saved.matchMode || 'number',
        lastProcessedPeriod: saved.lastProcessedPeriod || null,
        lastSyncTime: saved.lastSyncTime || null,
        apiStatus: saved.apiStatus || 'STARTING',
        liveWindow: saved.liveWindow || [],
        finalEngine: saved.finalEngine ? { ...createEmptyModeState(), ...saved.finalEngine } : createEmptyModeState(),
        modes: restoredModes
      };
      console.log('[INIT] Restored previous state & streaks for Final + 2..10 Digit engines.');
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

// Strict Pattern Voting Engine (2-Digit to 10-Digit)
// - 1st & 2nd API draws (w[0], w[1]) are matched sequentially in CSV (c1, c2).
// - All remaining draws below them (w[2] .. w[stepCount-1]) MUST match ALL THREE:
//   Big/Small (size) AND Color (color) AND Even/Odd (parity).
//   If even one attribute fails, it is INVALID and rejected.
function computeVoting(stepCount, latestDraws, matchMode) {
  if (!latestDraws || latestDraws.length < stepCount) {
    return {
      validCount: 0,
      predSize: null,
      predColor: null,
      predParity: null,
      predNum: null,
      bigVotes: 0,
      smallVotes: 0,
      greenVotes: 0,
      redVotes: 0,
      evenVotes: 0,
      oddVotes: 0
    };
  }

  const w = latestDraws.slice(0, stepCount);
  const validMatches = [];

  for (let i = 0; i <= csvHistory.length - (stepCount + 1); i++) {
    const c1 = csvHistory[i + stepCount - 1]; // 1st (latest in sequence)
    const c2 = csvHistory[i + stepCount - 2]; // 2nd (just below 1st)

    // Step 1 & Step 2 comparison (1st & 2nd digit analysis in CSV)
    let step12Match = false;
    if (matchMode === 'number') {
      step12Match = (c1.num === w[0].num && c2.num === w[1].num);
    } else if (matchMode === 'size') {
      step12Match = (c1.size === w[0].size && c2.size === w[1].size);
    } else if (matchMode === 'color') {
      step12Match = (c1.color === w[0].color && c2.color === w[1].color);
    } else if (matchMode === 'parity') {
      step12Match = (c1.parity === w[0].parity && c2.parity === w[1].parity);
    }

    if (!step12Match) continue;

    // For 3-Digit to 10-Digit: remaining positions below 1st & 2nd (k = 2 .. stepCount - 1)
    // MUST match ALL THREE: Big/Small + Color + Even/Odd
    let allAttributesMatch = true;
    for (let k = 2; k < stepCount; k++) {
      const csvRow = csvHistory[i + stepCount - 1 - k];
      if (
        csvRow.size !== w[k].size ||
        csvRow.color !== w[k].color ||
        csvRow.parity !== w[k].parity
      ) {
        allAttributesMatch = false;
        break;
      }
    }

    if (allAttributesMatch) {
      validMatches.push(csvHistory[i + stepCount]);
    }
  }

  if (validMatches.length === 0) {
    return {
      validCount: 0,
      predSize: null,
      predColor: null,
      predParity: null,
      predNum: null,
      bigVotes: 0,
      smallVotes: 0,
      greenVotes: 0,
      redVotes: 0,
      evenVotes: 0,
      oddVotes: 0
    };
  }

  let bigVotes = 0, smallVotes = 0, greenVotes = 0, redVotes = 0, evenVotes = 0, oddVotes = 0;
  const numCounts = Array(10).fill(0);

  validMatches.forEach(nextDraw => {
    if (nextDraw.size === 'BIG') bigVotes++; else smallVotes++;
    if (nextDraw.color === 'GREEN') greenVotes++; else redVotes++;
    if (nextDraw.parity === 'EVEN') evenVotes++; else oddVotes++;
    numCounts[nextDraw.num]++;
  });

  const predSize = bigVotes >= smallVotes ? 'BIG' : 'SMALL';
  const predColor = greenVotes >= redVotes ? 'GREEN' : 'RED';
  const predParity = evenVotes >= oddVotes ? 'EVEN' : 'ODD';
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
    predParity,
    predNum: bestNum,
    bigVotes,
    smallVotes,
    greenVotes,
    redVotes,
    evenVotes,
    oddVotes
  };
}

// Helper to settle pending entries & update all-time streaks for any engine state object
function settleEngineHistory(engineObj, drawsList) {
  engineObj.history.forEach(entry => {
    if (entry.status === 'PENDING') {
      const found = drawsList.find(d => d.period === entry.period);
      if (found) {
        entry.actualNum = found.num;
        entry.actualSize = found.size;
        entry.actualColor = found.color;
        entry.actualParity = found.parity;
        entry.sizeWin = (entry.predSize === found.size);
        entry.colorWin = (entry.predColor === found.color);
        entry.parityWin = (entry.predParity === found.parity);
        entry.status = entry.sizeWin ? 'WIN' : 'LOSS';

        // Big/Small All-Time Stats & Streak
        if (entry.sizeWin) {
          engineObj.totalWins += 1;
          engineObj.currentStreak = engineObj.currentStreak >= 0 ? engineObj.currentStreak + 1 : 1;
          if (engineObj.currentStreak > engineObj.maxWinStreak) {
            engineObj.maxWinStreak = engineObj.currentStreak;
          }
        } else {
          engineObj.totalLoss += 1;
          engineObj.currentStreak = engineObj.currentStreak <= 0 ? engineObj.currentStreak - 1 : -1;
          if (Math.abs(engineObj.currentStreak) > engineObj.maxLossStreak) {
            engineObj.maxLossStreak = Math.abs(engineObj.currentStreak);
          }
        }

        // Color All-Time Stats & Streak
        if (entry.colorWin) {
          engineObj.colorWins += 1;
          engineObj.colorCurrentStreak = (engineObj.colorCurrentStreak || 0) >= 0 ? (engineObj.colorCurrentStreak || 0) + 1 : 1;
          if (engineObj.colorCurrentStreak > (engineObj.maxColorWinStreak || 0)) {
            engineObj.maxColorWinStreak = engineObj.colorCurrentStreak;
          }
        } else {
          engineObj.colorLoss += 1;
          engineObj.colorCurrentStreak = (engineObj.colorCurrentStreak || 0) <= 0 ? (engineObj.colorCurrentStreak || 0) - 1 : -1;
          if (Math.abs(engineObj.colorCurrentStreak) > (engineObj.maxColorLossStreak || 0)) {
            engineObj.maxColorLossStreak = Math.abs(engineObj.colorCurrentStreak);
          }
        }

        // Even/Odd All-Time Stats & Streak
        if (entry.parityWin) {
          engineObj.parityWins = (engineObj.parityWins || 0) + 1;
          engineObj.parityCurrentStreak = (engineObj.parityCurrentStreak || 0) >= 0 ? (engineObj.parityCurrentStreak || 0) + 1 : 1;
          if (engineObj.parityCurrentStreak > (engineObj.maxParityWinStreak || 0)) {
            engineObj.maxParityWinStreak = engineObj.parityCurrentStreak;
          }
        } else {
          engineObj.parityLoss = (engineObj.parityLoss || 0) + 1;
          engineObj.parityCurrentStreak = (engineObj.parityCurrentStreak || 0) <= 0 ? (engineObj.parityCurrentStreak || 0) - 1 : -1;
          if (Math.abs(engineObj.parityCurrentStreak) > (engineObj.maxParityLossStreak || 0)) {
            engineObj.maxParityLossStreak = Math.abs(engineObj.parityCurrentStreak);
          }
        }

        entry.streakAtSettlement = engineObj.currentStreak;
      }
    }
  });
}

// Helper to record a new prediction into an engine's Last-100 History
function recordEnginePrediction(engineObj, nextPeriodStr, predObj) {
  if (!predObj || predObj.validCount <= 0) return;
  const existing = engineObj.history.find(h => h.period === nextPeriodStr);
  if (!existing) {
    engineObj.history.unshift({
      period: nextPeriodStr,
      predSize: predObj.predSize,
      predColor: predObj.predColor,
      predParity: predObj.predParity,
      predNum: predObj.predNum,
      validVotes: predObj.validCount,
      actualNum: null,
      actualSize: null,
      actualColor: null,
      actualParity: null,
      sizeWin: null,
      colorWin: null,
      parityWin: null,
      status: 'PENDING',
      streakAtSettlement: null,
      timestamp: new Date().toISOString()
    });

    // Strictly cap at 100 records; older ones auto-delete
    if (engineObj.history.length > 100) {
      engineObj.history = engineObj.history.slice(0, 100);
    }
  } else if (existing.status === 'PENDING') {
    existing.predSize = predObj.predSize;
    existing.predColor = predObj.predColor;
    existing.predParity = predObj.predParity;
    existing.predNum = predObj.predNum;
    existing.validVotes = predObj.validCount;
  }
}

function processDraws(drawsList) {
  if (!Array.isArray(drawsList) || drawsList.length < 2) return;

  appState.liveWindow = drawsList.slice(0, 10);
  const latestDraw = drawsList[0];
  const nextPeriodStr = (BigInt(latestDraw.period) + 1n).toString();

  // 1. Settle pending predictions for Final Engine and all 2..10 Digit Engines
  settleEngineHistory(appState.finalEngine, drawsList);
  STEP_MODES.forEach(stepKey => {
    settleEngineHistory(appState.modes[stepKey], drawsList);
  });

  // 2. Run all 9 engines (2-Digit through 10-Digit) and gather votes for Final Master Voting
  let activeEnginesCount = 0;
  let finalBigEngines = 0, finalSmallEngines = 0;
  let finalGreenEngines = 0, finalRedEngines = 0;
  let finalEvenEngines = 0, finalOddEngines = 0;

  let totalCsvBig = 0, totalCsvSmall = 0;
  let totalCsvGreen = 0, totalCsvRed = 0;
  let totalCsvEven = 0, totalCsvOdd = 0;
  const numScoreMap = Array(10).fill(0);

  STEP_MODES.forEach(stepKey => {
    const stepCount = parseInt(stepKey, 10);
    const modeObj = appState.modes[stepKey];
    const voteRes = computeVoting(stepCount, drawsList, appState.matchMode);

    modeObj.currentPrediction = {
      nextPeriod: nextPeriodStr,
      ...voteRes
    };

    if (voteRes.validCount > 0) {
      activeEnginesCount += 1;
      if (voteRes.predSize === 'BIG') finalBigEngines++; else finalSmallEngines++;
      if (voteRes.predColor === 'GREEN') finalGreenEngines++; else finalRedEngines++;
      if (voteRes.predParity === 'EVEN') finalEvenEngines++; else finalOddEngines++;

      totalCsvBig += voteRes.bigVotes;
      totalCsvSmall += voteRes.smallVotes;
      totalCsvGreen += voteRes.greenVotes;
      totalCsvRed += voteRes.redVotes;
      totalCsvEven += voteRes.evenVotes;
      totalCsvOdd += voteRes.oddVotes;
      if (voteRes.predNum !== null && voteRes.predNum >= 0 && voteRes.predNum <= 9) {
        numScoreMap[voteRes.predNum] += 1;
      }

      recordEnginePrediction(modeObj, nextPeriodStr, voteRes);
    }
  });

  // 3. Build Final Master Consensus Prediction & record into finalEngine history
  if (activeEnginesCount > 0) {
    const finalSize = finalBigEngines >= finalSmallEngines ? 'BIG' : 'SMALL';
    const finalColor = finalGreenEngines >= finalRedEngines ? 'GREEN' : 'RED';
    const finalParity = finalEvenEngines >= finalOddEngines ? 'EVEN' : 'ODD';
    let bestMasterNum = 0, bestMasterNumVotes = -1;
    for (let n = 0; n <= 9; n++) {
      if (numScoreMap[n] > bestMasterNumVotes) {
        bestMasterNumVotes = numScoreMap[n];
        bestMasterNum = n;
      }
    }

    const finalPred = {
      nextPeriod: nextPeriodStr,
      validCount: activeEnginesCount, // Number of active engines voting
      predSize: finalSize,
      predColor: finalColor,
      predParity: finalParity,
      predNum: bestMasterNum,
      bigVotes: finalBigEngines,
      smallVotes: finalSmallEngines,
      greenVotes: finalGreenEngines,
      redVotes: finalRedEngines,
      evenVotes: finalEvenEngines,
      oddVotes: finalOddEngines,
      csvBigVotes: totalCsvBig,
      csvSmallVotes: totalCsvSmall,
      csvGreenVotes: totalCsvGreen,
      csvRedVotes: totalCsvRed,
      csvEvenVotes: totalCsvEven,
      csvOddVotes: totalCsvOdd
    };

    appState.finalEngine.currentPrediction = finalPred;
    recordEnginePrediction(appState.finalEngine, nextPeriodStr, finalPred);
  } else {
    appState.finalEngine.currentPrediction = {
      nextPeriod: nextPeriodStr,
      validCount: 0,
      predSize: null,
      predColor: null,
      predParity: null,
      predNum: null,
      bigVotes: 0,
      smallVotes: 0,
      greenVotes: 0,
      redVotes: 0,
      evenVotes: 0,
      oddVotes: 0,
      csvBigVotes: 0,
      csvSmallVotes: 0,
      csvGreenVotes: 0,
      csvRedVotes: 0,
      csvEvenVotes: 0,
      csvOddVotes: 0
    };
  }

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
    if (!Array.isArray(list) || list.length < 10) throw new Error('Invalid API payload');

    const parsed = list.slice(0, 10).map(row => ({
      period: String(row.issueNumber || row.period),
      ...getMeta(row.number)
    }));

    appState.apiStatus = 'LIVE_24X7';
    if (parsed[0].period !== appState.lastProcessedPeriod) {
      console.log(`[DRAW] New Period #${parsed[0].period} -> ${parsed[0].num} (${parsed[0].size}, ${parsed[0].color}, ${parsed[0].parity})`);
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

// Switch 1st & 2nd matching rule ('number' | 'size' | 'color' | 'parity')
app.post('/api/config', (req, res) => {
  const { matchMode } = req.body;
  if (['number', 'size', 'color', 'parity'].includes(matchMode)) {
    appState.matchMode = matchMode;
    if (appState.liveWindow.length >= 2) {
      processDraws(appState.liveWindow);
    }
    saveState();
  }
  res.json({ ok: true, matchMode: appState.matchMode });
});

// Simulate a draw in background
app.post('/api/simulate', (req, res) => {
  const baseP = appState.liveWindow.length > 0
    ? BigInt(appState.liveWindow[0].period) + 1n
    : 20261215100050001n;

  const newList = [...appState.liveWindow];
  if (newList.length < 10) {
    const needed = 10 - newList.length;
    for (let i = needed - 1; i >= 0; i--) {
      newList.unshift({
        period: (baseP + BigInt(needed - 1 - i)).toString(),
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

// Reset history & streaks for 'final' or a specific step ('2'..'10'), or all
app.post('/api/reset', (req, res) => {
  const { target } = req.body || {};
  if (target === 'final') {
    appState.finalEngine = createEmptyModeState();
  } else if (target && STEP_MODES.includes(String(target))) {
    appState.modes[String(target)] = createEmptyModeState();
  } else {
    appState.finalEngine = createEmptyModeState();
    appState.modes = createInitialModes();
  }
  saveState();
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`WinGo 30S Unified Predictor (Final Consensus + 2-to-10 Digit Strict All-3 Filter) running on port ${PORT}`);
});
