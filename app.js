// Winterwacht — app-logica (laag 1: 5 dagen + uur voor uur, laag 2: 14-daagse pluimen, laag 3: lange termijn)
import {
  ENSEMBLES, DETERMINISTIC, HOME, summarizeEnsemble, fingerprint, compareRuns, windowMean,
  extractMembers, pct, winterScore, seasonMode, dayHighlights, monthOf, NORMAL_TX, NORMAL_TN, mergeEnsembleDays, GAP_POINTS, RUN_META, RUN_META_OPER,
} from './lib/stats.js?v=26';
import {
  LONG_MODELS, LONG_VARS, longUrl, summarizeLong, longFingerprint, compareLong, longScore, winterMean,
} from './lib/longrange.js?v=26';
import {
  HOURLY_VARS, HOURLY_VARS_MIN, HOURLY_MODELS, HOURLY_ENS, HOURLY_ENS_EC, buildSteps, localHourKey, hourlyHeadline, compass, addDays,
} from './lib/hourly.js?v=26';
import { initRadar, radarLocation, radarRefresh, radarResize } from './lib/radar.js?v=26';
import { initRunFilm, setRunFilm, stopRunFilm } from './lib/runfilm.js?v=26';
import { outlook } from './lib/outlook.js?v=26';
import { initRain, setRain, rainVisible, rainFromSteps } from './lib/rainfx.js?v=26';
import { initMaps } from './lib/maps.js?v=26';
import { initGame } from './lib/game.js?v=26';
import { initObs } from './lib/obs.js?v=26';
import { initStrat } from './lib/strat.js?v=26';

const API = 'https://api.open-meteo.com/v1/forecast';
const ENS = 'https://ensemble-api.open-meteo.com/v1/ensemble';
const GEO = 'https://geocoding-api.open-meteo.com/v1/search';
const TZ = 'Europe/Amsterdam';
const $ = (id) => document.getElementById(id);

// ---------- opslag (veilig, werkt ook als het niet mag) ----------
const store = {
  get(k, f) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : f; } catch { return f; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* geen opslag */ } },
};

const state = {
  home: store.get('ww.home', { ...HOME }),
  loc: null,
  model: 'aifs',
  view: store.get('ww.view', 'now'),
  config: { locations: [HOME] },
  history: null, // archief van de GitHub Action voor deze locatie
  ens: {},       // cache van live ensemble-data per model
};
state.loc = state.home;

// ---------- data ophalen ----------
async function getJSON(url, timeoutMs = 25000) {
  // Een hangend verzoek mag de hele app niet blokkeren
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  try { res = await fetch(url, { signal: ctl.signal }); } catch (e) {
    const err = new Error(e.name === 'AbortError' ? 'geen antwoord binnen 25 seconden' : 'geen verbinding'); err.status = 0; throw err;
  } finally { clearTimeout(to); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) { const e = new Error(body.reason || `HTTP ${res.status}`); e.status = res.status; throw e; }
  return body;
}

async function fetchDeterministic(loc) {
  const base = 'temperature_2m_max,temperature_2m_min,snowfall_sum,precipitation_sum,weather_code';
  const sets = [`${base},precipitation_hours,wind_gusts_10m_max`, base];
  const out = {};
  state.detErrors = [];
  await Promise.all(DETERMINISTIC.map(async (m) => {
    for (const id of m.ids) {
      for (const daily of sets) {
        try {
          const d = await getJSON(`${API}?latitude=${loc.lat}&longitude=${loc.lon}&daily=${daily}&models=${id}&forecast_days=6&timezone=${encodeURIComponent(TZ)}`);
          // Alleen bruikbaar als er echt temperaturen in zitten (AIFS levert sinds okt. 2026 soms lege dagwaarden)
          if (!d.daily?.temperature_2m_max?.some((v) => v != null)) { state.detErrors.push(`${m.label}: lege dagwaarden`); return; }
          out[m.key] = d.daily; return;
        } catch (e) {
          if (e.status !== 400) { state.detErrors.push(`${m.label}: ${e.message}`); return; }
        }
      }
    }
  }));
  return out;
}

async function fetchEnsemble(loc, key) {
  const model = ENSEMBLES.find((m) => m.key === key);
  const cacheKey = `${key}@${loc.lat.toFixed(3)},${loc.lon.toFixed(3)}`;
  const hit = state.ens[cacheKey];
  if (hit && Date.now() - hit.t < 20 * 60e3) return hit.v;
  const varSets = [
    'temperature_2m,temperature_850hPa,snowfall,precipitation',
    'temperature_2m,temperature_850hPa,precipitation',
    'temperature_2m,snowfall,precipitation',
    'temperature_2m,precipitation',
  ];
  let last;
  for (const id of model.ids) {
    for (const vars of varSets) {
      try {
        const data = await getJSON(`${ENS}?latitude=${loc.lat}&longitude=${loc.lon}&hourly=${vars}&models=${id}&forecast_days=15&timezone=${encodeURIComponent(TZ)}`);
        const v = { data, id, dates: summarizeEnsemble(data), fp: fingerprint(data), fetched: new Date().toISOString() };
        state.ens[cacheKey] = { t: Date.now(), v };
        return v;
      } catch (e) { last = e; if (e.status !== 400) throw e; }
    }
  }
  throw last;
}

// ---------- run-tijden ----------
// Open-Meteo zet per dataset een meta.json neer met het tijdstip van de laatste run.
async function fetchRunTime(datasets, ens) {
  state.runMeta = state.runMeta || {};
  for (const ds of datasets || []) {
    const hit = state.runMeta[ds];
    if (hit && Date.now() - hit.t < 10 * 60e3) { if (hit.v) return hit.v; continue; }
    let v = null;
    for (const host of ens ? ['ensemble-api.open-meteo.com', 'api.open-meteo.com'] : ['api.open-meteo.com', 'ensemble-api.open-meteo.com']) {
      try {
        const m = await getJSON(`https://${host}/data/${ds}/static/meta.json`, 8000);
        if (m.last_run_initialisation_time) { v = m.last_run_initialisation_time * 1000; break; }
      } catch { /* volgende */ }
    }
    state.runMeta[ds] = { t: Date.now(), v };
    if (v) return v;
  }
  return null;
}

// Run van een live opgehaalde pluim: metadata, anders het archief als het om dezelfde data gaat
async function ensRunTime(key, live) {
  if (!live) return null;
  if (live.run === undefined) {
    let ms = await fetchRunTime(RUN_META[live.id], true).catch(() => null);
    if (!ms) {
      const same = state.history?.models?.[key]?.runs?.find((r) => r.fp === live.fp && r.run && !r.estimated);
      if (same) ms = new Date(same.run).getTime();
    }
    live.run = ms;
  }
  return live.run;
}
async function operRunTime(oper) {
  if (!oper) return null;
  if (oper.run === undefined) oper.run = await fetchRunTime(RUN_META_OPER[oper.id], false).catch(() => null);
  return oper.run;
}
const MONTHS_SHORT = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
function runStamp(ms, withDay = true) {
  if (!ms) return null;
  const d = new Date(ms);
  const hh = `${String(d.getUTCHours()).padStart(2, '0')}z`;
  return withDay ? `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS_SHORT[d.getUTCMonth()]} ${hh}` : hh;
}
// Oper-tijd kort tonen als hij op dezelfde dag valt als de pluim
function operStamp(ensMs, operMs) {
  if (!operMs) return null;
  return ensMs && new Date(ensMs).toISOString().slice(0, 10) === new Date(operMs).toISOString().slice(0, 10) ? runStamp(operMs, false) : runStamp(operMs);
}

// Operationele run (de 'oper') bij een pluim: alleen T2m en T850, per uur, zelfde tijdas als de pluim.
async function fetchOper(loc, key) {
  const model = ENSEMBLES.find((m) => m.key === key);
  if (!model?.oper) return null;
  const cacheKey = `oper.${key}@${loc.lat.toFixed(3)},${loc.lon.toFixed(3)}`;
  const hit = state.ens[cacheKey];
  if (hit && Date.now() - hit.t < 20 * 60e3) return hit.v;
  for (const id of model.oper.ids) {
    for (const vars of ['temperature_2m,temperature_850hPa', 'temperature_2m']) {
      try {
        const d = await getJSON(`${API}?latitude=${loc.lat}&longitude=${loc.lon}&hourly=${vars}&models=${id}&forecast_days=15&timezone=${encodeURIComponent(TZ)}`);
        if (!d.hourly?.temperature_2m?.some((v) => v != null)) break; // leeg: volgende modelnaam proberen
        const v = { id, label: model.oper.label, hourly: d.hourly };
        state.ens[cacheKey] = { t: Date.now(), v };
        return v;
      } catch (e) { if (e.status !== 400) return null; }
    }
  }
  return null;
}

// Oper-waarden op de tijdstappen van de pluim leggen (op tijdstempel, niet op positie)
function operOn(times, oper, name) {
  if (!oper?.hourly?.[name]) return null;
  const map = new Map(oper.hourly.time.map((t, i) => [t, oper.hourly[name][i]]));
  const arr = times.map((t) => map.get(t) ?? null);
  return arr.some((v) => v != null) ? arr : null;
}

// Verschil oper min pluimgemiddelde over dag 8–14 (uren waar beide bestaan)
function operGap(times, members, oper) {
  if (!oper) return null;
  const start = new Date(times[0].slice(0, 10) + 'T00:00:00Z').getTime();
  let sum = 0, n = 0;
  times.forEach((t, i) => {
    const day = Math.floor((new Date(t.slice(0, 10) + 'T00:00:00Z').getTime() - start) / 864e5);
    if (day < 7 || day > 13 || oper[i] == null) return;
    const col = members.map((m) => m[i]).filter((x) => x != null);
    if (!col.length) return;
    sum += oper[i] - col.reduce((a, x) => a + x, 0) / col.length; n++;
  });
  return n >= 8 ? Math.round((sum / n) * 10) / 10 : null;
}
const OPER_COLOR = '#8ef0c9';
const AIGFS_COLOR = '#ffb867';

// ---------- AI-check: AIFS en AIGFS (twee onafhankelijke AI-modellen) ----------
// Per lokale datum: gemiddelde T2m en T850 uit de uurreeks (null-veilig; AI-modellen rekenen in 6-uursstappen).
function dailyMeans(oper) {
  const h = oper?.hourly;
  if (!h?.time) return {};
  const out = {};
  h.time.forEach((t, i) => {
    const d = t.slice(0, 10);
    const o = out[d] || (out[d] = { t2: [], t8: [] });
    if (h.temperature_2m?.[i] != null) o.t2.push(h.temperature_2m[i]);
    if (h.temperature_850hPa?.[i] != null) o.t8.push(h.temperature_850hPa[i]);
  });
  const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  for (const d of Object.keys(out)) out[d] = { t2: out[d].t2.length >= 3 ? avg(out[d].t2) : null, t8: out[d].t8.length >= 3 ? avg(out[d].t8) : null };
  return out;
}
function aiCheckHTML(aifs, aigfs) {
  if (!aifs || !aigfs) return `<p class="note">AI-check: ${!aifs ? 'AIFS' : 'AIGFS'} is nu niet beschikbaar.</p>`;
  const A = dailyMeans(aifs), G = dailyMeans(aigfs);
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: TZ });
  const days = Object.keys(A).filter((d) => d >= today && G[d]).sort();
  // anomalie dag 8–14 t.o.v. de normale daggemiddelde temperatuur
  const anom = (M) => {
    const v = days.slice(7, 14).map((d) => { const m = monthOf(d) - 1; return M[d]?.t2 == null ? null : M[d].t2 - (NORMAL_TX[m] + NORMAL_TN[m]) / 2; }).filter((x) => x != null);
    return v.length >= 4 ? v.reduce((s, x) => s + x, 0) / v.length : null;
  };
  const aA = anom(A), aG = anom(G);
  const cold = days.slice(2, 15).filter((d) => A[d].t8 != null && G[d].t8 != null && A[d].t8 <= -5 && G[d].t8 <= -5);
  const f = (a) => (a == null ? '?' : `${a < 0 ? '−' : '+'}${nl(Math.abs(a).toFixed(1))}°`);
  let cls = 'mix', verdict;
  if (aA == null || aG == null) verdict = 'Nog te weinig gezamenlijke dagen om te vergelijken.';
  else if (aA <= -1 && aG <= -1) { cls = 'cold'; verdict = 'Beide AI-modellen zien dag 8–14 kouder dan normaal: een sterker koudesignaal dan één model alleen.'; }
  else if (aA >= 1 && aG >= 1) { cls = 'warm'; verdict = 'Beide AI-modellen zien dag 8–14 zachter dan normaal.'; }
  else if ((aA <= -1 && aG >= 1) || (aA >= 1 && aG <= -1)) verdict = 'De AI-modellen spreken elkaar tegen voor dag 8–14: nog geen betrouwbaar signaal.';
  else verdict = 'Geen duidelijk gezamenlijk signaal voor dag 8–14.';
  const coldTxt = cold.length
    ? `Samen T850 ≤ −5°: ${cold.map((d) => `${DAYS[new Date(d + 'T12:00:00Z').getUTCDay()]} ${Number(d.slice(8))}`).join(', ')}.`
    : 'Geen dagen waarop beide T850 ≤ −5° geven.';
  return `<div class="aicheck ${cls}"><b>AI-check</b> <span class="chip">AIFS ${f(aA)}</span><span class="chip g">AIGFS ${f(aG)}</span>`
    + `<p>${verdict} ${coldTxt}</p><p class="note">Afwijking = dag 8–14 gemiddeld t.o.v. normaal (enkele runs, AIFS single en AIGFS).</p></div>`;
}

async function loadConfigAndHistory() {
  try { state.config = await getJSON(`config.json?t=${Date.now()}`); } catch { /* standaard blijft */ }
  const match = state.config.locations.find((l) => distKm(l, state.loc) < 10);
  state.history = null;
  if (match) {
    try { state.history = await getJSON(`data/history/${match.id}.json?t=${Date.now()}`); } catch { /* nog geen archief */ }
  }
  state.longArchive = null;
  if (match) {
    try { state.longArchive = await getJSON(`data/longrange/${match.id}.json?t=${Date.now()}`); } catch { /* nog geen archief */ }
  }
  try { state.status = await getJSON(`data/status.json?t=${Date.now()}`); } catch { state.status = null; }
  try { state.strat = await getJSON(`data/strat.json?t=${Date.now()}`); } catch { state.strat = null; }
}

function distKm(a, b) {
  const R = 6371, toR = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toR, dLon = (b.lon - a.lon) * toR;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

// Lokale run-geschiedenis voor plekken zonder archief (bijv. tijdelijke thuislocatie)
function localHistKey(key) { return `ww.hist.${state.loc.lat.toFixed(2)},${state.loc.lon.toFixed(2)}.${key}`; }
function runsFor(key, live) {
  let runs = [];
  if (state.history?.models?.[key]?.runs) runs = state.history.models[key].runs.slice();
  else {
    runs = store.get(localHistKey(key), []);
  }
  if (live) {
    const liveRun = { fp: live.fp, fetched: live.fetched, dates: live.dates, live: true };
    const keys = Object.keys(live.dates).sort();
    liveRun.w17 = windowMean(live.dates, 0, 6, keys[0]);
    liveRun.w814 = windowMean(live.dates, 7, 13, keys[0]);
    if (!runs.length || runs[0].fp !== live.fp) runs.unshift(liveRun);
    if (!state.history?.models?.[key]) store.set(localHistKey(key), runs.slice(0, 16));
  }
  return runs;
}

// ---------- kleur & sfeer ----------
const STOPS = [ // temperatuur → achtergrond dagkolom
  [-12, [10, 30, 62]], [-6, [24, 70, 122]], [-1, [46, 112, 170]], [3, [80, 128, 160]],
  [8, [96, 112, 122]], [14, [110, 112, 110]], [22, [126, 112, 96]],
];
function tempRGB(t) {
  if (t == null) return [90, 100, 110];
  if (t <= STOPS[0][0]) return STOPS[0][1];
  for (let i = 1; i < STOPS.length; i++) {
    if (t <= STOPS[i][0]) {
      const [t0, c0] = STOPS[i - 1], [t1, c1] = STOPS[i];
      const f = (t - t0) / (t1 - t0);
      return c0.map((c, k) => Math.round(c + (c1[k] - c) * f));
    }
  }
  return STOPS[STOPS.length - 1][1];
}
const rgb = (c, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
const mix = (a, b, f) => a.map((x, i) => Math.round(x + (b[i] - x) * f));
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

function applyMood(score) {
  const f = score / 100;
  const root = document.documentElement.style;
  const top = mix(hex('#6a7378'), hex('#2c6aa2'), f);
  const bottom = mix(hex('#343c41'), hex('#0b2138'), f);
  root.setProperty('--sky-top', rgb(top));
  root.setProperty('--sky-bottom', rgb(bottom));
  root.setProperty('--rime', String(Math.max(0, (score - 50) / 50)));
  document.querySelector('meta[name=theme-color]').setAttribute('content', rgb(top));
  $('meterFill').style.left = `${score}%`;
  $('meterWord').textContent = score >= 80 ? 'ijzig' : score >= 60 ? 'winters' : score >= 45 ? 'fris' : score >= 30 ? 'normaal' : 'zacht';
}

// ---------- iconen ----------
function wxIcon(code, snow) {
  const s = 'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"';
  const cloud = `<path ${s} d="M8 18h9a4 4 0 0 0 .6-8 5.5 5.5 0 0 0-10.6 1.4A3.3 3.3 0 0 0 8 18Z"/>`;
  if (snow || [71, 73, 75, 77, 85, 86].includes(code)) return `<svg class="wx" viewBox="0 0 24 24" aria-label="sneeuw"><path ${s} d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9M9.5 4.5 12 6l2.5-1.5M9.5 19.5 12 18l2.5 1.5"/></svg>`;
  if (code >= 51 && code <= 67 || (code >= 80 && code <= 82) || code >= 95) return `<svg class="wx" viewBox="0 0 24 24" aria-label="regen">${cloud}<path ${s} d="M9 20.5l-1 2M13 20.5l-1 2M17 20.5l-1 2"/></svg>`;
  if (code === 45 || code === 48) return `<svg class="wx" viewBox="0 0 24 24" aria-label="mist"><path ${s} d="M4 9h16M3 13h18M5 17h14"/></svg>`;
  if (code <= 1) return `<svg class="wx" viewBox="0 0 24 24" aria-label="zonnig"><circle ${s} cx="12" cy="12" r="4"/><path ${s} d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/></svg>`;
  if (code === 2) return `<svg class="wx" viewBox="0 0 24 24" aria-label="half bewolkt"><circle ${s} cx="8" cy="8" r="3"/>${cloud}</svg>`;
  return `<svg class="wx" viewBox="0 0 24 24" aria-label="bewolkt">${cloud}</svg>`;
}

const DAYS = ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'];
const dLabel = (d, i) => (i === 0 ? 'Vandaag' : i === 1 ? 'Morgen' : DAYS[new Date(d + 'T12:00:00Z').getUTCDay()]);
const dShort = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('nl-NL', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const dLong = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const nl = (x) => String(x).replace('.', ',');
const deg = (t) => (t == null ? '–' : `${Math.round(t)}°`);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- LAAG 1 ----------
function blendDays(det, ens) {
  const base = det.knmi || det.aifs || det.ifs;
  // Terugval: geen gewone modelverwachting? Dan de datums uit de pluim (AIFS/ECMWF-ensemble).
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: TZ });
  const dates = base ? base.time : Object.keys(ens || {}).sort().filter((d) => d >= today);
  if (!dates.length) return [];
  return dates.slice(0, 5).map((date, i) => {
    const order = i <= 2 ? ['knmi', 'aifs', 'ifs'] : ['aifs', 'ifs', 'knmi'];
    const pick = (field) => {
      for (const k of order) {
        const src = det[k]; if (!src) continue;
        const j = src.time.indexOf(date);
        if (j >= 0 && src[field]?.[j] != null) return { v: src[field][j], k };
      }
      return { v: null, k: null };
    };
    const tx = pick('temperature_2m_max'), tn = pick('temperature_2m_min');
    const e = ens?.[date] || {};
    // Ontbreekt max/min, neem dan het gemiddelde van de pluim (AIFS eerst, anders ECMWF)
    const ensT = (k) => e.aifs?.[k] ?? e.ec?.[k] ?? null;
    const fromEns = tx.v == null && ensT('tx') != null;
    return {
      date, tx: tx.v ?? ensT('tx'), tn: tn.v ?? ensT('tn'), src: fromEns ? 'ens' : tx.k, fromEns,
      snow: Math.round((pick('snowfall_sum').v ?? 0) * 10) / 10,
      code: pick('weather_code').v,
      rain: pick('precipitation_sum').v, phours: pick('precipitation_hours').v, gust: pick('wind_gusts_10m_max').v,
      pSnow: e.pSnow, pFrost: e.pFrost, pIce: e.pIce,
      ec: e.ec, aifsEns: e.aifs, disagree: e.disagree, gapKinds: e.gapKinds,
    };
  });
}

function renderDay5(det, ens) {
  const days = blendDays(det, ens);
  if (!days.length) {
    $('verdict').textContent = 'Geen verwachting beschikbaar';
    const why = state.detErrors?.length ? ` Melding van de bron: ${state.detErrors.join('; ')}.` : '';
    $('verdictSub').textContent = `De weerdata kon niet worden opgehaald. Probeer het over een paar minuten opnieuw.${why}`;
    $('ribbon').innerHTML = '';
    return;
  }
  const mode = seasonMode(monthOf(days[0].date));
  const v = outlook(days, (d) => { const m = monthOf(d) - 1; return { tx: NORMAL_TX[m], tn: NORMAL_TN[m] }; });
  const allEns = days.every((d) => d.fromEns);
  // Zonder gewone modelverwachting ontbreken neerslag en weertype: dan alleen iets zeggen over de temperatuur
  const dT = (days[days.length - 1].tx ?? 0) - (days[0].tx ?? 0);
  $('verdict').textContent = allEns ? (dT <= -3 ? 'Het wordt frisser' : dT >= 3 ? 'Het wordt zachter' : 'Weinig verandering in temperatuur') : v.h;
  const ensOnly = days.filter((d) => d.fromEns).length;
  $('verdictSub').textContent = v.sub + (ensOnly
    ? ` ${ensOnly === days.length ? 'Alle dagen' : `${ensOnly} van de ${days.length} dagen`} komen nu uit het pluimgemiddelde, omdat de gewone modelverwachting even niet beschikbaar is.`
    : '');
  const score = winterScore(days.filter((d) => d.tx != null && d.tn != null));
  applyMood(score);

  $('ribbon').innerHTML = days.map((d, i) => {
    const c = tempRGB(d.tx != null && d.tn != null ? (d.tx + d.tn) / 2 : null);
    const chips = dayHighlights(d, mode).slice(0, 3).map((x) => `<span class="chip ${x.k}">${esc(x.t)}</span>`).join('');
    const probs = [];
    // AIFS leidend; ECMWF IFS ENS erachter als 'EC', amber als de twee flink verschillen
    const withEc = (txt, a, e) => `${txt} ${a}%${e != null ? ` <span class="ec${d.disagree && Math.abs(a - e) >= GAP_POINTS ? ' gap' : ''}">EC ${e}%</span>` : ''}`;
    if ((d.pFrost != null && d.pFrost >= 10) || (d.ec?.pFrost ?? 0) >= 10) probs.push(withEc('vorst', d.pFrost ?? 0, d.ec?.pFrost));
    if ((d.pSnow != null && d.pSnow >= 10) || (d.ec?.pSnow ?? 0) >= 10) probs.push(withEc('sneeuw', d.pSnow ?? 0, d.ec?.pSnow));
    return `<li class="day" data-date="${d.date}" title="Tik voor de uurverwachting" style="--day-bg:${rgb(c, 0.55)}">
      <span class="dname">${dLabel(d.date, i)}</span>
      <span class="ddate">${dShort(d.date)}</span>
      ${wxIcon(d.code, d.snow >= 0.3)}
      <span class="tx" aria-label="maximum">${deg(d.tx)}</span>
      <span class="tn" aria-label="minimum">${deg(d.tn)}</span>
      <span class="chips">${chips}</span>
      ${probs.length ? `<span class="prob">${probs.join('<br>')}</span>` : ''}
    </li>`;
  }).join('');

  // modeltabel
  const rows = [['knmi', 'KNMI'], ['aifs', 'AIFS'], ['ifs', 'ECMWF']].filter(([k]) => det[k]);
  $('modelTable').innerHTML = `<thead><tr><th>Max / min</th>${days.map((d, i) => `<th>${dLabel(d.date, i)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(([k, name]) => `<tr><td>${name}</td>${days.map((d) => {
      const j = det[k].time.indexOf(d.date);
      if (j < 0 || det[k].temperature_2m_max[j] == null) return '<td>–</td>';
      const sn = det[k].snowfall_sum?.[j];
      return `<td><span class="num">${deg(det[k].temperature_2m_max[j])}/${deg(det[k].temperature_2m_min[j])}</span>${sn >= 0.3 ? `<br><small>${nl(Math.round(sn * 10) / 10)} cm</small>` : ''}</td>`;
    }).join('')}</tr>`).join('')}</tbody>`;

  // Ensembles naast elkaar: gemiddelde van de pluim en de kansen, AIFS tegen ECMWF IFS ENS
  const hasEc = days.some((d) => d.ec), hasAifs = days.some((d) => d.aifsEns);
  if (hasEc) {
    const cell = (v) => (v == null ? '–' : `${v}%`);
    const ensRow = (name, f) => `<tr class="ensrow"><td>${name}</td>${days.map((d) => `<td>${f(d)}</td>`).join('')}</tr>`;
    const tmp = (o) => (o?.tx == null ? '–' : `<span class="num">${deg(o.tx)}/${deg(o.tn)}</span>`);
    const probRows = [['pFrost', 'Vorst'], ['pIce', 'IJsdag'], ['pSnow', 'Sneeuw']]
      .filter(([k]) => days.some((d) => (d.aifsEns?.[k] ?? 0) >= 5 || (d.ec?.[k] ?? 0) >= 5))
      .flatMap(([k, n]) => (hasAifs ? [ensRow(`${n}kans AIFS`, (d) => cell(d.aifsEns?.[k])), ensRow(`${n}kans ECMWF`, (d) => `<span class="${d.disagree && d.gapKinds?.includes(n.toLowerCase()) ? 'gapv' : ''}">${cell(d.ec?.[k])}</span>`)] : [ensRow(`${n}kans ECMWF`, (d) => cell(d.ec?.[k]))]));
    $('modelTable').innerHTML += `<tbody class="ensbody">
      ${hasAifs ? ensRow('AIFS-pluim (gem.)', (d) => tmp(d.aifsEns)) : ''}${ensRow('ECMWF-pluim (gem.)', (d) => tmp(d.ec))}${probRows.join('')}</tbody>`;
  }

  startSnow(days.some((d) => d.snow >= 0.3 || (d.pSnow ?? 0) >= 30));
}

// ---------- LAAG 1b: uur voor uur ----------
async function fetchHourly(loc) {
  const base = `latitude=${loc.lat}&longitude=${loc.lon}&forecast_days=6&timezone=${encodeURIComponent(TZ)}`;
  const tryModel = async (ids, url) => {
    for (const id of ids) {
      for (const vars of [HOURLY_VARS, HOURLY_VARS_MIN]) {
        try { return await getJSON(`${url}?${base}&hourly=${vars}&models=${id}`); } catch (e) { if (e.status !== 400) return null; }
      }
    }
    return null;
  };
  const tryEns = async () => {
    for (const id of HOURLY_ENS.ids) {
      try { return await getJSON(`${ENS}?${base}&hourly=precipitation,snowfall&models=${id}`); } catch (e) { if (e.status !== 400) return null; }
    }
    return null;
  };
  const tryEnsEc = async () => {
    for (const id of HOURLY_ENS_EC.ids) {
      try { return await getJSON(`${ENS}?${base}&hourly=precipitation,snowfall&models=${id}`); } catch (e) { if (e.status !== 400) return null; }
    }
    return null;
  };
  const [knmi, ecmwf, ens, ensEc] = await Promise.all([tryModel(HOURLY_MODELS.knmi.ids, API), tryModel(HOURLY_MODELS.ecmwf.ids, API), tryEns(), tryEnsEc()]);
  const ref = knmi || ecmwf;
  if (!ref) return null;
  const nowKey = localHourKey(Date.now(), ref.utc_offset_seconds ?? 0);
  return { steps: buildSteps({ knmi: knmi?.hourly, ecmwf: ecmwf?.hourly, ens: ens?.hourly, ensEc: ensEc?.hourly, nowKey }), hasEns: !!ens, hasEnsEc: !!ensEc, hasKnmi: !!knmi, hasEcmwf: !!ecmwf };
}

// Weericoon per uur, met maan 's nachts en natte sneeuw/ijzel apart
function hourIcon(s, cx, cy) {
  const st = 'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"';
  const cloud = `<path ${st} d="M8 17h9a4 4 0 0 0 .6-8 5.5 5.5 0 0 0-10.6 1.4A3.3 3.3 0 0 0 8 17Z"/>`;
  const moon = (x, y, r) => `<path ${st} d="M${x + r * 0.35},${y - r} a${r},${r} 0 1 0 ${r * 0.65},${r * 1.55} a${r * 0.8},${r * 0.8} 0 0 1 -${r * 0.65},-${r * 1.55}Z"/>`;
  const sun = (x, y, r) => `<circle ${st} cx="${x}" cy="${y}" r="${r}"/>` + [0, 45, 90, 135, 180, 225, 270, 315].map((a) => { const c = Math.cos(a * Math.PI / 180), sn = Math.sin(a * Math.PI / 180); return `<path ${st} d="M${x + c * (r + 2)},${y + sn * (r + 2)}L${x + c * (r + 3.6)},${y + sn * (r + 3.6)}"/>`; }).join('');
  const flake = (x, y) => `<path ${st} d="M${x},${y - 2.6}v5.2M${x - 2.3},${y - 1.3}l4.6,2.6M${x - 2.3},${y + 1.3}l4.6,-2.6"/>`;
  const drop = (x, y) => `<path ${st} d="M${x},${y}l-1,2"/>`;
  const night = s.isDay === 0;
  const cover = s.cloud ?? (s.code <= 1 ? 10 : s.code === 2 ? 50 : 90);
  let g;
  if (s.hz.mist) g = `<path ${st} d="M4 9h16M3 13h18M5 17h14"/>`;
  else if (s.ptype === 'sneeuw') g = `${cloud}${flake(9, 21)}${flake(16, 21)}`;
  else if (s.ptype === 'natte sneeuw') g = `${cloud}${flake(9, 21)}${drop(16, 19.5)}`;
  else if (s.ptype === 'ijzel') g = `${cloud}${drop(9, 19.5)}${drop(13, 19.5)}<path ${st} d="M15.5 21.5h4" stroke="var(--warmer)"/>`;
  else if (s.ptype === 'regen') g = `${cloud}${drop(9, 19.5)}${drop(13, 19.5)}${s.precip >= 1 * s.dur ? drop(17, 19.5) : ''}`;
  else if (cover < 25) g = night ? moon(12, 12, 6) : sun(12, 12, 4.2);
  else if (cover < 70) g = `${night ? moon(8, 8, 3.6) : sun(8, 8, 2.6)}${cloud}`;
  else g = cloud;
  return `<g transform="translate(${cx - 12},${cy - 12})" class="hicon">${g}</g>`;
}

const PCOL = { regen: '#7cc8ff', 'natte sneeuw': '#c7c3ff', sneeuw: '#ffffff', ijzel: '#ff8a6b' };
const HZ_TXT = { ijzel: 'ijzel', sneeuw: 'gladheid door sneeuw', opvriezing: 'opvriezing natte weg', rijp: 'rijp' };

function hourlySVG(steps) {
  const CW = 46, W = steps.length * CW;
  const Y = { day: 13, hour: 32, icon: 54, tTop: 84, tBot: 172, pTop: 186, pBot: 232, pop: 246, hz: 266, arrow: 290, bft: 314, kmh: 330, gust: 346 };
  const H = 356;
  const x = (i) => i * CW + CW / 2;
  const temps = steps.flatMap((s) => [s.t, s.feel]).filter((v) => v != null);
  let lo = Math.floor(Math.min(...temps)), hi = Math.ceil(Math.max(...temps));
  if (hi - lo < 6) { const m = (hi + lo) / 2; lo = Math.floor(m - 3); hi = Math.ceil(m + 3); }
  const ty = (t) => Y.tTop + (1 - (t - lo) / (hi - lo)) * (Y.tBot - Y.tTop);
  const intens = steps.map((s) => (s.precip || 0) / s.dur);
  const pMax = Math.max(1.5, ...intens);
  const py = (mmh) => Math.max(mmh > 0 ? 2 : 0, (Math.sqrt(mmh) / Math.sqrt(pMax)) * (Y.pBot - Y.pTop));

  let bg = '', g = '';
  steps.forEach((s, i) => {
    const x0 = i * CW;
    if (s.isDay === 0) bg += `<rect x="${x0}" y="${Y.hour - 14}" width="${CW}" height="${H - Y.hour + 14}" fill="rgba(4,12,24,.16)"/>`;
    if (s.t != null && s.t <= 0) bg += `<rect x="${x0}" y="${Y.tTop - 8}" width="${CW}" height="${Y.tBot - Y.tTop + 16}" fill="rgba(169,220,255,${s.t <= -5 ? 0.24 : 0.13})"/>`;
    // dag- en modelscheiding
    const newDay = i === 0 || s.date !== steps[i - 1].date;
    const newSrc = i > 0 && s.dur !== steps[i - 1].dur;
    if (newDay || newSrc) {
      if (i > 0) g += `<line x1="${x0}" x2="${x0}" y1="${Y.day + 6}" y2="${H}" stroke="var(--ink)" stroke-opacity="${newDay ? 0.35 : 0.2}" ${newSrc && !newDay ? 'stroke-dasharray="3 3"' : ''}/>`;
    }
    if (newDay) {
      const wd = DAYS[new Date(s.date + 'T12:00:00Z').getUTCDay()];
      g += `<text x="${x0 + 5}" y="${Y.day}" font-size="11.5" font-weight="700" fill="var(--ink)">${i === 0 ? 'Nu' : `${wd} ${Number(s.date.slice(8))}`}</text>`;
    }
    if (newSrc) g += `<text x="${x0 + (newDay ? 52 : 5)}" y="${Y.day}" font-size="10" fill="var(--frost)">${s.src === 'ecmwf' ? 'ECMWF' : 'KNMI'} · per ${s.dur} uur →</text>`;
    // uur
    g += `<text x="${x(i)}" y="${Y.hour}" text-anchor="middle" font-size="11" fill="var(--ink-soft)">${String(s.hour).padStart(2, '0')}</text>`;
    g += hourIcon(s, x(i), Y.icon);
    // temperatuurlabel
    if (s.t != null) g += `<text x="${x(i)}" y="${ty(s.t) - 9}" text-anchor="middle" font-size="13" font-weight="600" class="hnum" fill="${s.t <= 0 ? 'var(--frost)' : 'var(--ink)'}">${Math.round(s.t)}°</text>`;
    // neerslagstaaf
    if (s.precip >= 0.05) {
      const h = py(intens[i]), col = PCOL[s.ptype] || PCOL.regen;
      const op = s.pop == null ? 0.85 : 0.35 + 0.6 * (s.pop / 100);
      g += `<rect x="${x0 + 9}" y="${Y.pBot - h}" width="${CW - 18}" height="${h}" rx="2" fill="${col}" fill-opacity="${op.toFixed(2)}"/>`;
      g += `<text x="${x(i)}" y="${Y.pBot - h - 4}" text-anchor="middle" font-size="10" fill="var(--ink)">${nl(s.precip >= 10 ? Math.round(s.precip) : s.precip.toFixed(1))}</text>`;
    }
    // kans
    if (s.pop != null) g += `<text x="${x(i)}" y="${Y.pop}" text-anchor="middle" font-size="10" fill="${s.pop >= 50 ? 'var(--ink)' : 'var(--ink-soft)'}" ${s.pop >= 50 ? 'font-weight="700"' : ''}>${s.pop}%</text>`;
    // gladheid / mist
    const marks = [];
    if (s.hz.glad) marks.push(`<g transform="translate(${x(i) - 7},${Y.hz - 10})" class="hz ${s.hz.glad === 'rijp' ? 'soft' : 'hard'}"><path d="M7 1v12M1.8 4l10.4 6M1.8 10l10.4-6M5 2.3 7 3.6l2-1.3M5 11.7 7 10.4l2 1.3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></g>`);
    if (s.hz.mist) marks.push(`<g transform="translate(${x(i) - 7},${Y.hz - 9})" class="hz mist"><path d="M1 3h12M0 7h14M2 11h10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></g>`);
    if (marks.length === 2) { g += marks[0].replace(`translate(${x(i) - 7},`, `translate(${x(i) - 15},`) + marks[1].replace(`translate(${x(i) - 7},`, `translate(${x(i) + 1},`); }
    else g += marks.join('');
    // wind: pijl wijst de stroomrichting aan
    if (s.dir != null) g += `<g transform="translate(${x(i)},${Y.arrow}) rotate(${(s.dir + 180) % 360})"><path d="M0 -8 L4.5 5 L0 2.4 L-4.5 5 Z" fill="var(--ink)" fill-opacity="${s.bft >= 6 ? 1 : 0.8}"/></g>`;
    if (s.bft != null) g += `<text x="${x(i)}" y="${Y.bft}" text-anchor="middle" font-size="15" class="hnum" font-weight="${s.bft >= 6 ? 700 : 500}" fill="${s.bft >= 7 ? 'var(--warmer)' : 'var(--ink)'}">${s.bft}</text>`;
    if (s.wind != null) g += `<text x="${x(i)}" y="${Y.kmh}" text-anchor="middle" font-size="9.5" fill="var(--ink-soft)">${s.wind}</text>`;
    if (s.gust != null) g += `<text x="${x(i)}" y="${Y.gust}" text-anchor="middle" font-size="9.5" fill="${s.gust >= 60 ? 'var(--warmer)' : 'var(--ink-soft)'}" ${s.gust >= 60 ? 'font-weight="700"' : ''}>${s.gust}</text>`;
  });
  // 0-graden lijn
  if (lo < 0 && hi > 0) g = `<line x1="0" x2="${W}" y1="${ty(0)}" y2="${ty(0)}" stroke="var(--frost)" stroke-width="1.2" stroke-dasharray="5 4" stroke-opacity=".8"/>` + g;
  // lijnen
  const path = (k) => { let d = '', pen = false; steps.forEach((s, i) => { if (s[k] == null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i)},${ty(s[k]).toFixed(1)}`; pen = true; }); return d; };
  const lines = `<path d="${path('feel')}" fill="none" stroke="var(--frost)" stroke-width="1.6" stroke-dasharray="4 3" stroke-opacity=".9"/>
    <path d="${path('t')}" fill="none" stroke="var(--ink)" stroke-width="2.4" stroke-linejoin="round"/>
    ${steps.map((s, i) => (s.t == null ? '' : `<circle cx="${x(i)}" cy="${ty(s.t).toFixed(1)}" r="2.6" fill="var(--ink)"/>`)).join('')}`;
  // bodemlijn neerslag
  const base = `<line x1="0" x2="${W}" y1="${Y.pBot}" y2="${Y.pBot}" stroke="var(--line)"/>`;
  const sel = `<rect class="hselbox" x="0" y="${Y.hour - 15}" width="${CW}" height="${H - Y.hour + 15}" rx="6" fill="rgba(255,255,255,.08)" stroke="var(--ink)" stroke-opacity=".45"/>`;
  return { svg: `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Uurverwachting: temperatuur, neerslag en wind">${bg}${sel}${base}${g}${lines}</svg>`, CW };
}

function hourDetail(s) {
  const time = `${dLong(s.date)} ${String(s.hour).padStart(2, '0')}:00`;
  const src = s.src === 'knmi' ? 'KNMI HARMONIE' : 'ECMWF IFS';
  const period = s.dur > 1 ? `in de ${s.dur} uur tot dit tijdstip` : 'in het uur tot dit tijdstip';
  const rows = [];
  rows.push(['Temperatuur', `${deg(s.t)} <small>gevoel ${deg(s.feel)} · dauwpunt ${deg(s.td)}</small>`]);
  const pr = s.precip >= 0.05 ? `${nl(s.precip.toFixed(1))} mm ${s.ptype || ''}` : 'droog';
  const altTxt = (a, b, lead) => (a != null && b != null ? ` (${lead === 'ec' ? 'ICON' : 'ECMWF'} ${b}%)` : '');
  const probs = [s.pop != null ? `kans ${s.pop}%${altTxt(s.pop, s.popLead === 'ec' ? s.popIcon : s.popEc, s.popLead)}` : null, s.pSnow != null && s.pSnow >= 10 ? `sneeuwkans ${s.pSnow}%` : null].filter(Boolean).join(' · ');
  rows.push(['Neerslag', `${pr}${s.ptype === 'sneeuw' && s.snow >= 0.1 ? ` (${nl(s.snow.toFixed(1))} cm)` : ''} <small>${period}${probs ? ` · ${probs}` : ''}</small>`]);
  rows.push(['Wind', `${compass(s.dir)} ${s.bft ?? '–'} Bft <small>${s.wind ?? '–'} km/u${s.gust != null ? ` · stoten ${s.gust} km/u` : ''}</small>`]);
  const extra = [];
  if (s.vis != null) extra.push(`zicht ${s.vis >= 10000 ? `${Math.round(s.vis / 1000)} km` : s.vis >= 1000 ? `${nl((s.vis / 1000).toFixed(1))} km` : `${Math.round(s.vis / 10) * 10} m`}`);
  if (s.ts != null) extra.push(`oppervlak ${deg(s.ts)}`);
  if (s.cloud != null) extra.push(`bewolking ${s.cloud}%`);
  if (extra.length) rows.push(['Verder', extra.join(' · ')]);
  const warn = [s.hz.glad ? HZ_TXT[s.hz.glad] : null, s.hz.mist].filter(Boolean);
  return `<p class="htime"><b>${time[0].toUpperCase() + time.slice(1)}</b> <span>${src}</span></p>
    ${warn.length ? `<p class="hwarn">${warn.map((w) => `<span>${esc(w[0].toUpperCase() + w.slice(1))}</span>`).join('')}</p>` : ''}
    <dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
}

// Uitgebreide uurtabel voor 'Nu': alles per uur op een rij
function hourTable(steps) {
  const vis = (v) => (v == null ? '–' : v >= 10000 ? `${Math.round(v / 1000)} km` : v >= 1000 ? `${nl((v / 1000).toFixed(1))} km` : `${Math.round(v / 10) * 10} m`);
  const rows = steps.map((s, i) => {
    const warn = [s.hz.glad ? HZ_TXT[s.hz.glad] : null, s.hz.mist].filter(Boolean);
    const pr = s.precip >= 0.05 ? `${nl(s.precip.toFixed(1))}<small> mm${s.ptype && s.ptype !== 'regen' ? ` ${s.ptype}` : ''}</small>` : '<span class="dim">–</span>';
    const newDay = i > 0 && s.date !== steps[i - 1].date;
    return `${newDay ? `<tr class="dsep"><td colspan="5"><span>${dLong(s.date)}</span></td></tr>` : ''}<tr data-i="${i}" class="${s.isDay === 0 ? 'nt' : ''}${s.t != null && s.t <= 0 ? ' fr' : ''}">
      <th scope="row"><span class="hcell"><span class="hh">${String(s.hour).padStart(2, '0')}</span><svg viewBox="0 0 24 24" aria-hidden="true">${hourIcon(s, 12, 12)}</svg></span></th>
      <td><b class="tnum">${deg(s.t)}</b><small>gev. ${deg(s.feel)}</small></td>
      <td>${pr}<small>${s.pop != null ? `kans ${s.pop}%` : ''}${s.popIcon != null && s.popEc != null && Math.abs(s.popIcon - s.popEc) >= 25 ? ` <span class="gapv" title="ICON ${s.popIcon}% · ECMWF ${s.popEc}%">≠</span>` : ''}</small></td>
      <td><b class="tnum"><i class="warr" style="--r:${(s.dir ?? 0) + 180}deg"></i>${s.bft ?? '–'}</b><small>${compass(s.dir)} ${s.wind ?? '–'}${s.gust != null ? ` · ${s.gust}` : ''}</small></td>
      <td class="more"><small>dauwp. ${deg(s.td)}${s.ts != null ? ` · weg ${deg(s.ts)}` : ''}</small><small>zicht ${vis(s.vis)}${s.cloud != null ? ` · ${s.cloud}%` : ''}</small></td>
    </tr>${warn.length ? `<tr class="wrow" data-i="${i}"><td></td><td colspan="4">${warn.map((w) => `<span>${esc(w[0].toUpperCase() + w.slice(1))}</span>`).join('')}</td></tr>` : ''}`;
  }).join('');
  return `<table class="htable"><thead><tr><th>Uur</th><th>Temp</th><th>Neerslag</th><th>Wind<small>Bft · km/u · stoot</small></th><th>Verder<small>dauwpunt, wegdek, zicht, bewolking</small></th></tr></thead><tbody>${rows}</tbody></table>`;
}

// Eén uurstrook-component, twee keer gebruikt: in 'Nu' (tot 06:00 morgenochtend) en in '5 dagen' (alles).
const HOURLY_NOTE = (res) => {
  const src = [res.hasKnmi ? 'KNMI HARMONIE (2 km) per uur tot 48 uur vooruit' : null, res.hasEcmwf ? 'daarna ECMWF IFS per 3 uur' : null].filter(Boolean).join(', ');
  return `${src || 'Bron niet volledig beschikbaar'}. Neerslag per uur of per 3 uur; de kans komt de eerste 48 uur uit het ${HOURLY_ENS.label} (per uur) en daarna uit het ${HOURLY_ENS_EC.label}${res.hasEns ? '' : ' (ICON nu niet beschikbaar)'}${res.hasEnsEc ? '' : ' (ECMWF nu niet beschikbaar)'}; het andere model staat tussen haakjes bij de uurdetails en een amber ≠ markeert 25 procentpunt verschil. Gevoelstemperatuur bij kou volgens de windchill-formule die ook het KNMI gebruikt. Gladheid op basis van de oppervlaktetemperatuur van het model; geen officiële waarschuwing.`;
};
function makeHourly(p, { chips = true } = {}) {
  const el = (k) => $(`${p}${k}`);
  const st = { steps: [], CW: 46, sel: 0 };
  const markDayChip = () => {
    if (!chips) return;
    const sc = el('Scroll');
    const i = Math.min(st.steps.length - 1, Math.max(0, Math.round((sc.scrollLeft + 80) / st.CW)));
    const d = st.steps[i]?.date;
    for (const b of el('Days').querySelectorAll('button')) b.setAttribute('aria-pressed', b.dataset.d === d);
  };
  const select = (i) => {
    const s = st.steps[i]; if (!s) return;
    st.sel = i;
    const r = el('Scroll').querySelector('.hselbox');
    if (r) r.setAttribute('x', i * st.CW);
    if (el('Detail')) el('Detail').innerHTML = hourDetail(s);
    if (el('Table')) {
      for (const tr of el('Table').querySelectorAll('tr[data-i]')) tr.classList.toggle('sel', Number(tr.dataset.i) === i);
    }
    markDayChip();
  };
  const scrollToDate = (date) => {
    const i = st.steps.findIndex((s) => s.date === date);
    if (i < 0) return;
    const noon = st.steps.findIndex((s) => s.date === date && s.hour >= 12);
    select(i === 0 ? 0 : noon >= 0 ? noon : i);
    el('Scroll').scrollTo({ left: Math.max(0, i * st.CW - 2), behavior: 'smooth' });
    el('').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };
  const render = (res, steps, head) => {
    if (!res || !steps?.length) {
      el('Head').textContent = 'Uurverwachting niet beschikbaar';
      el('Scroll').innerHTML = ''; if (el('Detail')) el('Detail').innerHTML = ''; if (el('Table')) el('Table').innerHTML = '';
      if (chips) el('Days').innerHTML = '';
      return;
    }
    st.steps = steps;
    el('Head').textContent = head ?? hourlyHeadline(steps);
    const { svg, CW } = hourlySVG(steps);
    st.CW = CW;
    el('Scroll').innerHTML = svg;
    el('Scroll').scrollLeft = 0;
    if (chips) {
      const dates = [...new Set(steps.map((s) => s.date))];
      el('Days').innerHTML = dates.map((d, i) => `<button type="button" data-d="${d}" aria-pressed="${i === 0}">${dLabel(d, i)}</button>`).join('');
    }
    el('Note').textContent = HOURLY_NOTE(res);
    if (el('Table')) el('Table').innerHTML = hourTable(steps);
    select(Math.min(st.sel, steps.length - 1));
  };
  const init = () => {
    el('Scroll').addEventListener('click', (e) => {
      const svg = el('Scroll').querySelector('svg');
      if (!svg) return;
      select(Math.floor((e.clientX - svg.getBoundingClientRect().left) / st.CW));
    });
    let t;
    el('Scroll').addEventListener('scroll', () => { clearTimeout(t); t = setTimeout(markDayChip, 60); }, { passive: true });
    if (chips) el('Days').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) scrollToDate(b.dataset.d); });
    // tik op een tabelrij: zelfde uur in de strook selecteren en in beeld schuiven
    if (el('Table')) el('Table').addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-i]'); if (!tr) return;
      const i = Number(tr.dataset.i); select(i);
      el('Scroll').scrollTo({ left: Math.max(0, i * st.CW - 60), behavior: 'smooth' });
    });
  };
  return { st, render, init, scrollToDate, reset: () => { st.sel = 0; } };
}
const hNow = makeHourly('hn', { chips: false });
const h5 = makeHourly('h5');

// ---------- TAB 'NU': rest van vandaag en de komende nacht ----------
// Eindpunt: 06:00 op de dag na vandaag (lokale tijd van de locatie)
function nowWindow(steps) {
  if (!steps.length) return [];
  const today = steps[0].date;
  const end = `${addDays(today, 1)}T06:00`;
  return steps.filter((s) => s.time <= end);
}
// Deel het venster op in dagdelen: overdag 06–18, avond en nacht 18–06
function dayParts(steps) {
  const parts = [];
  for (const s of steps) {
    const night = s.hour >= 18 || s.hour < 6;
    // nacht na middernacht hoort bij de avond ervoor
    const key = night ? (s.hour < 6 ? `n:${addDays(s.date, -1)}` : `n:${s.date}`) : `d:${s.date}`;
    let p = parts.find((x) => x.key === key);
    if (!p) { p = { key, night, steps: [] }; parts.push(p); }
    p.steps.push(s);
  }
  const today = steps[0]?.date;
  return parts.map((p, i) => {
    const first = p.steps[0];
    let title;
    if (!p.night) title = i === 0 && first.hour > 7 ? 'Rest van vandaag' : 'Vandaag';
    else if (p.key === `n:${addDays(today, -1)}`) title = 'Vannacht';
    else title = i === 0 && first.hour >= 21 ? 'Vannacht' : 'Vanavond en vannacht';
    const from = String(first.hour).padStart(2, '0'), to = String((p.steps.at(-1).hour + p.steps.at(-1).dur) % 24).padStart(2, '0');
    return { ...p, title, span: `${from}:00 – ${to}:00` };
  }).filter((p) => p.steps.length >= 2 || parts.length === 1);
}
function partCard(p) {
  const ss = p.steps;
  const ts = ss.map((s) => s.t).filter((v) => v != null), fs = ss.map((s) => s.feel).filter((v) => v != null);
  const tmax = Math.max(...ts), tmin = Math.min(...ts), fmin = Math.min(...fs);
  const rain = ss.reduce((a, s) => a + (s.precip || 0), 0);
  const pops = ss.map((s) => s.pop).filter((v) => v != null);
  const pop = pops.length ? Math.max(...pops) : null;
  const types = [...new Set(ss.filter((s) => s.ptype).map((s) => s.ptype))];
  const windy = ss.reduce((a, s) => ((s.wind ?? -1) > (a.wind ?? -1) ? s : a), ss[0]);
  const gust = Math.max(...ss.map((s) => s.gust ?? 0));
  const hz = [...new Set(ss.flatMap((s) => [s.hz.glad ? HZ_TXT[s.hz.glad] : null, s.hz.mist]).filter(Boolean))];
  // representatief icoon: het natste uur, anders het middelste
  const wet = ss.reduce((a, s) => ((s.precip || 0) > (a.precip || 0) ? s : a), ss[0]);
  const rep = wet.precip >= 0.1 ? wet : ss[Math.floor(ss.length / 2)];
  const icon = `<svg class="nicon" viewBox="0 0 24 24" aria-hidden="true">${hourIcon(rep, 12, 12)}</svg>`;
  const temp = p.night
    ? `<span class="nbig">${deg(tmin)}</span><span class="nsub">minimum</span>`
    : `<span class="nbig">${deg(tmax)}</span><span class="nsub">maximum</span>`;
  const st = 'fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"';
  const ic = (d, label) => `<svg class="ri" viewBox="0 0 24 24" role="img" aria-label="${label}"><path ${st} d="${d}"/></svg>`;
  const I = {
    temp: ic('M10 13.5V5a2 2 0 1 1 4 0v8.5a4 4 0 1 1-4 0ZM12 9v7', 'temperatuur'),
    drop: ic('M12 3.5c3 4 5.5 7 5.5 10a5.5 5.5 0 0 1-11 0c0-3 2.5-6 5.5-10Z', 'neerslag'),
    umb: ic('M3.5 12a8.5 8.5 0 0 1 17 0ZM12 12v6.5a1.8 1.8 0 0 1-3.6 0M12 3.5V2.5', 'kans'),
    wind: ic('M3 9h11a2.5 2.5 0 1 0-2.5-2.5M3 13h15a2.5 2.5 0 1 1-2.5 2.5M3 17h7', 'wind'),
    gust: ic('M3 8h9a2.5 2.5 0 1 0-2.5-2.5M3 12h14M3 16h9a2.5 2.5 0 1 1-2.5 2.5M19 9v4M19 16v.5', 'windstoten'),
  };
  const arrow = (dir) => (dir == null ? '' : `<i class="warr" style="--r:${(dir + 180) % 360}deg" aria-hidden="true"></i>`);
  const isWet = rain >= 0.1;
  const prMain = isWet ? `${nl(rain.toFixed(1))} mm <small class="in">${esc(types.join(', ') || 'neerslag')}</small>` : (pop != null && pop >= 30 ? 'kans op een bui' : 'droog');
  const rows = [
    [I.temp, `<span class="hi" title="hoogste">↑ ${deg(tmax)}</span><span class="lo" title="laagste">↓ ${deg(tmin)}</span>`, fs.length ? `<span class="sec" title="gevoelstemperatuur">≈ ${deg(fmin)} <small class="in">gevoel</small></span>` : ''],
    [I.drop, `<span class="${isWet ? '' : 'dry'}">${prMain}</span>`, pop != null ? `<span class="sec">${I.umb}${pop}%</span>` : ''],
    [I.wind, `<span>${arrow(windy.dir)} ${compass(windy.dir)} ${windy.bft ?? '–'} <small class="in">Bft</small></span>`, gust ? `<span class="sec${gust >= 60 ? ' warn' : ''}">${I.gust}${gust} <small class="in">km/u</small></span>` : ''],
  ];
  return `<article class="ncard${p.night ? ' night' : ''}">
    <header><h3>${p.title}</h3><span>${p.span}</span></header>
    <div class="nmain">${icon}<div class="ntemp">${temp}</div></div>
    ${hz.length ? `<p class="hwarn">${hz.map((w) => `<span>${esc(w[0].toUpperCase() + w.slice(1))}</span>`).join('')}</p>` : ''}
    <ul class="nrows">${rows.map(([i, v, sec]) => `<li>${i}<span class="main">${v}</span>${sec}</li>`).join('')}</ul>
  </article>`;
}
function renderNow(res) {
  if (!res?.steps?.length) {
    $('nowHead').textContent = 'De verwachting is nu niet op te halen';
    $('nowSub').textContent = ''; $('nowCards').innerHTML = '';
    hNow.render(null);
    return;
  }
  const win = nowWindow(res.steps);
  const cur = win[0];
  $('nowTemp').textContent = deg(cur.t);
  $('nowFeel').textContent = cur.feel != null && Math.round(cur.feel) !== Math.round(cur.t) ? `gevoel ${deg(cur.feel)}` : '';
  $('nowIcon').innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${hourIcon(cur, 12, 12)}</svg>`;
  const parts = dayParts(win);
  $('nowHead').textContent = hourlyHeadline(win);
  const bits = parts.map((p) => {
    const ts = p.steps.map((s) => s.t).filter((v) => v != null);
    return p.night ? `${p.title.toLowerCase()} minimaal ${deg(Math.min(...ts))}` : `${p.title.toLowerCase()} tot ${deg(Math.max(...ts))}`;
  });
  $('nowSub').textContent = bits.length ? bits.join(', ').replace(/^./, (c) => c.toUpperCase()) + '.' : '';
  $('nowCards').innerHTML = parts.map(partCard).join('');
  // Regenanimatie bij een regenachtige dag. Voorbeeld forceren: voeg ?regen (of ?regen=1.4) toe aan het adres.
  const r = rainFromSteps(win);
  const force = new URLSearchParams(location.search).get('regen');
  const intensity = force !== null ? (Number(force) || 0.8) : r.intensity;
  setRain(intensity, r.wind, r.dir);
  hNow.render(res, win, `${win.length} uur, van ${String(win[0].hour).padStart(2, '0')}:00 tot morgenochtend 06:00, met alle details per uur.`);
}

// ---------- LAAG 2: pluim ----------
function plumeSVG(times, members, opts = {}) {
  const W = 420, H = opts.h || 250, L = 30, R = 8, T = 12, B = 28;
  const n = times.length;
  const means = [], lo = [], hi = [];
  let ymin = Infinity, ymax = -Infinity;
  for (let i = 0; i < n; i++) {
    const col = members.map((m) => m[i]).filter((x) => x != null);
    if (!col.length) { means.push(null); lo.push(null); hi.push(null); continue; }
    means.push(col.reduce((s, x) => s + x, 0) / col.length);
    lo.push(pct(col, 0.1)); hi.push(pct(col, 0.9));
    ymin = Math.min(ymin, ...col); ymax = Math.max(ymax, ...col);
  }
  if (!Number.isFinite(ymin)) return '<p class="note">Geen data voor deze pluim.</p>';
  ymin = Math.floor((ymin - 1) / 5) * 5; ymax = Math.ceil((ymax + 1) / 5) * 5;
  const x = (i) => L + (i / (n - 1)) * (W - L - R);
  const y = (t) => T + (1 - (t - ymin) / (ymax - ymin)) * (H - T - B);
  const path = (arr) => {
    let d = '', pen = false;
    arr.forEach((v, i) => { if (v == null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`; pen = true; });
    return d;
  };
  let g = '';
  for (let t = ymin; t <= ymax; t += 5) {
    g += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="${t === 0 ? 'var(--frost)' : 'var(--line)'}" stroke-width="${t === 0 ? 1.5 : 1}"/>`;
    g += `<text x="${L - 6}" y="${y(t) + 4}" text-anchor="end" font-size="11" fill="var(--ink-soft)">${t}°</text>`;
  }
  let dayNo = 0;
  times.forEach((t, i) => {
    if (t.slice(11, 13) !== '00' || i === 0) return;
    dayNo++;
    const d = t.slice(0, 10);
    const wd = new Date(d + 'T12:00:00Z').getUTCDay();
    g += `<line x1="${x(i)}" x2="${x(i)}" y1="${T}" y2="${H - B}" stroke="var(--line)" stroke-dasharray="${wd === 1 ? '0' : '2 4'}"/>`;
    if (x(i) < W - 24 && dayNo % 2 === 1) g += `<text x="${x(i) + 3}" y="${H - B + 16}" font-size="10.5" fill="var(--ink-soft)">${DAYS[wd]} ${Number(d.slice(8))}</text>`;
  });
  const band = (() => {
    const up = [], dn = [];
    hi.forEach((v, i) => { if (v != null) up.push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`); });
    lo.forEach((v, i) => { if (v != null) dn.unshift(`${x(i).toFixed(1)},${y(v).toFixed(1)}`); });
    return `<polygon points="${up.concat(dn).join(' ')}" fill="var(--frost)" opacity="0.16"/>`;
  })();
  const mem = members.map((m) => `<path d="${path(m)}" fill="none" stroke="var(--ink)" stroke-opacity="0.18" stroke-width="0.8"/>`).join('');
  const nowIdx = times.findIndex((t) => new Date(t) >= new Date());
  const now = nowIdx > 0 ? `<line x1="${x(nowIdx)}" x2="${x(nowIdx)}" y1="${T}" y2="${H - B}" stroke="var(--ink)" stroke-opacity=".5"/><text x="${x(nowIdx) + 3}" y="${T + 10}" font-size="10" fill="var(--ink-soft)">nu</text>` : '';
  let oper = '';
  if (opts.oper) {
    // Doortrekken over ontbrekende uren (AIFS single en GFS na dag 5 hebben grotere tijdstappen)
    const pts = opts.oper.map((v, i) => (v == null ? null : `${x(i).toFixed(1)},${y(Math.max(ymin, Math.min(ymax, v))).toFixed(1)}`)).filter(Boolean);
    if (pts.length > 1) oper = `<path d="M${pts.join('L')}" fill="none" stroke="${OPER_COLOR}" stroke-width="1.8" stroke-linejoin="round"/>`
      + (() => { const lab = opts.operLabel || 'oper', lx = W - R - 4 - lab.length * 5.1 - 20;
        return `<line x1="${lx}" x2="${lx + 16}" y1="${T + 6}" y2="${T + 6}" stroke="${OPER_COLOR}" stroke-width="2"/><text x="${W - R - 4}" y="${T + 10}" text-anchor="end" font-size="10.5" fill="var(--ink-soft)">${esc(lab)}</text>`; })();
  }
  // Extra lijn van een ander model (AIGFS): gestippeld in eigen kleur, legenda onder die van de oper
  let extra = '';
  if (opts.extra?.values) {
    const pts = opts.extra.values.map((v, i) => (v == null ? null : `${x(i).toFixed(1)},${y(Math.max(ymin, Math.min(ymax, v))).toFixed(1)}`)).filter(Boolean);
    if (pts.length > 1) {
      const col = opts.extra.color || AIGFS_COLOR, lab = opts.extra.label || 'AIGFS', ly = T + (oper ? 22 : 6), lx = W - R - 4 - lab.length * 5.1 - 20;
      extra = `<path d="M${pts.join('L')}" fill="none" stroke="${col}" stroke-width="1.8" stroke-dasharray="5 3" stroke-linejoin="round"/>`
        + `<line x1="${lx}" x2="${lx + 16}" y1="${ly}" y2="${ly}" stroke="${col}" stroke-width="2" stroke-dasharray="5 3"/><text x="${W - R - 4}" y="${ly + 4}" text-anchor="end" font-size="10.5" fill="var(--ink-soft)">${esc(lab)}</text>`;
    }
  }
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.label || 'Pluim')}">${g}${band}${mem}<path d="${path(means)}" fill="none" stroke="var(--ink)" stroke-width="2.6"/>${oper}${extra}${now}</svg>`;
}

// Twee pluimen in één grafiek (AIFS en ECMWF IFS ENS): band 10–90% en gemiddelde per model, gedeelde tijdas.
function plumeMultiSVG(series, opts = {}) {
  const W = 420, H = opts.h || 250, L = 30, R = 8, T = 26, B = 28;
  let ymin = Infinity, ymax = -Infinity, t0 = Infinity, t1 = -Infinity;
  const st = series.map((sr) => {
    const ms = sr.times.map((t) => new Date(t).getTime());
    const mean = [], lo = [], hi = [];
    sr.times.forEach((_, i) => {
      const col = sr.members.map((m) => m[i]).filter((x) => x != null);
      if (!col.length) { mean.push(null); lo.push(null); hi.push(null); return; }
      mean.push(col.reduce((a, x) => a + x, 0) / col.length);
      lo.push(pct(col, 0.1)); hi.push(pct(col, 0.9));
      ymin = Math.min(ymin, ...col); ymax = Math.max(ymax, ...col);
    });
    if (ms.length) { t0 = Math.min(t0, ms[0]); t1 = Math.max(t1, ms[ms.length - 1]); }
    return { ...sr, ms, mean, lo, hi };
  });
  if (!Number.isFinite(ymin) || !(t1 > t0)) return '<p class="note">Geen data voor deze pluim.</p>';
  ymin = Math.floor((ymin - 1) / 5) * 5; ymax = Math.ceil((ymax + 1) / 5) * 5;
  const x = (ms) => L + ((ms - t0) / (t1 - t0)) * (W - L - R);
  const y = (t) => T + (1 - (t - ymin) / (ymax - ymin)) * (H - T - B);
  const path = (ms, arr) => {
    let d = '', pen = false;
    arr.forEach((v, i) => { if (v == null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(ms[i]).toFixed(1)},${y(v).toFixed(1)}`; pen = true; });
    return d;
  };
  let g = '';
  for (let t = ymin; t <= ymax; t += 5) {
    g += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="${t === 0 ? 'var(--frost)' : 'var(--line)'}" stroke-width="${t === 0 ? 1.5 : 1}"/>`;
    g += `<text x="${L - 6}" y="${y(t) + 4}" text-anchor="end" font-size="11" fill="var(--ink-soft)">${t}°</text>`;
  }
  const ref = st.reduce((a, b) => (b.ms.length > a.ms.length ? b : a), st[0]);
  let dayNo = 0;
  ref.times.forEach((t, i) => {
    if (t.slice(11, 13) !== '00' || i === 0) return;
    dayNo++;
    const d = t.slice(0, 10), wd = new Date(d + 'T12:00:00Z').getUTCDay(), xi = x(ref.ms[i]);
    g += `<line x1="${xi}" x2="${xi}" y1="${T}" y2="${H - B}" stroke="var(--line)" stroke-dasharray="${wd === 1 ? '0' : '2 4'}"/>`;
    if (xi < W - 24 && dayNo % 2 === 1) g += `<text x="${xi + 3}" y="${H - B + 16}" font-size="10.5" fill="var(--ink-soft)">${DAYS[wd]} ${Number(d.slice(8))}</text>`;
  });
  const bands = st.map((sr) => {
    const up = [], dn = [];
    sr.hi.forEach((v, i) => { if (v != null) up.push(`${x(sr.ms[i]).toFixed(1)},${y(v).toFixed(1)}`); });
    sr.lo.forEach((v, i) => { if (v != null) dn.unshift(`${x(sr.ms[i]).toFixed(1)},${y(v).toFixed(1)}`); });
    return `<polygon points="${up.concat(dn).join(' ')}" fill="${sr.color}" opacity="0.15"/>`;
  }).join('');
  const lines = st.map((sr) => `<path d="${path(sr.ms, sr.mean)}" fill="none" stroke="${sr.color}" stroke-width="2.6"${sr.dash ? ` stroke-dasharray="${sr.dash}"` : ''}/>`).join('');
  const opers = st.map((sr) => {
    if (!sr.oper) return '';
    const pts = sr.oper.map((v, i) => (v == null ? null : `${x(sr.ms[i]).toFixed(1)},${y(Math.max(ymin, Math.min(ymax, v))).toFixed(1)}`)).filter(Boolean);
    return pts.length > 1 ? `<path d="M${pts.join('L')}" fill="none" stroke="${sr.color}" stroke-width="1.1" stroke-opacity=".9" stroke-linejoin="round"/>` : '';
  }).join('');
  const nowMs = Date.now();
  const now = nowMs > t0 && nowMs < t1 ? `<line x1="${x(nowMs)}" x2="${x(nowMs)}" y1="${T}" y2="${H - B}" stroke="var(--ink)" stroke-opacity=".5"/><text x="${x(nowMs) + 3}" y="${T + 10}" font-size="10" fill="var(--ink-soft)">nu</text>` : '';
  let lx = L;
  const legend = st.map((sr) => { const out = `<line x1="${lx}" x2="${lx + 18}" y1="12" y2="12" stroke="${sr.color}" stroke-width="2.6"${sr.dash ? ` stroke-dasharray="${sr.dash}"` : ''}/><text x="${lx + 23}" y="16" font-size="11" fill="var(--ink-soft)">${esc(sr.label)}</text>`; lx += 40 + sr.label.length * 6.2; return out; }).join('');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.label || 'Pluimen naast elkaar')}">${g}${bands}${now}${opers}${lines}${legend}</svg>`;
}

async function renderBoth() {
  const token = (state.bothToken = (state.bothToken || 0) + 1);
  const box = $('bothBox'), note = $('bothNote');
  note.textContent = 'AIFS en ECMWF worden geladen…';
  $('plumeBoth').innerHTML = ''; $('plumeT850Both').innerHTML = '';
  const [a, e, ao, eo] = await Promise.all([
    fetchEnsemble(state.loc, 'aifs').catch(() => null), fetchEnsemble(state.loc, 'ifs').catch(() => null),
    fetchOper(state.loc, 'aifs').catch(() => null), fetchOper(state.loc, 'ifs').catch(() => null),
  ]);
  if (token !== state.bothToken) return;
  if (!a || !e) { box.hidden = true; return; }
  box.hidden = false;
  const mk = (r, o, label, color, dash, name) => ({ times: r.data.hourly.time, members: extractMembers(r.data.hourly, name), oper: operOn(r.data.hourly.time, o, name), label, color, dash });
  const t2 = [mk(a, ao, 'AIFS', '#ffffff', null, 'temperature_2m'), mk(e, eo, 'ECMWF', '#ffd36b', '6 4', 'temperature_2m')];
  $('plumeBoth').innerHTML = plumeMultiSVG(t2, { label: 'T2m-pluimen AIFS en ECMWF naast elkaar' });
  const t8 = [mk(a, ao, 'AIFS', '#ffffff', null, 'temperature_850hPa'), mk(e, eo, 'ECMWF', '#ffd36b', '6 4', 'temperature_850hPa')];
  $('plumeT850Both').innerHTML = t8.every((x) => x.members.length) ? plumeMultiSVG(t8, { h: 240, label: 'T850-pluimen AIFS en ECMWF naast elkaar' }) : '<p class="note">Een van de twee levert geen T850 via de bron.</p>';
  // Samenvatting in woorden: tweede week en de dag met het grootste verschil
  const keys = Object.keys(a.dates).sort();
  const wa = windowMean(a.dates, 7, 13, keys[0]), we = windowMean(e.dates, 7, 13, keys[0]);
  const mid = (r) => (r.tx + r.tn) / 2;
  let big = null;
  for (const d of keys.slice(0, 14)) {
    if (!e.dates[d]) continue;
    const diff = mid(e.dates[d]) - mid(a.dates[d]);
    if (!big || Math.abs(diff) > Math.abs(big.diff)) big = { d, diff };
  }
  const parts = [];
  if (wa != null && we != null) {
    const gap = we - wa;
    parts.push(`Dag 8–14 gemiddeld: AIFS ${nl(wa)}°, ECMWF ${nl(we)}°${Math.abs(gap) < 0.4 ? ' (vrijwel gelijk)' : ` (ECMWF ${nl(Math.abs(gap).toFixed(1))}° ${gap < 0 ? 'kouder' : 'warmer'})`}.`);
  }
  if (big && Math.abs(big.diff) >= 1) parts.push(`Grootste verschil op ${dShort(big.d)}: ECMWF ${nl(Math.abs(big.diff).toFixed(1))}° ${big.diff < 0 ? 'kouder' : 'warmer'} dan AIFS.`);
  else parts.push('De twee modellen blijven dicht bij elkaar.');
  const [aMs, eMs, aoMs, eoMs] = await Promise.all([ensRunTime('aifs', a), ensRunTime('ifs', e), operRunTime(ao), operRunTime(eo)]);
  if (token !== state.bothToken) return;
  const part = (name, ms, oper, oms) => `${name} run ${runStamp(ms) || 'onbekend'}${oper ? ` (oper ${operStamp(ms, oms) || 'onbekend'})` : ''}`;
  $('bothRun').textContent = `${part('AIFS', aMs, ao, aoMs)}, ${part('ECMWF', eMs, eo, eoMs)}`;
  $('t850BothRun').textContent = $('bothRun').textContent;
  const operTxt = ao || eo ? ` Dunne lijn in dezelfde kleur = de oper (${[ao && 'AIFS single', eo && 'IFS HRES'].filter(Boolean).join(' en ')}).` : '';
  note.textContent = `Wit: AIFS (hoofdlijn), amber gestippeld: ECMWF IFS ENS. Dikke lijn = gemiddelde, band = 10–90% van de leden.${operTxt} ${parts.join(' ')}`;
}

function trendSVG(runs) {
  const pts = runs.slice(0, 16).reverse().filter((r) => r.w814 != null || r.w17 != null);
  if (pts.length < 2) return '<p class="note">De trend verschijnt zodra er minstens twee runs zijn bewaard.</p>';
  const W = 420, H = 170, L = 30, R = 10, T = 18, B = 24;
  const vals = pts.flatMap((p) => [p.w814, p.w17]).filter((v) => v != null);
  let ymin = Math.floor(Math.min(...vals) - 1), ymax = Math.ceil(Math.max(...vals) + 1);
  const x = (i) => L + (i / (pts.length - 1)) * (W - L - R);
  const y = (t) => T + (1 - (t - ymin) / (ymax - ymin)) * (H - T - B);
  const line = (k, style) => {
    const d = pts.map((p, i) => (p[k] == null ? '' : `${i ? 'L' : 'M'}${x(i)},${y(p[k])}`)).join('');
    return `<path d="${d}" fill="none" ${style}/>` + pts.map((p, i) => (p[k] == null ? '' : `<circle cx="${x(i)}" cy="${y(p[k])}" r="3" fill="${k === 'w814' ? 'var(--ink)' : 'var(--ink-soft)'}"/>`)).join('');
  };
  let g = '';
  const step = ymax - ymin > 8 ? 2 : 1;
  for (let t = ymin; t <= ymax; t += step) g += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="var(--line)"/><text x="${L - 6}" y="${y(t) + 4}" text-anchor="end" font-size="11" fill="var(--ink-soft)">${t}°</text>`;
  pts.forEach((p, i) => {
    if (i % Math.ceil(pts.length / 6) && i !== pts.length - 1) return;
    g += `<text x="${x(i)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === pts.length - 1 ? 'end' : 'middle'}" font-size="10" fill="var(--ink-soft)">${runLabel(p, true)}</text>`;
  });
  const lastW = pts[pts.length - 1].w814, prevW = pts[pts.length - 2].w814;
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Trend van dag 8 tot 14 over de laatste runs">${g}${line('w17', 'stroke="var(--ink-soft)" stroke-dasharray="4 4" stroke-width="1.5"')}${line('w814', 'stroke="var(--ink)" stroke-width="2.5"')}
    <text x="${W - R}" y="11" text-anchor="end" font-size="10.5" fill="var(--ink-soft)">doorgetrokken: dag 8–14 · gestippeld: dag 1–7</text></svg>
    ${lastW != null && prevW != null ? `<p class="note">Laatste run: dag 8–14 gemiddeld ${String(lastW).replace('.', ',')}°, ${deltaHTML(lastW - prevW)} ten opzichte van de vorige run.</p>` : ''}`;
}

function runLabel(r, short = false) {
  if (r.run && !r.estimated) {
    const d = new Date(r.run);
    const txt = `${d.getUTCDate()}/${d.getUTCMonth() + 1} ${String(d.getUTCHours()).padStart(2, '0')}z`;
    return short ? txt : `run ${txt}`;
  }
  const f = new Date(r.fetched);
  const t = f.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit', timeZone: TZ });
  if (r.live) return short ? `${f.getDate()}/${f.getMonth() + 1} ${t}` : `nieuwste data (${t} opgehaald)`;
  return short ? `${f.getDate()}/${f.getMonth() + 1} ${t}` : `run binnengekomen ${f.getDate()}/${f.getMonth() + 1} ${t}`;
}

function deltaHTML(d) {
  if (d == null || Number.isNaN(d)) return '';
  const r = Math.round(d * 10) / 10;
  if (Math.abs(r) < 0.3) return `<span class="delta z">±0</span>`;
  return `<span class="delta ${r < 0 ? 'c' : 'w'}">${r > 0 ? '+' : '−'}${String(Math.abs(r)).replace('.', ',')}</span>`;
}

async function renderDay14() {
  const pick = $('modelPick');
  pick.innerHTML = ENSEMBLES.map((m) => `<button role="radio" aria-checked="${m.key === state.model}" data-k="${m.key}" title="${esc(m.label)}">${m.short}</button>`).join('');
  const model = ENSEMBLES.find((m) => m.key === state.model);
  $('plumeTitle').textContent = `${model.label}, ${state.loc.name}`;
  $('plumeSummary').textContent = 'Pluim wordt geladen…';
  $('plumeT2').innerHTML = ''; $('plumeT850').innerHTML = '';
  $('plumeRun').textContent = ''; $('t850Run').textContent = '';
  let live, operTxt = '';
  const operP = fetchOper(state.loc, state.model).catch(() => null);
  const aifsP = fetchOper(state.loc, 'aifs').catch(() => null);
  const aigfsP = fetchOper(state.loc, 'aigefs').catch(() => null);
  $('aiCheck').innerHTML = '';
  Promise.all([aifsP, aigfsP]).then(([a, g]) => { $('aiCheck').innerHTML = aiCheckHTML(a, g); });
  try {
    live = await fetchEnsemble(state.loc, state.model);
  } catch (e) {
    $('plumeSummary').innerHTML = `<span class="err">Kon ${esc(model.label)} niet ophalen (${esc(e.message)}). Probeer een ander model of later opnieuw.</span>`;
    // Geen ensemble, wel de enkele run (bijv. AIGEFS nog niet beschikbaar): dan die alleen tonen
    const oper = await operP;
    if (oper?.hourly?.temperature_2m) {
      const h = oper.hourly;
      $('plumeT2').innerHTML = plumeSVG(h.time, [h.temperature_2m], { label: `T2m ${oper.label}` });
      $('plumeT850').innerHTML = h.temperature_850hPa ? plumeSVG(h.time, [h.temperature_850hPa], { label: `T850 ${oper.label}`, h: 240 }) : '';
      $('plumeSummary').textContent = `Het ensemble van ${model.label} is nu niet beschikbaar; je ziet alleen de enkele run (${oper.label}).`;
    }
  }
  if (live) {
    const h = live.data.hourly;
    const t2 = extractMembers(h, 'temperature_2m');
    const t850 = extractMembers(h, 'temperature_850hPa');
    const oper = await operP;
    const o2 = operOn(h.time, oper, 'temperature_2m'), o8 = operOn(h.time, oper, 'temperature_850hPa');
    const [eMs, oMs] = await Promise.all([ensRunTime(state.model, live), operRunTime(oper)]);
    const eTxt = runStamp(eMs), oTxt = o2 ? operStamp(eMs, oMs) : null;
    const runTxt = `Pluim ${model.short}: run ${eTxt || 'onbekend'}${o2 ? `, oper ${oper.label}: run ${oTxt || 'onbekend'}` : ''}`;
    $('plumeRun').textContent = runTxt;
    $('t850Run').textContent = runTxt;
    // AIGFS als extra lijn in elke pluim (behalve bij AIGEFS zelf, daar is hij al de oper)
    const aigfs = state.model === 'aigefs' ? null : await aigfsP;
    const x2 = operOn(h.time, aigfs, 'temperature_2m'), x8 = operOn(h.time, aigfs, 'temperature_850hPa');
    $('plumeT2').innerHTML = plumeSVG(h.time, t2, { label: `T2m-pluim ${model.label}`, oper: o2, operLabel: `oper ${oper?.label || ''}`.trim(), extra: x2 && { values: x2, label: 'AIGFS (NOAA AI)' } });
    $('plumeT850').innerHTML = t850.length ? plumeSVG(h.time, t850, { label: `T850-pluim ${model.label}`, h: 240, oper: o8, operLabel: `oper ${oper?.label || ''}`.trim(), extra: x8 && { values: x8, label: 'AIGFS (NOAA AI)' } }) : '<p class="note">Dit model levert geen T850 via de bron.</p>';
    const aiNote = (x2 ? ' Oranje stippellijn = AIGFS, het AI-model van NOAA.' : '')
      + (model.ai ? ' Let op: AI-modellen geven gladde, vaak te zwakke neerslag; kijk vooral naar temperatuur en T850.' : '');
    // Wijkt de oper af van zijn eigen pluim? Liefhebbers willen weten of het een koude of warme uitschieter is.
    const gap = operGap(h.time, t2, o2);
    operTxt = !o2 ? ' De oper is nu niet beschikbaar.'
      : gap == null ? ` Groene lijn = oper (${oper.label}).`
      : ` Groene lijn = oper (${oper.label}): dag 8–14 ${Math.abs(gap) < 0.7 ? 'dicht bij het pluimgemiddelde' : `gemiddeld ${nl(Math.abs(gap).toFixed(1))}° ${gap < 0 ? 'kouder' : 'warmer'} dan het pluimgemiddelde${Math.abs(gap) >= 2 ? ', een uitschieter' : ''}`}.`;
    const keys = Object.keys(live.dates).sort();
    const w = windowMean(live.dates, 7, 13, keys[0]);
    const lastDay = keys[keys.length - 1];
    let anomTxt = '';
    if (w != null) {
      const later = keys.slice(7, 14);
      const norm = later.reduce((s, d) => { const m = monthOf(d) - 1; return s + (NORMAL_TX[m] + NORMAL_TN[m]) / 2; }, 0) / later.length;
      const a = w - norm;
      anomTxt = ` Dag 8–14 gemiddeld ${String(w).replace('.', ',')}° (${Math.abs(a) < 0.7 ? 'rond normaal' : `${Math.abs(a).toFixed(1).replace('.', ',')}° ${a < 0 ? 'kouder' : 'warmer'} dan normaal`}).`;
    }
    $('plumeSummary').textContent = `${t2.length} leden tot en met ${dShort(lastDay)}. Dikke lijn = gemiddelde, band = 10–90% van de leden.${anomTxt}${operTxt}${aiNote}`;
  }

  // run tegen run
  const runs = runsFor(state.model, live);
  const cur = runs[0], prev = runs[1];
  if (!cur) { $('runList').innerHTML = ''; $('runNote').textContent = 'Nog geen runs beschikbaar.'; }
  else {
    const delta = prev ? compareRuns(cur.dates, prev.dates) : {};
    $('runNote').innerHTML = prev
      ? `${esc(runLabel(cur))} tegen ${esc(runLabel(prev))}. <span class="delta c">blauw</span> = kouder, <span class="delta w">rood</span> = warmer dan de vorige run.`
      : `Dit is de eerste run die voor deze locatie is bewaard. Bij de volgende run zie je per datum of het kouder of warmer is geworden.`;
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: TZ });
    $('runList').innerHTML = `<li class="hdr"><span>Datum</span><span>Max (gem.)</span><span>Min (gem.)</span></li>` +
      Object.keys(cur.dates).sort().filter((d) => d >= today).map((d) => {
        const r = cur.dates[d], dd = delta[d] || {};
        return `<li><span class="d">${DAYS[new Date(d + 'T12:00:00Z').getUTCDay()]} ${dShort(d)}</span>
          <span><span class="v">${deg(r.tx)}</span>${deltaHTML(dd.dTx)}</span>
          <span><span class="v">${deg(r.tn)}</span>${deltaHTML(dd.dTn)}</span></li>`;
      }).join('');
  }
  $('trend').innerHTML = trendSVG(runs);
  state.filmRuns = { runs, model: model.label, today: new Date().toLocaleDateString('sv-SE', { timeZone: TZ }) };
  setRunFilm(runs, state.filmRuns);
  renderSignals();
  renderBoth();
  strat?.render();
}

function renderSignals() {
  const sig = state.history?.signals || state.signalsFallback;
  if (!sig?.days?.length) {
    $('openings').innerHTML = '<li>Signalen verschijnen na de eerste automatische update op GitHub.</li>';
    $('signals').innerHTML = '';
    return;
  }
  const prev = sig.prevOpenings?.[0];
  $('openings').innerHTML = sig.openings.map((o, i) => `<li class="l${o.level}">${esc(o.text)}${i === 0 && prev && prev.text !== o.text ? `<span class="was">Vorige update: ${esc(prev.text)}</span>` : ''}</li>`).join('');
  const days = sig.days.filter((d) => d.nao != null || d.pEast != null).slice(0, 15);
  const W = 420, L = 70, cw = (W - L - 6) / days.length, rh = 26;
  const rows = [
    ['NAO', (d) => d.nao, (v) => (v == null ? 'transparent' : v < 0 ? `rgba(108,196,255,${Math.min(1, 0.15 + Math.abs(v) / 2)})` : `rgba(255,138,107,${Math.min(1, 0.15 + v / 2)})`), (v) => (v == null ? '' : nl(v))],
    ['Oostenwind', (d) => d.pEast, (v) => `rgba(255,255,255,${v == null ? 0 : 0.05 + v / 110})`, (v) => (v == null ? '' : v)],
    ['Blokkade', (d) => d.pBlock, (v) => `rgba(169,220,255,${v == null ? 0 : 0.05 + v / 110})`, (v) => (v == null ? '' : v)],
  ];
  let g = '';
  rows.forEach(([name, get, col, txt], r) => {
    const y0 = 8 + r * (rh + 4);
    g += `<text x="0" y="${y0 + 17}" font-size="10.5" fill="var(--ink-soft)">${name}</text>`;
    days.forEach((d, i) => {
      const v = get(d);
      g += `<rect x="${L + i * cw}" y="${y0}" width="${cw - 2}" height="${rh}" rx="3" fill="${col(v)}"/>`;
      if (cw > 22) g += `<text x="${L + i * cw + cw / 2 - 1}" y="${y0 + 17}" text-anchor="middle" font-size="10" fill="${v != null && (r === 0 ? Math.abs(v) > 1.2 : v > 55) ? '#0d2a45' : 'var(--ink)'}">${txt(v)}</text>`;
    });
  });
  days.forEach((d, i) => { if (i % 2 === 0) g += `<text x="${L + i * cw + cw / 2}" y="${8 + 3 * (rh + 4) + 12}" text-anchor="middle" font-size="10" fill="var(--ink-soft)">${Number(d.date.slice(8))}</text>`; });
  $('signals').innerHTML = `<svg viewBox="0 0 ${W} ${8 + 3 * (rh + 4) + 18}" role="img" aria-label="Grootschalige signalen per dag">${g}</svg>`;
}

// ---------- footer ----------
function renderFoot() {
  const st = state.status?.models || {};
  const parts = ENSEMBLES.filter((m) => st[m.key]).map((m) => `${m.short} ${runLabel(st[m.key], true)}${st[m.key].estimated ? '*' : ''}`);
  $('foot').innerHTML = `
    ${parts.length ? `<p>Laatst bewaarde runs: ${parts.join(', ')}${parts.some((p) => p.endsWith('*')) ? ' (* tijdstip van binnenkomst, run-tijd onbekend)' : ''}.</p>` : '<p>Het archief wordt elk uur bijgewerkt door een GitHub Action.</p>'}
    <p>Data: <a href="https://open-meteo.com/">Open-Meteo</a> (CC BY 4.0), met modellen van ECMWF, KNMI, NOAA, DWD en ECCC. Dagwaarden uit ensembles zijn gebaseerd op 6-uurlijkse of uurlijkse tijdstappen en kunnen extremen iets afvlakken. Radar: <a href="https://www.rainviewer.com/">RainViewer</a>; kaart: © OpenStreetMap-bijdragers, © CARTO.</p>
    <p class="owner">© ${new Date().getFullYear()} Winterwacht is eigendom van Eddy Dekker.</p>`;
}

// ---------- sneeuw (de enige animatie) ----------
let snowRAF = null;
function startSnow(on) {
  const cv = $('snow');
  cancelAnimationFrame(snowRAF);
  const ctx = cv.getContext('2d');
  if (!on || matchMedia('(prefers-reduced-motion: reduce)').matches) { ctx.clearRect(0, 0, cv.width, cv.height); return; }
  const dpr = Math.min(2, devicePixelRatio || 1);
  const size = () => { cv.width = innerWidth * dpr; cv.height = innerHeight * dpr; };
  size(); addEventListener('resize', size, { once: true });
  const flakes = Array.from({ length: 70 }, () => ({ x: Math.random(), y: Math.random(), r: 0.6 + Math.random() * 2, s: 0.0006 + Math.random() * 0.0012, w: Math.random() * 6 }));
  const t0 = performance.now();
  const tick = (t) => {
    ctx.clearRect(0, 0, cv.width, cv.height);
    // na 12 seconden laten we de sneeuw rustig uitsterven, zodat het niet blijft afleiden
    const fade = Math.max(0, 1 - Math.max(0, (t - t0) - 12000) / 4000);
    ctx.fillStyle = `rgba(255,255,255,${0.75 * fade})`;
    for (const f of flakes) {
      f.y += f.s; f.w += 0.01;
      if (f.y > 1.02) { f.y = -0.02; f.x = Math.random(); }
      ctx.beginPath();
      ctx.arc((f.x + Math.sin(f.w) * 0.01) * cv.width, f.y * cv.height, f.r * dpr, 0, Math.PI * 2);
      ctx.fill();
    }
    if (fade > 0) snowRAF = requestAnimationFrame(tick);
  };
  snowRAF = requestAnimationFrame(tick);
}

// ---------- locatie ----------
function setLocation(loc) {
  state.loc = loc;
  radarLocation(loc);
  $('placeName').textContent = loc.name;
  maps?.relocate();
  refresh();
}
function initPlaces() {
  const dlg = $('placeSheet');
  const homeLabel = () => { $('homeLabel').textContent = state.home.name; $('resetHome').hidden = distKm(state.home, HOME) < 1; };
  homeLabel();
  $('placeBtn').addEventListener('click', () => { homeLabel(); dlg.showModal(); $('q').focus(); });
  $('useHome').addEventListener('click', () => { dlg.close(); setLocation(state.home); });
  $('useGps').addEventListener('click', () => {
    if (!navigator.geolocation) { alert('Locatie wordt niet ondersteund door deze browser.'); return; }
    $('useGps').textContent = 'Locatie bepalen…';
    navigator.geolocation.getCurrentPosition((p) => {
      $('useGps').textContent = 'Mijn huidige locatie';
      dlg.close();
      setLocation({ name: 'Hier', lat: Math.round(p.coords.latitude * 1000) / 1000, lon: Math.round(p.coords.longitude * 1000) / 1000 });
    }, () => { $('useGps').textContent = 'Locatie niet beschikbaar — sta toegang toe in Instellingen'; }, { timeout: 12000, maximumAge: 600000 });
  });
  $('resetHome').addEventListener('click', () => { state.home = { ...HOME }; store.set('ww.home', state.home); homeLabel(); dlg.close(); setLocation(state.home); });
  let timer;
  $('q').addEventListener('input', (e) => {
    clearTimeout(timer);
    const q = e.target.value.trim();
    if (q.length < 2) { $('results').innerHTML = ''; return; }
    timer = setTimeout(async () => {
      try {
        const r = await getJSON(`${GEO}?name=${encodeURIComponent(q)}&count=6&language=nl&format=json`);
        const list = r.results || [];
        $('results').innerHTML = list.length ? list.map((p, i) => `<li><button type="button" data-i="${i}" class="go">${esc(p.name)}<small>${esc([p.admin1, p.country].filter(Boolean).join(', '))}</small></button><button type="button" data-i="${i}" class="sethome">Als thuis</button></li>`).join('') : '<li>Niets gevonden. Probeer een andere spelling.</li>';
        $('results').onclick = (ev) => {
          const b = ev.target.closest('button'); if (!b) return;
          const p = list[Number(b.dataset.i)];
          const loc = { name: p.name, lat: p.latitude, lon: p.longitude };
          if (b.classList.contains('sethome')) { state.home = loc; store.set('ww.home', loc); homeLabel(); }
          dlg.close(); setLocation(loc);
        };
      } catch { $('results').innerHTML = '<li>Zoeken lukt nu niet. Controleer je verbinding.</li>'; }
    }, 300);
  });
}

// ---------- LAAG 3: lange termijn ----------
const monthName = (k) => new Date(k + '-15T12:00:00Z').toLocaleDateString('nl-NL', { month: 'long', timeZone: 'UTC' });
const weekLabel = (k) => {
  const a = new Date(k + 'T12:00:00Z'), b = new Date(a.getTime() + 6 * 864e5);
  const m = (d) => d.toLocaleDateString('nl-NL', { month: 'short', timeZone: 'UTC' });
  return a.getUTCMonth() === b.getUTCMonth() ? `${a.getUTCDate()}–${b.getUTCDate()} ${m(b)}` : `${a.getUTCDate()} ${m(a)}–${b.getUTCDate()} ${m(b)}`;
};
const anomTxt = (a) => (a == null ? '–' : `${a > 0 ? '+' : a < 0 ? '−' : ''}${nl(Math.abs(a).toFixed(1))}°`);

// Live ophalen voor plekken zonder archief (bijv. een tijdelijke thuislocatie).
async function fetchLongLive(key) {
  const m = LONG_MODELS[key];
  for (const ids of [m.members, m.mean]) {
    for (const id of ids) {
      for (const vars of LONG_VARS) {
        try {
          const data = await getJSON(longUrl(m.freq, id, vars, state.loc.lat, state.loc.lon));
          const periods = summarizeLong(data, m.freq);
          if (periods) return periods;
        } catch (e) { if (e.status !== 400) throw e; }
      }
    }
  }
  return null;
}

async function longIssues(key) {
  if (state.longArchive?.models?.[key]?.issues?.length) return state.longArchive.models[key].issues;
  const lk = `ww.long.${state.loc.lat.toFixed(2)},${state.loc.lon.toFixed(2)}.${key}`;
  const issues = store.get(lk, []);
  const periods = await fetchLongLive(key).catch(() => null);
  if (periods) {
    const fp = longFingerprint(periods);
    if (!issues.length || issues[0].fp !== fp) {
      issues.unshift({ issued: Object.keys(periods).sort()[0], fetched: new Date().toISOString(), fp, periods });
      store.set(lk, issues.slice(0, 20));
    }
  }
  return issues;
}

function dbar(rec) {
  const R = 3; // schaal: ±3 °C
  const pos = (v) => 50 + (Math.max(-R, Math.min(R, v)) / R) * 50;
  const a = rec.anom ?? 0;
  const left = Math.min(pos(0), pos(a)), width = Math.abs(pos(a) - pos(0));
  const spread = rec.p10 != null ? `<span class="spread" style="left:${pos(rec.p10)}%;width:${pos(rec.p90) - pos(rec.p10)}%"></span>` : '';
  const col = a < 0 ? `rgb(${mix([108, 196, 255], [235, 248, 255], Math.min(1, -a / 2.5)).join(',')})` : rgb(mix([150, 150, 145], [255, 138, 107], Math.min(1, a / 2.5)));
  return `<div class="dbar" aria-hidden="true">${spread}<span style="left:${left}%;width:${Math.max(width, 0.8)}%;background:${col}"></span></div>`;
}

function longRows(cur, prev, freq, labelFn, isPast) {
  const delta = compareLong(cur, prev, freq);
  return Object.keys(cur).sort().filter((k) => !isPast(k)).map((k) => {
    const r = cur[k];
    const probs = r.pCold != null ? `kans kouder ${r.pCold}%, warmer ${r.pWarm}%` : 'alleen ensemblegemiddelde beschikbaar';
    const d = delta[k] != null ? ` ${deltaHTML(delta[k])} t.o.v. vorige uitgave` : '';
    return `<li><span class="per">${labelFn(k)}</span>${dbar(r)}<span class="val">${anomTxt(r.anom)}</span>
      <span class="meta">${probs}${d}</span></li>`;
  }).join('');
}

function lineChart(series, xLabels, opts = {}) {
  const pts = series.flatMap((s) => s.vals).filter((v) => v != null);
  if (xLabels.length < 2 || pts.length < 2) return `<p class="note">${opts.empty || 'Er zijn nog te weinig uitgaven bewaard voor een ontwikkeling.'}</p>`;
  const W = 420, H = 180, L = 30, R = 64, T = 14, B = 24;
  let ymin = Math.floor(Math.min(0, ...pts) - 0.5), ymax = Math.ceil(Math.max(0, ...pts) + 0.5);
  const x = (i) => L + (i / (xLabels.length - 1)) * (W - L - R);
  const y = (t) => T + (1 - (t - ymin) / (ymax - ymin)) * (H - T - B);
  let g = '';
  for (let t = ymin; t <= ymax; t++) g += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" stroke="${t === 0 ? 'var(--ink-soft)' : 'var(--line)'}"/><text x="${L - 6}" y="${y(t) + 4}" text-anchor="end" font-size="11" fill="var(--ink-soft)">${t > 0 ? '+' : ''}${t}°</text>`;
  xLabels.forEach((lab, i) => {
    if (xLabels.length > 6 && i % Math.ceil(xLabels.length / 6) && i !== xLabels.length - 1) return;
    g += `<text x="${x(i)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === xLabels.length - 1 ? 'end' : 'middle'}" font-size="10" fill="var(--ink-soft)">${esc(lab)}</text>`;
  });
  const ends = [];
  series.forEach((s) => {
    let d = '', pen = false, lastI = -1;
    s.vals.forEach((v, i) => { if (v == null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i)},${y(v)}`; pen = true; lastI = i; });
    g += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2.2" ${s.dash ? `stroke-dasharray="${s.dash}"` : ''}/>`;
    s.vals.forEach((v, i) => { if (v != null) g += `<circle cx="${x(i)}" cy="${y(v)}" r="2.6" fill="${s.color}"/>`; });
    if (lastI >= 0) ends.push({ x: x(lastI) + 6, y: y(s.vals[lastI]) + 4, s });
  });
  // labels aan het eind niet over elkaar heen laten vallen
  ends.sort((a, b) => a.y - b.y).forEach((e, i, arr) => { if (i && e.y - arr[i - 1].y < 13) e.y = arr[i - 1].y + 13; });
  ends.forEach((e) => { g += `<text x="${e.x}" y="${e.y}" font-size="11" fill="${e.s.color}">${esc(e.s.name)}</text>`; });
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.label || 'Ontwikkeling')}">${g}</svg>`;
}

async function renderWinter() {
  $('seasHead').textContent = 'De winterverwachting wordt opgehaald…';
  const [seas, ec46] = await Promise.all([longIssues('seas').catch(() => []), longIssues('ec46').catch(() => [])]);
  const today = new Date().toISOString().slice(0, 10);

  // Seizoen (SEAS5)
  if (!seas.length) {
    $('seasHead').textContent = 'Nog geen seizoensverwachting beschikbaar';
    $('seasSub').textContent = 'De seizoensverwachting verschijnt na de volgende automatische update.';
    $('seasList').innerHTML = '';
  } else {
    const cur = seas[0], prev = seas[1];
    const wm = winterMean(cur.periods), wp = prev ? winterMean(prev.periods) : null;
    const issueTxt = monthName(cur.issued.slice(0, 7));
    if (wm) {
      const a = wm.anom;
      $('seasHead').textContent = Math.abs(a) < 0.3 ? 'De winter ziet er normaal uit'
        : a < 0 ? `De winter wordt ${nl(Math.abs(a).toFixed(1))}° kouder dan normaal`
        : `De winter wordt ${nl(a.toFixed(1))}° zachter dan normaal`;
      let sub = `Gemiddelde van ${wm.months.map(monthName).join(', ')} volgens ${LONG_MODELS.seas.label}, uitgave ${issueTxt}.`;
      if (wp) {
        const d = Math.round((a - wp.anom) * 10) / 10;
        sub += Math.abs(d) < 0.1 ? ' Gelijk aan de vorige uitgave.' : ` Dat is ${nl(Math.abs(d).toFixed(1))}° ${d < 0 ? 'kouder' : 'zachter'} dan de vorige uitgave.`;
      }
      $('seasSub').textContent = sub;
    } else {
      $('seasHead').textContent = 'Seizoensverwachting';
      $('seasSub').textContent = `Volgens ${LONG_MODELS.seas.label}, uitgave ${issueTxt}.`;
    }
    $('seasNote').innerHTML = `Afwijking per maand. De dunne lichte balk toont de spreiding (10–90% van de leden). ${prev ? `Vergeleken met de uitgave van ${monthName(prev.issued.slice(0, 7))}.` : 'Vanaf de volgende uitgave (de 5e van de maand) zie je hier ook het verschil.'}`;
    $('seasList').innerHTML = longRows(cur.periods, prev?.periods, 'monthly', (k) => `${monthName(k)}<small>${k.slice(0, 4)}</small>`, (k) => k < today.slice(0, 7));
  }

  // Weken (EC46)
  if (!ec46.length) {
    $('ec46Note').textContent = 'De weekverwachting verschijnt na de volgende automatische update.';
    $('ec46List').innerHTML = '';
  } else {
    const cur = ec46[0], prev = ec46[1];
    $('ec46Note').innerHTML = `Afwijking per week volgens ${LONG_MODELS.ec46.label} (elke dag nieuw). ${prev ? `Verschil met de uitgave van ${dShort(prev.issued)}: <span class="delta c">blauw</span> kouder, <span class="delta w">rood</span> warmer.` : ''}`;
    $('ec46List').innerHTML = longRows(cur.periods, prev?.periods, 'weekly', (k) => `${weekLabel(k)}`, (k) => {
      const end = new Date(new Date(k + 'T12:00:00Z').getTime() + 6 * 864e5).toISOString().slice(0, 10);
      return end < today;
    });
  }

  // Ontwikkeling over uitgaven
  const sOld = seas.slice(0, 12).reverse();
  const targets = [...new Set(sOld.flatMap((i) => Object.keys(i.periods)))].filter((k) => ['12', '01', '02'].includes(k.slice(5, 7)) && k >= today.slice(0, 7)).sort().slice(0, 3);
  const colors = ['#bfe6ff', '#ffffff', '#6cc4ff'];
  $('evoNote').textContent = 'Boven: de verwachte afwijking voor december, januari en februari, per seizoensuitgave. Onder: de verwachte afwijking voor week 3 en 4 vooruit, per dagelijkse EC46-uitgave. Een dalende lijn betekent dat de modellen steeds kouder worden.';
  $('evoSeas').innerHTML = lineChart(
    targets.map((t, i) => ({ name: monthName(t), color: colors[i], dash: i === 1 ? '' : i === 0 ? '5 3' : '2 3', vals: sOld.map((iss) => iss.periods[t]?.anom ?? null) })),
    sOld.map((iss) => monthName(iss.issued.slice(0, 7)).slice(0, 3)),
    { label: 'Ontwikkeling seizoensverwachting', empty: 'De ontwikkeling per wintermaand verschijnt vanaf de tweede seizoensuitgave (de 5e van volgende maand).' },
  );
  const eOld = ec46.slice(0, 30).reverse();
  $('evoEc46').innerHTML = lineChart(
    [{ name: 'week 3–4', color: '#ffffff', vals: eOld.map((iss) => {
      const ks = Object.keys(iss.periods).sort().slice(2, 4);
      const v = ks.map((k) => iss.periods[k].anom).filter((x) => x != null);
      return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
    }) }],
    eOld.map((iss) => dShort(iss.issued)),
    { label: 'Ontwikkeling week 3 en 4 volgens EC46', empty: 'De ontwikkeling van week 3–4 verschijnt vanaf de tweede EC46-uitgave (morgen).' },
  );
}

// ---------- tabs & verversen ----------
// Pluimgegevens (ensemble, dagwaarden) voor de controle in de kaartuitleg: kaartmodel -> ensemble
function plumeFor(mapModel, day) {
  const key = { aifs: 'aifs', ec: 'ifs', gfs: 'gefs' }[mapModel];
  if (!key) return null;
  const live = [`${key}@${state.loc.lat.toFixed(3)},${state.loc.lon.toFixed(3)}`].map((k) => [k, state.ens?.[k]])[0];
  const run0 = state.history?.models?.[key]?.runs?.[0];
  const src = live?.[1]?.v?.dates ? { dates: live[1].v.dates, run: null } : run0 ? { dates: run0.dates, run: run0.run } : null;
  const d = src?.dates?.[day];
  return d ? { day: d, run: src.run } : null;
}
let maps = null;
let game = null;
let obs = null;
let strat = null;
// Volgorde van de tabbladen: ook de volgorde waarin je veegt.
const VIEWS = ['now', 'obs', '5', '14', '90', 'maps', 'game'];
function showView(v, dir = 0) {
  if (!VIEWS.includes(v)) v = 'now';
  state.view = v; store.set('ww.view', v);
  for (const k of VIEWS) {
    $(`tab-${k}`).setAttribute('aria-selected', v === k);
    $(`view-${k}`).hidden = v !== k;
  }
  $(`tab-${v}`).scrollIntoView?.({ inline: 'center', block: 'nearest' });
  if (dir) {
    const m = document.querySelector('main');
    m.classList.remove('slide-l', 'slide-r');
    void m.offsetWidth; // animatie opnieuw starten
    m.classList.add(dir > 0 ? 'slide-l' : 'slide-r');
  }
  if (v !== '14') stopRunFilm();
  if (v === 'now') radarResize();
  rainVisible(v === 'now');
  if (v === '14') renderDay14();
  if (v === '90') renderWinter();
  maps?.show(v === 'maps');
  obs?.show(v === 'obs');
  document.body.classList.toggle('ingame', v === 'game');
  game?.show(v === 'game');
}

// ---------- vegen tussen tabbladen (telefoon) ----------
// Vegen op lijsten, kaarten, tabellen, schuifbalken en het spel blijft gewoon dat gebruiken.
const NO_SWIPE = '.hscroll, .rmap, .leaflet-container, canvas, input, select, textarea, .tablewrap, .modelpick, .hdays, .gamewrap, .mapcmp, .mapopts, dialog, [data-noswipe]';
function goRelative(delta) {
  const i = VIEWS.indexOf(state.view) + delta;
  if (i < 0 || i >= VIEWS.length) return false;
  showView(VIEWS[i], delta);
  window.scrollTo(0, 0);
  return true;
}
function initSwipe() {
  let t0 = null;
  const reset = () => { t0 = null; };
  document.addEventListener('touchstart', (e) => {
    t0 = null;
    if (e.touches.length !== 1 || document.querySelector('dialog[open]')) return;
    const t = e.touches[0];
    // de randen laten we vrij voor het systeem (terug-gebaar van Safari)
    if (t.clientX < 24 || t.clientX > window.innerWidth - 24) return;
    if (e.target.closest?.(NO_SWIPE)) return;
    t0 = { x: t.clientX, y: t.clientY, at: Date.now() };
  }, { passive: true });
  document.addEventListener('touchend', (e) => {
    if (!t0) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - t0.x, dy = t.clientY - t0.y, dt = Date.now() - t0.at;
    t0 = null;
    if (Math.abs(dx) < 70 || Math.abs(dx) < 1.8 * Math.abs(dy) || dt > 900) return;
    goRelative(dx < 0 ? 1 : -1);
  }, { passive: true });
  document.addEventListener('touchcancel', reset, { passive: true });
  // toetsenbord: pijltjes links/rechts op de tabbalk
  document.querySelector('.tabs').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    if (goRelative(e.key === 'ArrowRight' ? 1 : -1)) { $(`tab-${state.view}`).focus(); e.preventDefault(); }
  });
}

async function refresh() {
  $('stamp').textContent = 'Bijwerken…';
  await loadConfigAndHistory();
  renderFoot();
  const [det, ens, ensEc, hourly] = await Promise.all([
    fetchDeterministic(state.loc).catch(() => ({})),
    fetchEnsemble(state.loc, 'aifs').catch(() => null),
    fetchEnsemble(state.loc, 'ifs').catch(() => null),
    fetchHourly(state.loc).catch(() => null),
  ]);
  renderDay5(det, mergeEnsembleDays(ens?.dates, ensEc?.dates));
  hNow.reset(); h5.reset();
  renderNow(hourly);
  h5.render(hourly, hourly?.steps);
  radarRefresh();
  if (state.view === '14') renderDay14();
  if (state.view === '90') renderWinter();
  maps?.refresh();
  if (state.view === 'obs') obs?.refresh();
  $('stamp').textContent = `Bijgewerkt ${new Date().toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' })}`;
  state.lastRefresh = Date.now();
}

function init() {
  $('placeName').textContent = state.loc.name;
  $('tab-now').addEventListener('click', () => showView('now'));
  $('tab-obs').addEventListener('click', () => showView('obs'));
  $('tab-5').addEventListener('click', () => showView('5'));
  $('tab-14').addEventListener('click', () => showView('14'));
  $('tab-90').addEventListener('click', () => showView('90'));
  $('tab-maps').addEventListener('click', () => showView('maps'));
  $('tab-game').addEventListener('click', () => showView('game'));
  game = initGame({
    canvas: $('gameCanvas'), wrap: $('gameWrap'), level: $('gameLevel'), score: $('gScore'), clear: $('gClear'), time: $('gTime'), timeLabel: $('gTimeLabel'),
    pause: $('gPause'), reset: $('gReset'), mode: $('gMode'), over: $('gOver'), overTitle: $('gOverTitle'), overText: $('gOverText'), overBtn: $('gOverBtn'), hint: $('gHint'),
  });
  obs = initObs({
    head: $('obsHead'), headSub: $('obsHeadSub'), tiles: $('obsTiles'), stations: $('obsStations'), status: $('obsStatus'), farMsg: $('obsFar'), main: $('obsMain'),
    subBtns: [...$('obsSubs').querySelectorAll('button')], periodBtns: [...$('obsPeriods').querySelectorAll('button')],
    methodBtns: [...document.querySelectorAll('.omethod button')], checkBtns: [...$('obsCheckPeriods').querySelectorAll('button')],
    panels: { trace: $('obsPanelTrace'), rain: $('obsPanelRain'), check: $('obsPanelCheck') },
    chart: $('obsChart'), read: $('obsRead'), rainTable: $('obsRainTable'), rainCurve: $('obsRainCurve'), rainDays: $('obsRainDays'), rainNote: $('obsRainNote'),
    checkBody: $('obsCheckBody'), src: $('obsSrc'),
  }, () => state.loc);
  strat = initStrat({ box: $('strat'), head: $('stratHead'), chart: $('stratChart'), text: $('stratText'), pick: $('stratPick'), src: $('stratSrc') }, () => state.strat);
  initSwipe();
  maps = initMaps({ models: $('mapModel'), run: $('mapRun'), leads: $('mapLeads'), cards: $('mapCards'), status: $('mapStatus'), opts: $('mapOpts'), guide: $('mapGuide'), sheet: $('termSheet'), cmp: $('mapCmp') }, () => state.loc, plumeFor);
  $('modelPick').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    state.model = b.dataset.k; renderDay14();
  });
  initPlaces();
  hNow.init(); h5.init();
  initRain($('rainfx'));
  $('ribbon').addEventListener('click', (e) => { const li = e.target.closest('.day'); if (li?.dataset.date) h5.scrollToDate(li.dataset.date); });
  initRunFilm({
    box: $('film'), svg: $('filmSvg'), controls: $('filmCtl'), play: $('filmPlay'), prev: $('filmPrev'), next: $('filmNext'),
    slider: $('filmSlider'), run: $('filmRun'), pos: $('filmPos'), text: $('filmText'), trend: $('filmTrend'),
    modes: $('filmMode'), speed: $('filmSpeed'), count: $('filmCount'),
  }, () => state.filmRuns);
  initRadar({
    map: $('radarMap'), play: $('radarPlay'), prev: $('radarPrev'), next: $('radarNext'), slider: $('radarSlider'),
    time: $('radarTime'), ago: $('radarAgo'), center: $('radarCenter'), status: $('radarStatus'),
  }, () => state.loc);
  showView(state.view);
  refresh();
  // bij terugkeren naar de app (iPhone): verversen als het langer dan 15 min geleden is
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - (state.lastRefresh || 0) > 15 * 60e3) refresh();
  });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
