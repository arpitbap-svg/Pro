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

const STEP_MODES = ['3', '4', '5', '6', '7', '8', '9', '10'];
const FILTER_GROUPS = ['color', 'both', 'all3']; // 'color' = Color Only, 'both' = B/S + Color, 'all3' = B/S + Color + Even/Odd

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

// Persistent state for each Step engine
function createEmptyModeState() {
  return {
    // Lifetime cumulative counters (used for all-time Streak & Win/Loss stats even after old rows are pruned)
    totalWins: 0,
    totalLoss: 0,
    colorWins: 0,
    colorLoss: 0,
    parityWins: 0,
    parityLoss: 0,
    // Big/Small Streaks
    currentStreak: 0, // Positive = Win streak, Negative = Loss streak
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

function createInitialModeGroup() {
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
  masterConsensus: null, // Combined voting across all active engines
  // Three top-level engine groups, each having 8 sub-modes ('3' to '10') = 24 total engines
  groups: {
    color: createInitialModeGroup(), // 1st–2nd digit match + 3rd–Nth Color match
    both: createInitialModeGroup(),  // 1st–2nd digit match + 3rd–Nth B/S + Color match
    all3: createInitialModeGroup()   // 1st–2nd digit match + 3rd–Nth B/S + Color + Even/Odd match
  }
};

// Load saved state if available (with backward compatibility)
try {
  if (fs.existsSync(STATE_FILE)) {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (saved) {
      const restoredGroups = {
        color: createInitialModeGroup(),
        both: createInitialModeGroup(),
        all3: createInitialModeGroup()
      };

      if (saved.groups) {
        FILTER_GROUPS.forEach(g => {
          if (saved.groups[g]) {
            STEP_MODES.forEach(k => {
              restoredGroups[g][k] = { ...createEmptyModeState(), ...(saved.groups[g][k] || {}) };
            });
          }
        });
      } else if (saved.modes) {
        STEP_MODES.forEach(k => {
          restoredGroups.color[k] = { ...createEmptyModeState(), ...(saved.modes[k] || {}) };
        });
      }

      appState = {
        ...appState,
        matchMode: saved.matchMode || 'number',
        lastProcessedPeriod: saved.lastProcessedPeriod || null,
        lastSyncTime: saved.lastSyncTime || null,
        apiStatus: saved.apiStatus || 'STARTING',
        liveWindow: saved.liveWindow || [],
        masterConsensus: saved.masterConsensus || null,
        groups: restoredGroups
      };
      console.log('[INIT] Restored previous state & streaks for all 24 engines.');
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

// Core Pattern Voting Engine
// filterType: 'color' (3rd..Nth Color) | 'both' (3rd..Nth B/S + Color) | 'all3' (3rd..Nth B/S + Color + Even/Odd)
function computeVoting(stepCount, latestDraws, matchMode, filterType) {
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
      oddVotes: 0,
      samples: []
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

    // Filter for remaining positions below 1st & 2nd (k = 2 up to stepCount - 1)
    let tailMatch = true;
    const matchedTail = [];
    for (let k = 2; k < stepCount; k++) {
      const csvRow = csvHistory[i + stepCount - 1 - k];
      if (filterType === 'all3') {
        if (csvRow.color !== w[k].color || csvRow.size !== w[k].size || csvRow.parity !== w[k].parity) {
          tailMatch = false;
          break;
        }
      } else if (filterType === 'both') {
        if (csvRow.color !== w[k].color || csvRow.size !== w[k].size) {
          tailMatch = false;
          break;
        }
      } else {
        if (csvRow.color !== w[k].color) {
          tailMatch = false;
          break;
        }
      }
      matchedTail.push({ num: csvRow.num, size: csvRow.size, color: csvRow.color, parity: csvRow.parity });
    }

    if (tailMatch) {
      const targetOutcome = csvHistory[i + stepCount];
      validMatches.push({
        periodRange: `${c1.period.slice(-5)}..${targetOutcome.period.slice(-3)}`,
        p12: `${c1.num}→${c2.num}`,
        tail: matchedTail,
        next: targetOutcome
      });
    }
  }

  let bigVotes = 0, smallVotes = 0, greenVotes = 0, redVotes = 0, evenVotes = 0, oddVotes = 0;
  const numCounts = Array(10).fill(0);

  validMatches.forEach(m => {
    if (m.next.size === 'BIG') bigVotes++; else smallVotes++;
    if (m.next.color === 'GREEN') greenVotes++; else redVotes++;
    if (m.next.parity === 'EVEN') evenVotes++; else oddVotes++;
    numCounts[m.next.num]++;
  });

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
      oddVotes: 0,
      samples: []
    };
  }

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
    oddVotes,
    samples: validMatches.slice(-8).reverse()
  };
}

function processDraws(drawsList) {
  if (!Array.isArray(drawsList) || drawsList.length < 3) return;

  appState.liveWindow = drawsList.slice(0, 10);
  const latestDraw = drawsList[0];
  const nextPeriodStr = (BigInt(latestDraw.period) + 1n).toString();

  // Master Consensus counters across ALL 24 engines that produced a valid prediction
  let totalActiveEngines = 0;
  let masterBigEngines = 0, masterSmallEngines = 0;
  let masterGreenEngines = 0, masterRedEngines = 0;
  let masterEvenEngines = 0, masterOddEngines = 0;

  // Also sum raw CSV votes across all active engines
  let sumBigVotes = 0, sumSmallVotes = 0;
  let sumGreenVotes = 0, sumRedVotes = 0;
  let sumEvenVotes = 0, sumOddVotes = 0;

  const engineBreakdown = [];

  FILTER_GROUPS.forEach(groupKey => {
    STEP_MODES.forEach(stepKey => {
      const stepCount = parseInt(stepKey, 10);
      const modeObj = appState.groups[groupKey][stepKey];

      // 1. Settle any PENDING predictions if actual result has arrived in drawsList
      modeObj.history.forEach(entry => {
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

            // Update lifetime Big/Small stats & all-time streak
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

            // Update lifetime Color stats & all-time streak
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

            // Update lifetime Even/Odd stats & all-time streak
            if (entry.parityWin) {
              modeObj.parityWins = (modeObj.parityWins || 0) + 1;
              modeObj.parityCurrentStreak = (modeObj.parityCurrentStreak || 0) >= 0 ? (modeObj.parityCurrentStreak || 0) + 1 : 1;
              if (modeObj.parityCurrentStreak > (modeObj.maxParityWinStreak || 0)) {
                modeObj.maxParityWinStreak = modeObj.parityCurrentStreak;
              }
            } else {
              modeObj.parityLoss = (modeObj.parityLoss || 0) + 1;
              modeObj.parityCurrentStreak = (modeObj.parityCurrentStreak || 0) <= 0 ? (modeObj.parityCurrentStreak || 0) - 1 : -1;
              if (Math.abs(modeObj.parityCurrentStreak) > (modeObj.maxParityLossStreak || 0)) {
                modeObj.maxParityLossStreak = Math.abs(modeObj.parityCurrentStreak);
              }
            }

            entry.streakAtSettlement = modeObj.currentStreak;
          }
        }
      });

      // 2. Compute new prediction for nextPeriodStr
      const voteRes = computeVoting(stepCount, drawsList, appState.matchMode, groupKey);
      modeObj.currentPrediction = {
        nextPeriod: nextPeriodStr,
        ...voteRes
      };

      // 3. Aggregate into Master Consensus if valid prediction exists
      if (voteRes.validCount > 0) {
        totalActiveEngines += 1;
        if (voteRes.predSize === 'BIG') masterBigEngines++; else masterSmallEngines++;
        if (voteRes.predColor === 'GREEN') masterGreenEngines++; else masterRedEngines++;
        if (voteRes.predParity === 'EVEN') masterEvenEngines++; else masterOddEngines++;

        sumBigVotes += voteRes.bigVotes;
        sumSmallVotes += voteRes.smallVotes;
        sumGreenVotes += voteRes.greenVotes;
        sumRedVotes += voteRes.redVotes;
        sumEvenVotes += voteRes.evenVotes;
        sumOddVotes += voteRes.oddVotes;

        engineBreakdown.push({
          group: groupKey,
          step: stepKey,
          validCount: voteRes.validCount,
          predSize: voteRes.predSize,
          predColor: voteRes.predColor,
          predParity: voteRes.predParity,
          predNum: voteRes.predNum
        });

        // 4. Record prediction in history
        const existing = modeObj.history.find(h => h.period === nextPeriodStr);
        if (!existing) {
          modeObj.history.unshift({
            period: nextPeriodStr,
            predSize: voteRes.predSize,
            predColor: voteRes.predColor,
            predParity: voteRes.predParity,
            predNum: voteRes.predNum,
            validVotes: voteRes.validCount,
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

          // Strictly keep ONLY last 100 entries; older ones are automatically deleted
          if (modeObj.history.length > 100) {
            modeObj.history = modeObj.history.slice(0, 100);
          }
        } else if (existing.status === 'PENDING') {
          existing.predSize = voteRes.predSize;
          existing.predColor = voteRes.predColor;
          existing.predParity = voteRes.predParity;
          existing.predNum = voteRes.predNum;
          existing.validVotes = voteRes.validCount;
        }
      }
    });
  });

  appState.masterConsensus = {
    nextPeriod: nextPeriodStr,
    totalActiveEngines,
    finalSize: totalActiveEngines > 0 ? (masterBigEngines >= masterSmallEngines ? 'BIG' : 'SMALL') : null,
    finalColor: totalActiveEngines > 0 ? (masterGreenEngines >= masterRedEngines ? 'GREEN' : 'RED') : null,
    finalParity: totalActiveEngines > 0 ? (masterEvenEngines >= masterOddEngines ? 'EVEN' : 'ODD') : null,
    bigEngines: masterBigEngines,
    smallEngines: masterSmallEngines,
    greenEngines: masterGreenEngines,
    redEngines: masterRedEngines,
    evenEngines: masterEvenEngines,
    oddEngines: masterOddEngines,
    sumBigVotes,
    sumSmallVotes,
    sumGreenVotes,
    sumRedVotes,
    sumEvenVotes,
    sumOddVotes,
    engineBreakdown
  };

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
    if (appState.liveWindow.length >= 3) {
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

// Reset history & streaks for a specific group + step, or all
app.post('/api/reset', (req, res) => {
  const { group, step } = req.body || {};
  if (group && FILTER_GROUPS.includes(group) && step && STEP_MODES.includes(String(step))) {
    appState.groups[group][String(step)] = createEmptyModeState();
  } else if (group && FILTER_GROUPS.includes(group)) {
    appState.groups[group] = createInitialModeGroup();
  } else {
    appState.groups = {
      color: createInitialModeGroup(),
      both: createInitialModeGroup(),
      all3: createInitialModeGroup()
    };
  }
  saveState();
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`WinGo 30S 24-Engine (Color + B/S + Even/Odd + Master Consensus) Predictor running on port ${PORT}`);
});
