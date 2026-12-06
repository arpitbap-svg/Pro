// ============================================================================
// MASTER WINGO LOGIC ENGINE
// Includes:
// 1. Previous Core Logics: RSA 5 (S1, S2, S3, PRO, AI), 2D Pair CSV (PAIR),
//    3D Pattern CSV (PAT3D), 4D Pattern CSV (PAT4D), Dual Consensus (DUAL)
// 2. 10 New Pure Arithmetic Logics (AR_01 .. AR_10) + Top-7 Combo (COMBO7)
// 3. Final MASTER Voting Prediction combining all active voting logics
// ============================================================================

const ALL_TRACKED_KEYS = [
  'MASTER',
  'COMBO7',
  'PAIR',
  'PAT3D',
  'PAT4D',
  'DUAL',
  'PRO',
  'S1',
  'S2',
  'S3',
  'AI',
  'AR_01',
  'AR_02',
  'AR_03',
  'AR_04',
  'AR_05',
  'AR_06',
  'AR_07',
  'AR_08',
  'AR_09',
  'AR_10'
];

// Independent logics that cast votes into the Final MASTER Voting Engine
// (COMBO7 and DUAL are combo summaries of AR_01..AR_07 and PAT3D+PAT4D, so we vote the underlying logics directly without double-counting)
const MASTER_VOTING_KEYS = [
  'S1', 'S2', 'S3', 'PRO', 'AI',
  'PAIR', 'PAT3D', 'PAT4D',
  'AR_01', 'AR_02', 'AR_03', 'AR_04', 'AR_05',
  'AR_06', 'AR_07', 'AR_08', 'AR_09', 'AR_10'
];

function getColorForNumber(num) {
  if (num === 0) return 'RED-VIOLET';
  if (num === 5) return 'GREEN-VIOLET';
  if (num % 2 === 0) return 'RED';
  return 'GREEN';
}

function digitalRoot(n) {
  let x = Math.abs(Math.floor(n));
  if (x === 0) return 0;
  return 1 + ((x - 1) % 9);
}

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

function evaluateAllLogics(mState, targetPeriod) {
  const list = mState.latestApiList || [];
  const pStr = String(targetPeriod || '0').trim();
  const periodNum = parseInt(pStr.slice(-4), 10) || 0;

  // Period Variables for New 10 Arithmetic Logics
  const P1 = parseInt(pStr.slice(-1), 10) || 0;
  const P2 = pStr.length >= 2 ? (parseInt(pStr.slice(-2, -1), 10) || 0) : 0;
  const P_last2 = parseInt(pStr.slice(-2), 10) || 0;
  const P_sum = pStr.split('').reduce((acc, ch) => {
    const d = parseInt(ch, 10);
    return acc + (Number.isNaN(d) ? 0 : d);
  }, 0);
  const P_root = digitalRoot(P_sum);

  // Latest Result Digits (index 0 = most recent)
  const N1 = list[0] ? (parseInt(list[0].number, 10) || 0) : 0;
  const N2 = list[1] ? (parseInt(list[1].number, 10) || 0) : 0;
  const N3 = list[2] ? (parseInt(list[2].number, 10) || 0) : 0;
  const N4 = list[3] ? (parseInt(list[3].number, 10) || 0) : 0;

  const byId = {};

  function register(id, name, group, predBS, confidence, detail, topNumbers = [], baseWeight = 1.0, extra = {}) {
    const isValid = predBS === 'BIG' || predBS === 'SMALL';
    let predNum = null;
    if (Array.isArray(topNumbers) && topNumbers.length > 0) {
      predNum = topNumbers[0];
    } else if (isValid) {
      const idx = (((periodNum * 3) + (N1 * 5) + N2 + id.length) % 5 + 5) % 5;
      predNum = predBS === 'BIG' ? [5, 6, 7, 8, 9][idx] : [0, 1, 2, 3, 4][idx];
    }
    const obj = {
      id,
      name,
      group,
      predBS,
      predNum,
      topNumbers: Array.isArray(topNumbers) && topNumbers.length > 0 ? topNumbers : (predNum !== null ? [predNum] : []),
      predCol: predNum !== null ? getColorForNumber(predNum) : '--',
      confidence: Math.round(confidence || 0),
      detail,
      baseWeight,
      ...extra
    };
    byId[id] = obj;
    return obj;
  }

  // ==========================================================================
  // A. PREVIOUS CORE 5 RSA LOGICS (S1, S2, S3, PRO, AI)
  // ==========================================================================
  const s1Big = ((N1 + N2 + N3) + periodNum) % 2 === 0;
  const s2Big = (((periodNum * 2) + N1 - N2) % 2 !== 0);
  const sumP4 = String(periodNum).split('').reduce((a, b) => a + parseInt(b, 10), 0);
  const sumN12 = String(N1 + N2).split('').reduce((a, b) => a + parseInt(b, 10), 0);
  const s3Big = ((sumP4 + sumN12) % 2 === 0);
  const proBig = (((N1 * 4) + (N2 * 2) + N3 + (periodNum * 3)) % 2 !== 0);
  const aiHash = (periodNum * 13 + 4 * 7) % 100;
  const aiBig = aiHash > 49;

  const rsaIdx = (((periodNum * 3) + (N1 * 5) + N2) % 5 + 5) % 5;
  register('S1', 'S1 Pattern + Momentum', 'RSA', s1Big ? 'BIG' : 'SMALL', 52, 'RSA S1 Formula', [s1Big ? [5,6,7,8,9][rsaIdx] : [0,1,2,3,4][rsaIdx]], 1.0);
  register('S2', 'S2 Reversal Logic', 'RSA', s2Big ? 'BIG' : 'SMALL', 52, 'RSA S2 Reversal', [s2Big ? [5,6,7,8,9][rsaIdx] : [0,1,2,3,4][rsaIdx]], 1.0);
  register('S3', 'S3 Digit Sum Matrix', 'RSA', s3Big ? 'BIG' : 'SMALL', 52, 'RSA S3 Matrix', [s3Big ? [5,6,7,8,9][rsaIdx] : [0,1,2,3,4][rsaIdx]], 1.0);
  register('PRO', 'PRO REX Weighted', 'RSA', proBig ? 'BIG' : 'SMALL', 55, 'RSA PRO Weighted', [proBig ? [5,6,7,8,9][rsaIdx] : [0,1,2,3,4][rsaIdx]], 1.15);
  register('AI', 'AI Hash Engine', 'RSA', aiBig ? 'BIG' : 'SMALL', 53, `Hash ${aiHash}`, [aiBig ? [5,6,7,8,9][aiHash % 5] : [0,1,2,3,4][aiHash % 5]], 1.0);

  // ==========================================================================
  // B. PREVIOUS 2-DIGIT CSV PAIR VOTING (PAIR)
  // ==========================================================================
  const pairKey = `${N2}-${N1}`;
  const liveDigits = (mState.liveChronoDigits || []).map(x => x.number);
  if (!mState.csvMeta.loaded) {
    register('PAIR', '2-Digit Pair CSV', 'CSV', 'UPLOAD CSV', 0, `Pair ${pairKey} (Upload CSV)`, [], 1.6, { pairKey, bigVotes: 0, smallVotes: 0, totalMatches: 0 });
  } else {
    const csvC = mState.pairMatrix[pairKey] || { big: 0, small: 0 };
    let bV = csvC.big;
    let sV = csvC.small;
    if (mState.pairUseLiveHistory && liveDigits.length >= 3) {
      for (let i = 0; i <= liveDigits.length - 3; i++) {
        if (liveDigits[i] === N2 && liveDigits[i + 1] === N1) {
          if (liveDigits[i + 2] >= 5) bV++;
          else sV++;
        }
      }
    }
    const tot = bV + sV;
    if (tot === 0) {
      register('PAIR', '2-Digit Pair CSV', 'CSV', 'NO MATCH', 0, `Pair ${pairKey}: 0 matches`, [], 1.6, { pairKey, bigVotes: 0, smallVotes: 0, totalMatches: 0 });
    } else {
      const pBS = bV >= sV ? 'BIG' : 'SMALL';
      const conf = Math.round((Math.max(bV, sV) / tot) * 100);
      register('PAIR', '2-Digit Pair CSV', 'CSV', pBS, conf, `Pair ${pairKey} (${bV}B / ${sV}S)`, [], 1.6, { pairKey, bigVotes: bV, smallVotes: sV, totalMatches: tot });
    }
  }

  // ==========================================================================
  // C. PREVIOUS DUAL PATTERN PREDICTOR (3-DIGIT + 4-DIGIT CSV)
  // ==========================================================================
  const pat3Key = mState.dualReverseOrder ? `${N3}${N2}${N1}` : `${N1}${N2}${N3}`;
  const pat4Key = mState.dualReverseOrder ? `${N4}${N3}${N2}${N1}` : `${N1}${N2}${N3}${N4}`;

  const eval3 = mState.csvMeta.loaded ? evaluateCountArray(mState.index3D[pat3Key]) : evaluateCountArray(null);
  const eval4 = mState.csvMeta.loaded ? evaluateCountArray(mState.index4D[pat4Key]) : evaluateCountArray(null);

  register(
    'PAT3D',
    '3-Digit Pattern CSV',
    'CSV',
    mState.csvMeta.loaded ? eval3.predBS : 'UPLOAD CSV',
    eval3.confidence,
    mState.csvMeta.loaded ? (eval3.total > 0 ? `${pat3Key} (${eval3.bigCount}B/${eval3.smallCount}S • ${eval3.confidence}%)` : `${pat3Key}: NO DATA`) : 'Upload CSV',
    eval3.topNumbers,
    1.8,
    { pattern: pat3Key, bigCount: eval3.bigCount, smallCount: eval3.smallCount, totalMatches: eval3.total }
  );

  register(
    'PAT4D',
    '4-Digit Pattern CSV',
    'CSV',
    mState.csvMeta.loaded ? eval4.predBS : 'UPLOAD CSV',
    eval4.confidence,
    mState.csvMeta.loaded ? (eval4.total > 0 ? `${pat4Key} (${eval4.bigCount}B/${eval4.smallCount}S • ${eval4.confidence}%)` : `${pat4Key}: NO DATA`) : 'Upload CSV',
    eval4.topNumbers,
    2.0,
    { pattern: pat4Key, bigCount: eval4.bigCount, smallCount: eval4.smallCount, totalMatches: eval4.total }
  );

  // Dual Consensus Signal
  const v3 = byId.PAT3D.predBS === 'BIG' || byId.PAT3D.predBS === 'SMALL';
  const v4 = byId.PAT4D.predBS === 'BIG' || byId.PAT4D.predBS === 'SMALL';
  let dualSignal = 'NO DATA';
  let dualBS = mState.csvMeta.loaded ? 'NO DATA' : 'UPLOAD CSV';
  let dualTopNums = [];
  let dualConf = 0;

  if (v3 && v4) {
    if (byId.PAT3D.predBS === byId.PAT4D.predBS) {
      dualSignal = 'STRONG CONSENSUS';
      dualBS = byId.PAT3D.predBS;
      dualTopNums = Array.from(new Set([...eval4.topNumbers, ...eval3.topNumbers]));
      dualConf = Math.round((eval3.confidence + eval4.confidence) / 2);
    } else {
      dualSignal = 'SPLIT SIGNAL';
      dualBS = 'SPLIT';
      dualTopNums = eval4.confidence >= eval3.confidence ? eval4.topNumbers : eval3.topNumbers;
      dualConf = Math.max(eval3.confidence, eval4.confidence);
    }
  } else if (v3) {
    dualSignal = '3D ONLY';
    dualBS = byId.PAT3D.predBS;
    dualTopNums = eval3.topNumbers;
    dualConf = eval3.confidence;
  } else if (v4) {
    dualSignal = '4D ONLY';
    dualBS = byId.PAT4D.predBS;
    dualTopNums = eval4.topNumbers;
    dualConf = eval4.confidence;
  }

  register('DUAL', '3D+4D Consensus', 'CSV', dualBS, dualConf, dualSignal, dualTopNums, 0, { signal: dualSignal });

  // ==========================================================================
  // D. 10 NEW PURE ARITHMETIC LOGICS (EXACT USER FORMULAS)
  // ==========================================================================
  const joinedN1N2 = (N1 * 10) + N2;

  // Logic 1: Plus-1 Multiply-Minus + Period Root Logic (50.93%)
  // Formula: |(N1 + 1) × (N2 + 1) - (N3 + 1) + P_root| -> Odd = BIG, Even = SMALL
  const ar1Val = Math.abs(((N1 + 1) * (N2 + 1)) - (N3 + 1) + P_root);
  const ar1BS = (ar1Val % 2 !== 0) ? 'BIG' : 'SMALL';
  register('AR_01', 'L1: Plus-1 Mult-Minus + Root', 'ARITH', ar1BS, 55, `Val=${ar1Val} (${ar1Val % 2 !== 0 ? 'Odd' : 'Even'})`, [], 1.35, { formulaVal: ar1Val });

  // Logic 2: 2-Digit Join & Divide + Period Last Logic (50.89%)
  // Formula: Math.floor((N1*10 + N2) / (N3 + 1)) + P1 -> last digit 0-4 = BIG, 5-9 = SMALL
  const ar2Val = Math.floor(joinedN1N2 / (N3 + 1)) + P1;
  const ar2Last = ar2Val % 10;
  const ar2BS = ar2Last <= 4 ? 'BIG' : 'SMALL';
  register('AR_02', 'L2: 2-Digit Join & Divide + P1', 'ARITH', ar2BS, 55, `Val=${ar2Val} (End ${ar2Last})`, [], 1.35, { formulaVal: ar2Val });

  // Logic 3: Double-Plus-Multiply-Divide 3 Logic (50.77%)
  // Formula: Math.floor((((N1 * 2) + N2) * P1) / 3) -> last digit 5-9 = BIG, 0-4 = SMALL
  const ar3Val = Math.floor((((N1 * 2) + N2) * P1) / 3);
  const ar3Last = ar3Val % 10;
  const ar3BS = ar3Last >= 5 ? 'BIG' : 'SMALL';
  register('AR_03', 'L3: Double+Mult÷3 Logic', 'ARITH', ar3BS, 54, `Val=${ar3Val} (End ${ar3Last})`, [], 1.3, { formulaVal: ar3Val });

  // Logic 4: Period-2 + Result-2 Tens Digit Logic (50.64%)
  // Formula: P_last2 + (N1*10 + N2) -> tens digit Even = BIG, Odd = SMALL
  const ar4Val = P_last2 + joinedN1N2;
  const ar4Tens = Math.floor(ar4Val / 10) % 10;
  const ar4BS = (ar4Tens % 2 === 0) ? 'BIG' : 'SMALL';
  register('AR_04', 'L4: Period-2 + Result-2 Tens', 'ARITH', ar4BS, 53, `Val=${ar4Val} (Tens ${ar4Tens})`, [], 1.25, { formulaVal: ar4Val });

  // Logic 5: Period Double Minus Last-3 Sum Logic (50.63%)
  // Formula: |(P_last2 * 2) - (N1 + N2 + N3)| -> last digit 0-4 = BIG, 5-9 = SMALL
  const ar5Val = Math.abs((P_last2 * 2) - (N1 + N2 + N3));
  const ar5Last = ar5Val % 10;
  const ar5BS = ar5Last <= 4 ? 'BIG' : 'SMALL';
  register('AR_05', 'L5: Period×2 − Last-3 Sum', 'ARITH', ar5BS, 53, `Val=${ar5Val} (End ${ar5Last})`, [], 1.25, { formulaVal: ar5Val });

  // Logic 6: Period-Result Pair Difference Logic (50.57%)
  // Formula: |(P1 + N1) - (P2 + N2)| -> Even = BIG, Odd = SMALL
  const ar6Val = Math.abs((P1 + N1) - (P2 + N2));
  const ar6BS = (ar6Val % 2 === 0) ? 'BIG' : 'SMALL';
  register('AR_06', 'L6: Period-Result Pair Diff', 'ARITH', ar6BS, 53, `Val=${ar6Val} (${ar6Val % 2 === 0 ? 'Even' : 'Odd'})`, [], 1.2, { formulaVal: ar6Val });

  // Logic 7: Cross-Multiply Difference Logic (50.41%)
  // Formula: |(P1 * N1) - (P2 * N2)| -> last digit 0-4 = BIG, 5-9 = SMALL
  const ar7Val = Math.abs((P1 * N1) - (P2 * N2));
  const ar7Last = ar7Val % 10;
  const ar7BS = ar7Last <= 4 ? 'BIG' : 'SMALL';
  register('AR_07', 'L7: Cross-Multiply Diff', 'ARITH', ar7BS, 52, `Val=${ar7Val} (End ${ar7Last})`, [], 1.15, { formulaVal: ar7Val });

  // Logic 8: Gap-Multiply + Period Last Logic (50.34%)
  // Formula: (|N1 - N2| * |N3 - N4|) + P1 -> last digit Odd = BIG, Even = SMALL
  const ar8Val = (Math.abs(N1 - N2) * Math.abs(N3 - N4)) + P1;
  const ar8BS = (ar8Val % 2 !== 0) ? 'BIG' : 'SMALL';
  register('AR_08', 'L8: Gap-Multiply + P1', 'ARITH', ar8BS, 52, `Val=${ar8Val} (${ar8Val % 2 !== 0 ? 'Odd' : 'Even'})`, [], 1.1, { formulaVal: ar8Val });

  // Logic 9: Period Sum + Last-2 Divide by 3 Logic (50.28%)
  // Formula: Math.floor((P_sum + N1 + N2) / 3) -> last digit 5-9 = BIG, 0-4 = SMALL
  const ar9Val = Math.floor((P_sum + N1 + N2) / 3);
  const ar9Last = ar9Val % 10;
  const ar9BS = ar9Last >= 5 ? 'BIG' : 'SMALL';
  register('AR_09', 'L9: Period Sum + Last-2 ÷ 3', 'ARITH', ar9BS, 51, `Val=${ar9Val} (End ${ar9Last})`, [], 1.05, { formulaVal: ar9Val });

  // Logic 10: Alternate Multiply Difference Logic (50.23%)
  // Formula: |(N1 * N3) - (N2 * N4)| -> last digit 5-9 = BIG, 0-4 = SMALL
  const ar10Val = Math.abs((N1 * N3) - (N2 * N4));
  const ar10Last = ar10Val % 10;
  const ar10BS = ar10Last >= 5 ? 'BIG' : 'SMALL';
  register('AR_10', 'L10: Alternate Mult Diff', 'ARITH', ar10BS, 51, `Val=${ar10Val} (End ${ar10Last})`, [], 1.05, { formulaVal: ar10Val });

  // ==========================================================================
  // E. MASTER COMBO LOGIC (TOP 7 VOTING SYSTEM: LOGIC 1 TO 7)
  // ==========================================================================
  const top7Ids = ['AR_01', 'AR_02', 'AR_03', 'AR_04', 'AR_05', 'AR_06', 'AR_07'];
  let top7Big = 0;
  let top7Small = 0;
  for (const tid of top7Ids) {
    if (byId[tid].predBS === 'BIG') top7Big++;
    else top7Small++;
  }
  const combo7BS = top7Big >= 4 ? 'BIG' : 'SMALL';
  const combo7Conf = Math.round((Math.max(top7Big, top7Small) / 7) * 100);
  register(
    'COMBO7',
    'Top-7 Arithmetic Combo',
    'COMBO',
    combo7BS,
    combo7Conf,
    `${top7Big} BIG vs ${top7Small} SMALL (Top 7)`,
    [],
    0,
    { bigVotes: top7Big, smallVotes: top7Small }
  );

  // ==========================================================================
  // F. FINAL MASTER VOTING ENGINE (COMBINES ALL 18 INDEPENDENT LOGICS)
  //    - 10 New Arithmetic Logics (AR_01..AR_10)
  //    - 5 RSA Logics (S1, S2, S3, PRO, AI)
  //    - 3 CSV Logics (PAIR, PAT3D, PAT4D) when CSV is loaded & matched
  // ==========================================================================
  let bigVotes = 0;
  let smallVotes = 0;
  let bigWeighted = 0;
  let smallWeighted = 0;
  const digitScores = new Array(10).fill(0);

  const groupSummary = {
    ARITH: { big: 0, small: 0, total: 0, verdict: '--' },
    RSA: { big: 0, small: 0, total: 0, verdict: '--' },
    CSV: { big: 0, small: 0, total: 0, verdict: '--' }
  };

  for (const k of MASTER_VOTING_KEYS) {
    const item = byId[k];
    if (!item || (item.predBS !== 'BIG' && item.predBS !== 'SMALL')) continue;

    const store = mState.stores?.[k];
    const evalN = store ? (store.win + store.loss) : 0;
    const liveAcc = evalN >= 5 ? (store.win / evalN) : 0.51;
    const confFactor = 0.6 + ((item.confidence || 50) / 100);
    const weight = Number((item.baseWeight * (0.5 + liveAcc) * confFactor).toFixed(3));

    if (item.predBS === 'BIG') {
      bigVotes++;
      bigWeighted += weight;
      if (groupSummary[item.group]) groupSummary[item.group].big++;
    } else {
      smallVotes++;
      smallWeighted += weight;
      if (groupSummary[item.group]) groupSummary[item.group].small++;
    }
    if (groupSummary[item.group]) groupSummary[item.group].total++;

    if (Array.isArray(item.topNumbers)) {
      for (const d of item.topNumbers) {
        if (d >= 0 && d <= 9) digitScores[d] += weight;
      }
    }
  }

  for (const g of Object.keys(groupSummary)) {
    const gs = groupSummary[g];
    if (gs.total === 0) gs.verdict = '--';
    else if (gs.big > gs.small) gs.verdict = 'BIG';
    else if (gs.small > gs.big) gs.verdict = 'SMALL';
    else gs.verdict = 'TIE';
  }

  let masterBS = 'BIG';
  if (bigVotes > smallVotes) {
    masterBS = 'BIG';
  } else if (smallVotes > bigVotes) {
    masterBS = 'SMALL';
  } else if (bigWeighted !== smallWeighted) {
    masterBS = bigWeighted > smallWeighted ? 'BIG' : 'SMALL';
  } else {
    masterBS = combo7BS;
  }

  const totalVotes = bigVotes + smallVotes;
  const winVotes = masterBS === 'BIG' ? bigVotes : smallVotes;
  const masterConf = totalVotes > 0 ? Math.round((winVotes / totalVotes) * 100) : 50;

  // Best top number(s) on the winning BIG/SMALL side
  const sideDigits = masterBS === 'BIG' ? [5, 6, 7, 8, 9] : [0, 1, 2, 3, 4];
  let bestDigit = sideDigits[0];
  let bestScore = -1;
  for (const d of sideDigits) {
    if (digitScores[d] > bestScore) {
      bestScore = digitScores[d];
      bestDigit = d;
    }
  }
  const masterTopNumbers = sideDigits.filter(d => Math.abs(digitScores[d] - bestScore) < 1e-6 && bestScore > 0);
  if (masterTopNumbers.length === 0) masterTopNumbers.push(bestDigit);

  register(
    'MASTER',
    'MASTER FINAL VOTE',
    'MASTER',
    masterBS,
    masterConf,
    `${bigVotes} BIG vs ${smallVotes} SMALL (${masterConf}% of ${totalVotes} logics)`,
    masterTopNumbers.slice(0, 2),
    0,
    {
      bigVotes,
      smallVotes,
      totalVotes,
      bigWeighted: Number(bigWeighted.toFixed(2)),
      smallWeighted: Number(smallWeighted.toFixed(2))
    }
  );

  return {
    byId,
    groupSummary,
    vars: { N1, N2, N3, N4, P1, P2, P_last2, P_sum, P_root }
  };
}

module.exports = {
  ALL_TRACKED_KEYS,
  MASTER_VOTING_KEYS,
  evaluateAllLogics,
  getColorForNumber
};
