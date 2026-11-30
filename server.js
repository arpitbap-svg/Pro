const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

const APIS = {
    '30s': 'https://draw.ar-lottery01.com/WinGo/WinGo_30S/GetHistoryIssuePage.json',
    '1m': 'https://draw.ar-lottery01.com/WinGo/WinGo_1M/GetHistoryIssuePage.json'
};

function createEmptyModeState() {
    return {
        lastIssueId: null,
        upcomingPeriod: null,
        currentPrediction: null,
        stats: {
            totalWin: 0,
            totalLoss: 0,
            currentWinStreak: 0,
            currentLossStreak: 0,
            maxWinStreak: 0,
            maxLossStreak: 0
        },
        history: [] // Unlimited history
    };
}

function getFilePath(mode) {
    return path.join(DATA_DIR, `state_${mode}.json`);
}

function loadState(mode) {
    const filePath = getFilePath(mode);
    try {
        if (fs.existsSync(filePath)) {
            const raw = fs.readFileSync(filePath, 'utf-8');
            const parsed = JSON.parse(raw);
            if (parsed && parsed.stats && Array.isArray(parsed.history)) {
                return parsed;
            }
        }
    } catch (err) {
        console.error(`[${mode}] Error loading saved state:`, err.message);
    }
    return createEmptyModeState();
}

function saveState(mode) {
    const filePath = getFilePath(mode);
    try {
        fs.writeFileSync(filePath, JSON.stringify(state[mode]), 'utf-8');
    } catch (err) {
        console.error(`[${mode}] Error saving state:`, err.message);
    }
}

const state = {
    '30s': loadState('30s'),
    '1m': loadState('1m')
};

const fetching = {
    '30s': false,
    '1m': false
};

async function pollMode(mode) {
    if (fetching[mode]) return;
    fetching[mode] = true;

    try {
        const res = await fetch(`${APIS[mode]}?ts=${Date.now()}`, {
            headers: {
                'User-Agent': 'Mozilla/5.0'
            }
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const json = await res.json();
        const list = json?.data?.list;
        if (!Array.isArray(list) || list.length < 5) return;

        const latest = list[0];
        const m = state[mode];

        if (m.lastIssueId !== latest.issueNumber) {
            // Sirf BIG/SMALL match par WIN/LOSS check hoga
            if (m.upcomingPeriod && m.currentPrediction) {
                const matchedResult = list.find(item => item.issueNumber === m.upcomingPeriod);
                if (matchedResult) {
                    const actualNum = parseInt(matchedResult.number, 10);
                    const actualSize = actualNum >= 5 ? 'BIG' : 'SMALL';
                    const isWin = (m.currentPrediction === actualSize);

                    if (isWin) {
                        m.stats.totalWin += 1;
                        m.stats.currentWinStreak += 1;
                        m.stats.currentLossStreak = 0;
                        if (m.stats.currentWinStreak > m.stats.maxWinStreak) {
                            m.stats.maxWinStreak = m.stats.currentWinStreak;
                        }
                    } else {
                        m.stats.totalLoss += 1;
                        m.stats.currentLossStreak += 1;
                        m.stats.currentWinStreak = 0;
                        if (m.stats.currentLossStreak > m.stats.maxLossStreak) {
                            m.stats.maxLossStreak = m.stats.currentLossStreak;
                        }
                    }

                    m.history.unshift({
                        period: matchedResult.issueNumber,
                        prediction: m.currentPrediction,
                        actualNum,
                        actualSize,
                        status: isWin ? 'WIN' : 'LOSS',
                        time: new Date().toLocaleTimeString('en-IN', {
                            timeZone: 'Asia/Kolkata',
                            hour12: true
                        })
                    });
                }
            }

            // Next BIG/SMALL prediction (last 5 majority rule)
            const last5 = list.slice(0, 5).map(x => parseInt(x.number, 10) >= 5 ? 'BIG' : 'SMALL');
            const bigCount = last5.filter(x => x === 'BIG').length;
            const nextPred = bigCount > 2 ? 'BIG' : 'SMALL';

            m.lastIssueId = latest.issueNumber;
            m.upcomingPeriod = (BigInt(latest.issueNumber) + 1n).toString();
            m.currentPrediction = nextPred;

            saveState(mode);
        }
    } catch (err) {
        console.error(`[${mode}] Poll error:`, err.message);
    } finally {
        fetching[mode] = false;
    }
}

// 24/7 background loops
pollMode('30s');
pollMode('1m');
setInterval(() => pollMode('30s'), 2000);
setInterval(() => pollMode('1m'), 3000);

app.get('/api/state', (req, res) => {
    res.json({
        serverTime: new Date().toLocaleTimeString('en-IN', {
            timeZone: 'Asia/Kolkata',
            hour12: true
        }),
        uptimeSeconds: Math.floor(process.uptime()),
        modes: state
    });
});

app.get('/api/ping', (req, res) => {
    res.json({
        status: 'alive',
        uptimeSeconds: Math.floor(process.uptime()),
        total30sHistory: state['30s'].history.length,
        total1mHistory: state['1m'].history.length
    });
});

app.post('/api/reset/:mode', (req, res) => {
    const mode = req.params.mode;
    if (mode !== '30s' && mode !== '1m') {
        return res.status(400).json({ error: 'Invalid mode' });
    }
    state[mode] = createEmptyModeState();
    saveState(mode);
    pollMode(mode);
    res.json({ ok: true });
});

app.listen(PORT, () => {
    console.log(`FAB VIP 24/7 Server running on port ${PORT}`);
});
