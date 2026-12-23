'use strict';

// Settings live in localStorage on this device only (never in the repo).
// sessionStorage would be wiped whenever Android closes the PWA.
const KEY_GIST = 'iomw.gistId';
const KEY_TOKEN = 'iomw.token';
const KEY_CACHE = 'iomw.lastData';
const KEY_HISTORY = 'iomw.lastHistory';
const KEY_TIDES = 'iomw.tides';   // ADMIRALTY data: the licence allows caching for 24 hours at most
const STALE_MINUTES = 120;
const AURORAWATCH_URL = 'https://aurorawatch-api.lancs.ac.uk/0.2/status/current-status.xml';
const KP_URL = 'https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json';

const $ = (id) => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v == null || v === '' ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};

const state = { data: null, history: null, tides: null, aurora: null, auroraAt: 0, dayKey: null };

// ---------- Helpers ----------
const ICONS = {
  'sunny': '☀️', 'clear': '☀️', 'sunny-spells': '🌤️', 'sunny-intervals': '🌤️',
  'white-cloud': '☁️', 'grey-cloud': '☁️', 'cloudy': '☁️',
  'light-rain-showers': '🌦️', 'rain-showers': '🌦️', 'heavy-rain-showers': '🌧️',
  'becoming-rain': '🌧️', 'light-rain': '🌧️', 'rain': '🌧️', 'heavy-rain': '🌧️', 'drizzle': '🌧️',
  'sleet': '🌨️', 'snow': '❄️', 'hail': '🌨️', 'fog': '🌫️', 'mist': '🌫️',
  'thunder': '⛈️', 'thunderstorm': '⛈️', 'clear-night': '🌙',
  'clear-sky': '☀️', 'clear-sky-night': '🌙',
};
function iconFor(name = '', night = false) {
  const icon = dayIcon(name);
  if (!night) return icon;
  return { '☀️': '🌙', '🌤️': '☁️', '🌦️': '🌧️' }[icon] || icon;
}
function dayIcon(name) {
  const n = name.toLowerCase();
  if (ICONS[n]) return ICONS[n];
  if (n.includes('night') && n.includes('clear')) return '🌙';
  if (n.includes('thunder')) return '⛈️';
  if (n.includes('snow')) return '❄️';
  if (n.includes('sleet') || n.includes('hail')) return '🌨️';
  if (n.includes('fog') || n.includes('mist')) return '🌫️';
  if (n.includes('shower')) return '🌦️';
  if (n.includes('rain') || n.includes('drizzle')) return '🌧️';
  if (n.includes('sun')) return '🌤️';
  if (n.includes('cloud')) return '☁️';
  return '🌡️';
}
const prettyIcon = (name = '') => name.replace(/-/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
const isOvercast = (name = '') => /cloud|rain|drizzle|fog|mist|sleet|snow|thunder|shower/.test(name) && !/sunny|clear/.test(name);

const COMPASS = { north: 'N', south: 'S', east: 'E', west: 'W' };
const compass = (dir = '') => dir.split('-').map((p) => COMPASS[p.toLowerCase()] || '').join('') || dir;

const pad = (n) => String(n).padStart(2, '0');
const localDateKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseLocal = (s) => (s ? new Date(s) : null);
const atTime = (dateKey, hhmm) => (hhmm ? new Date(`${dateKey}T${hhmm}:00`) : null);
const fmtTime = (d) => (d ? d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '–');
const fmtDay = (d) => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const fmtWhen = (d) => (!d || isNaN(d) ? '' : localDateKey(d) === localDateKey() ? `${fmtTime(d)} today` : `${fmtTime(d)} ${fmtDay(d)}`);
function fmtDuration(ms, seconds = false) {
  const s = Math.max(0, Math.round(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h) return seconds ? `${h}h ${pad(m)}m ${pad(sec)}s` : `${h}h ${pad(m)}m`;
  return seconds ? `${m}m ${pad(sec)}s` : `${m}m`;
}
function relDay(d, allDay) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const that = new Date(d); that.setHours(0, 0, 0, 0);
  const diff = Math.round((that - today) / 864e5);
  if (diff <= 0) return allDay || d.getHours() >= 17 ? 'Tonight' : 'Today';
  if (diff === 1) return 'Tomorrow';
  if (diff < 7) return `in ${diff} days`;
  return `in ${Math.round(diff / 7)} wk${diff >= 14 ? 's' : ''}`;
}

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else e.setAttribute(k, v);
  }
  for (const c of children) if (c != null && c !== false) e.append(c);
  return e;
}

// ---------- Derived "today" info ----------
function todayInfo(now = new Date()) {
  const data = state.data;
  // The Met Office feed doesn't always list the days in order (e.g. Sunday before Friday).
  const days = ((data && data.days) || []).slice().sort((a, b) => a.date.localeCompare(b.date));
  const key = localDateKey(now);
  const idx = Math.max(0, days.findIndex((d) => d.date === key));
  const today = days[idx];
  const next = days[idx + 1];
  const astro = Astro.sunTimes(now);
  const tomorrow = new Date(now); tomorrow.setDate(tomorrow.getDate() + 1);
  const astroTomorrow = Astro.sunTimes(tomorrow);
  const sunrise = (today && today.date === key && atTime(key, today.sunrise)) || astro.sunrise;
  const sunset = (today && today.date === key && atTime(key, today.sunset)) || astro.sunset;
  const nextSunrise = (next && atTime(next.date, next.sunrise)) || astroTomorrow.sunrise;
  return { today, days, idx, astro, astroTomorrow, sunrise, sunset, nextSunrise };
}

function skyPhase(now, info) {
  const { astro, sunrise, sunset } = info;
  if (now < astro.dawn || now > astro.dusk) return 'night';
  if (now < new Date(sunrise.valueOf() + 40 * 6e4)) return 'dawn';
  if (now > new Date(sunset.valueOf() - 50 * 6e4)) return 'dusk';
  return 'day';
}

function auroraScore() {
  const a = state.aurora;
  if (!a) return 0;
  const aw = { green: 0, yellow: 1, amber: 2, red: 3 }[a.status] ?? 0;
  const kp = a.kpMax == null ? 0 : a.kpMax >= 6 ? 3 : a.kpMax >= 5 ? 2 : a.kpMax >= 4 ? 1 : 0;
  return Math.max(aw, kp);
}

// ---------- Rendering ----------
function render() {
  const data = state.data;
  if (!data) return;
  const now = new Date();
  const info = todayInfo(now);
  const { today } = info;
  if (!today) { setStatus('No forecast data yet.'); return; }
  state.dayKey = localDateKey(now);

  $('today-date').textContent = now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });

  renderWarnings(data.warnings || []);
  renderFerry(data, now);
  renderHero(data, info, now);
  renderNow(data, state.history, now);
  renderHomeWind(data, now);
  renderSky(now, info);
  renderSun(now, info);
  renderMoon(now);
  renderAurora();
  renderInsights(data, info, now);
  renderForecast(today);
  renderHistory(state.history);
  renderEvents(now);
  renderDays(info);
  renderTides(now);
  renderMeta(data);
  renderFreshness();
}

function renderWarnings(warnings) {
  $('warnings').replaceChildren(...warnings.map((x) => {
    const body = el('div', { class: 'w-body' },
      ...(x.details || []).map((p) => el('p', { text: p })),
      x.areas ? el('p', {}, el('strong', { text: 'Areas: ' }), x.areas) : null,
      el('p', { class: 'faint', text: [x.issued && `Issued ${fmtWhen(parseLocal(x.issued))}`, x.forecaster && `by ${x.forecaster}`].filter(Boolean).join(' ') }));
    return el('details', { class: `glass warning ${x.level}` },
      el('summary', {},
        el('div', {}, el('span', { class: 'w-badge', text: x.level }), el('span', { class: 'w-title', text: (x.heading || '').replace(/^\w+ weather warning\.\s*/i, '') || x.heading })),
        el('div', { class: 'faint small', text: x.dates }),
        el('div', { class: 'w-more', text: 'Details' })),
      body);
  }));
}

function renderHero(data, info, now) {
  const { today } = info;
  const c = data.current;
  const night = now < info.sunrise || now > info.sunset;
  // The METAR is timestamped and usually fresher than the website's reading, so it wins when recent.
  const m = metarUsable(data.metar, now) ? data.metar : null;
  const hasSite = c && c.temp != null && c.temp !== '';
  $('hero-label').textContent = m ? `Now at Ronaldsway · ${fmtTime(new Date(m.obsTime))}` : hasSite ? 'Now at Ronaldsway' : 'Forecast high · no live reading';
  $('hero-temp').textContent = `${m ? m.temp : hasSite ? c.temp : today.maxTemp}°`;
  $('hero-cond').textContent = m ? skyText(m) : hasSite && c.conditions ? c.conditions : prettyIcon(today.icon);
  $('hero-hilo').textContent = `High ${today.maxTemp}° · Low ${today.minTemp}° · ${compass(today.windDirection)} ${today.windSpeed} mph`;
  $('hero-icon').textContent = iconFor(today.icon, night);
  $('hero').hidden = false;
}

function renderSky(now, info) {
  const phase = skyPhase(now, info);
  const overcast = isOvercast(info.today && info.today.icon);
  document.body.className = `sky-${phase}${overcast ? ' overcast' : ''}${phase === 'night' && auroraScore() >= 2 ? ' aurora-on' : ''}`;
  const colors = { night: '#050a1c', dawn: '#1d2b5c', day: overcast ? '#3c5674' : '#1c5fb8', dusk: '#1a1d4d' };
  document.querySelector('meta[name="theme-color"]').setAttribute('content', colors[phase]);
}

// Moonrise/moonset events from yesterday to two days ahead, cached per minute.
let moonEvCache = { key: '', ev: [] };
function moonEvents(now) {
  const key = `${localDateKey(now)} ${now.getHours()}:${now.getMinutes()}`;
  if (moonEvCache.key === key) return moonEvCache.ev;
  const ev = [];
  for (let off = -1; off <= 2; off++) {
    const d = new Date(now); d.setDate(d.getDate() + off);
    const t = Astro.moonTimes(d);
    if (t.rise) ev.push({ type: 'rise', t: t.rise });
    if (t.set) ev.push({ type: 'set', t: t.set });
  }
  ev.sort((a, b) => a.t - b.t);
  moonEvCache = { key, ev };
  return ev;
}

const arcPoint = (t) => ({ x: 160 - 140 * Math.cos(Math.PI * t), y: 112 - 96 * Math.sin(Math.PI * t) });
function setArc(t) {
  const p = arcPoint(t);
  $('arc-done').setAttribute('d', t > 0 ? `M20 112 A140 96 0 0 1 ${p.x.toFixed(1)} ${p.y.toFixed(1)}` : '');
  return p;
}
function setGrid(cells) {
  $('time-grid').replaceChildren(...cells.map(([label, value]) =>
    el('div', {}, el('span', { class: 'faint', text: label }), el('strong', { text: value }))));
}

/** The sky arc: the Sun by day; at night the Moon's path, or stars when the Moon is down. */
function renderSun(now, info) {
  const { sunrise, sunset, nextSunrise, astro, astroTomorrow } = info;
  const card = $('sun-card');
  card.hidden = false;

  if (now >= sunrise && now < sunset) {
    card.className = 'glass mode-sun';
    $('sky-title').textContent = 'Sun';
    $('cd-label').textContent = 'Sunset in';
    $('cd-value').textContent = fmtDuration(sunset - now, true);
    const p = setArc((now - sunrise) / (sunset - sunrise));
    const sun = $('arc-sun');
    sun.setAttribute('cx', p.x.toFixed(1)); sun.setAttribute('cy', p.y.toFixed(1));
    setGrid([['Sunrise', fmtTime(sunrise)], ['Golden hour', fmtTime(astro.goldenStart)], ['Sunset', fmtTime(sunset)], ['Dark by', fmtTime(astro.dusk)]]);
    const len = sunset - sunrise;
    const delta = (astroTomorrow.sunset - astroTomorrow.sunrise) - (astro.sunset - astro.sunrise);
    const dm = Math.round(Math.abs(delta) / 1000);
    const deltaTxt = dm < 30 ? 'same tomorrow' : `${dm >= 60 ? Math.floor(dm / 60) + 'm ' : ''}${dm % 60}s ${delta < 0 ? 'shorter' : 'longer'} tomorrow`;
    $('daylen').textContent = `${fmtDuration(len)} daylight · ${deltaTxt}`;
    return;
  }

  // Night: from sunset to the next sunrise.
  const dawnSunrise = now < sunrise ? sunrise : nextSunrise;
  const ev = moonEvents(now);
  const last = ev.filter((e) => e.t <= now).pop();
  const moon = Astro.moonIllumination(now);
  const phase = Astro.phaseName(moon.phase);
  const lit = `${Math.round(moon.fraction * 100)}%`;

  if (last && last.type === 'rise') {
    // The Moon is up: track it from moonrise to moonset.
    const set = (ev.find((e) => e.type === 'set' && e.t > now) || {}).t;
    card.className = 'glass mode-moon';
    $('sky-title').textContent = 'Moon';
    $('cd-label').textContent = set ? 'Moonset in' : 'Sunrise in';
    $('cd-value').textContent = fmtDuration((set || dawnSunrise) - now, true);
    const t = set ? (now - last.t) / (set - last.t) : 0.5;
    const p = setArc(Math.min(Math.max(t, 0), 1));
    $('arc-moon-lit').setAttribute('d', moonPath(moon.fraction, moon.phase < 0.5));
    $('arc-moon').setAttribute('transform', `translate(${(p.x - 11).toFixed(1)} ${(p.y - 11).toFixed(1)}) scale(.22)`);
    setGrid([['Moonrise', fmtTime(last.t)], ['Moonset', set ? fmtTime(set) : '–'], ['Sunrise', fmtTime(dawnSunrise)], ['Lit', lit]]);
    $('daylen').textContent = `${phase.name} · ${lit} lit`;
  } else {
    // No Moon: stars, counting down to sunrise.
    const rise = (ev.find((e) => e.type === 'rise' && e.t > now) || {}).t;
    const riseTonight = rise && rise < dawnSunrise;
    card.className = 'glass mode-stars';
    $('sky-title').textContent = 'Night sky';
    $('cd-label').textContent = 'Sunrise in';
    $('cd-value').textContent = fmtDuration(dawnSunrise - now, true);
    setArc(0);
    const dawn = now < sunrise ? astro.dawn : info.astroTomorrow.dawn;
    setGrid([['Moonrise', riseTonight ? fmtTime(rise) : 'After dawn'], ['First light', fmtTime(dawn)], ['Sunrise', fmtTime(dawnSunrise)], ['Moon', lit]]);
    $('daylen').textContent = riseTonight ? `Moon down until ${fmtTime(rise)}` : 'No moon tonight · dark skies';
  }
}

function moonPath(fraction, waxing) {
  if (fraction < 0.01) return '';
  const rx = (48 * Math.abs(1 - 2 * fraction)).toFixed(2);
  const limb = waxing ? 1 : 0;
  const term = fraction < 0.5 ? (waxing ? 0 : 1) : (waxing ? 1 : 0);
  return `M50 2 A48 48 0 0 ${limb} 50 98 A${rx} 48 0 0 ${term} 50 2Z`;
}

function renderMoon(now) {
  const m = Astro.moonIllumination(now);
  const p = Astro.phaseName(m.phase);
  $('moon-lit').setAttribute('d', moonPath(m.fraction, m.phase < 0.5));
  $('moon-name').textContent = p.name;
  const up = Astro.moonAltitude(now) > 0;
  $('moon-illum').textContent = `${Math.round(m.fraction * 100)}% lit${up ? ' · up now' : ''}`;
  // Next rise/set from now (not the calendar day), so it matches the sky arc.
  const ev = moonEvents(now);
  const last = ev.filter((e) => e.t <= now).pop();
  const nextRise = ev.find((e) => e.type === 'rise' && e.t > now);
  const nextSet = ev.find((e) => e.type === 'set' && e.t > now);
  const when = (d) => (localDateKey(d) === localDateKey(now) ? fmtTime(d) : `${fmtTime(d)} tmrw`);
  $('moon-times').textContent = last && last.type === 'rise'
    ? `Up since ${fmtTime(last.t)}${nextSet ? ` · sets ${when(nextSet.t)}` : ''}`
    : [nextRise && `Rises ${when(nextRise.t)}`, nextSet && `sets ${when(nextSet.t)}`].filter(Boolean).join(' · ') || 'No rise or set soon';
  const full = Astro.nextPhase(0.5, now), nm = Astro.nextPhase(0, now);
  const short = (d) => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  $('moon-next').textContent = [full && `Full ${short(full)}`, nm && `New ${short(nm)}`]
    .filter(Boolean).sort((a, b) => (a.startsWith('Full') ? full - nm : nm - full)).join(' · ');
}

function renderAurora() {
  const a = state.aurora;
  const lvl = $('aurora-level');
  if (!a) {
    lvl.className = 'aurora-level'; lvl.textContent = navigator.onLine === false ? 'Offline' : 'Checking…';
    $('aurora-text').textContent = ''; $('aurora-kp').textContent = '';
    return;
  }
  if (a.error) {
    lvl.className = 'aurora-level'; lvl.textContent = 'Unavailable';
    $('aurora-text').textContent = 'Couldn\'t reach AuroraWatch UK or NOAA.'; $('aurora-kp').textContent = '';
    return;
  }
  const score = auroraScore();
  const levels = [
    ['al-green', 'Quiet', 'Aurora unlikely tonight.'],
    ['al-yellow', 'Minor', 'Maybe on camera, low on the northern horizon from a dark spot.'],
    ['al-amber', 'Possible', 'Could be visible to the eye. Find a dark, north-facing spot.'],
    ['al-red', 'Likely', 'Good chance of a visible aurora. Get away from lights and look north.'],
  ];
  const [cls, name, text] = levels[score];
  lvl.className = `aurora-level ${cls}`;
  lvl.textContent = name;
  $('aurora-text').textContent = text;
  $('aurora-kp').textContent = [a.kpMax != null && `Kp up to ${a.kpMax.toFixed(1)} next 24h`, a.status && `AuroraWatch: ${a.status}`]
    .filter(Boolean).join(' · ');
}

// "Raining since 09:50" / "Dry since 14:20" / "Dry for 3 days", from the METAR weather codes
// summarised in history.json (only while that summary is recent).
function rainSpellText(h, now) {
  const r = h && h.rain;
  if (!r || now - Date.parse(r.at) > 3 * 36e5) return null;
  const since = new Date(r.since);
  const when = localDateKey(since) === localDateKey(now) ? fmtTime(since) : `${since.toLocaleDateString('en-GB', { weekday: 'short' })} ${fmtTime(since)}`;
  if (r.now) return { text: `☔ Raining since ${when}` };
  if (r.justStopped) return { text: '🌦️ Rain just stopped' };
  if (r.sinceStart) return null;
  const days = Math.floor((now - since) / 864e5);
  return { text: days >= 2 ? `🌤️ Dry for ${days} days` : `🌤️ Dry since ${when}` };
}

// "🌊 High tide 17:52": the next high water at Douglas.
function tideChip(now) {
  const hw = tideEvents().find((e) => e.type === 'HW' && e.t > now);
  if (!hw) return null;
  return { text: `🌊 High tide ${fmtTime(hw.t)}${localDateKey(hw.t) !== localDateKey(now) ? ' tmrw' : ''}` };
}

// Steam Packet sailings over the next 72 hours. When all is well there's a pill; when any are cancelled,
// at risk or delayed, a banner under the weather warnings lists them instead.
// Null if the data is missing or over 3 hours old, rather than giving false reassurance.
const SAILING_OK = ['scheduled', 'ontime', 'departed', 'arrived'];
function sailingOutlook(data, now) {
  const list = data.sailings && data.sailings.items;
  if (!list || !list.length || now - Date.parse(data.fetchedAt) > 3 * 36e5) return null;
  // A delayed sailing still counts for a while after its original departure time.
  const next = list.map((s) => ({ ...s, t: new Date(s.depart), word: (s.label || s.status).toLowerCase() }))
    .filter((s) => s.t - now < 72 * 36e5 && (s.t > now || (s.status === 'delayed' && now - s.t < 12 * 36e5)));
  return next.length ? { next, bad: next.filter((s) => !SAILING_OK.includes(s.status)) } : null;
}

function sailingChip(data, now) {
  const o = sailingOutlook(data, now);
  return o && !o.bad.length ? { text: '⛴️ Sailings as scheduled, next 72h' } : null;
}

// Worst first; the colours follow the weather warnings.
const SAILING_RANK = [['cancelled', 'red'], ['at risk', 'amber'], ['delayed', 'yellow']];
const sailingRank = (w) => { const i = SAILING_RANK.findIndex(([k]) => k === w); return i < 0 ? 9 : i; };
function renderFerry(data, now) {
  const box = $('ferry'), o = sailingOutlook(data, now), bad = o ? o.bad : [];
  // Redrawn only when something changes, and left open if it was open: this also runs every minute.
  const key = JSON.stringify(bad.map((s) => [s.depart, s.from, s.word, s.message]).concat([[bad.length && data.sailings.updated]]));
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  if (!bad.length) { box.replaceChildren(); return; }
  const wasOpen = !!box.querySelector('details[open]');
  const counts = {};
  for (const s of bad) counts[s.word] = (counts[s.word] || 0) + 1;
  const words = Object.keys(counts).sort((a, b) => sailingRank(a) - sailingRank(b));
  const when = (s) => `${s.t.toLocaleDateString('en-GB', { weekday: 'short' })} ${fmtTime(s.t)}`;
  const route = (s) => `${s.from} → ${s.to}`;
  const colour = (w) => (SAILING_RANK[sailingRank(w)] || [])[1] || 'yellow';
  const others = o.next.length - bad.length;
  const banner = el('details', { class: `glass warning ${colour(words[0])}` },
    el('summary', {},
      el('div', {}, el('span', { class: 'w-badge', text: bad.length === 1 ? words[0] : 'Disruption' }), el('span', { class: 'w-title', text: bad.length === 1 ? '⛴️ Ferry sailing' : '⛴️ Ferry sailings' })),
      el('div', { class: 'faint small', text: bad.length === 1 ? `${when(bad[0])}, ${route(bad[0])}` : `${words.map((w) => `${counts[w]} ${w}`).join(', ')} in the next 72 hours` }),
      el('div', { class: 'w-more', text: 'Details' })),
    el('div', { class: 'w-body' },
      el('ul', { class: 'ferry-list' }, ...bad.map((s) => el('li', {},
        el('div', {}, el('strong', { text: when(s) }), ` ${route(s)}, `, el('span', { class: `ferry-status ${colour(s.word)}`, text: s.word })),
        s.message ? el('div', { class: 'faint small', text: s.message }) : null))),
      el('p', { class: 'faint small' }, others ? `The other ${others === 1 ? 'sailing is' : `${others} sailings are`} as scheduled. ` : '',
        el('a', { href: 'https://www.steam-packet.com/sailing-status', target: '_blank', rel: 'noopener', text: 'Steam Packet' }),
        data.sailings.updated ? `, updated ${data.sailings.updated}` : '')));
  banner.open = wasOpen;
  box.replaceChildren(banner);
}
function renderInsights(data, info, now) {
  const { today } = info;
  const chips = [];
  for (const w of data.warnings || []) {
    const what = (w.heading || '').split(':').pop().trim();
    chips.push({ text: `⚠️ ${w.level[0].toUpperCase() + w.level.slice(1)} warning${what ? ': ' + what : ''}`, hot: true });
  }
  const rainChip = rainSpellText(state.history, now);
  if (rainChip) chips.push(rainChip);
  const min = parseFloat(today.minTemp), max = parseFloat(today.maxTemp), wind = parseFloat(today.windSpeed);
  const rainMax = Math.max(0, ...String(today.rainfall || '').split(/[^\d.]+/).map(Number).filter((n) => !isNaN(n)));
  if (min <= 0) chips.push({ text: '🧊 Frost likely' }); else if (min <= 2) chips.push({ text: '🥶 Chilly night' });
  if (max >= 20) chips.push({ text: '😎 Warm one' });
  if (wind >= 30) chips.push({ text: '🌬️ Very windy' }); else if (wind >= 20) chips.push({ text: '💨 Breezy' });
  if (rainMax >= 10) chips.push({ text: '☔ Wet day, take a coat' });
  else if (rainMax >= 3) chips.push({ text: '🌦️ Showers about' });
  else if (today.rainfall === '0') chips.push({ text: '👍 Staying dry' });
  if (/sunny/.test(today.icon)) chips.push({ text: '☀️ Some sunshine' });

  // What the airport is seeing right now.
  const m = metarUsable(data.metar, now) ? data.metar : null;
  const night = now < info.sunrise || now > info.sunset;
  if (m) {
    const gust = mph(m.wgst);
    // (Rain or snow now isn't a chip: the hero's condition line already shows the airport's weather.)
    if (m.visM != null && m.visM < 1000) chips.push({ text: '🌫️ Foggy at the airport', hot: true });
    else if (m.dewp != null && m.temp - m.dewp <= 1 && (m.wspd || 0) <= 5 && night) chips.push({ text: '🌫️ Fog could form' });
    if (m.temp <= 0) chips.push({ text: '🧊 Below freezing now', hot: true });
    else if (night && m.temp <= 3 && isClearSky(m) && !chips.some((c) => c.text.includes('Frost'))) chips.push({ text: '🧊 Frost forming' });
    if (gust >= 40) chips.push({ text: `🌬️ Gusts to ${gust} mph`, hot: true }); else if (gust >= 30) chips.push({ text: `💨 Gusts to ${gust} mph` });
    const tr = pressureTrend(m, state.history);
    if (tr && tr.d <= -3.6) chips.push({ text: '📉 Pressure falling fast', hot: true });
  }

  const moon = Astro.moonIllumination(now);
  const events = Astro.upcomingEvents(2, now);
  const tonight = events.filter((e) => localDateKey(e.date) === localDateKey(now) || (e.date - now > 0 && e.date - now < 18 * 36e5));
  for (const e of tonight) {
    if (e.title.includes('Moon') && e.icon === '🌕') chips.push({ text: e.supermoon ? '🌕 Supermoon tonight' : '🌕 Full moon tonight', hot: true });
    if (e.shower) chips.push({ text: `🌠 ${e.title} tonight`, hot: true });
  }
  if (auroraScore() >= 2) chips.push({ text: '🌌 Aurora possible tonight', hot: true });
  if (m && night) {
    // After dark the airport's actual sky beats the day's forecast icon.
    if (isClearSky(m) && (m.visM == null || m.visM >= 5000)) chips.push({ text: moon.fraction < 0.35 ? '✨ Clear now, great stargazing' : '✨ Clear skies right now', hot: moon.fraction < 0.35 });
  } else {
    const clearish = !isOvercast(today.icon) || /sunny/.test(today.icon);
    if (clearish && rainMax < 1 && moon.fraction < 0.35) chips.push({ text: '✨ Good stargazing tonight' });
  }

  // At most five: highlighted ones (warnings, frost now, big gusts, aurora...) first, then the rest in order.
  // The tide and sailings always show as well.
  const five = [...chips.filter((c) => c.hot), ...chips.filter((c) => !c.hot)].slice(0, 5);
  const top = [...five, tideChip(now), sailingChip(data, now)].filter(Boolean);
  $('insights').replaceChildren(...top.map((c) => el('li', { class: c.hot ? 'hot' : '', text: c.text })));
}

// The forecaster's comment arrives as a "Comments: ..." paragraph (or the end of the last one).
// Pull it out so it can be shown on its own, and drop it when it's just "Nil."
function splitComments(paras = []) {
  const text = [];
  let comments = null;
  for (const p of paras) {
    const m = p.match(/^(.*?)\s*Comments:\s*(.*)$/i);
    if (m) { if (m[1]) text.push(m[1]); comments = m[2].trim(); } else text.push(p);
  }
  if (comments && /^(nil|none)\.?$/i.test(comments)) comments = null;
  return { text, comments };
}

// Detail rows for a forecast day: wind, visibility, rain, and the coastal forecast's sea and warnings.
function forecastRows(d, withTides = true) {
  const s = d.sea;
  return [
    ['Wind', d.windComments],
    ['Visibility', d.visibility],
    ['Rain', [d.rainfall && `${d.rainfall} mm`, d.rainComments].filter(Boolean).join(' – ')],
    ['Sea', s && s.state],
    ['Sea temp', s && s.seaTemp != null && `${fmtT(s.seaTemp)}C`],
    ['At sea', s && s.warnings],
    ['Tides', withTides && tideLine(d.date)],
  ].filter(([, v]) => v);
}

// Forecast text, the forecaster's comment and the detail rows, for Today's forecast and each day below.
function forecastBody(d) {
  const { text, comments } = splitComments(d.forecast);
  return [
    ...text.map((p) => el('p', { text: p })),
    comments ? el('p', { class: 'f-note' }, el('strong', { text: 'Note: ' }), comments) : null,
    el('dl', { class: 'details' }, ...forecastRows(d).flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })])),
  ];
}

// Today: the forecast text and note stay visible; the detail rows sit behind a "Details" tap
// (no Tides row: the pill and the Tides card cover today).
function renderForecast(today) {
  const { text, comments } = splitComments(today.forecast);
  $('forecast-text').replaceChildren(...text.map((p) => el('p', { text: p })),
    comments ? el('p', { class: 'f-note' }, el('strong', { text: 'Note: ' }), comments) : '');
  const rows = forecastRows(today, false);
  $('details').replaceChildren(...rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));
  $('f-more-label').textContent = rows.map(([k]) => k).join(' · ');
  $('f-more').hidden = rows.length === 0;
  $('forecast').hidden = false;
}

// ---------- Airport METAR / TAF ----------
const KT = 1.15078;   // knots -> mph
const mph = (kt) => (kt == null ? null : Math.round(kt * KT));
const POINTS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const degToCompass = (d) => (typeof d === 'number' ? POINTS[Math.round(d / 22.5) % 16] : d === 'VRB' ? 'Variable' : '');
const COVER = { FEW: 'Few clouds', SCT: 'Scattered cloud', BKN: 'Mostly cloudy', OVC: 'Overcast', VV: 'Sky obscured',
  SKC: 'Clear', CLR: 'Clear', NSC: 'Clear', NCD: 'Clear', CAVOK: 'Clear' };
const WX = { RA: 'rain', DZ: 'drizzle', SN: 'snow', GR: 'hail', GS: 'small hail', PL: 'ice pellets', SG: 'snow grains',
  IC: 'ice crystals', UP: 'precipitation', BR: 'mist', FG: 'fog', HZ: 'haze', FU: 'smoke', SQ: 'squalls', DU: 'dust', SA: 'sand' };
const WX_DESC = { SH: (t) => (t ? `${t} showers` : 'showers'), TS: (t) => (t ? `thunderstorms with ${t}` : 'thunderstorms'), FZ: (t) => `freezing ${t}`,
  MI: (t) => `shallow ${t}`, BC: (t) => `patches of ${t}`, PR: (t) => `partial ${t}`, BL: (t) => `blowing ${t}`, DR: (t) => `drifting ${t}` };
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

// "-SHRA BR" -> "Light rain showers, mist"
function decodeWx(s) {
  if (!s) return '';
  return cap(s.split(/\s+/).map((tok) => {
    const m = tok.match(/^(-|\+|VC)?(SH|TS|FZ|MI|BC|PR|BL|DR)?((?:[A-Z]{2})*)$/);
    if (!m) return tok;
    let txt = (m[3].match(/../g) || []).map((c) => WX[c] || c).join(' and ');
    if (m[2]) txt = WX_DESC[m[2]](txt);
    if (m[1] === '-') txt = `light ${txt}`; else if (m[1] === '+') txt = `heavy ${txt}`; else if (m[1] === 'VC') txt = `${txt} nearby`;
    return txt;
  }).join(', '));
}
const lowestCloud = (clouds = []) => clouds.find((c) => c.base != null && ['FEW', 'SCT', 'BKN', 'OVC', 'VV'].includes(c.cover));
const ceiling = (clouds = []) => clouds.find((c) => c.base != null && ['BKN', 'OVC', 'VV'].includes(c.cover));
const isClearSky = (m) => m && (m.cavok || !(m.clouds || []).some((c) => ['SCT', 'BKN', 'OVC', 'VV'].includes(c.cover)));
function skyText(m) {
  if (m.wx) return decodeWx(m.wx);
  if (m.cavok) return 'Clear';
  const top = (m.clouds || []).reduce((a, c) => (['FEW', 'SCT', 'BKN', 'OVC', 'VV'].indexOf(c.cover) > ['FEW', 'SCT', 'BKN', 'OVC', 'VV'].indexOf(a?.cover) ? c : a), null);
  return top ? COVER[top.cover] : 'Clear';
}
const ft = (n) => `${Number(n).toLocaleString('en-GB')} ft`;
function visText(v) {
  if (v == null) return ['–', ''];
  const km = v >= 10000 ? '10+ km' : v >= 5000 ? `${Math.round(v / 1000)} km` : `${(v / 1000).toFixed(1)} km`;
  return [km, v >= 10000 ? 'Excellent' : v >= 5000 ? 'Good' : v >= 2000 ? 'Moderate' : v >= 1000 ? 'Poor' : 'Fog'];
}
const humidity = (t, d) => Math.min(100, Math.round(100 * Math.exp((17.625 * d) / (243.04 + d)) / Math.exp((17.625 * t) / (243.04 + t))));
function feelsLike(t, windMph) {
  const v = windMph * 1.609;   // the wind chill formula works in km/h
  if (t > 10 || v < 4.8) return t;
  return Math.round(13.12 + 0.6215 * t - 11.37 * v ** 0.16 + 0.3965 * t * v ** 0.16);
}
// 3-hour pressure change, from history.json's pressure series plus the latest METAR.
function pressureTrend(m, h) {
  const series = ((h && h.pressure) || []).map((p) => ({ t: Date.parse(p.t), v: p.hpa })).filter((p) => p.v != null);
  const now = Date.parse(m.obsTime);
  const then = series.filter((p) => p.t <= now - 3 * 36e5).pop();
  if (!then || now - then.t > 6 * 36e5) return null;
  const d = m.qnh - then.v;
  const a = Math.abs(d);
  const how = a < 0.5 ? 'steady' : `${d > 0 ? 'rising' : 'falling'}${a < 1.6 ? ' slowly' : a < 3.6 ? '' : a < 6 ? ' quickly' : ' very fast'}`;
  return { d, how, arrow: a < 0.5 ? '→' : d > 0 ? '↑' : '↓' };
}
const pressureFeel = (q) => (q >= 1025 ? 'High, settled' : q >= 1010 ? 'Fairly normal' : q >= 995 ? 'Low, unsettled' : 'Very low, stormy');

function metarUsable(m, now = Date.now()) { return m && m.obsTime && m.temp != null && now - Date.parse(m.obsTime) < 3 * 36e5; }

function renderNow(data, h, now) {
  const m = data.metar, card = $('now-card');
  if (!m || !m.obsTime) { card.hidden = true; return; }
  card.hidden = false;
  const obs = new Date(m.obsTime);
  const age = now - obs;
  $('now-sub').textContent = `METAR ${fmtTime(obs)}${age > 90 * 6e4 ? ` · ${fmtDuration(age)} ago` : ''}`;

  const wind = mph(m.wspd), gust = mph(m.wgst);
  const tiles = [];
  if (m.temp != null) {
    const fl = wind != null ? feelsLike(m.temp, wind) : m.temp;
    tiles.push(['Feels like', fmtT(fl), fl < m.temp ? `${fmtT(m.temp)} with wind chill` : `Air ${fmtT(m.temp)}`]);
  }
  if (m.temp != null && m.dewp != null) {
    const spread = m.temp - m.dewp;
    tiles.push(['Humidity', `${humidity(m.temp, m.dewp)}%`, `Dew point ${fmtT(m.dewp)}${spread <= 1 ? ' · damp' : ''}`]);
  }
  if (m.qnh != null) {
    const tr = pressureTrend(m, h);
    tiles.push(['Pressure', `${m.qnh}${tr ? ` ${tr.arrow}` : ''}`, tr ? `hPa · ${tr.how}` : `hPa · ${pressureFeel(m.qnh)}`]);
  }
  if (wind != null) {
    const dir = degToCompass(m.wdir);
    tiles.push(['Wind', wind ? `${wind} mph` : 'Calm', [wind ? dir : '', gust ? `gusts ${gust}` : ''].filter(Boolean).join(' · ') || ' ']);
  }
  const [vis, visWord] = visText(m.visM);
  tiles.push(['Visibility', vis, visWord]);
  const low = lowestCloud(m.clouds);
  tiles.push(['Cloud', m.wx ? decodeWx(m.wx) : skyText(m), low ? `${COVER[low.cover].replace(/ clouds?$/, '')} at ${ft(low.base)}` : m.cavok ? 'None below 5,000 ft' : 'No low cloud']);
  $('now-tiles').replaceChildren(...tiles.map(([k, v, s]) => el('div', { class: 'tile' },
    el('span', { class: 'tile-k', text: k }), el('strong', { class: 'tile-v', text: v }), el('span', { class: 'tile-s', text: s }))));

  renderPressure(m, h);
  renderTaf(data.taf, now);
  $('raw-metar').textContent = m.raw || '';
  $('raw-taf').textContent = (data.taf && data.taf.raw) || '';
}

// Time marks for the 48-hour charts: each local midnight (labelled with the day it starts) and midday.
const weekday = (t) => new Date(t).toLocaleDateString('en-GB', { weekday: 'short' });
function dayMarks(from, to) {
  const out = [], d = new Date(from);
  d.setHours(d.getHours() < 12 ? 0 : 12, 0, 0, 0);
  for (; d <= to; d.setHours(d.getHours() + 12)) if (d >= from) out.push({ t: d.valueOf(), midnight: d.getHours() === 0, label: d.getHours() === 0 ? weekday(d) : fmtTime(d) });
  return out;
}

function renderPressure(m, h) {
  const pts = ((h && h.pressure) || []).map((p) => ({ t: Date.parse(p.t), v: p.hpa })).filter((p) => p.v != null);
  const wrap = $('p-wrap'), chart = $('p-chart');
  if (pts.length < 3) { wrap.hidden = true; return; }
  wrap.hidden = false;
  const now = Date.now(), from = now - 48 * 36e5;
  const vs = pts.map((p) => p.v);
  const lo = Math.min(...vs) - 1, hi = Math.max(...vs) + 1;
  const L = 34, R = 286, T = 8, B = 56;
  const x = (t) => L + ((Math.max(t, from) - from) / (now - from)) * (R - L);
  const y = (v) => B - ((v - lo) / (hi - lo)) * (B - T);
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)} ${y(p.v).toFixed(1)}`).join('');
  const first = pts[0], last = pts[pts.length - 1];
  chart.replaceChildren(svg('desc', { id: 'p-desc' }, `Pressure over 48 hours, from ${first.v} to ${last.v} hPa.`),
    svg('line', { class: 'grid', x1: L, x2: R, y1: B, y2: B }),
    ...dayMarks(from, now).filter((k) => k.midnight).flatMap((k) => [svg('line', { class: 'midnight', x1: x(k.t), x2: x(k.t), y1: T - 4, y2: B }),
      svg('text', { class: 'day', x: x(k.t), y: B + 13, 'text-anchor': 'middle' }, k.label)]),
    svg('path', { class: 'line', d }),
    svg('circle', { class: 'mark', cx: x(last.t), cy: y(last.v), r: 3.5 }),
    svg('text', { class: 'lbl', x: L - 6, y: y(first.v) + 4, 'text-anchor': 'end' }, String(first.v)),
    svg('text', { class: 'lbl', x: R + 6, y: y(last.v) + 4 }, String(last.v)));
  const tr = pressureTrend(m, h);
  $('p-trend').textContent = `${pressureFeel(m.qnh)}${tr ? ` · ${tr.d > 0 ? '+' : ''}${Math.round(tr.d)} in 3h` : ''}`;
}

const TAF_CHANGE = { BECMG: 'Becoming', TEMPO: 'At times', FM: 'From' };
function renderTaf(taf, now) {
  const wrap = $('taf-wrap');
  const periods = ((taf && taf.periods) || []).filter((p) => Date.parse(p.to) > now);
  if (!periods.length) { wrap.hidden = true; return; }
  wrap.hidden = false;
  $('taf-sub').textContent = `until ${fmtTime(new Date(taf.to))}`;
  $('taf-list').replaceChildren(...periods.map((p) => {
    const tag = p.prob ? `${p.prob}% chance` : TAF_CHANGE[p.change] || '';
    const bits = [];
    if (p.wspd != null) bits.push(p.wspd ? `${degToCompass(p.wdir)} ${mph(p.wspd)} mph${p.wgst ? `, gusts ${mph(p.wgst)}` : ''}` : 'Calm');
    if (p.wx) bits.push(decodeWx(p.wx));
    if (p.visM != null && p.visM < 10000) bits.push(`visibility ${visText(p.visM)[0]}`);
    const c = ceiling(p.clouds) || lowestCloud(p.clouds);
    if (c) bits.push(`${COVER[c.cover].toLowerCase()} at ${ft(c.base)}`);
    return el('li', { class: p.change === 'TEMPO' || p.prob ? 'taf-maybe' : '' },
      el('span', { class: 'taf-when', text: `${fmtTime(new Date(p.from))}–${fmtTime(new Date(p.to))}` }),
      el('span', {}, tag ? el('em', { text: `${tag} ` }) : null, cap(bits.join(' · ')) || 'No change'));
  }));
}

// ---------- Wind at home ----------
// The house is drawn from above, front wall facing "down" (+y), then rotated so the front points
// to the facing bearing. The shape is a rough trace of the footprint from the map.
const KEY_FACING = 'iomw.facing';
const DEFAULT_FACING = 127;   // measured from the map: front faces the road, SE
const houseFacing = () => { const v = parseFloat(store.get(KEY_FACING)); return Number.isFinite(v) ? ((v % 360) + 360) % 360 : DEFAULT_FACING; };
const POINTS8 = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const deg8 = (d) => POINTS8[Math.round((((d % 360) + 360) % 360) / 45) % 8];
const angleDiff = (a, b) => ((a - b + 540) % 360) - 180;   // -180..180

// Traced from the map (units ≈ map pixels): x runs along the house, NE end at +x, SW end at -x;
// the back wall (NW) is straight, and the front (SE) steps out where the SW half is wider.
function houseShape() {
  const g = svg('g', { class: 'hw-house' });
  g.append(
    svg('rect', { class: 'hw-out', x: -85, y: -4, width: 12, height: 12, rx: 1 }),                // outbuilding off the SW end
    svg('path', { class: 'hw-wall', d: 'M61 -19V5H-3V19H-60V-19Z' }),                             // footprint
    svg('path', { class: 'hw-roof', d: 'M61 -19L49 -7L61 5M49 -7H-3' +                            // NE wing: hipped, ridge to the join
      'M-3 -19L-22 0L-3 19M-22 0H-41M-60 -19L-41 0L-60 19' }),                                     // SW wing: hipped
    svg('rect', { class: 'hw-door', x: 20, y: 4, width: 9, height: 4, rx: 1 }),                   // front door
    // Walls that light up when the sun is on them.
    svg('path', { class: 'hw-lit', 'data-wall': 'front', d: 'M61 5H-3V19H-60' }),
    svg('path', { class: 'hw-lit', 'data-wall': 'back', d: 'M61 -19H-60' }),
    svg('path', { class: 'hw-lit', 'data-wall': 'left', d: 'M61 -19V5' }),                        // NE end (F - 90)
    svg('path', { class: 'hw-lit', 'data-wall': 'right', d: 'M-60 -19V19' }));                    // SW end (F + 90)
  return g;
}

// ---------- Sun on the house, drying, frost ----------
const WALL_OFFSET = { front: 0, right: 90, back: 180, left: -90 };   // outward bearing = facing + offset
const GARDEN = ['front', 'left'];                                     // the garden is to the front and the NE end
const sunLit = (pos, F, wall) => pos.altitude > 2 && Math.abs(angleDiff(pos.azimuth, F + WALL_OFFSET[wall])) < 85;
const wallName = (wall, F) => ({ front: 'the front', back: 'the back', right: `the ${deg8(F + 90)} end`, left: `the ${deg8(F - 90)} end` })[wall];
const gardenName = (wall, F) => (wall === 'front' ? 'Front garden' : `${deg8(F - 90)} side`);

// When each wall is in sun on a given day: { wall: [{ from, to }] }, sampled every 5 minutes.
function sunSchedule(day, F) {
  const start = new Date(day); start.setHours(0, 0, 0, 0);
  const out = { front: [], right: [], back: [], left: [] };
  const open = {};
  for (let t = start.valueOf(); t <= start.valueOf() + 864e5; t += 5 * 6e4) {
    const pos = Astro.sunPosition(new Date(t));
    for (const w of Object.keys(out)) {
      const on = sunLit(pos, F, w);
      if (on && !open[w]) open[w] = t;
      if (!on && open[w]) { out[w].push({ from: new Date(open[w]), to: new Date(t) }); open[w] = 0; }
    }
  }
  return out;
}

function sunOnHouse(now, info, F) {
  const pos = Astro.sunPosition(now);
  const up = pos.altitude > 0;
  const afterSunset = now > info.sunset;
  const day = new Date(now); if (afterSunset) day.setDate(day.getDate() + 1);
  const sched = sunSchedule(day, F);
  const when = afterSunset ? ' tomorrow' : '';
  const lit = Object.keys(WALL_OFFSET).filter((w) => sunLit(pos, F, w));
  let title;
  if (lit.length) title = `Sun on ${lit.map((w) => wallName(w, F)).join(' and ')}`;
  else if (up) title = 'Sun too low to reach the house';
  else {
    const rise = afterSunset ? info.nextSunrise : info.sunrise;
    const rp = Astro.sunPosition(rise);
    const facing = Object.keys(WALL_OFFSET).reduce((a, w) => (Math.abs(angleDiff(rp.azimuth, F + WALL_OFFSET[w])) < Math.abs(angleDiff(rp.azimuth, F + WALL_OFFSET[a])) ? w : a), 'front');
    title = `Sun rises ${fmtTime(rise)}${when}, out ${facing === 'front' ? 'of the front windows' : `past ${wallName(facing, F)}`}`;
  }
  const lines = GARDEN.map((w) => {
    const spans = sched[w], name = gardenName(w, F);
    const nowSpan = spans.find((s) => s.from <= now && now < s.to);
    if (nowSpan) return `${name} in sun until ${fmtTime(nowSpan.to)}`;
    const next = spans.find((s) => s.from > now);
    if (next) return `${name}: sun ${fmtTime(next.from)}–${fmtTime(next.to)}${when}`;
    const past = spans[spans.length - 1];
    if (past) return `${name}: sun finished at ${fmtTime(past.to)}`;
    return `${name}: no direct sun${when || ' today'}`;
  });
  return { pos, up, lit, title, detail: lines.join(' · ') };
}

const PRECIP = /RA|DZ|SN|SG|GR|GS|PL|SH|TS/;
function dryingVerdict(data, info, now) {
  const m = metarUsable(data.metar, now) ? data.metar : null;
  const late = now > new Date(info.sunset.valueOf() - 75 * 6e4);
  const early = now < new Date(info.sunrise.valueOf() + 60 * 6e4);   // night air is always damp: use the forecast
  if (late || early || !m || m.dewp == null) {
    // Too late for today, too early, or no live reading: judge tomorrow (or today) from the forecast.
    const d = late ? info.days[info.idx + 1] : info.today;
    if (!d) return null;
    const rain = Math.max(0, ...String(d.rainfall || '').split(/[^\d.]+/).map(Number).filter((n) => !isNaN(n)));
    const wind = parseFloat(d.windSpeed) || 0;
    const score = (rain < 0.5 ? 2 : rain <= 2 ? 1 : -2)   // "0-2 mm" counts as a few spots, not a wet day + (wind >= 15 ? 2 : wind >= 7 ? 1 : 0) + (/sunny|clear/.test(d.icon) ? 1 : 0);
    const word = score >= 4 ? 'Great' : score >= 3 ? 'Good' : score >= 2 ? 'Fair' : 'Poor';
    return { title: `${late ? 'Tomorrow: ' : early ? 'Today: ' : ''}${word} drying ${word === 'Poor' ? 'weather' : 'day'}`,
      detail: `${rain ? `${d.rainfall} mm rain` : 'Dry'} · ${wind} mph wind (forecast)`, good: score >= 3 };
  }
  const rh = humidity(m.temp, m.dewp), wind = mph(m.wspd) || 0;
  const score = (rh < 70 ? 2 : rh < 85 ? 1 : rh >= 92 ? -1 : 0) + (wind >= 18 ? 2 : wind >= 10 ? 1 : 0) + (m.temp >= 12 ? 1 : 0)
    + (/sunny|clear/.test(info.today.icon || '') ? 1 : 0);
  const detail = `${rh}% humidity · ${wind} mph · dusk ${fmtTime(info.sunset)}`;
  if (m.wx && PRECIP.test(m.wx)) return { title: 'Poor drying – raining now', detail, good: false };
  // Rain in the airport forecast before dusk (firm, or at least a 40% chance)?
  const wet = ((data.taf && data.taf.periods) || []).find((p) => p.wx && PRECIP.test(p.wx) && (!p.prob || p.prob >= 40)
    && Date.parse(p.to) > now && Date.parse(p.from) < info.sunset);
  if (wet) {
    const at = new Date(Math.max(Date.parse(wet.from), now.valueOf()));
    return score >= 2 && at - now > 2 * 36e5
      ? { title: `Fair drying until ${fmtTime(at)}, then showers`, detail, good: false }
      : { title: 'Poor drying – showers about', detail, good: false };
  }
  const word = score >= 4 ? 'Great' : score >= 3 ? 'Good' : score >= 2 ? 'Fair' : 'Poor';
  return { title: word === 'Poor' ? `Poor drying – ${rh >= 85 ? 'too damp' : 'too still'}` : `${word} drying day`, detail, good: score >= 3 };
}

function frostAlert(data, info, now, h) {
  const m = metarUsable(data.metar, now) ? data.metar : null;
  const fmtLow = (v) => fmtT(Math.round(v));
  if (now.getHours() < 10) {
    // This morning: what the airport has seen since midnight.
    const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
    const temps = ((h && h.hours) || []).filter((p) => p.temp != null && Date.parse(p.t) >= midnight).map((p) => p.temp);
    if (m) temps.push(m.temp);
    if (!temps.length) return null;
    const low = Math.min(...temps);
    if ((m && m.temp <= 0) || low <= 0) return { title: 'Frost this morning – allow time to clear the car', detail: `Low ${fmtLow(low)} overnight at the airport`, hot: true };
    if (low <= 2) return { title: 'Car may be frosty – check before you go', detail: `Low ${fmtLow(low)} overnight at the airport`, hot: false };
    return { title: 'No frost this morning', detail: `Low ${fmtLow(low)} overnight at the airport`, hot: false };
  }
  // Tonight: tomorrow's forecast low, nudged by what the sky's doing now.
  const t = info.days[info.idx + 1];
  if (!t || t.minTemp == null) return null;
  const low = parseFloat(t.minTemp);
  const clearCalm = m && isClearSky(m) && (m.wspd || 0) <= 6;
  const dampAir = m && m.dewp != null && m.dewp <= 2;
  if (low <= 0 || (low <= 2 && clearCalm)) return { title: 'Scrape the car tomorrow – frost likely', detail: `Forecast low ${fmtLow(low)}${clearCalm ? ' · clear and calm now' : ''}`, hot: true };
  if (low <= 2 || (low <= 4 && clearCalm && dampAir)) return { title: 'Car may frost over by morning', detail: `Forecast low ${fmtLow(low)}`, hot: false };
  return { title: 'No frost expected tonight', detail: `Forecast low ${fmtLow(low)}`, hot: false };
}

function renderHomeExtras(data, now) {
  const info = todayInfo(now), F = houseFacing(), C = 120;
  const sun = sunOnHouse(now, info, F);
  // Sun marker on the rim, and the sunlit walls highlighted.
  const g = $('hw-sun');
  if (sun.pos.altitude > -1) {
    const a = (sun.pos.azimuth * Math.PI) / 180;
    g.replaceChildren(svg('circle', { class: 'hw-sundot', cx: C + 104 * Math.sin(a), cy: C - 104 * Math.cos(a), r: 8 }));
  } else g.replaceChildren();
  document.querySelectorAll('#hw-house .hw-lit').forEach((p) => p.classList.toggle('on', sun.lit.includes(p.dataset.wall)));

  // Under thick cloud or rain the geometry still holds, but say so.
  const m = metarUsable(data.metar, now) ? data.metar : null;
  const overcast = m && ((m.wx && PRECIP.test(m.wx)) || (m.clouds || []).some((c) => c.cover === 'BKN' || c.cover === 'OVC'));
  const sunTitle = sun.lit.length && overcast ? `${sun.title}, when it breaks through` : sun.title;
  const items = [{ icon: sun.up ? (overcast ? '🌥️' : '☀️') : '🌅', ...sun, title: sunTitle, hot: false }];
  const dry = dryingVerdict(data, info, now);
  if (dry) items.push({ icon: '👕', title: dry.title, detail: dry.detail, hot: dry.good });
  const frost = frostAlert(data, info, now, state.history);
  if (frost) items.push({ icon: frost.hot ? '🧊' : '🚗', ...frost });
  $('home-list').replaceChildren(...items.map((it) => el('li', { class: it.hot ? 'hot' : '' },
    el('span', { class: 'hl-icon', 'aria-hidden': 'true', text: it.icon }),
    el('div', {}, el('div', { class: 'hl-title', text: it.title }), el('div', { class: 'hl-detail', text: it.detail })))));
}

function homeWind(data, now) {
  const m = metarUsable(data.metar, now) ? data.metar : null;
  if (m && m.wspd != null) {
    return { deg: typeof m.wdir === 'number' ? m.wdir : null, mph: mph(m.wspd), gust: mph(m.wgst),
      src: `Airport · ${fmtTime(new Date(m.obsTime))}` };
  }
  const t = todayInfo(now).today;
  if (!t) return null;
  const i = POINTS.indexOf(compass(t.windDirection || ''));
  return { deg: i >= 0 ? i * 22.5 : null, mph: Math.round(parseFloat(t.windSpeed)) || 0, gust: null, src: "Today's forecast" };
}

function renderHomeWind(data, now) {
  const w = homeWind(data, now), card = $('home-wind');
  if (!w) { card.hidden = true; return; }
  card.hidden = false;
  const F = houseFacing(), C = 120;
  $('hw-sub').textContent = w.src;

  // Compass ring: 16 ticks, N/E/S/W labels, and a "front" marker that stays upright.
  const ticks = [];
  for (let i = 0; i < 16; i++) {
    const long = i % 4 === 0;
    ticks.push(svg('line', { class: long ? 'hw-tick major' : 'hw-tick', x1: C, x2: C, y1: 16, y2: long ? 27 : 22, transform: `rotate(${i * 22.5} ${C} ${C})` }));
  }
  $('hw-ticks').replaceChildren(...ticks);
  const at = (bearing, r) => [C + r * Math.sin((bearing * Math.PI) / 180), C - r * Math.cos((bearing * Math.PI) / 180)];
  const labels = ['N', 'E', 'S', 'W'].map((t, i) => { const [x, y] = at(i * 90, 88); return svg('text', { class: t === 'N' ? 'hw-cardinal n' : 'hw-cardinal', x, y: y + 4, 'text-anchor': 'middle' }, t); });
  const [fx, fy] = at(F, 34);
  labels.push(svg('text', { class: 'hw-front', x: fx, y: fy + 3, 'text-anchor': 'middle' }, 'FRONT'));
  $('hw-labels').replaceChildren(...labels);

  const house = houseShape();
  house.setAttribute('transform', `translate(${C} ${C}) rotate(${F - 180}) scale(0.92) translate(12 0)`);
  $('hw-house').replaceChildren(house);

  // Wind: streaks blowing across the rose and an arrow on the rim, both drawn "from the top" then rotated.
  const calm = !w.mph || w.mph < 2;
  const known = w.deg != null && !calm;
  if (known) {
    const dur = Math.max(0.5, 3.2 - w.mph / 12).toFixed(2);
    const streaks = [58, 88, 152, 182].map((x, i) => svg('line', { class: 'hw-streak', x1: x, x2: x, y1: 8, y2: 232, style: `animation-duration:${dur}s;animation-delay:-${(i * 0.37).toFixed(2)}s` }));
    const g = svg('g', { transform: `rotate(${w.deg} ${C} ${C})` }); g.append(...streaks);
    $('hw-wind').replaceChildren(g);
    const a = svg('g', { transform: `rotate(${w.deg} ${C} ${C})` });
    a.append(svg('path', { class: 'hw-arrow', d: `M${C} 4V38` }), svg('path', { class: 'hw-tip', d: `M${C - 8} 32L${C} 46L${C + 8} 32Z` }));
    $('hw-arrow').replaceChildren(a);
  } else {
    $('hw-wind').replaceChildren(); $('hw-arrow').replaceChildren();
  }

  // Which wall it's hitting, which side is sheltered, and any change coming in the airport forecast.
  const walls = { front: `the front (${deg8(F)} side)`, back: `the back (${deg8(F + 180)} side)`, right: `the ${deg8(F + 90)} end`, left: `the ${deg8(F - 90)} end` };
  const lee = { front: 'back', back: 'front', right: 'left', left: 'right' };
  let head, wall = '', leeText = '';
  if (calm) head = 'Calm';
  else if (!known) head = `Variable · ${w.mph} mph`;
  else {
    head = `From the ${degToCompass(w.deg)} · ${w.mph} mph${w.gust ? `, gusts ${w.gust}` : ''}`;
    const rel = angleDiff(w.deg, F);
    const side = Math.abs(rel) <= 45 ? 'front' : Math.abs(rel) >= 135 ? 'back' : rel > 0 ? 'right' : 'left';
    wall = `Blowing onto ${walls[side]}`;
    // Talk about the garden (front and NE end): which part is in the wind and which is sheltered.
    const ref = (g) => (g === 'front' ? 'the front garden' : `the ${deg8(F - 90)} side`);
    if (GARDEN.includes(lee[side])) leeText = `Sheltered: ${ref(lee[side])}`;
    else if (GARDEN.includes(side)) leeText = `${cap(ref(side))} is in the wind; ${ref(GARDEN.find((g) => g !== side))} is more sheltered`;
    else leeText = `Sheltered: ${walls[lee[side]]}`;
  }
  $('hw-head').textContent = head;
  $('hw-wall').textContent = wall;
  $('hw-lee').textContent = leeText;
  $('hw-desc').textContent = `${head}. ${wall}. The house faces ${deg8(F)} (${Math.round(F)}°).`;

  let later = '';
  const taf = data.taf;
  if (taf && taf.periods && known) {
    const next = taf.periods.find((p) => Date.parse(p.from) > now && p.change !== 'TEMPO' && !p.prob && typeof p.wdir === 'number' && p.wspd != null
      && (Math.abs(angleDiff(p.wdir, w.deg)) >= 45 || Math.abs(mph(p.wspd) - w.mph) >= 8));
    if (next) later = `Later: from the ${degToCompass(next.wdir)}, ${mph(next.wspd)} mph${next.wgst ? ` gusting ${mph(next.wgst)}` : ''} from ${fmtTime(new Date(next.from))}`;
  }
  $('hw-later').textContent = later;
  renderHomeExtras(data, now);
}

// ---------- Tides (Douglas, from the short-lived tides gist written by node1) ----------
// The licence allows caching ADMIRALTY data for 24 hours, so anything older is dropped, here and in storage.
const TIDE_MAX_AGE = 24 * 36e5;
const tidesFresh = (doc) => doc && Array.isArray(doc.events) && Date.now() - Date.parse(doc.generatedAt) < TIDE_MAX_AGE;
const tideEvents = () => (tidesFresh(state.tides) ? state.tides.events.map((e) => ({ ...e, t: new Date(e.t) })) : []);

async function loadTides(history) {
  let doc = null;
  if (location.hash === '#demo') doc = demoTides(new Date());
  else if (history && history.tides && history.tides.gist) {
    try {
      const r = await fetch(`https://gist.githubusercontent.com/raw/${encodeURIComponent(history.tides.gist)}/tides.json`, { cache: 'no-store' });
      if (r.ok) doc = await r.json();
    } catch {}
  }
  if (!tidesFresh(doc)) { try { doc = JSON.parse(store.get(KEY_TIDES) || 'null'); } catch { doc = null; } }
  state.tides = tidesFresh(doc) ? doc : null;
  store.set(KEY_TIDES, state.tides && location.hash !== '#demo' ? JSON.stringify(state.tides) : null);
}

// Made-up tides for #demo only (a 12h25m tide with a spring/neap cycle); never real data.
function demoTides(now) {
  const events = [];
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  for (let t = start.valueOf() - 6 * 36e5 + 3.2 * 36e5, i = 0; t < start.valueOf() + 8 * 864e5; t += 6.21 * 36e5, i++) {
    const amp = 2.2 + 0.9 * Math.cos((2 * Math.PI * (t - start)) / (14.77 * 864e5));
    events.push({ type: i % 2 ? 'LW' : 'HW', t: new Date(t).toISOString(), h: Math.round((i % 2 ? 4 - amp : 4 + amp) * 10) / 10 });
  }
  return { generatedAt: new Date(now).toISOString(), method: 'demo', note: 'Made-up demo tides', attribution: '', events };
}

// Height at time t: cosine interpolation between the surrounding high and low waters. The data starts
// at the day's first tide, so for drawing, one estimated tide is added before the first and after the last
// (same spacing and height as the neighbouring tide of that kind).
function tideHeight(ev, t) {
  if (ev.length < 3) return null;
  const pre = { t: new Date(2 * ev[0].t - ev[1].t), h: ev[1].h };
  const n = ev.length, post = { t: new Date(2 * ev[n - 1].t - ev[n - 2].t), h: ev[n - 2].h };
  const all = [pre, ...ev, post];
  const i = all.findIndex((e) => e.t > t);
  if (i <= 0) return null;
  const a = all[i - 1], b = all[i];
  return a.h + ((b.h - a.h) * (1 - Math.cos((Math.PI * (t - a.t)) / (b.t - a.t)))) / 2;
}
const fmtTide = (e) => `${e.type === 'HW' ? 'High' : 'Low'} ${fmtTime(e.t)} (${e.h.toFixed(1)} m)`;
function tideLine(dateKey) {
  const day = tideEvents().filter((e) => localDateKey(e.t) === dateKey);
  return day.length ? day.map(fmtTide).join(' · ') : '';
}

function renderTides(now) {
  const card = $('tides'), ev = tideEvents();
  if (ev.length < 3) { card.hidden = true; return; }
  card.hidden = false;
  const doc = state.tides;
  const next = ev.find((e) => e.t > now);
  const h = tideHeight(ev, now);
  $('tide-label').textContent = next ? `${next.type === 'HW' ? 'High' : 'Low'} water in` : '';
  $('tide-value').textContent = next ? fmtDuration(next.t - now) : '';
  // Spring or neap: today's biggest rise or fall.
  const key = localDateKey(now);
  const today = ev.filter((e) => localDateKey(e.t) === key);
  const ranges = ev.slice(1).map((e, i) => ({ t: e.t, r: Math.abs(e.h - ev[i].h) })).filter((x) => localDateKey(x.t) === key);
  const range = ranges.length ? Math.max(...ranges.map((x) => x.r)) : null;
  const kind = range == null ? '' : range >= 5 ? 'Spring tides' : range <= 3.8 ? 'Neap tides' : 'Mid-range tides';
  $('tide-now').textContent = [h != null && next ? `${next.type === 'HW' ? '↑ Rising' : '↓ Falling'}, ${h.toFixed(1)} m now` : '',
    next ? `${next.type === 'HW' ? 'high' : 'low'} ${fmtTime(next.t)} (${next.h.toFixed(1)} m)` : '',
    kind && `${kind} (range ${range.toFixed(1)} m)`].filter(Boolean).join(' · ');
  $('tide-sub').textContent = doc.method === 'douglas' ? 'ADMIRALTY' : doc.method === 'demo' ? 'demo' : 'approx.';

  // Today's curve, midnight to midnight, heights above chart datum.
  const chart = $('tide-chart');
  const L = 26, R = 304, T = 18, B = 92;
  const from = new Date(now); from.setHours(0, 0, 0, 0);
  const to = from.valueOf() + 864e5;
  const x = (t) => L + ((t - from) / (to - from)) * (R - L);
  const y = (v) => B - (v / 8) * (B - T);
  const kids = [svg('desc', { id: 'tide-desc' }, `Tide at Douglas today: ${today.map(fmtTide).join(', ')}.`)];
  const defs = svg('defs');
  const g = svg('linearGradient', { id: 'tArea', x1: 0, x2: 0, y1: 0, y2: 1 });
  g.append(svg('stop', { offset: 0, 'stop-color': '#5fd0e6', 'stop-opacity': '.35' }), svg('stop', { offset: 1, 'stop-color': '#5fd0e6', 'stop-opacity': '0' }));
  defs.append(g); kids.push(defs);
  for (const v of [0, 4, 8]) kids.push(svg('line', { class: 'grid', x1: L, x2: R, y1: y(v), y2: y(v) }), svg('text', { class: 'axis', x: L - 5, y: y(v) + 3, 'text-anchor': 'end' }, `${v}m`));
  for (let hr = 0; hr <= 24; hr += 6) kids.push(svg('text', { class: 'axis', x: x(from.valueOf() + hr * 36e5), y: B + 14, 'text-anchor': 'middle' }, pad(hr % 24) + ':00'));
  const pts = [];
  for (let t = from.valueOf(); t <= to; t += 10 * 6e4) { const v = tideHeight(ev, new Date(t)); if (v != null) pts.push([x(t), y(v)]); }
  if (pts.length > 1) {
    const d = pts.map(([px, py], i) => `${i ? 'L' : 'M'}${px.toFixed(1)} ${py.toFixed(1)}`).join('');
    kids.push(svg('path', { class: 'area', d: `${d}L${pts[pts.length - 1][0].toFixed(1)} ${B}L${pts[0][0].toFixed(1)} ${B}Z` }), svg('path', { class: 'line', d }));
  }
  for (const e of today) {
    const up = e.type === 'HW';
    kids.push(svg('circle', { class: 'mark', cx: x(e.t), cy: y(e.h), r: 3 }),
      svg('text', { class: 'lbl', x: Math.min(Math.max(x(e.t), L + 16), R - 16), y: y(e.h) + (up ? -7 : 14), 'text-anchor': 'middle' }, fmtTime(e.t)));
  }
  if (h != null) kids.push(svg('line', { class: 'now', x1: x(now), x2: x(now), y1: T - 6, y2: B }), svg('circle', { class: 'now-dot', cx: x(now), cy: y(h), r: 4.5 }));
  chart.replaceChildren(...kids);

  const tk = new Date(now); tk.setDate(tk.getDate() + 1);
  const tomorrow = tideLine(localDateKey(tk));
  $('tide-tomorrow').textContent = tomorrow ? `Tomorrow: ${tomorrow}` : '';
  const official = el('a', { href: 'https://easytide.admiralty.co.uk/?PortID=0468', target: '_blank', rel: 'noopener', text: 'EasyTide' });
  $('tide-attrib').replaceChildren(
    `${doc.note || ''}${doc.note ? '. ' : ''}Heights above chart datum. Not for navigation; official times on `, official, '.',
    doc.attribution ? el('br') : '', doc.attribution || '');
}

// ---------- History (from history.json, recorded on node1) ----------
const SVG_NS = 'http://www.w3.org/2000/svg';
function svg(tag, attrs = {}, text) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
}
const fmtT = (v) => `${Number.isInteger(v) ? v : v.toFixed(1)}°`;

function renderHistory(h) {
  const card = $('history');
  if (!h || !h.hours) { card.hidden = true; return; }
  card.hidden = false;
  const now = Date.now(), from = now - 48 * 36e5;
  // temp null = the airport had no reading (or the scraper didn't run): a gap, not a value.
  const raw = h.hours.map((p) => ({ t: new Date(p.t).valueOf(), v: typeof p.temp === 'number' ? p.temp : null })).filter((p) => p.t >= from - 36e5);
  const pts = raw.filter((p) => p.v != null);
  const since = h.since ? new Date(h.since) : null;
  $('h-sub').textContent = since ? `tracking since ${fmtDay(since)}` : '';

  const chart = $('h-chart'), tip = $('h-tip');
  const enough = pts.length >= 3;
  chart.style.display = enough ? '' : 'none';
  const tail = raw[raw.length - 1];
  const paused = enough && tail && tail.v == null;
  $('h-empty').hidden = enough && !paused;
  $('h-empty').textContent = paused
    ? `No airport reading since ${fmtTime(new Date(pts[pts.length - 1].t))} – the line picks up when readings return.`
    : 'Collecting readings – the chart fills in over the next few hours.';
  chart.replaceChildren(svg('desc', { id: 'h-desc' }));
  tip.hidden = true;

  if (enough) {
    // Layout: plot area inside a 320x150 viewBox.
    const L = 26, R = 304, T = 16, B = 124;
    const vs = pts.map((p) => p.v);
    let lo = Math.floor(Math.min(...vs)) - 1, hi = Math.ceil(Math.max(...vs)) + 1;
    const step = [1, 2, 5, 10].find((s) => (hi - lo) / s <= 4) || 10;
    lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
    const x = (t) => L + ((t - from) / (now - from)) * (R - L);
    const y = (v) => B - ((v - lo) / (hi - lo)) * (B - T);

    const defs = svg('defs');
    const grad = svg('linearGradient', { id: 'hArea', x1: 0, x2: 0, y1: 0, y2: 1 });
    grad.append(svg('stop', { offset: 0, 'stop-color': '#8fd3ff', 'stop-opacity': '.28' }), svg('stop', { offset: 1, 'stop-color': '#8fd3ff', 'stop-opacity': '0' }));
    defs.append(grad);
    chart.append(defs);

    for (let v = lo; v <= hi; v += step) {
      chart.append(svg('line', { class: 'grid', x1: L, x2: R, y1: y(v), y2: y(v) }), svg('text', { class: 'axis', x: L - 5, y: y(v) + 3, 'text-anchor': 'end' }, `${v}°`));
    }
    // X axis: midday, and a faint line at each midnight labelled with the day that starts there.
    for (const k of dayMarks(from, now)) {
      if (k.midnight) chart.append(svg('line', { class: 'midnight', x1: x(k.t), x2: x(k.t), y1: T - 6, y2: B }));
      chart.append(svg('text', { class: k.midnight ? 'day' : 'axis', x: x(k.t), y: B + 18, 'text-anchor': 'middle' }, k.label));
    }

    // Solid line and soft area through real readings; a dotted line joins across gaps.
    // (Long flat stretches are thinned to their ends server-side, so distance alone isn't a gap.)
    const vis = pts.filter((p) => p.t >= from);
    const segs = [[]];
    raw.filter((p) => p.t >= from).forEach((p) => {
      if (p.v == null) { if (segs[segs.length - 1].length) segs.push([]); } else segs[segs.length - 1].push(p);
    });
    const runs = segs.filter((s) => s.length);
    const xy = (p) => `${x(p.t).toFixed(1)} ${y(p.v).toFixed(1)}`;
    let d = '', area = '', gaps = '';
    runs.forEach((s, i) => {
      d += s.map((p, j) => `${j ? 'L' : 'M'}${xy(p)}`).join('');
      area += `M${x(s[0].t).toFixed(1)} ${B}` + s.map((p) => `L${xy(p)}`).join('') + `L${x(s[s.length - 1].t).toFixed(1)} ${B}Z`;
      if (i) gaps += `M${xy(runs[i - 1][runs[i - 1].length - 1])}L${xy(s[0])}`;
    });
    chart.append(svg('path', { class: 'area', d: area }), svg('path', { class: 'line-gap', d: gaps }), svg('path', { class: 'line', d }));
    // A small dot for every reading, so a steady spell shows its readings rather than a bare line.
    const dots = svg('g', { class: 'dots' });
    dots.append(...vis.map((p) => svg('circle', { cx: x(p.t).toFixed(1), cy: y(p.v).toFixed(1), r: 1.6 })));
    chart.append(dots);

    // Direct labels: low, high and latest only.
    const lowP = vis.reduce((a, b) => (b.v < a.v ? b : a)), highP = vis.reduce((a, b) => (b.v > a.v ? b : a)), last = vis[vis.length - 1];
    const label = (p, text, above) => {
      const px = Math.min(Math.max(x(p.t), L + 14), R - 14);
      chart.append(svg('circle', { class: 'mark', cx: x(p.t), cy: y(p.v), r: 4 }),
        svg('text', { class: 'lbl', x: px, y: y(p.v) + (above ? -9 : 17), 'text-anchor': 'middle' }, text));
    };
    // Skip a high/low label that the latest one already covers (same value, or close enough to collide).
    const clash = (p) => p === last || p.v === last.v || Math.abs(x(p.t) - x(last.t)) < 28;
    if (!clash(highP)) label(highP, fmtT(highP.v), true);
    if (!clash(lowP) && lowP !== highP) label(lowP, fmtT(lowP.v), false);
    // Put the latest label on the side away from the incoming line.
    const prev = vis[vis.length - 2];
    label(last, fmtT(last.v), prev ? prev.v <= last.v : last.v < (lo + hi) / 2);
    $('h-desc').textContent = `Temperature over the last 48 hours: low ${fmtT(lowP.v)}, high ${fmtT(highP.v)}, latest ${fmtT(last.v)}.`;

    // Crosshair + tooltip, snapping to the nearest reading.
    const cross = svg('line', { class: 'cross', y1: T - 6, y2: B, visibility: 'hidden' });
    const dot = svg('circle', { class: 'mark', r: 5, visibility: 'hidden' });
    const hit = svg('rect', { x: L, y: 0, width: R - L, height: B + 4, fill: 'transparent' });
    chart.append(cross, dot, hit);
    const move = (ev) => {
      const box = chart.getBoundingClientRect();
      const vx = ((ev.clientX - box.left) / box.width) * 320;
      const p = vis.reduce((a, b) => (Math.abs(x(b.t) - vx) < Math.abs(x(a.t) - vx) ? b : a));
      cross.setAttribute('x1', x(p.t)); cross.setAttribute('x2', x(p.t)); cross.setAttribute('visibility', 'visible');
      dot.setAttribute('cx', x(p.t)); dot.setAttribute('cy', y(p.v)); dot.setAttribute('visibility', 'visible');
      tip.replaceChildren(el('strong', { text: fmtT(p.v) }), `${weekday(p.t)} ${fmtTime(new Date(p.t))}`);
      tip.style.left = `${Math.min(Math.max((x(p.t) / 320) * 100, 14), 86)}%`;
      tip.hidden = false;
    };
    const leave = () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); tip.hidden = true; };
    hit.addEventListener('pointermove', move);
    hit.addEventListener('pointerdown', move);
    hit.addEventListener('pointerleave', leave);
    hit.addEventListener('pointercancel', leave);
  }

  // Records since tracking started.
  const r = h.records || {};
  const when = (s) => { const d = new Date(s); return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${fmtTime(d)}`; };
  const recs = [];
  if (r.coldest) recs.push(`🥶 Coldest ${fmtT(r.coldest.temp)} · ${when(r.coldest.at)}`);
  if (r.warmest) recs.push(`🌡️ Warmest ${fmtT(r.warmest.temp)} · ${when(r.warmest.at)}`);
  if (r.windiest) recs.push(`💨 Windiest ${Math.round(r.windiest.mph)} mph · ${when(r.windiest.at)}`);
  if (r.gustiest) recs.push(`🌬️ Strongest gust ${Math.round(r.gustiest.mph)} mph · ${when(r.gustiest.at)}`);
  if (r.pressureLow && r.pressureHigh) recs.push(`🧭 Pressure ${r.pressureLow.hpa}–${r.pressureHigh.hpa} hPa`);
  if (r.wettest && r.wettest.hours) recs.push(`🌧️ Wettest day ${r.wettest.hours}h of rain · ${new Date(r.wettest.date + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}`);
  if (r.warningsIssued) recs.push(`⚠️ ${r.warningsIssued} warning${r.warningsIssued === 1 ? '' : 's'} recorded`);
  $('h-records').replaceChildren(...recs.map((t) => el('li', { text: t })));

  // Observed vs forecast, newest first.
  const days = (h.days || []).slice().reverse();
  $('h-days').replaceChildren(...days.map((d) => {
    const date = new Date(d.date + 'T12:00:00');
    const isToday = d.date === localDateKey();
    const dayCell = el('td', { text: isToday ? 'Today' : date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' }) });
    for (const w of d.warnings || []) dayCell.append(el('span', { class: `w-dot ${w}`, title: `${w} warning` }));
    return el('tr', {},
      dayCell,
      el('td', { text: `${fmtT(d.min)} – ${fmtT(d.max)}${isToday ? ' so far' : ''}` }),
      el('td', { class: 'fc', text: d.forecastMax != null ? `${fmtT(d.forecastMin)} – ${fmtT(d.forecastMax)}` : '–' }),
      el('td', { class: d.rainHours ? 'rain' : 'fc', text: d.rainHours == null ? '–' : d.rainHours ? `${d.rainHours}h` : 'Dry' }));
  }));
  $('h-days-wrap').hidden = days.length === 0;

  // Accessible table of the hourly readings (the chart's data).
  // Runs of missing readings collapse into one "no reading" row.
  const rows = [];
  raw.forEach((p) => {
    const prev = rows[rows.length - 1];
    if (p.v == null && prev && prev.v == null) prev.to = p.t; else rows.push({ ...p, to: p.t });
  });
  const stamp = (t) => `${fmtDay(new Date(t))} ${fmtTime(new Date(t))}`;
  $('h-rows').replaceChildren(...rows.reverse().map((p) => (p.v == null
    ? el('tr', { class: 'h-gap' }, el('td', { text: p.to > p.t ? `${stamp(p.t)} – ${fmtTime(new Date(p.to))}` : stamp(p.t) }), el('td', { text: 'no reading' }))
    : el('tr', {}, el('td', { text: stamp(p.t) }), el('td', { text: fmtT(p.v) })))));
}

function renderEvents(now) {
  const events = Astro.upcomingEvents(60, now).filter((e) => e.date >= new Date(now.valueOf() - 12 * 36e5)).slice(0, 6);
  $('events-list').replaceChildren(...events.map((e) => {
    const hot = e.great || e.supermoon || e.title.includes('eclipse');
    const when = e.allDay ? fmtDay(e.date) : `${fmtDay(e.date)}, ${fmtTime(e.date)}`;
    return el('li', { class: hot ? 'hot' : '' },
      el('span', { class: 'e-icon', text: e.icon, 'aria-hidden': 'true' }),
      el('div', {},
        el('div', {}, el('span', { class: 'e-title', text: e.title }), el('span', { class: 'e-when', text: relDay(e.date, e.allDay) })),
        el('div', { class: 'e-detail', text: `${when} · ${e.detail}` })));
  }));
  $('events').hidden = events.length === 0;
}

function renderDays(info) {
  const rest = info.days.slice(info.idx + 1);
  // Each day opens to show its full forecast. Keep open days open when the data refreshes.
  const open = new Set([...document.querySelectorAll('#days-list details[open]')].map((x) => x.dataset.date));
  $('days-list').replaceChildren(...rest.map((d) => {
    const date = new Date(d.date + 'T12:00:00');
    const details = el('details', { class: 'day', 'data-date': d.date },
      el('summary', {},
        el('span', { text: date.toLocaleDateString('en-GB', { weekday: 'short' }) }),
        el('span', { class: 'd-icon', text: iconFor(d.icon), 'aria-hidden': 'true' }),
        el('span', { class: 'd-sum', text: `${compass(d.windDirection)} ${d.windSpeed} mph${d.warning ? ' · ⚠ ' + d.warning : ''}` }),
        el('span', { class: 'd-temp' }, `${d.maxTemp}° `, el('span', { text: `${d.minTemp}°` })),
        el('span', { class: 'd-chev', 'aria-hidden': 'true', text: '›' })),
      el('div', { class: 'd-body prose' },
        el('div', { class: 'd-date faint small', text: date.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }) }),
        ...forecastBody(d).filter(Boolean)));
    if (open.has(d.date)) details.open = true;
    return el('li', {}, details);
  }));
  $('days').hidden = rest.length === 0;
}

function renderMeta(data) {
  const issued = parseLocal(data.issuedOn);
  const fetched = data.fetchedAt ? new Date(data.fetchedAt) : null;
  const stale = fetched && (Date.now() - fetched) / 6e4 > STALE_MINUTES;
  $('meta').replaceChildren(
    el('span', { text: `Forecast issued ${fmtWhen(issued)}${data.forecaster ? ' by ' + data.forecaster : ''}.` }), el('br'),
    el('span', { class: stale ? 'stale' : '', text: `Checked ${fmtWhen(fetched)}${stale ? ' (out of date)' : ''}.` }), el('br'),
    el('a', { href: 'https://weather.gov.im', target: '_blank', rel: 'noopener', text: 'Ronaldsway Met Office' }), ' · ',
    el('a', { href: 'https://aurorawatch.lancs.ac.uk/', target: '_blank', rel: 'noopener', text: 'AuroraWatch UK' }), ' · ',
    el('a', { href: 'https://www.swpc.noaa.gov/', target: '_blank', rel: 'noopener', text: 'NOAA SWPC' }));
}

// How long ago the GitHub Action last updated the gist (it runs every 30 min).
function renderFreshness() {
  const f = $('freshness');
  const fetched = state.data && state.data.fetchedAt ? new Date(state.data.fetchedAt) : null;
  if (!fetched || isNaN(fetched)) { f.hidden = true; return; }
  const mins = Math.max(0, Math.round((Date.now() - fetched) / 6e4));
  const ago = mins < 1 ? 'just now' : mins < 60 ? `${mins} min ago`
    : mins < 48 * 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m ago` : `${Math.round(mins / 1440)} days ago`;
  f.className = `freshness${mins > STALE_MINUTES ? ' f-red' : mins > 45 ? ' f-amber' : ''}`;
  f.textContent = `Updated ${ago}${mins > STALE_MINUTES ? ', check the Action' : ''}`;
  f.title = `Scraper last ran ${fmtWhen(fetched)}`;
  f.hidden = false;
}

function setStatus(msg) { $('status').textContent = msg || ''; $('status').hidden = !msg; }

// ---------- Live tick (countdown, sky, midnight rollover) ----------
let tickCount = 0;
function tick() {
  if (!state.data || document.hidden) return;
  const now = new Date();
  if (localDateKey(now) !== state.dayKey) { render(); return; }
  const info = todayInfo(now);
  renderSun(now, info);
  if (++tickCount % 60 === 0) { renderSky(now, info); renderHero(state.data, info, now); renderInsights(state.data, info, now); renderFerry(state.data, now); renderHomeWind(state.data, now); renderTides(now); renderMoon(now); renderFreshness(); }
}

// ---------- Data ----------
async function fetchData() {
  if (location.hash === '#demo') {
    const [w, h] = await Promise.all(['sample-weather.json', 'sample-history.json'].map((f) => fetch(f, { cache: 'no-store' }).then((r) => r.json())));
    return { data: w, history: h };
  }
  const gistId = store.get(KEY_GIST);
  if (!gistId) throw Object.assign(new Error('Not set up'), { setup: true });
  const token = store.get(KEY_TOKEN);
  if (!token) return fetchRaw(gistId);

  // With a token: use the API (5,000 requests/hour per token).
  const headers = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` };
  const r = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, { headers, cache: 'no-store' });
  if (r.status === 404) throw new Error('Gist not found – check the ID in settings.');
  if (r.status === 403 || r.status === 429) throw new Error('GitHub rate limit hit – try again later or add a token.');
  if (!r.ok) throw new Error(`GitHub returned ${r.status}`);
  const gist = await r.json();
  const file = gist.files && gist.files['weather.json'];
  if (!file) throw new Error('weather.json not found in gist.');
  const read = async (f) => (f.truncated ? (await fetch(f.raw_url, { cache: 'no-store' })).text() : f.content);
  const data = JSON.parse(await read(file));
  if (!data.days) throw new Error('Gist has no weather data yet – has the Action run?');
  // history.json is written by node1; it's optional (the GitHub Action backup doesn't write it).
  let history = null;
  const hf = gist.files['history.json'];
  if (hf) { try { history = JSON.parse(await read(hf)); } catch {} }
  return { data, history };
}

// Without a token: read the files from gist.githubusercontent.com. Unlike the API
// (60 requests/hour shared by everything on your connection) this has no rate limit.
// GitHub caches it for up to 5 minutes, which is fine for data updated every 15.
async function fetchRaw(gistId) {
  const url = (file) => `https://gist.githubusercontent.com/raw/${encodeURIComponent(gistId)}/${file}`;
  const [w, h] = await Promise.all([
    fetch(url('weather.json'), { cache: 'no-store' }),
    fetch(url('history.json'), { cache: 'no-store' }).catch(() => null),
  ]);
  if (w.status === 404) throw new Error('Gist not found – check the ID in settings.');
  if (!w.ok) throw new Error(`GitHub returned ${w.status}`);
  const data = await w.json();
  if (!data.days) throw new Error('Gist has no weather data yet – has the scraper run?');
  let history = null;
  if (h && h.ok) { try { history = await h.json(); } catch {} }
  return { data, history };
}

async function loadAurora() {
  if (Date.now() - state.auroraAt < 10 * 6e4 && state.aurora && !state.aurora.error) return;
  const [aw, kp] = await Promise.allSettled([
    fetch(AURORAWATCH_URL, { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error(r.status); return r.text(); }),
    fetch(KP_URL, { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }),
  ]);
  const a = { status: null, kpMax: null };
  if (aw.status === 'fulfilled') {
    const m = aw.value.match(/status_id="(\w+)"/);
    if (m) a.status = m[1].toLowerCase();
  }
  if (kp.status === 'fulfilled' && Array.isArray(kp.value)) {
    // Newer format: objects; older format: header row then arrays.
    const rows = Array.isArray(kp.value[0]) ? kp.value.slice(1).map((r) => ({ time_tag: r[0], kp: r[1] })) : kp.value;
    const now = Date.now();
    const vals = rows
      .map((r) => ({ t: Date.parse(String(r.time_tag).replace(' ', 'T') + (/Z$/.test(r.time_tag) ? '' : 'Z')), kp: parseFloat(r.kp) }))
      .filter((r) => !isNaN(r.kp) && r.t >= now - 3 * 36e5 && r.t <= now + 24 * 36e5)
      .map((r) => r.kp);
    if (vals.length) a.kpMax = Math.max(...vals);
  }
  if (!a.status && a.kpMax == null) a.error = true; else state.auroraAt = Date.now();
  state.aurora = a;
}

let loading = false, lastLoad = 0;
async function load() {
  if (loading) return;
  loading = true;
  lastLoad = Date.now();
  $('refresh').classList.add('spin');
  try {
    const [res] = await Promise.allSettled([fetchData(), loadAurora()]);
    if (res.status === 'rejected') throw res.reason;
    state.data = res.value.data;
    store.set(KEY_CACHE, JSON.stringify(res.value.data));
    if (res.value.history) { state.history = res.value.history; store.set(KEY_HISTORY, JSON.stringify(res.value.history)); }
    await loadTides(state.history);
    setStatus('');
  } catch (e) {
    if (e.setup) { showSetup(false); setStatus(''); }
    else setStatus(navigator.onLine === false ? 'Offline – showing last saved forecast.' : e.message);
  } finally {
    render();
    loading = false;
    $('refresh').classList.remove('spin');
  }
}

// ---------- Setup ----------
function showSetup(cancellable = true) {
  $('gist-id').value = store.get(KEY_GIST) || '';
  $('gh-token').value = store.get(KEY_TOKEN) || '';
  $('house-facing').value = store.get(KEY_FACING) || '';
  $('setup-cancel').hidden = !cancellable;
  $('setup').hidden = false;
  $('gist-id').focus();
}

function init() {
  // One-off setup link: https://weather.luckins.im/#gist=<id>
  const m = location.hash.match(/^#gist=([\w-]+)$/);
  if (m) { store.set(KEY_GIST, m[1]); history.replaceState(null, '', location.pathname); }

  $('setup-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const raw = $('gist-id').value.trim(); // bare ID or full gist URL
    store.set(KEY_GIST, raw.split('/').filter(Boolean).pop());
    store.set(KEY_TOKEN, $('gh-token').value.trim());
    store.set(KEY_FACING, $('house-facing').value.trim());
    $('setup').hidden = true;
    load();
  });
  $('setup-cancel').addEventListener('click', () => { $('setup').hidden = true; });
  $('setup-clear').addEventListener('click', () => {
    [KEY_GIST, KEY_TOKEN, KEY_CACHE, KEY_HISTORY, KEY_TIDES].forEach((k) => store.set(k, null));
    location.reload();
  });
  $('settings-btn').addEventListener('click', () => showSetup(true));
  $('refresh').addEventListener('click', () => { state.auroraAt = 0; load(); });
  // Refresh when you come back to the app, but not more than once every 2 minutes.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - lastLoad > 2 * 6e4) load();
  });

  const cached = store.get(KEY_CACHE);
  if (cached && location.hash !== '#demo') {
    try { state.history = JSON.parse(store.get(KEY_HISTORY) || 'null'); } catch {}
    try { const t = JSON.parse(store.get(KEY_TIDES) || 'null'); if (tidesFresh(t)) state.tides = t; else store.set(KEY_TIDES, null); } catch {}
    try { state.data = JSON.parse(cached); render(); } catch {}
  }
  load();
  setInterval(tick, 1000);

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
