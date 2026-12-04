<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <title>WinGo 30s 24/7 Instant Predictor</title>
  <link href="https://fonts.googleapis.com/css2?family=Orbitron:wght@700;900&family=Poppins:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <style>
    :root {
      --primary: #DC2626;
      --dark: #991B1B;
      --faint: #FEE2E2;
      --bg: #F8FAFC;
      --card: #FFFFFF;
      --text: #0F172A;
      --muted: #64748B;
      --green: #10B981;
      --red: #EF4444;
      --amber: #F59E0B;
      --blue: #3B82F6;
    }

    * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Poppins', sans-serif; }
    body { background: #E2E8F0; display: flex; justify-content: center; min-height: 100vh; color: var(--text); }

    .app {
      width: 100%;
      max-width: 480px;
      background: var(--bg);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      box-shadow: 0 0 25px rgba(0, 0, 0, 0.12);
    }

    .header {
      background: linear-gradient(135deg, var(--primary), var(--dark));
      color: #fff;
      padding: 14px 18px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      position: sticky;
      top: 0;
      z-index: 20;
    }

    .header h1 { font-family: 'Orbitron', sans-serif; font-size: 15px; font-weight: 900; letter-spacing: 0.6px; }
    .header span { font-size: 10px; opacity: 0.9; display: block; }

    .live-pill {
      background: rgba(255, 255, 255, 0.2);
      border: 1px solid rgba(255, 255, 255, 0.35);
      padding: 4px 10px;
      border-radius: 20px;
      font-size: 10.5px;
      font-weight: 700;
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .dot {
      width: 8px; height: 8px; border-radius: 50%; background: #4ADE80;
      animation: pulse 1s infinite;
    }

    @keyframes pulse {
      0%, 100% { transform: scale(1); opacity: 1; }
      50% { transform: scale(1.4); opacity: 0.5; }
    }

    .content { padding: 14px; display: flex; flex-direction: column; gap: 14px; padding-bottom: 28px; }

    .card {
      background: var(--card);
      border-radius: 16px;
      padding: 14px;
      box-shadow: 0 4px 14px rgba(15, 23, 42, 0.04);
      border: 1px solid rgba(0, 0, 0, 0.04);
    }

    .section-label {
      font-size: 11px; font-weight: 700; color: var(--muted);
      text-transform: uppercase; letter-spacing: 0.5px;
      margin-bottom: 8px; display: flex; justify-content: space-between; align-items: center;
    }

    .logic-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; }
    .logic-btn {
      border: 1.5px solid #E2E8F0; background: #F8FAFC; color: var(--text);
      border-radius: 10px; padding: 8px 4px; font-size: 11px; font-weight: 800;
      cursor: pointer; transition: all 0.15s; text-align: center;
    }
    .logic-btn.active {
      background: var(--primary); color: #fff; border-color: var(--primary);
      box-shadow: 0 4px 10px rgba(220, 38, 38, 0.25);
    }

    .logic-desc {
      margin-top: 8px; font-size: 11px; color: var(--muted);
      background: var(--faint); padding: 6px 10px; border-radius: 8px; font-weight: 500;
    }

    .status-row {
      display: flex; justify-content: space-between; align-items: center;
      background: #F1F5F9; padding: 10px 14px; border-radius: 12px; margin-bottom: 12px;
    }
    .period-box small { display: block; font-size: 10px; color: var(--muted); font-weight: 600; }
    .period-box strong { font-family: 'Orbitron', sans-serif; font-size: 14px; color: var(--text); }

    .timer-box {
      font-family: 'Orbitron', sans-serif; font-size: 20px; font-weight: 900;
      color: var(--primary); background: #fff; padding: 4px 12px;
      border-radius: 10px; border: 1.5px solid var(--faint);
    }

    .pred-cards { display: grid; grid-template-columns: 1.2fr 0.8fr 1fr; gap: 8px; }
    .pred-tile {
      border-radius: 14px; padding: 12px 8px; text-align: center;
      background: #F8FAFC; border: 1.5px solid #E2E8F0;
      transition: transform 0.15s ease;
    }
    .pred-tile.flash { transform: scale(1.04); border-color: var(--primary); }
    .pred-tile small {
      display: block; font-size: 10px; font-weight: 700; color: var(--muted);
      margin-bottom: 4px; text-transform: uppercase;
    }
    .pred-tile .val { font-family: 'Orbitron', sans-serif; font-size: 18px; font-weight: 900; }
    .val-big { color: var(--amber); }
    .val-small { color: var(--blue); }
    .val-green { color: var(--green); }
    .val-red { color: var(--red); }

    .consensus-strip { margin-top: 10px; display: grid; grid-template-columns: repeat(5, 1fr); gap: 5px; }
    .mini-logic {
      background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 8px;
      padding: 5px 2px; text-align: center; font-size: 10px;
    }
    .mini-logic span { display: block; color: var(--muted); font-weight: 700; font-size: 9px; }
    .mini-logic strong { font-weight: 800; font-size: 11px; }

    .stats-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
    .stat-box {
      border-radius: 12px; padding: 10px 8px; text-align: center;
      border: 1.5px dashed #CBD5E1; background: #F8FAFC;
    }
    .stat-box span { display: block; font-size: 10px; font-weight: 700; color: var(--muted); text-transform: uppercase; }
    .stat-box strong { font-size: 18px; font-weight: 800; display: block; margin-top: 2px; }
    .stat-win { border-color: #6EE7B7; background: #ECFDF5; color: #059669; }
    .stat-loss { border-color: #FCA5A5; background: #FEF2F2; color: #DC2626; }
    .stat-acc { border-color: #93C5FD; background: #EFF6FF; color: #2563EB; }
    .stat-maxw { border-color: #34D399; background: #F0FDF4; color: #047857; }
    .stat-maxl { border-color: #F87171; background: #FFF1F2; color: #B91C1C; }
    .stat-streak { border-color: #FCD34D; background: #FFFBEB; color: #B45309; }

    .history-wrap { max-height: 290px; overflow-y: auto; border-radius: 10px; border: 1px solid #E2E8F0; }
    table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
    thead th {
      position: sticky; top: 0; background: #F1F5F9; color: var(--muted);
      font-weight: 700; text-align: center; padding: 8px 4px; font-size: 10px;
      text-transform: uppercase; border-bottom: 1px solid #E2E8F0;
    }
    tbody td { padding: 8px 4px; text-align: center; border-bottom: 1px solid #F1F5F9; font-weight: 600; }

    .badge { padding: 2px 7px; border-radius: 6px; font-size: 10px; font-weight: 800; display: inline-block; }
    .b-big { background: #FEF3C7; color: #D97706; }
    .b-small { background: #DBEAFE; color: #2563EB; }
    .b-win { background: #D1FAE5; color: #059669; }
    .b-loss { background: #FEE2E2; color: #DC2626; }
    .b-pend { background: #E2E8F0; color: #475569; }

    .num-ball {
      width: 22px; height: 22px; border-radius: 50%; display: inline-flex;
      align-items: center; justify-content: center; color: #fff; font-size: 11px; font-weight: 800;
    }
    .ball-green { background: var(--green); }
    .ball-red { background: var(--red); }
    .ball-violet-red { background: linear-gradient(135deg, var(--red) 50%, #8B5CF6 50%); }
    .ball-violet-green { background: linear-gradient(135deg, var(--green) 50%, #8B5CF6 50%); }

    .reset-btn {
      background: var(--faint); color: var(--primary); border: none;
      padding: 4px 10px; border-radius: 6px; font-size: 10px; font-weight: 800; cursor: pointer;
    }

    .bg-note {
      font-size: 10.5px; color: var(--muted); text-align: center;
      background: #F1F5F9; padding: 8px 10px; border-radius: 10px;
    }

    .footer-credit { text-align: center; font-size: 11px; color: var(--muted); font-weight: 600; margin-top: 4px; }
  </style>
</head>
<body>

<div class="app">
  <div class="header">
    <div>
      <h1>WINGO 30S 24/7</h1>
      <span>Zero-Delay Stream • Render Background Engine</span>
    </div>
    <div class="live-pill">
      <div class="dot"></div>
      <span id="api-status">INSTANT LIVE</span>
    </div>
  </div>

  <div class="content">
    <div class="card">
      <div class="section-label">
        <span>Select Prediction Logic</span>
        <span id="active-logic-tag" style="color:var(--primary);">PRO REX</span>
      </div>
      <div class="logic-grid" id="logic-buttons">
        <button class="logic-btn" data-logic="S1">S1</button>
        <button class="logic-btn" data-logic="S2">S2</button>
        <button class="logic-btn" data-logic="S3">S3</button>
        <button class="logic-btn active" data-logic="PRO">PRO</button>
        <button class="logic-btn" data-logic="AI">AI</button>
      </div>
      <div class="logic-desc" id="logic-desc">
        <strong>PRO REX Weighted:</strong> ((n1×4) + (n2×2) + n3 + (period×3)) % 2 !== 0
      </div>
    </div>

    <div class="card">
      <div class="status-row">
        <div class="period-box">
          <small>WIN GO 30S PERIOD</small>
          <strong id="period-display">Syncing...</strong>
        </div>
        <div class="timer-box" id="timer-display">00:30</div>
      </div>

      <div class="pred-cards" id="pred-cards-row">
        <div class="pred-tile">
          <small>Big / Small</small>
          <div class="val" id="pred-bs">--</div>
        </div>
        <div class="pred-tile">
          <small>Number</small>
          <div class="val" id="pred-num" style="color:var(--primary);">--</div>
        </div>
        <div class="pred-tile">
          <small>Color</small>
          <div class="val" id="pred-col" style="font-size:14px; line-height:24px;">--</div>
        </div>
      </div>

      <div class="section-label" style="margin-top:12px; margin-bottom:5px;">
        <span>All 5 Logics Live Output</span>
        <span>Zero-Delay Push</span>
      </div>
      <div class="consensus-strip" id="all-logics-strip">
        <div class="mini-logic"><span>S1</span><strong>-</strong></div>
        <div class="mini-logic"><span>S2</span><strong>-</strong></div>
        <div class="mini-logic"><span>S3</span><strong>-</strong></div>
        <div class="mini-logic"><span>PRO</span><strong>-</strong></div>
        <div class="mini-logic"><span>AI</span><strong>-</strong></div>
      </div>
    </div>

    <div class="card">
      <div class="section-label">
        <span>Performance & Streak Stats</span>
        <button class="reset-btn" id="reset-stats-btn">Reset Stats</button>
      </div>
      <div class="stats-grid">
        <div class="stat-box stat-win"><span>Total Win</span><strong id="stat-win">0</strong></div>
        <div class="stat-box stat-loss"><span>Total Loss</span><strong id="stat-loss">0</strong></div>
        <div class="stat-box stat-acc"><span>Accuracy</span><strong id="stat-acc">0%</strong></div>
        <div class="stat-box stat-maxw"><span>Max Win</span><strong id="stat-max-win">0</strong></div>
        <div class="stat-box stat-maxl"><span>Max Loss</span><strong id="stat-max-loss">0</strong></div>
        <div class="stat-box stat-streak"><span>Current Streak</span><strong id="stat-cur-streak">0</strong></div>
      </div>
    </div>

    <div class="card">
      <div class="section-label">
        <span>24/7 Prediction & 30s History</span>
        <span id="history-count">0 Records</span>
      </div>
      <div class="history-wrap">
        <table>
          <thead>
            <tr>
              <th>Period</th>
              <th>Logic</th>
              <th>Pred</th>
              <th>Actual</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody id="history-tbody">
            <tr><td colspan="5" style="color:var(--muted); padding:16px;">Syncing server history...</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="bg-note" id="bg-sync-info">
      Predictions push instantly via real-time stream and run 24/7 on Render even when browser is closed.
    </div>

    <div class="footer-credit">this web is made by arpit</div>
  </div>
</div>

<script>
  const LOGIC_INFO = {
    S1: '<strong>S1 (Pattern + Momentum):</strong> (n1 + n2 + n3 + periodLast4) % 2 === 0',
    S2: '<strong>S2 (Reversal Logic):</strong> ((periodLast4 × 2) + n1 - n2) % 2 !== 0',
    S3: '<strong>S3 (Digit Sum Matrix):</strong> (sumDigits(periodLast4) + sumDigits(n1 + n2)) % 2 === 0',
    PRO: '<strong>PRO REX (Weighted Formula):</strong> ((n1 × 4) + (n2 × 2) + n3 + (periodLast4 × 3)) % 2 !== 0',
    AI: '<strong>AI Hash Engine:</strong> ((periodLast4 × 13 + serverFactor × 7) % 100) > 49'
  };

  let lastRenderedPeriod = '';
  let serverClockOffsetMs = 0;

  function getBallClass(num) {
    if (num === 0) return 'ball-violet-red';
    if (num === 5) return 'ball-violet-green';
    return num % 2 === 0 ? 'ball-red' : 'ball-green';
  }

  function updateSyncedClock() {
    const syncedNow = Date.now() + serverClockOffsetMs;
    const d = new Date(syncedNow);
    const totalMsToday = (d.getUTCHours() * 3600000) + (d.getUTCMinutes() * 60000) + (d.getUTCSeconds() * 1000) + d.getUTCMilliseconds();
    const remainingMs = 30000 - (totalMsToday % 30000);
    const sec = Math.max(1, Math.ceil(remainingMs / 1000));
    document.getElementById('timer-display').innerText = `00:${sec < 10 ? '0' + sec : sec}`;
  }

  function renderUI(data) {
    if (!data || !data.ok) return;

    if (data.serverNowMs) {
      serverClockOffsetMs = data.serverNowMs - Date.now();
    }
    updateSyncedClock();

    const logic = data.selectedLogic || 'PRO';
    document.querySelectorAll('.logic-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.logic === logic);
    });
    document.getElementById('active-logic-tag').innerText = logic === 'PRO' ? 'PRO REX' : logic;
    document.getElementById('logic-desc').innerHTML = LOGIC_INFO[logic] || '';

    const isPeriodSwitch = lastRenderedPeriod && lastRenderedPeriod !== data.currentPeriod;
    lastRenderedPeriod = data.currentPeriod || '';
    document.getElementById('period-display').innerText = data.currentPeriod || '--';

    const pred = data.prediction || {};
    const predBsEl = document.getElementById('pred-bs');
    const predNumEl = document.getElementById('pred-num');
    const predColEl = document.getElementById('pred-col');

    predBsEl.innerText = pred.predBS || '--';
    predBsEl.className = 'val ' + (pred.predBS === 'BIG' ? 'val-big' : 'val-small');
    predNumEl.innerText = pred.predNum !== undefined ? pred.predNum : '--';
    predColEl.innerText = pred.predCol || '--';
    predColEl.className = 'val ' + ((pred.predCol || '').includes('GREEN') ? 'val-green' : 'val-red');

    if (isPeriodSwitch) {
      document.querySelectorAll('#pred-cards-row .pred-tile').forEach(tile => {
        tile.classList.add('flash');
        setTimeout(() => tile.classList.remove('flash'), 250);
      });
    }

    const allLogics = data.allLogics || {};
    document.getElementById('all-logics-strip').innerHTML = ['S1', 'S2', 'S3', 'PRO', 'AI'].map(key => {
      const item = allLogics[key] || { bs: '-', num: '-' };
      const col = item.bs === 'BIG' ? 'color:var(--amber)' : 'color:var(--blue)';
      return `
        <div class="mini-logic" style="${key === logic ? 'border-color:var(--primary); background:var(--faint);' : ''}">
          <span>${key}</span>
          <strong style="${col}">${item.bs[0]} (${item.num})</strong>
        </div>
      `;
    }).join('');

    const st = data.stats || {};
    document.getElementById('stat-win').innerText = st.win ?? 0;
    document.getElementById('stat-loss').innerText = st.loss ?? 0;
    document.getElementById('stat-acc').innerText = `${st.accuracy ?? 0}%`;
    document.getElementById('stat-max-win').innerText = st.maxWin ?? 0;
    document.getElementById('stat-max-loss').innerText = st.maxLoss ?? 0;

    const streakEl = document.getElementById('stat-cur-streak');
    if ((st.curWinStreak ?? 0) > 0) {
      streakEl.innerText = `${st.curWinStreak}W`;
      streakEl.style.color = '#059669';
    } else if ((st.curLossStreak ?? 0) > 0) {
      streakEl.innerText = `${st.curLossStreak}L`;
      streakEl.style.color = '#DC2626';
    } else {
      streakEl.innerText = '0';
      streakEl.style.color = '#B45309';
    }

    const activePeriod = String(data.currentPeriod || '');
    let pendingShown = false;
    const hist = (data.history || []).filter(r => {
      if (r.status === 'PENDING') {
        if (String(r.period) !== activePeriod || pendingShown) return false;
        pendingShown = true;
      }
      return true;
    });

    document.getElementById('history-count').innerText = `${hist.length} Records`;
    const tbody = document.getElementById('history-tbody');

    if (hist.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="color:var(--muted); padding:16px;">No records yet.</td></tr>';
    } else {
      tbody.innerHTML = hist.map(r => {
        const shortPeriod = r.period.length > 6 ? '••' + r.period.slice(-6) : r.period;
        const predHtml = r.predBS === '-'
          ? '<span style="color:var(--muted)">—</span>'
          : `<span class="badge ${r.predBS === 'BIG' ? 'b-big' : 'b-small'}">${r.predBS} (${r.predNum})</span>`;

        const actualHtml = r.actualNum === null || r.actualNum === undefined
          ? '<span style="color:var(--muted)">Waiting...</span>'
          : `<span class="num-ball ${getBallClass(r.actualNum)}">${r.actualNum}</span> <span style="font-size:10px; color:var(--muted);">${r.actualBS}</span>`;

        let statusHtml = '';
        if (r.status === 'WIN') statusHtml = '<span class="badge b-win">WIN</span>';
        else if (r.status === 'LOSS') statusHtml = '<span class="badge b-loss">LOSS</span>';
        else if (r.status === 'PENDING') statusHtml = '<span class="badge b-pend">PENDING</span>';
        else statusHtml = '<span style="font-size:10px; color:var(--muted);">HISTORY</span>';

        return `
          <tr>
            <td>${shortPeriod}</td>
            <td style="font-size:10px; color:var(--primary); font-weight:800;">${r.logic}</td>
            <td>${predHtml}</td>
            <td>${actualHtml}</td>
            <td>${statusHtml}</td>
          </tr>
        `;
      }).join('');
    }

    if (data.lastApiSyncAt) {
      const t = new Date(data.lastApiSyncAt).toLocaleTimeString();
      document.getElementById('bg-sync-info').innerText =
        `Zero-Delay Stream Active • Last 30s API Sync: ${t} • Runs 24/7 in background.`;
    }
  }

  async function fetchStateFallback() {
    try {
      const res = await fetch(`/api/state?ts=${Date.now()}`);
      if (!res.ok) throw new Error('Failed');
      const data = await res.json();
      renderUI(data);
    } catch (e) {}
  }

  function connectSSE() {
    const evtSource = new EventSource('/api/stream');

    evtSource.onopen = () => {
      document.getElementById('api-status').innerText = 'INSTANT LIVE';
    };

    evtSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        renderUI(data);
      } catch (e) {}
    };

    evtSource.onerror = () => {
      document.getElementById('api-status').innerText = 'SYNCING';
      evtSource.close();
      fetchStateFallback();
      setTimeout(connectSSE, 1500);
    };
  }

  document.querySelectorAll('.logic-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const res = await fetch('/api/logic', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logic: btn.dataset.logic })
      });
      if (res.ok) {
        renderUI(await res.json());
      }
    });
  });

  document.getElementById('reset-stats-btn').addEventListener('click', async () => {
    const res = await fetch('/api/reset', { method: 'POST' });
    if (res.ok) {
      renderUI(await res.json());
    }
  });

  setInterval(updateSyncedClock, 250);

  fetchStateFallback();
  connectSSE();
</script>
</body>
</html>
