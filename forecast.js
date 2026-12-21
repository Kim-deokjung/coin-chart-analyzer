/* ============================================================
   forecast.js — "앞으로 2~4주"에 대한 예측과, 그 예측이 과거에 맞았는지의 검증

   market-scan.js 가 쓴다. 화면과 무관한 순수 계산만 있다.

   무엇을 예측하나 (전부 '그날 종가까지의 자료'만 쓴다)
   1) 예상 범위   — 10·20거래일 뒤 종가가 들어올 80% 구간
   2) 도달 확률   — 20거래일 안에 어떤 가격(지지·저항, 급락 기준)에 닿을 확률
   3) 조건 신호   — 급락 뒤·과매도·과매수·신고가 뒤 20거래일이 평소와 달랐는지

   방향(오를지 내릴지)은 예측하지 않는다. 같은 자료로 검증했을 때
   "늘 평균만 말하는 것"보다 낫지 않았기 때문이다.

   방법: 가격의 흔들림 크기(변동성)는 뭉쳐서 나타난다는 성질만 쓴다.
     예상 흔들림 σ = 최근 20일 변동성과 최근 250일 변동성을 섞은 값
     과거의 모든 날에 대해 "그 뒤 실제 움직임 ÷ 그날의 σ"를 모아 두고,
     오늘의 σ를 곱해 오늘의 범위·확률로 바꾼다.
   검증: 해마다 "그 전 해까지의 자료"로만 만든 예측을 그 해 실제와 비교한다
     (미래 자료를 쓰지 않는다). 같은 묶음(예: 국내 종목)의 자료는 합쳐서 쓴다.
   ============================================================ */

const { rsi } = require("./core.js");

const H_DEFAULT = [10, 20];           // 2주 · 4주 (거래일). 주말에도 거래되는 코인은 [14, 28]을 넘겨 준다
const BLEND = 0.6;                    // σ = 20일 변동성^0.6 × 250일 변동성^0.4
const MIN_TRAIN = 1500;               // 검증에서 한 해를 예측하려면 그 전까지 이만큼의 날이 쌓여 있어야 한다
const BOOT = 1000;                    // 우연인지 볼 때 다시 뽑는 횟수

/* 난수 — 매번 같은 결과가 나오도록 씨앗을 고정한다(결과가 그대로면 파일도 그대로여야 한다) */
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const quantile = (sorted, q) => { if (!sorted.length) return null; const p = (sorted.length - 1) * q, lo = Math.floor(p), hi = Math.ceil(p); return sorted[lo] + (sorted[hi] - sorted[lo]) * (p - lo); };
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const r1 = x => x == null ? null : +x.toFixed(1);

/* ---------- 항목 하나의 날짜별 재료 ---------- */
function rollStd(x, w) {               // x[i-w+1..i] 의 표준편차 (하나라도 비면 null)
  const out = new Array(x.length).fill(null); let s = 0, s2 = 0, bad = 0;
  for (let i = 0; i < x.length; i++) {
    if (Number.isFinite(x[i])) { s += x[i]; s2 += x[i] * x[i]; } else bad++;
    if (i >= w) { const o = x[i - w]; if (Number.isFinite(o)) { s -= o; s2 -= o * o; } else bad--; }
    if (i >= w - 1 && !bad) out[i] = Math.sqrt(Math.max(0, s2 / w - (s / w) * (s / w)));
  }
  return out;
}
function rollMax(x, w, minBars) {      // x[i-w+1..i] 의 최댓값. 자료가 w개가 안 돼도 minBars개만 있으면 있는 만큼으로 계산한다
  const out = new Array(x.length).fill(null), q = []; let head = 0;
  for (let i = 0; i < x.length; i++) {
    while (q.length > head && x[q[q.length - 1]] <= x[i]) q.pop();
    q.push(i);
    if (q[head] <= i - w) head++;
    if (i >= Math.min(w, minBars) - 1) out[i] = x[q[head]];
  }
  return out;
}

function featurize(days, yr, horizons = H_DEFAULT) {
  const [H_SHORT, H_LONG] = horizons;
  const n = days.length, c = days.map(d => d.close), h = days.map(d => d.high), l = days.map(d => d.low);
  const date = days.map(d => +d.date);
  const ret = c.map((v, i) => (i ? Math.log(v / c[i - 1]) : NaN));
  const v20 = rollStd(ret, 20), v250 = rollStd(ret, 250);
  const R = rsi(c), hi60 = rollMax(h, 60, 60);
  const sig = new Array(n).fill(null), z5 = new Array(n).fill(null), brk = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    if (v20[i] > 1e-6 && v250[i] > 1e-6) {
      sig[i] = Math.exp(BLEND * Math.log(v20[i]) + (1 - BLEND) * Math.log(v250[i]));
      if (i >= 5) z5[i] = Math.log(c[i] / c[i - 5]) / (v250[i] * Math.sqrt(5));   // 최근 5일 등락 ÷ 평소 5일 흔들림
    }
    brk[i] = hi60[i] != null && h[i] >= hi60[i];
  }
  // 그 뒤 실제로 일어난 일 (아직 안 지난 날은 null)
  const end10 = new Array(n).fill(null), end20 = new Array(n).fill(null), min20 = new Array(n).fill(null), max20 = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (i + H_SHORT < n) end10[i] = c[i + H_SHORT] / c[i] - 1;
    if (i + H_LONG < n) {
      end20[i] = c[i + H_LONG] / c[i] - 1;
      let mn = Infinity, mx = -Infinity;
      for (let k = i + 1; k <= i + H_LONG; k++) { if (l[k] < mn) mn = l[k]; if (h[k] > mx) mx = h[k]; }
      min20[i] = mn / c[i] - 1; max20[i] = mx / c[i] - 1;
    }
  }
  return { n, date, c, v20, v250, sig, z5, rsi: R, brk, end10, end20, min20, max20, first: Math.max(260, yr), horizons };
}

/* ---------- 조건 신호 ---------- */
const SIGNALS = [
  { key: "drop5", name: "5일 급락 뒤", desc: "최근 5일 낙폭이 평소 5일 흔들림의 2배 이상", on: (f, i) => f.z5[i] != null && f.z5[i] <= -2 },
  { key: "oversold", name: "과매도 (RSI 30 미만)", desc: "RSI(14)가 30 아래", on: (f, i) => f.rsi[i] != null && f.rsi[i] < 30 },
  { key: "overbought", name: "과매수 (RSI 70 초과)", desc: "RSI(14)가 70 위", on: (f, i) => f.rsi[i] != null && f.rsi[i] > 70 },
  { key: "high60", name: "60일 신고가", desc: "그날 고가가 최근 60일 중 최고", on: (f, i) => f.brk[i] },
];

/* ---------- 묶음(예: 국내 종목) 하나의 예측 모델 + 검증 ----------
   feats: featurize() 결과의 배열. crashPct: 급락 기준(예: 10 → 20거래일 안에 -10%) */
function buildModel(feats, crashPct, seed = 7) {
  if (!feats.length) return null;
  const [H_SHORT, H_LONG] = feats[0].horizons;
  // 합친 표: 예측에 쓸 수 있는 모든 날
  const D = [], OD10 = [], OD20 = [], S = [], E10 = [], E20 = [], MN = [], MX = [], SG = [];
  feats.forEach(f => {
    for (let i = f.first; i < f.n; i++) {
      if (f.sig[i] == null || f.end10[i] == null) continue;
      D.push(f.date[i]); OD10.push(f.date[i + H_SHORT]); OD20.push(f.end20[i] == null ? 99999999 : f.date[i + H_LONG]);
      S.push(f.sig[i]); E10.push(f.end10[i]); E20.push(f.end20[i]); MN.push(f.min20[i]); MX.push(f.max20[i]);
      let m = 0; SIGNALS.forEach((s, k) => { if (s.on(f, i)) m |= 1 << k; }); SG.push(m);
    }
  });
  const N = D.length;
  if (N < MIN_TRAIN * 2) return null;
  const thr = -crashPct / 100, rt10 = Math.sqrt(H_SHORT), rt20 = Math.sqrt(H_LONG);
  // σ 단위로 바꾼 값들
  const z10 = E10.map((e, k) => e / (S[k] * rt10));
  const z20 = E20.map((e, k) => (e == null ? null : e / (S[k] * rt20)));
  const zmn = MN.map((e, k) => (e == null ? null : e / (S[k] * rt20)));
  const zmx = MX.map((e, k) => (e == null ? null : e / (S[k] * rt20)));
  const done20 = k => E20[k] != null;
  const years = [...new Set(D.map(d => Math.floor(d / 10000)))].sort();

  /* --- 검증: 해마다 그 전까지의 자료로 예측 → 그 해 실제와 비교 --- */
  const val = { n: 0, cov10: 0, n10: 0, cov20: 0, hiVolCov: 0, hiVolN: 0, loVolCov: 0, loVolN: 0 };
  const P = new Array(N).fill(null), B = new Array(N).fill(null);   // 급락 확률 예측 · 그때까지의 평소 빈도
  const byYear = new Map();                                            // 해별 오차 합 (우연인지 볼 때 해 단위로 다시 뽑는다)
  const medS = quantile([...S].sort((a, b) => a - b), 0.5);
  const touchGrid = [0.5, 1, 1.5, 2], touch = touchGrid.map(() => ({ upPred: 0, upAct: 0, dnPred: 0, dnAct: 0, n: 0 }));
  for (const Y of years) {
    const lim = Y * 10000 + 101;
    const tr10 = [], trMn = [], trMx = [], tr20 = []; let crashN = 0, trN = 0;
    for (let k = 0; k < N; k++) {
      if (OD10[k] < lim) tr10.push(z10[k]);
      if (OD20[k] < lim) { tr20.push(z20[k]); trMn.push(zmn[k]); trMx.push(zmx[k]); trN++; if (MN[k] <= thr) crashN++; }
    }
    if (trN < MIN_TRAIN) continue;
    tr10.sort((a, b) => a - b); tr20.sort((a, b) => a - b); trMn.sort((a, b) => a - b); trMx.sort((a, b) => a - b);
    const q10 = [quantile(tr10, 0.1), quantile(tr10, 0.9)], q20 = [quantile(tr20, 0.1), quantile(tr20, 0.9)];
    const base = crashN / trN;
    const fracLE = (sorted, v) => { let lo = 0, hi = sorted.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] <= v) lo = m + 1; else hi = m; } return lo / sorted.length; };
    const upP = touchGrid.map(g => 1 - fracLE(trMx, g - 1e-12)), dnP = touchGrid.map(g => fracLE(trMn, -g));
    for (let k = 0; k < N; k++) {
      if (Math.floor(D[k] / 10000) !== Y) continue;
      const z = z10[k]; val.n10++; if (z >= q10[0] && z <= q10[1]) val.cov10++;
      if (!done20(k)) continue;
      val.n++;
      const inside = z20[k] >= q20[0] && z20[k] <= q20[1]; if (inside) val.cov20++;
      if (S[k] > medS) { val.hiVolN++; if (inside) val.hiVolCov++; } else { val.loVolN++; if (inside) val.loVolCov++; }
      const p = fracLE(trMn, thr / (S[k] * rt20)), y = MN[k] <= thr ? 1 : 0;
      P[k] = p; B[k] = base;
      const acc = byYear.get(Y) || { e1: 0, e0: 0 }; acc.e1 += (p - y) * (p - y); acc.e0 += (base - y) * (base - y); byYear.set(Y, acc);
      touchGrid.forEach((g, j) => { const t = touch[j]; t.n++; t.upPred += upP[j]; t.dnPred += dnP[j]; if (zmx[k] >= g) t.upAct++; if (zmn[k] <= -g) t.dnAct++; });
    }
  }
  if (!val.n) return null;
  const tested = []; for (let k = 0; k < N; k++) if (P[k] != null) tested.push(k);
  const ys = [...byYear.keys()], sum = (keys, f) => keys.reduce((a, y) => a + byYear.get(y)[f], 0);
  const skill = 1 - sum(ys, "e1") / sum(ys, "e0");
  const rand = rng(seed), boots = [];
  for (let b = 0; b < BOOT; b++) { const pick = ys.map(() => ys[Math.floor(rand() * ys.length)]); const e0 = sum(pick, "e0"); if (e0 > 0) boots.push(1 - sum(pick, "e1") / e0); }
  boots.sort((a, b) => a - b);
  // 예측한 위험도 순으로 4구간으로 나눠, 예측과 실제를 나란히 본다
  const sortedP = tested.map(k => P[k]).sort((a, b) => a - b), cuts = [0, 0.5, 0.8, 0.95, 1].map(q => quantile(sortedP, q));
  const buckets = ["낮음 (하위 50%)", "보통 (50~80%)", "높음 (80~95%)", "매우 높음 (상위 5%)"].map((label, j) => {
    const ks = tested.filter(k => P[k] >= cuts[j] && (j === 3 ? P[k] <= cuts[j + 1] : P[k] < cuts[j + 1]));
    return { label, from: r1(cuts[j] * 100), predicted: ks.length ? r1(mean(ks.map(k => P[k])) * 100) : null, actual: ks.length ? r1(ks.filter(k => MN[k] <= thr).length / ks.length * 100) : null, days: ks.length };
  });
  const baseRate = tested.filter(k => MN[k] <= thr).length / tested.length;
  const lo = quantile(boots, 0.05), hi = quantile(boots, 0.95);
  const validation = {
    from: Math.min(...ys), to: Math.max(...ys), days: val.n,
    crash: { pct: crashPct, baseRate: r1(baseRate * 100), skill: r1(skill * 100), skillLo: r1(lo * 100), skillHi: r1(hi * 100), pass: lo > 0, buckets },
    range: { cover10: r1(val.cov10 / val.n10 * 100), cover20: r1(val.cov20 / val.n * 100), coverHighVol: r1(val.hiVolCov / val.hiVolN * 100), coverLowVol: r1(val.loVolCov / val.loVolN * 100) },
    touch: touchGrid.map((g, j) => ({ sigma: g, upPredicted: r1(touch[j].upPred / touch[j].n * 100), upActual: r1(touch[j].upAct / touch[j].n * 100), downPredicted: r1(touch[j].dnPred / touch[j].n * 100), downActual: r1(touch[j].dnAct / touch[j].n * 100) })),
  };

  /* --- 조건 신호: 조건이 뜬 날 이후 20거래일이 평소와 달랐나 --- */
  const all = []; for (let k = 0; k < N; k++) if (done20(k)) all.push(k);
  const yOf = k => Math.floor(D[k] / 10000), sigYears = [...new Set(all.map(yOf))].sort();
  const half = quantile(all.map(k => D[k]).sort((a, b) => a - b), 0.5);
  const baseAvg = mean(all.map(k => E20[k])), baseUp = all.filter(k => E20[k] > 0).length / all.length;
  const signals = SIGNALS.map((s, bit) => {
    const on = all.filter(k => SG[k] & (1 << bit));
    if (on.length < 150) return { key: s.key, name: s.name, desc: s.desc, days: on.length, pass: false, enough: false };
    const ex = ks => { const a = ks.filter(k => SG[k] & (1 << bit)); return a.length >= 20 ? mean(a.map(k => E20[k])) - mean(ks.map(k => E20[k])) : null; };
    const excess = mean(on.map(k => E20[k])) - baseAvg;
    const h1 = ex(all.filter(k => D[k] < half)), h2 = ex(all.filter(k => D[k] >= half));
    // 해 단위로 묶어 다시 뽑는다 (하루하루는 서로 겹쳐서 독립이 아니다)
    const per = new Map(sigYears.map(y => [y, { sOn: 0, nOn: 0, sAll: 0, nAll: 0 }]));
    for (const k of all) { const a = per.get(yOf(k)); a.sAll += E20[k]; a.nAll++; if (SG[k] & (1 << bit)) { a.sOn += E20[k]; a.nOn++; } }
    const rnd = rng(seed + 11 + bit), bs = [];
    for (let b = 0; b < BOOT; b++) {
      let sOn = 0, nOn = 0, sAll = 0, nAll = 0;
      for (let j = 0; j < sigYears.length; j++) { const a = per.get(sigYears[Math.floor(rnd() * sigYears.length)]); sOn += a.sOn; nOn += a.nOn; sAll += a.sAll; nAll += a.nAll; }
      if (nOn >= 30) bs.push(sOn / nOn - sAll / nAll);
    }
    bs.sort((a, b) => a - b);
    const lo5 = quantile(bs, 0.05), hi95 = quantile(bs, 0.95);
    const fav = [...per.values()].filter(a => a.nOn >= 5), favN = fav.filter(a => a.sOn / a.nOn > a.sAll / a.nAll).length;
    const sorted = on.map(k => E20[k]).sort((a, b) => a - b);
    const sameSign = h1 != null && h2 != null && Math.sign(h1) === Math.sign(excess) && Math.sign(h2) === Math.sign(excess);
    return { key: s.key, name: s.name, desc: s.desc, enough: true, days: on.length, share: r1(on.length / all.length * 100),
      excess: r1(excess * 100), lo: r1(lo5 * 100), hi: r1(hi95 * 100), up: r1(on.filter(k => E20[k] > 0).length / on.length * 100),
      half1: r1(h1 * 100), half2: r1(h2 * 100), yearsFav: favN, yearsAll: fav.length, worst10: r1(quantile(sorted, 0.1) * 100),
      // 통과 기준: 우연 범위(90%)가 0을 벗어나고, 앞·뒤 절반 기간 모두 같은 방향이고, 유리했던 해가 절반을 넘는다(불리한 신호는 절반 미만)
      pass: sameSign && (lo5 > 0 ? favN / fav.length >= 0.55 : hi95 < 0 ? favN / fav.length <= 0.45 : false) };
  });
  const sortedAll = all.map(k => E20[k]).sort((a, b) => a - b);
  const baseline = { avg20: r1(baseAvg * 100), up20: r1(baseUp * 100), worst10: r1(quantile(sortedAll, 0.1) * 100), days: all.length };

  /* --- 오늘의 예측에 쓸 분포: 결과가 나온 모든 날 --- */
  const s10 = [...z10].sort((a, b) => a - b), s20 = z20.filter(v => v != null).sort((a, b) => a - b);
  const sMn = zmn.filter(v => v != null).sort((a, b) => a - b), sMx = zmx.filter(v => v != null).sort((a, b) => a - b);
  const fracLE = (sorted, v) => { let lo2 = 0, hi2 = sorted.length; while (lo2 < hi2) { const m = (lo2 + hi2) >> 1; if (sorted[m] <= v) lo2 = m + 1; else hi2 = m; } return lo2 / sorted.length; };
  const q = { lo10: quantile(s10, 0.1), hi10: quantile(s10, 0.9), lo20: quantile(s20, 0.1), hi20: quantile(s20, 0.9) };

  // f: 그 항목의 featurize 결과. 마지막 날 기준의 예측을 돌려준다
  function predict(f, levels) {
    const i = f.n - 1, s = f.sig[i];
    if (s == null) return null;
    const price = f.c[i];
    const reach = p => (p > price ? 1 - fracLE(sMx, (p / price - 1) / (s * rt20) - 1e-12) : fracLE(sMn, (p / price - 1) / (s * rt20)));
    return {
      sigma: +(s * 100).toFixed(2), volRatio: +(f.v20[i] / f.v250[i]).toFixed(2),
      range10: { lo: r1(q.lo10 * s * rt10 * 100), hi: r1(q.hi10 * s * rt10 * 100) },
      range20: { lo: r1(q.lo20 * s * rt20 * 100), hi: r1(q.hi20 * s * rt20 * 100) },
      crash: { pct: crashPct, prob: r1(fracLE(sMn, thr / (s * rt20)) * 100), base: validation.crash.baseRate, pass: validation.crash.pass },
      reach: Object.fromEntries(Object.entries(levels || {}).map(([k, p]) => [k, r1(reach(p) * 100)])),
      signals: SIGNALS.filter(sg => sg.on(f, i)).map(sg => sg.key),
    };
  }
  return { validation, signals, baseline, predict, horizons: [H_SHORT, H_LONG] };
}

module.exports = { featurize, buildModel, SIGNALS, BLEND };
