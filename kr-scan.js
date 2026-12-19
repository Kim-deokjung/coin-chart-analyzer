#!/usr/bin/env node
/* ============================================================
   kr-scan.js — 국내 지수(코스피·코스닥) 자동 분석

   GitHub Actions가 정해진 주기로 이 스크립트를 실행하고, 결과를
   kr.json 으로 저장한다. 웹페이지(kr.html)는 그 파일을 읽어 보여준다.

   하는 일
   1) 네이버 금융에서 일봉 전체(코스피 1990~, 코스닥 1996~)를 받는다
   2) 코인 분석기와 같은 규칙(core.js)으로 추세·가격대·보조지표를 계산한다
   3) 같은 규칙을 과거 전체에 하루씩 적용해 "이 판정이 과거에 어땠는지"
      성적표를 만든다 — 판정만 보여주고 검증을 빼면 믿을 근거가 없다

   조회 전용이며 주문 기능은 없다. 새 일봉이 없으면 kr.json 을 건드리지 않는다.
   ============================================================ */

const fs = require("fs");
const { sma, rsi, macd, findPivots, srLevels } = require("./core.js");

const INDICES = [
  { sym: "KOSPI", name: "코스피" },
  { sym: "KOSDAQ", name: "코스닥" },
];
const OUT = "kr.json";
const SWITCH_COST = 0.001;      // 성적표 가정: 매매 1회당 비용 0.1% (수수료 + 호가 차이)
const CHART_BARS = 180;         // 화면 차트에 보낼 일봉 수
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- 표기 ---------- */
const n2 = x => x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (x, d = 1) => (x >= 0 ? "+" : "") + x.toFixed(d) + "%";
const iso = d => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;   // 20261218 → 2026-12-18
const md = d => `${+d.slice(4, 6)}/${+d.slice(6, 8)}`;                   // 20261218 → 12/18
const round = (x, d = 2) => x == null ? null : +x.toFixed(d);

/* ---------- 시세 조회 ---------- */
async function getText(url, tries = 3) {
  let err;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (index-analyzer)" } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.text();
    } catch (e) { err = e; await sleep(1500 * (i + 1)); }
  }
  throw err;
}

// 한국 시간 기준 오늘 날짜(YYYYMMDD)와 시각(분 단위)
function kstNow() {
  const k = new Date(Date.now() + 9 * 3600 * 1000);
  const ymd = k.toISOString().slice(0, 10).replace(/-/g, "");
  return { ymd, minutes: k.getUTCHours() * 60 + k.getUTCMinutes() };
}

async function fetchDaily(sym) {
  const end = kstNow().ymd;
  const url = `https://api.finance.naver.com/siseJson.naver?symbol=${sym}&requestType=1&startTime=19900101&endTime=${end}&timeframe=day`;
  const text = await getText(url);
  // 응답은 엄밀한 JSON이 아니라 ["20261218", 시가, 고가, 저가, 종가, 거래량, ...] 줄의 나열이다
  const rows = [...text.matchAll(/\["(\d{8})",\s*([\d.]+),\s*([\d.]+),\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)/g)]
    .map(m => ({ date: m[1], open: +m[2], high: +m[3], low: +m[4], close: +m[5], volume: +m[6] }))
    .filter(c => c.close > 0)
    .sort((a, b) => (a.date < b.date ? -1 : 1));

  // 받은 자료가 온전한지 확인 — 이상하면 조용히 틀린 분석을 내느니 실패하는 편이 낫다
  if (rows.length < 1000) throw new Error(`${sym}: 일봉이 ${rows.length}개뿐 — 응답 형식이 바뀐 것으로 보임`);
  const bad = rows.slice(-500).filter(c => c.low > Math.min(c.open, c.close) + 1e-6 || c.high < Math.max(c.open, c.close) - 1e-6);
  if (bad.length) throw new Error(`${sym}: 고가·저가가 맞지 않는 봉 ${bad.length}개 (${bad[0].date})`);
  const last = rows[rows.length - 1];
  const ageDays = (Date.now() - Date.parse(iso(last.date) + "T15:30:00+09:00")) / 86400000;
  if (ageDays > 12) throw new Error(`${sym}: 마지막 일봉이 ${iso(last.date)} — 너무 오래됨`);

  // 장중(15:45 이전)에 돌면 오늘 봉은 아직 진행 중이다. 완성된 봉만으로 판정한다.
  const now = kstNow();
  if (last.date === now.ymd && now.minutes < 15 * 60 + 45) rows.pop();
  return rows;
}

/* ---------- 주봉 만들기 (일봉을 월~금 단위로 묶는다) ---------- */
function mondayOf(ymd) {
  const d = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8)));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
function aggregate(days, from, to) {   // days[from..to] 를 봉 하나로
  let high = -Infinity, low = Infinity, volume = 0;
  for (let k = from; k <= to; k++) { if (days[k].high > high) high = days[k].high; if (days[k].low < low) low = days[k].low; volume += days[k].volume; }
  return { date: days[to].date, open: days[from].open, high, low, close: days[to].close, volume };
}
function buildWeeks(days) {
  const weekOfDay = new Array(days.length), start = [], end = [];
  let prev = null;
  days.forEach((c, i) => {
    const k = mondayOf(c.date);
    if (k !== prev) { start.push(i); end.push(i); prev = k; } else end[end.length - 1] = i;
    weekOfDay[i] = start.length - 1;
  });
  const full = start.map((s, w) => aggregate(days, s, end[w]));
  return { weekOfDay, start, full };
}

/* ---------- 추세 판정 (index.html 의 judgeTrend 와 같은 규칙) ----------
   이평선 배열(종가·MA20·MA60)과 고점·저점 구조(최근 전환점 2개씩)를 본다.
   점수 +2 이상 상승, -2 이하 하락, 그 사이 중립. */
function judgeTrend(cs, withReasons, unit = "일") {
  if (!cs || cs.length < 30) return { dir: 0, verdict: "판정 불가", reasons: ["캔들 수 부족"] };
  const closes = cs.map(c => c.close);
  const ma20 = sma(closes, 20), ma60 = sma(closes, 60);
  const i = cs.length - 1, c = closes[i], m20 = ma20[i], m60 = ma60[i];
  const { highs, lows } = findPivots(cs, 3);
  const H = highs.slice(-2), L = lows.slice(-2);
  let score = 0; const reasons = [];
  if (m20 != null && m60 != null) {
    if (c > m20 && m20 > m60) { score += 2; reasons.push(`종가 ${n2(c)} > 20${unit} 평균 ${n2(m20)} > 60${unit} 평균 ${n2(m60)} — 정배열`); }
    else if (c < m20 && m20 < m60) { score -= 2; reasons.push(`종가 ${n2(c)} < 20${unit} 평균 ${n2(m20)} < 60${unit} 평균 ${n2(m60)} — 역배열`); }
    else { score += c > m20 ? 1 : -1; reasons.push(`이평선 혼조 — 종가 ${n2(c)}는 20${unit} 평균 ${n2(m20)} ${c > m20 ? "위" : "아래"}, 20${unit} 평균은 60${unit} 평균 ${n2(m60)} ${m20 > m60 ? "위" : "아래"}`); }
  } else if (m20 != null) { score += c > m20 ? 1 : -1; reasons.push(`종가가 20${unit} 평균 ${c > m20 ? "위" : "아래"} (60${unit} 평균은 자료 부족)`); }
  if (H.length === 2 && L.length === 2) {
    const hh = H[1].price > H[0].price, hl = L[1].price > L[0].price;
    if (hh && hl) score += 2; else if (!hh && !hl) score -= 2;
    if (withReasons) {
      const hTxt = `고점 ${n2(H[0].price)}(${md(cs[H[0].i].date)}) → ${n2(H[1].price)}(${md(cs[H[1].i].date)})`;
      const lTxt = `저점 ${n2(L[0].price)}(${md(cs[L[0].i].date)}) → ${n2(L[1].price)}(${md(cs[L[1].i].date)})`;
      reasons.push(hh && hl ? `고점·저점 동반 상승 — ${hTxt}, ${lTxt}`
        : !hh && !hl ? `고점·저점 동반 하락 — ${hTxt}, ${lTxt}`
        : hh ? `고점은 높아졌으나 저점은 낮아짐(변동성 확대) — ${hTxt}, ${lTxt}`
        : `고점은 낮아졌으나 저점은 높아짐(수렴) — ${hTxt}, ${lTxt}`);
    }
  }
  const dir = score >= 2 ? 1 : score <= -2 ? -1 : 0;
  return { dir, verdict: dir > 0 ? "상승" : dir < 0 ? "하락" : "중립", reasons };
}

// t번째 날 종가 시점에 알 수 있는 자료만으로 내린 종합 판정. +1 상승 우위 / 0 중립 / -1 하락 우위
// 주봉 3 : 일봉 2 가중. 그 주가 아직 안 끝났으면 그날까지의 일봉으로 만든 주봉을 쓴다(미래 참조 없음).
function viewAt(days, wk, t) {
  const d = days.slice(Math.max(0, t - 249), t + 1);
  const wi = wk.weekOfDay[t];
  const w = wk.full.slice(Math.max(0, wi - 119), wi);
  w.push(aggregate(days, wk.start[wi], t));
  return { d, w };
}
function stateAt(days, wk, t) {
  const { d, w } = viewAt(days, wk, t);
  const bias = judgeTrend(w).dir * 3 + judgeTrend(d).dir * 2;
  return bias >= 3 ? 1 : bias <= -3 ? -1 : 0;
}

/* ---------- 성적표: 같은 규칙을 과거 전체에 하루씩 적용 ---------- */
function trackRecord(days, states, first) {
  const n = days.length, close = days.map(c => c.close);
  // (1) 판정별로 그 뒤 20거래일 동안 지수가 어떻게 됐나
  const FWD = 20, by = { "1": [], "0": [], "-1": [] }, all = [];
  for (let t = first; t + FWD < n; t++) { const r = (close[t + FWD] / close[t] - 1) * 100; by[states[t]].push(r); all.push(r); }
  const stat = a => a.length ? { days: a.length, avg: round(a.reduce((x, y) => x + y, 0) / a.length), up: round(a.filter(x => x > 0).length / a.length * 100, 1) } : { days: 0, avg: null, up: null };
  const forward = { horizon: FWD, bull: stat(by["1"]), flat: stat(by["0"]), bear: stat(by["-1"]), all: stat(all) };

  // (2) 판정을 따라 매매했다면. 판정은 종가에 나오므로 "다음 거래일 종가"에 사고판다고 가정한다(하루 늦게 반응).
  //     hold = 계속 보유 / bull = 상승 우위일 때만 보유 / avoid = 하락 우위일 때만 현금
  const rules = { hold: () => 1, bull: s => (s === 1 ? 1 : 0), avoid: s => (s === -1 ? 0 : 1) };
  function simulate(from) {
    const out = {}; const years = (Date.parse(iso(days[n - 1].date)) - Date.parse(iso(days[from].date))) / (365.25 * 86400000);
    for (const [key, want] of Object.entries(rules)) {
      let eq = 100, peak = 100, mdd = 0, pos = key === "hold" ? 1 : 0, trades = 0, inDays = 0;
      const curve = [];
      for (let t = from + 1; t < n; t++) {
        eq *= 1 + pos * (close[t] / close[t - 1] - 1);          // 오늘 수익은 어제까지 정해진 포지션으로
        const target = want(states[t - 1]);                      // 어제 종가 판정 → 오늘 종가에 매매
        if (target !== pos) { eq *= 1 - SWITCH_COST; pos = target; trades++; }
        if (pos) inDays++;
        if (eq > peak) peak = eq; const dd = (eq / peak - 1) * 100; if (dd < mdd) mdd = dd;
        if (t === n - 1 || days[t].date.slice(0, 6) !== days[t + 1].date.slice(0, 6)) curve.push(round(eq, 1));  // 월말 값
      }
      out[key] = { cagr: round((Math.pow(eq / 100, 1 / years) - 1) * 100, 1), mdd: round(mdd, 1), trades, inMarket: round(inDays / (n - 1 - from) * 100, 0), final: round(eq, 1), curve };
    }
    const months = []; for (let t = from + 1; t < n; t++) if (t === n - 1 || days[t].date.slice(0, 6) !== days[t + 1].date.slice(0, 6)) months.push(iso(days[t].date));
    return { from: iso(days[from].date), to: iso(days[n - 1].date), years: round(years, 1), months, ...out };
  }
  const tenYearsAgo = String(+days[n - 1].date.slice(0, 4) - 10) + days[n - 1].date.slice(4);
  const from10 = Math.max(first, days.findIndex(c => c.date >= tenYearsAgo));
  const full = simulate(first), recent = simulate(from10);
  for (const k of Object.keys(rules)) delete recent[k].curve;   // 곡선은 전체 기간만 그린다
  delete recent.months;
  return { forward, full, recent, cost: SWITCH_COST * 100 };
}

/* ---------- 다이버전스 (가격과 RSI의 엇갈림) ---------- */
function divergence(cs, r) {
  const { highs, lows } = findPivots(cs, 3);
  const recent = p => p.i > cs.length - 80;
  const H = highs.filter(recent).slice(-2), L = lows.filter(recent).slice(-2), out = [];
  if (H.length === 2 && r[H[0].i] != null && H[1].price > H[0].price && r[H[1].i] < r[H[0].i] - 1)
    out.push(`약세 다이버전스 — 가격 고점은 상승(${n2(H[0].price)} → ${n2(H[1].price)})했지만 RSI 고점은 하락(${r[H[0].i].toFixed(1)} → ${r[H[1].i].toFixed(1)}): 상승 동력 약화`);
  if (L.length === 2 && r[L[0].i] != null && L[1].price < L[0].price && r[L[1].i] > r[L[0].i] + 1)
    out.push(`강세 다이버전스 — 가격 저점은 하락(${n2(L[0].price)} → ${n2(L[1].price)})했지만 RSI 저점은 상승(${r[L[0].i].toFixed(1)} → ${r[L[1].i].toFixed(1)}): 하락 동력 약화`);
  return out;
}

/* ---------- 지수 하나 분석 ---------- */
function analyze(meta, days) {
  const n = days.length, i = n - 1, close = days.map(c => c.close), price = close[i];
  const wk = buildWeeks(days);

  // 과거 전체의 종합 판정 (주봉 60개가 쌓인 뒤부터)
  const first = Math.max(300, days.findIndex((_, t) => wk.weekOfDay[t] >= 60));
  const states = new Array(n).fill(0);
  for (let t = first; t < n; t++) states[t] = stateAt(days, wk, t);

  // 현재 판정과 그 근거
  const { d, w } = viewAt(days, wk, i);
  const tW = judgeTrend(w, true, "주"), tD = judgeTrend(d, true, "일");
  const state = states[i];
  let since = i; while (since > first && states[since - 1] === state) since--;
  const stateName = s => (s > 0 ? "상승 우위" : s < 0 ? "하락 우위" : "중립");

  // 수익률·위치
  const ret = k => round((price / close[i - k] - 1) * 100);
  const lastYear = String(+days[i].date.slice(0, 4) - 1);
  const prevYearEnd = [...days].reverse().find(c => c.date.startsWith(lastYear));
  const yr = days.slice(-250);
  const hi52 = yr.reduce((a, c) => (c.high > a.high ? c : a)), lo52 = yr.reduce((a, c) => (c.low < a.low ? c : a));

  // 변동성 — 하루 등락폭(절대값)의 20일 평균을 지난 5년 평균과 비교
  const absChg = close.map((c, k) => (k ? Math.abs(c / close[k - 1] - 1) * 100 : 0));
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
  const vol20 = mean(absChg.slice(-20)), vol5y = mean(absChg.slice(-1250));

  // 핵심 가격대 (최근 200일 전환점 군집)
  const cs200 = days.slice(-200);
  const { s1, s2, r1, r2 } = srLevels(cs200, price);
  const hi60 = Math.max(...days.slice(-60).map(c => c.high)), lo60 = Math.min(...days.slice(-60).map(c => c.low));
  const R1 = r1 ? r1.price : hi60, S1 = s1 ? s1.price : lo60;
  const box = Math.max(R1 - S1, price * 0.02);
  const R2 = r2 ? r2.price : (hi60 > R1 * 1.005 ? hi60 : R1 + box);
  const S2 = s2 ? s2.price : (lo60 < S1 * 0.995 ? lo60 : S1 - box);
  const src = (lv, fallbackHiLo, isHi, first) => lv ? `전환점 ${lv.touches}회`
    : first ? `최근 60일 ${isHi ? "최고가" : "최저가"} (뚜렷한 전환점 없음)`
    : fallbackHiLo ? `최근 60일 ${isHi ? "최고가" : "최저가"}` : "박스폭만큼 측정 이동 (전환점 없음)";
  const m20 = sma(close, 20), m60 = sma(close, 60), m120 = sma(close, 120);
  const level = (key, name, p, source) => {
    const dist = (p / price - 1) * 100;
    const near = [["20일 평균", m20[i]], ["60일 평균", m60[i]], ["120일 평균", m120[i]]].filter(([, v]) => v != null && Math.abs(v - p) / p < 0.012).map(([nm]) => nm);
    return { key, name, price: round(p), dist: round(dist), source: source + (near.length ? ` · ${near.join("·")}과 겹침` : ""), volUnits: round(Math.abs(dist) / vol20, 1) };
  };
  const levels = [
    level("r2", "저항 2", R2, src(r2, hi60 > R1 * 1.005, true, false)),
    level("r1", "저항 1", R1, src(r1, true, true, true)),
    level("s1", "지지 1", S1, src(s1, true, false, true)),
    level("s2", "지지 2", S2, src(s2, lo60 < S1 * 0.995, false, false)),
  ];

  // 보조지표
  const r = rsi(close), rw = rsi(wk.full.map(c => c.close)), m = macd(close);
  const rv = r[i], rsiZone = rv >= 70 ? "과열권" : rv <= 30 ? "침체권" : rv >= 50 ? "중립 상단" : "중립 하단";
  let cross = null;
  for (let b = 0; b < 60 && i - b - 1 >= 0; b++) {
    const a = i - b, p = a - 1;
    if (m.line[p] == null || m.sig[p] == null) break;
    if (m.line[a] > m.sig[a] && m.line[p] <= m.sig[p]) { cross = { type: "골든크로스", date: iso(days[a].date), ago: b }; break; }
    if (m.line[a] < m.sig[a] && m.line[p] >= m.sig[p]) { cross = { type: "데드크로스", date: iso(days[a].date), ago: b }; break; }
  }
  const volMa = sma(days.map(c => c.volume), 20), volRatio = days[i].volume / volMa[i];
  const indicators = [
    `RSI(14) 일봉 ${rv.toFixed(1)} — ${rsiZone} · 주봉 ${rw[rw.length - 1].toFixed(1)}`,
    `MACD ${m.line[i] > m.sig[i] ? "시그널선 위 — 상승 모멘텀" : "시그널선 아래 — 하락 모멘텀"}${m.line[i] < 0 ? " (단, 0선 아래)" : ""}` +
      (cross ? ` · ${cross.date} ${cross.type}(${cross.ago}거래일 전)` : "") +
      (m.hist[i - 1] != null ? ` · 히스토그램 ${m.hist[i] > m.hist[i - 1] ? "증가" : "감소"}` : ""),
    `거래량 20일 평균의 ${volRatio.toFixed(2)}배${volRatio >= 1.5 ? " — 크게 실림" : volRatio <= 0.6 ? " — 한산함" : " — 평균 수준"}`,
    ...divergence(d, r.slice(-d.length)),
  ];

  // 시나리오와 손익비
  const rrNow = S1 < price && R1 > price ? (R1 - price) / (price - S1) : null;
  const scenarios = {
    favored: state > 0 ? "bull" : state < 0 ? "bear" : "flat",
    bull: { trigger: round(R1), target: round(R2), invalid: round(S1), rr: round((R2 - R1) / (R1 - S1)) },
    bear: { trigger: round(S1), target: round(S2), invalid: round(R1), rr: round((S1 - S2) / (R1 - S1)) },
    flat: { low: round(S1), high: round(R1) },
    now: rrNow == null ? null : { stop: round(S1), target: round(R1), rr: round(rrNow), stopVolUnits: round((price - S1) / price * 100 / vol20, 1) },
  };

  // 차트용 자료 (최근 CHART_BARS 일)
  const from = n - CHART_BARS;
  const chart = {
    dates: days.slice(from).map(c => iso(c.date)),
    ohlc: days.slice(from).map(c => [c.open, c.high, c.low, c.close]),
    ma20: m20.slice(from).map(v => round(v)), ma60: m60.slice(from).map(v => round(v)), ma120: m120.slice(from).map(v => round(v)),
    states: states.slice(from),
  };

  return {
    name: meta.name, sym: meta.sym,
    date: iso(days[i].date), close: price,
    change: { d1: ret(1), d1pt: round(price - close[i - 1]), d5: ret(5), d20: ret(20), d60: ret(60),
      ytd: prevYearEnd ? round((price / prevYearEnd.close - 1) * 100) : null },
    range52: { high: hi52.high, highDate: iso(hi52.date), low: lo52.low, lowDate: iso(lo52.date), fromHigh: round((price / hi52.high - 1) * 100), fromLow: round((price / lo52.low - 1) * 100) },
    volatility: { avgAbs20: round(vol20), avgAbs5y: round(vol5y), ratio: round(vol20 / vol5y, 1) },
    state: { value: state, name: stateName(state), since: iso(days[since].date), days: i - since + 1 },
    keyLine: state > 0 ? `지지 1 ${n2(S1)} 사수 여부` : state < 0 ? `저항 1 ${n2(R1)} 회복 여부` : `${n2(S1)} ~ ${n2(R1)} 박스 이탈 방향`,
    trend: { week: { verdict: tW.verdict, reasons: tW.reasons }, day: { verdict: tD.verdict, reasons: tD.reasons } },
    levels, indicators, scenarios, chart,
    record: trackRecord(days, states, first),
  };
}

/* ---------- 실행 ---------- */
(async () => {
  const out = {
    generatedAt: new Date().toISOString(),
    source: "네이버 금융 일봉 (api.finance.naver.com)",
    note: "규칙 기반 계산이며 매매 추천이 아닙니다. 지수는 배당을 뺀 가격 지수입니다.",
    indices: {},
  };
  for (const meta of INDICES) {
    const days = await fetchDaily(meta.sym);
    const a = analyze(meta, days);
    out.indices[meta.sym] = a;
    const line = `${a.name} ${n2(a.close)} (${a.date}, ${pct(a.change.d1, 2)}) — ${a.state.name} ${a.state.days}거래일째 · 일봉 ${days.length}개`;
    console.log(line);
    if (process.env.GITHUB_ACTIONS) console.log(`::notice title=${a.name}::${line}`);
    await sleep(300);
  }

  // 분석 내용이 그대로면 파일을 건드리지 않는다 (휴일·장 마감 전에는 커밋이 생기지 않는다)
  if (!process.env.FORCE && fs.existsSync(OUT)) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT, "utf8"));
      if (JSON.stringify(prev.indices) === JSON.stringify(out.indices)) { console.log("새 일봉 없음 — kr.json 그대로 둠"); return; }
    } catch (e) { /* 기존 파일이 깨졌으면 새로 쓴다 */ }
  }
  fs.writeFileSync(OUT, JSON.stringify(out) + "\n");
  console.log("kr.json 저장 완료");
})().catch(e => {
  console.error(`실패: ${e.message}`);
  if (process.env.GITHUB_ACTIONS) console.log(`::error title=국내 지수 분석 실패::${e.message}`);
  process.exit(1);
});
