#!/usr/bin/env node
/* ============================================================
   market-scan.js — 지수·종목·코인 자동 분석 (국내/해외 지수·종목, 코인)

   GitHub Actions가 정해진 주기로 이 스크립트를 실행하고, 결과를
   market/ 폴더에 남긴다. 웹페이지(market.html)는 그 파일을 읽어 보여준다.
     market/index.json      전체 상황판(목록 한 줄 요약) + 예측 검증 결과
     market/<id>.json       항목 하나의 상세 분석
     market/log/<id>.json   그 항목에 대해 매일 내놓은 예측과, 나중에 채점한 결과
     market/practice.json   차트 연습장(practice.html)이 읽는 일봉 원자료 (계산은 화면에서 한다)

   무엇을 분석할지는 watchlist.json 에 적는다.

   하는 일
   1) 일봉 전체를 받는다 (국내: 네이버 금융 / 해외: 야후 파이낸스 / 코인: 바이낸스)
   2) 차트 읽기 — 코인 분석기와 같은 규칙(core.js)으로 추세·가격대·보조지표를 계산한다
   3) 앞으로 2~4주 예측 — 예상 범위, 가격대 도달 확률, 급락 위험, 조건 신호 (forecast.js)
      방향(오를지 내릴지)은 검증에서 맞히지 못했으므로 내지 않는다
   4) 예측을 기록해 두고, 기한이 지나면 실제 결과와 대조해 채점한다

   조회 전용이며 주문 기능은 없다. 내용이 그대로면 파일을 건드리지 않는다.
   ============================================================ */

const fs = require("fs");
const path = require("path");
const { sma, rsi, macd, findPivots, srLevels } = require("./core.js");
const { featurize, buildModel } = require("./forecast.js");

const WATCH = "watchlist.json";
const OUT_DIR = "market";
const LOG_DIR = path.join(OUT_DIR, "log");
const LOG_TAIL = 30;            // 상세 화면에 보낼 최근 예측 기록 수
const START = "19900101";       // 이보다 앞선 자료는 받지 않는다
const CHART_BARS = 180;         // 화면 차트에 보낼 일봉 수
const MIN_BARS = 400;           // 이보다 짧으면 분석하지 않는다 (주봉 60개가 필요하다)
// 차트 연습장(practice.html)에 보낼 일봉. 목록의 id 는 watchlist.json 에 있어야 하고, 없는 것은 건너뛴다.
const PRACTICE_FILE = "practice.json";
const PRACTICE_IDS = ["KOSPI", "SPX", "NDX", "BTC", "ETH"];
const PRACTICE_BARS = 380;      // 1년(250봉)을 보여 주면서 120일 평균까지 계산할 수 있는 길이
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- 표기 ---------- */
const mkFmt = dp => x => x.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
const pct = (x, d = 1) => (x >= 0 ? "+" : "") + x.toFixed(d) + "%";
const iso = d => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;   // 20261218 → 2026-12-18
const md = d => `${+d.slice(4, 6)}/${+d.slice(6, 8)}`;                   // 20261218 → 12/18
const round = (x, d = 2) => x == null ? null : +x.toFixed(d);

/* ---------- 시세 조회 ---------- */
async function getText(url, tries = 3) {
  let err;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (market-analyzer)", "Accept": "*/*" } });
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

/* 국내 지수·종목 — 네이버 금융. 종목은 액면분할 등을 반영한 수정주가로 온다. */
async function fetchNaver(code) {
  const now = kstNow();
  const url = `https://api.finance.naver.com/siseJson.naver?symbol=${encodeURIComponent(code)}&requestType=1&startTime=${START}&endTime=${now.ymd}&timeframe=day`;
  const text = await getText(url);
  // 응답은 엄밀한 JSON이 아니라 ["20261218", 시가, 고가, 저가, 종가, 거래량, ...] 줄의 나열이다
  const rows = [...text.matchAll(/\["(\d{8})",\s*([\d.]+),\s*([\d.]+),\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)/g)]
    .map(m => ({ date: m[1], open: +m[2], high: +m[3], low: +m[4], close: +m[5], volume: +m[6] }));
  // 장중(15:45 이전)에 돌면 오늘 봉은 아직 진행 중이다. 완성된 봉만으로 판정한다.
  if (rows.length && rows[rows.length - 1].date === now.ymd && now.minutes < 15 * 60 + 45) rows.pop();
  return rows;
}

/* 해외 지수·종목 — 야후 파이낸스. 시가·고가·저가·종가는 액면분할만 반영된 값이다(배당 미반영). */
async function fetchYahoo(code) {
  const p1 = Math.floor(Date.UTC(+START.slice(0, 4), +START.slice(4, 6) - 1, +START.slice(6, 8)) / 1000);
  const p2 = Math.floor(Date.now() / 1000) + 86400;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(code)}?period1=${p1}&period2=${p2}&interval=1d&events=split`;
  const json = JSON.parse(await getText(url));
  const res = json && json.chart && json.chart.result && json.chart.result[0];
  if (!res || !res.timestamp) throw new Error("야후 응답에 시세가 없음" + (json.chart && json.chart.error ? ` (${json.chart.error.description})` : ""));
  const q = res.indicators.quote[0], off = res.meta.gmtoffset || 0;
  const localYmd = sec => new Date((sec + off) * 1000).toISOString().slice(0, 10).replace(/-/g, "");
  const byDate = new Map();    // 같은 날짜가 두 번 오면(장중 임시 값) 뒤의 것으로 덮는다
  res.timestamp.forEach((ts, i) => {
    if (q.close[i] == null || q.open[i] == null || q.high[i] == null || q.low[i] == null) return;
    byDate.set(localYmd(ts), { date: localYmd(ts), open: round(q.open[i], 4), high: round(q.high[i], 4), low: round(q.low[i], 4), close: round(q.close[i], 4), volume: q.volume[i] || 0 });
  });
  const rows = [...byDate.values()];
  // 그 시장의 오늘 장이 아직 안 끝났으면(마감 15분 뒤까지) 오늘 봉을 뺀다
  const reg = res.meta.currentTradingPeriod && res.meta.currentTradingPeriod.regular;
  const nowSec = Date.now() / 1000;
  if (reg && rows.length && rows[rows.length - 1].date === localYmd(reg.start) && nowSec < reg.end + 900) rows.pop();
  return rows;
}

/* 코인 — 바이낸스 현물(USDT 가격). 하루의 경계는 UTC 0시(한국시간 오전 9시)이고 주말에도 거래된다. */
async function fetchBinance(code) {
  const hosts = ["https://data-api.binance.vision", "https://api.binance.com"];   // 앞의 것이 공개 시세 전용 주소
  const rows = []; let start = Date.UTC(2017, 0, 1), host = 0;
  for (let page = 0; page < 20; page++) {
    let batch;
    try { batch = JSON.parse(await getText(`${hosts[host]}/api/v3/klines?symbol=${encodeURIComponent(code)}&interval=1d&startTime=${start}&limit=1000`, 2)); }
    catch (e) { if (host === 0) { host = 1; page--; continue; } throw e; }
    if (!Array.isArray(batch)) throw new Error("바이낸스 응답 형식이 다름");
    for (const k of batch) if (k[6] < Date.now())   // 마감 시각이 지난(완성된) 봉만
      rows.push({ date: new Date(k[0]).toISOString().slice(0, 10).replace(/-/g, ""), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] });
    if (batch.length < 1000) break;
    start = batch[batch.length - 1][0] + 86400000;
    await sleep(150);
  }
  return rows;
}

const SOURCES = {
  naver: { fetch: fetchNaver, label: "네이버 금융" },
  yahoo: { fetch: fetchYahoo, label: "야후 파이낸스" },
  binance: { fetch: fetchBinance, label: "바이낸스 현물(USDT)" },
};

// 시험용: CACHE_DIR 을 주면 받은 시세를 그 폴더에 두고 다음 실행 때 다시 쓴다 (자동 실행에서는 쓰지 않는다)
async function fetchRows(source, code) {
  const dir = process.env.CACHE_DIR, file = dir && path.join(dir, `${source}-${code.replace(/[^A-Za-z0-9]+/g, "_")}.json`);
  if (file && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
  const rows = await SOURCES[source].fetch(code);
  if (file) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify(rows)); }
  return rows;
}

/* 받은 자료가 온전한지 확인하고 다듬는다.
   이상하면 조용히 틀린 분석을 내느니 실패하거나, 화면에 경고를 남기는 편이 낫다. */
function clean(meta, raw) {
  const warnings = [];
  let rows = raw.filter(c => c.close > 0).sort((a, b) => (a.date < b.date ? -1 : 1));
  // 거래정지일: 시가·고가·저가가 0으로 온다 → 종가로 채운다
  for (const c of rows) if (!(c.open > 0) || !(c.high > 0) || !(c.low > 0)) { c.open = c.high = c.low = c.close; c.volume = 0; }
  // 수정주가 반올림으로 고가·저가가 시가·종가를 살짝 못 감싸는 경우는 넓혀 준다. 크게 어긋나면 자료 오류로 본다.
  let badRecent = 0;
  rows.forEach((c, k) => {
    const top = Math.max(c.open, c.close), bot = Math.min(c.open, c.close);
    if ((c.high < top * 0.98 || c.low > bot * 1.02) && k >= rows.length - 500) badRecent++;
    if (c.high < top) c.high = top;
    if (c.low > bot) c.low = bot;
  });
  if (badRecent > 3) throw new Error(`고가·저가가 맞지 않는 봉이 최근 500일 중 ${badRecent}개`);

  // 가격 단절(국내 종목만): 하루 가격제한폭이 ±30%(2015년 이전은 ±15% 이하)라 정상 거래로는 35%를 넘을 수 없다.
  // 넘었다면 액면분할·감자 등이 반영되지 않은 자료로 보고 그 앞은 버린다. (네이버 삼성전자 1990년 초 자료가 실제로 그렇다)
  // 해외는 가격제한폭이 없어 하루 -50%도 실제로 일어나므로(예: 2000-09-29 애플) 자르지 않고 아래 경고만 남긴다.
  let cut = 0;
  if (meta.source === "naver" && meta.kind === "stock")
    for (let k = 1; k < rows.length; k++) if (Math.abs(rows[k].close / rows[k - 1].close - 1) > 0.35) cut = k;
  if (cut) {
    const ch = (rows[cut].close / rows[cut - 1].close - 1) * 100;
    warnings.push(`${iso(rows[cut].date)}에 하루 사이 ${pct(ch, 0)} 가격 단절이 있어(액면분할 등이 반영되지 않은 자료로 추정) 그 이전 ${cut.toLocaleString("en-US")}일치는 분석에서 뺐습니다.`);
    rows = rows.slice(cut);
  }
  // 단절까지는 아니지만 이례적으로 큰 하루 변동은 알려 둔다 (지수 15%, 종목 35% 초과)
  const lim = meta.kind === "index" ? 0.15 : 0.35, big = [];
  for (let k = 1; k < rows.length; k++) { const ch = rows[k].close / rows[k - 1].close - 1; if (Math.abs(ch) > lim) big.push(`${iso(rows[k].date)} ${pct(ch * 100, 1)}`); }
  if (big.length) warnings.push(`하루 변동이 ${lim * 100}%를 넘은 날이 ${big.length}번 있습니다 (${big.slice(-3).join(", ")}${big.length > 3 ? " 등" : ""}). 실제 급등락일 수도, 자료 오류일 수도 있습니다.`);

  if (rows.length < MIN_BARS) throw new Error(`일봉이 ${rows.length}개뿐 — 분석하려면 ${MIN_BARS}개 이상 필요 (상장한 지 얼마 안 됐거나 응답 형식이 바뀜)`);
  const last = rows[rows.length - 1];
  const ageDays = (Date.now() - Date.parse(iso(last.date) + "T12:00:00Z")) / 86400000;
  if (ageDays > 12) throw new Error(`마지막 일봉이 ${iso(last.date)} — 너무 오래됨 (거래정지·상장폐지 또는 기호 오류)`);
  return { rows, warnings };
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
   점수 +2 이상 상승, -2 이하 하락, 그 사이는 혼조(이평선과 고점·저점이 서로 다른 말을 하는 상태).
   지금 차트가 어떤 모양인지 읽는 것이지, 앞으로의 방향 예측이 아니다. */
function judgeTrend(cs, P, unit = "일") {   // P(가격 표기 함수)를 주면 근거 문장도 만든다
  if (!cs || cs.length < 30) return { dir: 0, verdict: "판정 불가", reasons: ["캔들 수 부족"] };
  const closes = cs.map(c => c.close);
  const ma20 = sma(closes, 20), ma60 = sma(closes, 60);
  const i = cs.length - 1, c = closes[i], m20 = ma20[i], m60 = ma60[i];
  const { highs, lows } = findPivots(cs, 3);
  const H = highs.slice(-2), L = lows.slice(-2);
  let score = 0; const reasons = [];
  if (m20 != null && m60 != null) {
    if (c > m20 && m20 > m60) { score += 2; if (P) reasons.push(`종가 ${P(c)} > 20${unit} 평균 ${P(m20)} > 60${unit} 평균 ${P(m60)} — 정배열`); }
    else if (c < m20 && m20 < m60) { score -= 2; if (P) reasons.push(`종가 ${P(c)} < 20${unit} 평균 ${P(m20)} < 60${unit} 평균 ${P(m60)} — 역배열`); }
    else { score += c > m20 ? 1 : -1; if (P) reasons.push(`이평선 혼조 — 종가 ${P(c)}는 20${unit} 평균 ${P(m20)} ${c > m20 ? "위" : "아래"}, 20${unit} 평균은 60${unit} 평균 ${P(m60)} ${m20 > m60 ? "위" : "아래"}`); }
  } else if (m20 != null) { score += c > m20 ? 1 : -1; reasons.push(`종가가 20${unit} 평균 ${c > m20 ? "위" : "아래"} (60${unit} 평균은 자료 부족)`); }
  if (H.length === 2 && L.length === 2) {
    const hh = H[1].price > H[0].price, hl = L[1].price > L[0].price;
    if (hh && hl) score += 2; else if (!hh && !hl) score -= 2;
    if (P) {
      const hTxt = `고점 ${P(H[0].price)}(${md(cs[H[0].i].date)}) → ${P(H[1].price)}(${md(cs[H[1].i].date)})`;
      const lTxt = `저점 ${P(L[0].price)}(${md(cs[L[0].i].date)}) → ${P(L[1].price)}(${md(cs[L[1].i].date)})`;
      reasons.push(hh && hl ? `고점·저점 동반 상승 — ${hTxt}, ${lTxt}`
        : !hh && !hl ? `고점·저점 동반 하락 — ${hTxt}, ${lTxt}`
        : hh ? `고점은 높아졌으나 저점은 낮아짐(변동성 확대) — ${hTxt}, ${lTxt}`
        : `고점은 낮아졌으나 저점은 높아짐(수렴) — ${hTxt}, ${lTxt}`);
    }
  }
  const dir = score >= 2 ? 1 : score <= -2 ? -1 : 0;
  return { dir, verdict: dir > 0 ? "상승" : dir < 0 ? "하락" : "혼조", reasons };
}

// 마지막 날 기준의 일봉 250개와 주봉 120개. 그 주가 아직 안 끝났으면 그날까지의 일봉으로 만든 주봉을 쓴다.
function viewAt(days, wk, t) {
  const d = days.slice(Math.max(0, t - 249), t + 1);
  const wi = wk.weekOfDay[t];
  const w = wk.full.slice(Math.max(0, wi - 119), wi);
  w.push(aggregate(days, wk.start[wi], t));
  return { d, w };
}

/* ---------- 다이버전스 (가격과 RSI의 엇갈림) ---------- */
function divergence(cs, r, P) {
  const { highs, lows } = findPivots(cs, 3);
  const recent = p => p.i > cs.length - 80;
  const H = highs.filter(recent).slice(-2), L = lows.filter(recent).slice(-2), out = [];
  if (H.length === 2 && r[H[0].i] != null && H[1].price > H[0].price && r[H[1].i] < r[H[0].i] - 1)
    out.push(`약세 다이버전스 — 가격 고점은 상승(${P(H[0].price)} → ${P(H[1].price)})했지만 RSI 고점은 하락(${r[H[0].i].toFixed(1)} → ${r[H[1].i].toFixed(1)}): 상승 동력 약화`);
  if (L.length === 2 && r[L[0].i] != null && L[1].price < L[0].price && r[L[1].i] > r[L[0].i] + 1)
    out.push(`강세 다이버전스 — 가격 저점은 하락(${P(L[0].price)} → ${P(L[1].price)})했지만 RSI 저점은 상승(${r[L[0].i].toFixed(1)} → ${r[L[1].i].toFixed(1)}): 하락 동력 약화`);
  return out;
}

/* ---------- 항목 하나 분석 ----------
   f = forecast.js 의 featurize 결과, model = 그 묶음의 예측 모델(없으면 null), log = 이 항목의 예측 기록 */
function analyze(meta, days, warnings, f, model, log) {
  const P = mkFmt(meta.dp), rp = x => round(x, Math.max(meta.dp, 2));
  const n = days.length, i = n - 1, close = days.map(c => c.close), price = close[i];
  const wk = buildWeeks(days);
  const dayWord = meta.year === 365 ? "일" : "거래일";      // 코인은 주말에도 거래되므로 '거래일'이 아니라 '일'

  // 지금 차트의 모양 (주봉·일봉)
  const { d, w } = viewAt(days, wk, i);
  const tW = judgeTrend(w, P, "주"), tD = judgeTrend(d, P, "일");

  // 수익률·위치
  const ret = k => round((price / close[i - k] - 1) * 100);
  const lastYear = String(+days[i].date.slice(0, 4) - 1);
  const prevYearEnd = [...days].reverse().find(c => c.date.startsWith(lastYear));
  const yr = days.slice(-meta.year);
  const hi52 = yr.reduce((a, c) => (c.high > a.high ? c : a)), lo52 = yr.reduce((a, c) => (c.low < a.low ? c : a));

  // 변동성 — 하루 등락폭(절대값)의 20일 평균을 지난 5년 평균과 비교
  const absChg = close.map((c, k) => (k ? Math.abs(c / close[k - 1] - 1) * 100 : 0));
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
  const vol20 = Math.max(mean(absChg.slice(-20)), 0.01), vol5y = Math.max(mean(absChg.slice(-5 * meta.year)), 0.01);

  // 핵심 가격대 (최근 200일 전환점 군집)
  const cs200 = days.slice(-200);
  const { s1, s2, r1, r2 } = srLevels(cs200, price);
  const hi60 = Math.max(...days.slice(-60).map(c => c.high)), lo60 = Math.min(...days.slice(-60).map(c => c.low));
  const R1 = r1 ? r1.price : hi60, S1 = s1 ? s1.price : lo60;
  const box = Math.max(R1 - S1, price * 0.02);
  const R2 = r2 ? r2.price : (hi60 > R1 * 1.005 ? hi60 : R1 + box);
  const S2 = s2 ? s2.price : (lo60 < S1 * 0.995 ? lo60 : Math.max(S1 - box, S1 * 0.5));
  const src = (lv, fallbackHiLo, isHi, first) => lv ? `전환점 ${lv.touches}회`
    : first ? `최근 60일 ${isHi ? "최고가" : "최저가"} (뚜렷한 전환점 없음)`
    : fallbackHiLo ? `최근 60일 ${isHi ? "최고가" : "최저가"}` : "박스폭만큼 측정 이동 (전환점 없음)";
  const m20 = sma(close, 20), m60 = sma(close, 60), m120 = sma(close, 120);

  // 앞으로 2~4주 예측
  const fc = model ? model.predict(f, { r2: R2, r1: R1, s1: S1, s2: S2 }) : null;
  let forecast = null;
  if (fc) {
    const [hs, hl] = model.horizons, at = x => rp(price * (1 + x / 100));
    const band = r => ({ lo: r.lo, hi: r.hi, loPrice: at(r.lo), hiPrice: at(r.hi) });
    forecast = {
      horizons: { short: hs, long: hl }, sigma: fc.sigma, volRatio: fc.volRatio,
      short: band(fc.range10), long: band(fc.range20),
      crash: { ...fc.crash, price: at(-fc.crash.pct), ratio: round(fc.crash.prob / Math.max(fc.crash.base, 0.1), 1) },
      baseline: model.baseline,
      signals: model.signals.map(sg => ({ ...sg, active: fc.signals.includes(sg.key) })),
      validation: model.validation,
    };
  }

  const level = (key, name, p, source) => {
    const dist = (p / price - 1) * 100;
    const near = [["20일 평균", m20[i]], ["60일 평균", m60[i]], ["120일 평균", m120[i]]].filter(([, v]) => v != null && Math.abs(v - p) / p < 0.012).map(([nm]) => nm);
    return { key, name, price: rp(p), dist: round(dist), source: source + (near.length ? ` · ${near.join("·")}과 겹침` : ""), volUnits: round(Math.abs(dist) / vol20, 1),
      reach: fc ? fc.reach[key] : null };     // 4주 안에 이 가격에 닿을 확률(%)
  };
  const levels = [
    level("r2", "저항 2", R2, src(r2, hi60 > R1 * 1.005, true, false)),
    level("r1", "저항 1", R1, src(r1, true, true, true)),
    level("s1", "지지 1", S1, src(s1, true, false, true)),
    level("s2", "지지 2", S2, src(s2, lo60 < S1 * 0.995, false, false)),
  ];

  // 보조지표
  const r = rsi(close), rw = rsi(wk.full.map(c => c.close)), m = macd(close);
  const rv = r[i], rsiZone = rv >= 70 ? "과열권" : rv <= 30 ? "침체권" : rv >= 50 ? "중간 위쪽" : "중간 아래쪽";
  let cross = null;
  for (let b = 0; b < 60 && i - b - 1 >= 0; b++) {
    const a = i - b, p = a - 1;
    if (m.line[p] == null || m.sig[p] == null) break;
    if (m.line[a] > m.sig[a] && m.line[p] <= m.sig[p]) { cross = { type: "골든크로스", date: iso(days[a].date), ago: b }; break; }
    if (m.line[a] < m.sig[a] && m.line[p] >= m.sig[p]) { cross = { type: "데드크로스", date: iso(days[a].date), ago: b }; break; }
  }
  const volMa = sma(days.map(c => c.volume), 20), volRatio = volMa[i] > 0 ? days[i].volume / volMa[i] : null;
  const rwLast = rw[rw.length - 1];
  const indicators = [
    `RSI(14) 일봉 ${rv.toFixed(1)} — ${rsiZone}` + (rwLast != null ? ` · 주봉 ${rwLast.toFixed(1)}` : ""),
    `MACD ${m.line[i] > m.sig[i] ? "시그널선 위 — 상승 모멘텀" : "시그널선 아래 — 하락 모멘텀"}${m.line[i] < 0 ? " (단, 0선 아래)" : ""}` +
      (cross ? ` · ${cross.date} ${cross.type}(${cross.ago}${dayWord} 전)` : "") +
      (m.hist[i - 1] != null ? ` · 히스토그램 ${m.hist[i] > m.hist[i - 1] ? "증가" : "감소"}` : ""),
    volRatio == null ? "거래량 자료 없음 (이 지수는 거래량이 제공되지 않습니다)"
      : `거래량 20일 평균의 ${volRatio.toFixed(2)}배${volRatio >= 1.5 ? " — 크게 실림" : volRatio <= 0.6 ? " — 한산함" : " — 평균 수준"}`,
    ...divergence(d, r.slice(-d.length), P),
  ];

  // 시나리오와 손익비
  const rrNow = S1 < price && R1 > price ? (R1 - price) / (price - S1) : null;
  const scenarios = {
    bull: { trigger: rp(R1), target: rp(R2), invalid: rp(S1), rr: round((R2 - R1) / (R1 - S1)) },
    bear: { trigger: rp(S1), target: rp(S2), invalid: rp(R1), rr: round((S1 - S2) / (R1 - S1)) },
    flat: { low: rp(S1), high: rp(R1) },
    now: rrNow == null ? null : { stop: rp(S1), target: rp(R1), rr: round(rrNow), stopVolUnits: round((price - S1) / price * 100 / vol20, 1) },
  };

  // 차트용 자료 (최근 CHART_BARS 일)
  const from = Math.max(0, n - CHART_BARS);
  const chart = {
    dates: days.slice(from).map(c => iso(c.date)),
    ohlc: days.slice(from).map(c => [rp(c.open), rp(c.high), rp(c.low), rp(c.close)]),
    ma20: m20.slice(from).map(v => rp(v)), ma60: m60.slice(from).map(v => rp(v)), ma120: m120.slice(from).map(v => rp(v)),
  };

  return {
    id: meta.id, name: meta.name, code: meta.code, group: meta.group, groupName: meta.groupName, kind: meta.kind,
    market: meta.market || null, dp: meta.dp, unit: meta.unit || "", source: SOURCES[meta.source].label, dayWord,
    date: iso(days[i].date), close: rp(price), bars: n, firstDate: iso(days[0].date),
    change: { d1: ret(1), d1pt: rp(price - close[i - 1]), d5: ret(5), d20: ret(20), d60: ret(60),
      ytd: prevYearEnd ? round((price / prevYearEnd.close - 1) * 100) : null },
    range52: { high: rp(hi52.high), highDate: iso(hi52.date), low: rp(lo52.low), lowDate: iso(lo52.date), fromHigh: round((price / hi52.high - 1) * 100), fromLow: round((price / lo52.low - 1) * 100) },
    volatility: { avgAbs20: round(vol20), avgAbs5y: round(vol5y), ratio: round(vol20 / vol5y, 1) },
    trend: { week: { verdict: tW.verdict, reasons: tW.reasons }, day: { verdict: tD.verdict, reasons: tD.reasons } },
    forecast, levels, indicators, scenarios, chart, warnings,
    log: log ? { started: log.entries.length ? log.entries[0].d : null, total: log.entries.length, ...scoreOf(log.entries), recent: log.entries.slice(-LOG_TAIL) } : null,
  };
}

/* ---------- 예측 기록과 채점 ----------
   새 일봉이 생긴 날마다 그날의 예측을 한 줄 적어 둔다. 한 번 적은 예측은 고치지 않는다.
   기한(4주)이 지나면 실제 결과를 옆에 적는다 — 이것이 "지나고 나서 끼워 맞춘 것이 아닌" 성적표가 된다. */
function updateLog(id, days, forecast) {
  const file = path.join(LOG_DIR, id + ".json");
  const prev = readJson(file), entries = prev && Array.isArray(prev.entries) ? prev.entries : [];
  const at = new Map(days.map((c, k) => [iso(c.date), k])), n = days.length;
  let dirty = false;
  for (const e of entries) {                      // 기한이 지난 예측 채점
    if (e.end != null) continue;
    const k = at.get(e.d);
    if (k == null || k + e.h > n - 1) continue;
    let mn = Infinity; for (let j = k + 1; j <= k + e.h; j++) if (days[j].low < mn) mn = days[j].low;
    e.end = round((days[k + e.h].close / days[k].close - 1) * 100); e.min = round((mn / days[k].close - 1) * 100);
    e.in = e.end >= e.lo && e.end <= e.hi; e.crash = e.min <= -e.k;
    dirty = true;
  }
  const today = iso(days[n - 1].date);
  if (forecast && (!entries.length || entries[entries.length - 1].d < today)) {
    entries.push({ d: today, c: days[n - 1].close, h: forecast.horizons.long, lo: forecast.long.lo, hi: forecast.long.hi,
      k: forecast.crash.pct, p: forecast.crash.prob, b: forecast.crash.base, sig: forecast.signals.filter(s => s.active).map(s => s.key) });
    dirty = true;
  }
  if (dirty) { fs.mkdirSync(LOG_DIR, { recursive: true }); fs.writeFileSync(file, JSON.stringify({ id, entries }) + "\n"); }
  return { entries, dirty };
}
// 채점된 예측의 성적: 범위 적중률(목표 80%), 급락 확률 예측의 평균과 실제 빈도, 오차(낮을수록 좋음)와 '평소 빈도만 말했을 때'의 오차
function scoreOf(entries) {
  const s = entries.filter(e => e.end != null);
  if (!s.length) return { scored: 0 };
  const avg = f => s.reduce((a, e) => a + f(e), 0) / s.length;
  return { scored: s.length, inRange: round(avg(e => (e.in ? 1 : 0)) * 100, 1), crashPredicted: round(avg(e => e.p), 1), crashActual: round(avg(e => (e.crash ? 1 : 0)) * 100, 1),
    brier: round(avg(e => (e.p / 100 - (e.crash ? 1 : 0)) ** 2), 4), brierBase: round(avg(e => (e.b / 100 - (e.crash ? 1 : 0)) ** 2), 4) };
}

// 상황판 한 줄 요약
function summarize(a) {
  const f = a.forecast;
  return {
    id: a.id, name: a.name, code: a.code, market: a.market, dp: a.dp, unit: a.unit,
    date: a.date, close: a.close, d1: a.change.d1, d5: a.change.d5, d20: a.change.d20, ytd: a.change.ytd, fromHigh: a.range52.fromHigh,
    week: a.trend.week.verdict, day: a.trend.day.verdict,
    fc: f ? { lo: f.long.lo, hi: f.long.hi, loPrice: f.long.loPrice, hiPrice: f.long.hiPrice, crash: f.crash.prob, base: f.crash.base, ratio: f.crash.ratio, pass: f.crash.pass,
      volRatio: f.volRatio, signals: f.signals.filter(s => s.active).map(s => ({ key: s.key, name: s.name, pass: s.pass, excess: s.enough ? s.excess : null })) } : null,
    warn: a.warnings.length,
  };
}

/* ---------- 실행 ---------- */
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return null; } };
const safeId = s => s.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");

(async () => {
  const watch = readJson(WATCH);
  if (!watch || !Array.isArray(watch.groups)) throw new Error(`${WATCH} 를 읽지 못했습니다 (형식 오류)`);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const only = process.env.ONLY ? process.env.ONLY.split(",") : null;   // 시험용: ONLY=kr-index,kr-stock
  const indexFile = path.join(OUT_DIR, "index.json");
  const prevIndex = readJson(indexFile);
  const prevGroup = key => ((prevIndex && prevIndex.groups) || []).find(g => g.key === key);
  const prevItem = id => { for (const g of (prevIndex && prevIndex.groups) || []) for (const it of g.items) if (it.id === id) return it; return null; };

  const out = { generatedAt: new Date().toISOString(),
    note: "규칙 기반 계산이며 매매 추천이 아닙니다. 지수는 배당을 뺀 가격 지수, 종목은 배당을 뺀 수정주가, 코인은 바이낸스 USDT 가격 기준입니다.", groups: [] };
  const seen = new Set(), failed = [], lines = [], allEntries = [], practice = new Map();
  let ok = 0, changed = 0;

  for (const g of watch.groups) {
    const year = g.year || 250, horizons = year === 365 ? [14, 28] : [10, 20], crashPct = g.crash || (g.kind === "index" ? 10 : 15);
    const metas = g.items.map(it => ({ ...it, id: it.id || safeId(it.code), group: g.key, groupName: g.name, kind: g.kind, source: g.source,
      dp: it.dp != null ? it.dp : g.dp, unit: it.unit != null ? it.unit : (g.unit || ""), year }));
    for (const meta of metas) { if (seen.has(meta.id)) throw new Error(`${WATCH}: id "${meta.id}" 가 두 번 나옵니다`); seen.add(meta.id); }
    if (only && !only.includes(g.key)) { const p = prevGroup(g.key); if (p) out.groups.push(p); continue; }
    const group = { key: g.key, name: g.name, kind: g.kind, source: SOURCES[g.source] ? SOURCES[g.source].label : g.source, unit: g.unit || "",
      dayWord: year === 365 ? "일" : "거래일", horizons, crashPct, model: null, score: { scored: 0 }, items: [] };
    out.groups.push(group);

    // 1) 묶음의 시세를 모두 받는다
    const loaded = new Map();
    for (const meta of metas) {
      try {
        if (!SOURCES[g.source]) throw new Error(`알 수 없는 source "${g.source}"`);
        const { rows, warnings } = clean(meta, await fetchRows(g.source, meta.code));
        loaded.set(meta.id, { rows, warnings, f: featurize(rows, year, horizons) });
        if (PRACTICE_IDS.includes(meta.id)) practice.set(meta.id, { id: meta.id, name: meta.name, group: g.name, source: SOURCES[g.source].label, unit: meta.unit, dp: meta.dp,
          rows: rows.slice(-PRACTICE_BARS).map(c => [iso(c.date), round(c.open, meta.dp), round(c.high, meta.dp), round(c.low, meta.dp), round(c.close, meta.dp), +(+c.volume).toPrecision(4)]) });
      } catch (e) { loaded.set(meta.id, { error: e.message }); }
      if (!process.env.CACHE_DIR) await sleep(250);
    }
    // 2) 묶음 전체의 과거로 예측 모델을 만들고 검증한다 (같은 묶음은 자료를 합쳐 쓴다)
    const feats = [...loaded.values()].filter(x => x.f).map(x => x.f);
    const model = buildModel(feats, crashPct);
    if (model) {
      group.model = { validation: model.validation, signals: model.signals, baseline: model.baseline };
      const v = model.validation;
      console.log(`[${g.name}] 검증 ${v.from}~${v.to} · 급락(-${crashPct}%) 예측 개선 ${pct(v.crash.skill)} [${pct(v.crash.skillLo)} ~ ${pct(v.crash.skillHi)}] ${v.crash.pass ? "통과" : "미통과"} · 범위 포함률 ${v.range.cover20}%`);
    } else console.log(`[${g.name}] 자료가 부족해 예측 모델을 만들지 못했습니다`);

    // 3) 항목별 분석 + 예측 기록
    const groupEntries = [];
    for (const meta of metas) {
      const file = path.join(OUT_DIR, meta.id + ".json"), L = loaded.get(meta.id);
      try {
        if (L.error) throw new Error(L.error);
        // 예측 기록을 먼저 갱신한다(오늘 예측을 적으려면 예측값이 필요하므로 분석을 두 번에 나눠 하지 않고, 기록 없이 한 번 계산한 뒤 붙인다)
        const draft = analyze(meta, L.rows, L.warnings, L.f, model, null);
        const log = updateLog(meta.id, L.rows, draft.forecast);
        if (log.dirty) changed++;
        const a = { ...draft, log: { started: log.entries.length ? log.entries[0].d : null, total: log.entries.length, ...scoreOf(log.entries), recent: log.entries.slice(-LOG_TAIL) } };
        groupEntries.push(...log.entries); allEntries.push(...log.entries);
        const text = JSON.stringify(a) + "\n";
        if (process.env.FORCE || !fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) { fs.writeFileSync(file, text); changed++; }
        group.items.push(summarize(a));
        ok++;
        const fcTxt = a.forecast ? `${a.forecast.horizons.long}${a.dayWord} 범위 ${pct(a.forecast.long.lo)} ~ ${pct(a.forecast.long.hi)} | 급락 위험 ${a.forecast.crash.prob}%${a.forecast.crash.pass ? "" : "(미검증)"}` : "예측 없음 | -";
        const line = `${g.name} | ${a.name} | ${mkFmt(meta.dp)(a.close)} | ${a.date} | ${pct(a.change.d1, 2)} | ${fcTxt} | 일봉 ${L.rows.length}개${L.warnings.length ? " | 경고 " + L.warnings.length : ""}`;
        lines.push(line); console.log(line);
      } catch (e) {
        // 하나가 실패해도 나머지는 계속한다. 직전 결과가 있으면 그대로 두고 "갱신 실패" 표시만 붙인다.
        failed.push(`${meta.name}(${meta.code}): ${e.message}`);
        console.error(`실패 — ${meta.name}(${meta.code}): ${e.message}`);
        const p = prevItem(meta.id);
        group.items.push(p && p.close != null && fs.existsSync(file) ? { ...p, error: e.message } : { id: meta.id, name: meta.name, code: meta.code, market: meta.market || null, error: e.message });
      }
    }
    group.score = { entries: groupEntries.length, ...scoreOf(groupEntries) };
  }
  // 채점 종합 — ONLY 로 건너뛴 묶음은 직전 값이 그대로 남으므로 전체 합계는 묶음별 원자료가 있을 때만 다시 계산한다
  if (!only) { const ds = allEntries.map(e => e.d).sort(); out.score = { since: ds[0] || null, entries: allEntries.length, ...scoreOf(allEntries) }; }
  else out.score = (prevIndex && prevIndex.score) || { since: null, entries: 0, scored: 0 };

  // 차트 연습장용 일봉. 이번에 받지 못한 항목(조회 실패·ONLY 로 건너뜀)은 직전 파일의 것을 그대로 둔다.
  {
    const file = path.join(OUT_DIR, PRACTICE_FILE), prev = readJson(file);
    const assets = PRACTICE_IDS.map(id => practice.get(id) || ((prev && prev.assets) || []).find(a => a.id === id)).filter(Boolean);
    const text = JSON.stringify({ note: "차트 연습장(practice.html)용 완성 일봉. 줄마다 [날짜, 시가, 고가, 저가, 종가, 거래량].", assets }) + "\n";
    if (assets.length && (process.env.FORCE || !fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text)) { fs.writeFileSync(file, text); console.log(`연습장 일봉 저장 — ${assets.map(a => a.name).join(", ")}`); }
  }

  // 목록에서 빠진 종목의 파일은 지운다 (예측 기록 market/log/ 은 남겨 둔다)
  for (const f of fs.readdirSync(OUT_DIR)) if (f.endsWith(".json") && f !== "index.json" && f !== PRACTICE_FILE && !seen.has(f.slice(0, -5))) { fs.unlinkSync(path.join(OUT_DIR, f)); changed++; }

  // 상황판 내용이 그대로면 파일을 건드리지 않는다 (휴일·장 마감 전에는 커밋이 생기지 않는다)
  const same = prevIndex && JSON.stringify(prevIndex.groups) === JSON.stringify(out.groups) && JSON.stringify(prevIndex.score) === JSON.stringify(out.score);
  if (process.env.FORCE || !same || changed) { fs.writeFileSync(indexFile, JSON.stringify(out) + "\n"); console.log(`저장 완료 — 성공 ${ok}개, 바뀐 파일 ${changed}개`); }
  else console.log(`새 일봉 없음 — ${OUT_DIR}/ 그대로 둠 (성공 ${ok}개)`);

  if (process.env.GITHUB_ACTIONS) {
    console.log(`::notice title=지수·종목·코인 분석::성공 ${ok}개 · 실패 ${failed.length}개 · 바뀐 파일 ${changed}개`);
    failed.slice(0, 8).forEach(f => console.log(`::warning title=갱신 실패::${f}`));
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `| 구분 | 이름 | 종가 | 기준일 | 전일비 | 예상 범위 | 급락 위험 | 자료 |\n|---|---|---|---|---|---|---|---|\n${lines.map(l => "| " + l.split(" | ").slice(0, 8).join(" | ") + " |").join("\n")}\n` +
      (failed.length ? `\n**실패 ${failed.length}개**\n\n${failed.map(f => "- " + f).join("\n")}\n` : ""));
  }
  // 절반 이상 실패하면 조용히 넘어가지 않는다
  if (failed.length && failed.length >= ok) throw new Error(`${failed.length}개 실패 (성공 ${ok}개) — ${failed[0]}`);
})().catch(e => {
  console.error(`실패: ${e.message}`);
  if (process.env.GITHUB_ACTIONS) console.log(`::error title=지수·종목·코인 분석 실패::${e.message}`);
  process.exit(1);
});
