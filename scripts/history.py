#!/usr/bin/env python3
"""
Weather history for the IOM weather app (runs on node1 after each scrape).

1. Records the scrape in SQLite: airport observations, each forecast issue, warnings, and the
   EGNS METARs from aviationweather.gov (the first run backfills ~10 days of them).
2. Builds history.json: the last 48 hours (temperature, pressure), the last 14 days
   (observed vs forecast) and records. Temperatures come from the METARs once we have them.
3. PATCHes weather.json and history.json to the gist in one request.

Usage:
  history.py WEATHER_JSON             # needs GIST_ID and GIST_TOKEN in the environment
  history.py WEATHER_JSON --dry-run   # record and print history.json, don't touch the gist
Env:
  HISTORY_DB  database path (default ~/.local/share/iom-weather/history.db)
Standard library only.
"""
import json
import os
import re
import sqlite3
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Europe/London")
DB_PATH = os.environ.get("HISTORY_DB", os.path.expanduser("~/.local/share/iom-weather/history.db"))
HOURS = 48
DAYS = 14
GAP = timedelta(minutes=45)         # scrapes run every 15 minutes; a longer silence is a gap
METAR_GAP = timedelta(minutes=75)   # METARs come every 30 minutes, hourly overnight
KT_MPH = 1.15078
METAR_URL = "https://aviationweather.gov/api/data/metar?ids=EGNS&format=json&hours={}"

SCHEMA = """
CREATE TABLE IF NOT EXISTS obs (
  ts TEXT PRIMARY KEY,          -- scrape time, UTC ISO
  temp REAL, conditions TEXT, wind_mph REAL, wind_dir TEXT
);
CREATE TABLE IF NOT EXISTS forecast (
  issued TEXT, date TEXT,        -- issued: local ISO from the Met Office; date: YYYY-MM-DD
  max REAL, min REAL, icon TEXT, wind_mph REAL, rain TEXT,
  PRIMARY KEY (issued, date)
);
CREATE TABLE IF NOT EXISTS metar (
  obs TEXT PRIMARY KEY,          -- observation time, UTC ISO
  temp REAL, dewp REAL, wdir TEXT, wspd REAL, wgst REAL,   -- wind in knots
  qnh REAL, cover TEXT, wx TEXT, raw TEXT
);
CREATE TABLE IF NOT EXISTS warning (
  issued TEXT, level TEXT, heading TEXT, start TEXT, finish TEXT,
  PRIMARY KEY (issued, heading)
);
"""


def num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def local(ts_utc: str) -> datetime:
    return datetime.fromisoformat(ts_utc.replace("Z", "+00:00")).astimezone(TZ)


def record(db: sqlite3.Connection, w: dict) -> None:
    ts = w["fetchedAt"]
    cur = w.get("current") or {}
    m = re.match(r"\s*([\d.]+)\s*mph\s*(.*)", cur.get("wind") or "")
    db.execute(
        "INSERT OR IGNORE INTO obs VALUES (?,?,?,?,?)",
        (ts, num(cur.get("temp")), cur.get("conditions"),
         num(m.group(1)) if m else None, (m.group(2).strip() or None) if m else None),
    )
    for d in w.get("days", []):
        db.execute(
            "INSERT OR IGNORE INTO forecast VALUES (?,?,?,?,?,?,?)",
            (w.get("issuedOn"), d["date"], num(d.get("maxTemp")), num(d.get("minTemp")),
             d.get("icon"), num(d.get("windSpeed")), d.get("rainfall")),
        )
    for x in w.get("warnings", []):
        db.execute(
            "INSERT OR IGNORE INTO warning VALUES (?,?,?,?,?)",
            (x.get("issued") or ts, x.get("level"), x.get("heading"), x.get("from"), x.get("to")),
        )
    db.commit()


def fetch_metars(db: sqlite3.Connection) -> None:
    """Store recent EGNS METARs (the first run backfills as far back as the API goes, ~10 days)."""
    hours = 6 if db.execute("SELECT 1 FROM metar LIMIT 1").fetchone() else 400
    req = urllib.request.Request(METAR_URL.format(hours), headers={"User-Agent": "iom-weather-pwa", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            data = json.load(r) or []
    except Exception as e:   # optional source: never stop the history run
        print(f"METAR fetch failed: {e}", file=sys.stderr)
        return
    for m in data:
        if not m.get("obsTime"):
            continue
        obs = datetime.fromtimestamp(m["obsTime"], timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        db.execute(
            "INSERT OR IGNORE INTO metar VALUES (?,?,?,?,?,?,?,?,?,?)",
            (obs, num(m.get("temp")), num(m.get("dewp")), str(m["wdir"]) if m.get("wdir") is not None else None,
             num(m.get("wspd")), num(m.get("wgst")), num(m.get("altim")), m.get("cover"), m.get("wxString"), m.get("rawOb")),
        )
    db.commit()


def thin(points: list, key: str) -> list:
    """Drop the middle of runs of identical values (null included), keeping each run's first and last."""
    return [{"t": t.isoformat(timespec="seconds"), key: v} for i, (t, v) in enumerate(points)
            if i in (0, len(points) - 1) or not (points[i - 1][1] == v == points[i + 1][1])]


def with_gaps(points: list, gap: timedelta) -> list:
    """Insert a null after any silence longer than `gap` (compared in UTC, so clock changes don't count)."""
    out = []
    for t, v in points:
        if out and t.astimezone(timezone.utc) - out[-1][0].astimezone(timezone.utc) > gap:
            out.append((out[-1][0] + timedelta(minutes=15), None))
        out.append((t, v))
    return out


PRECIP = re.compile(r"RA|DZ|SN|SG|GR|GS|PL|UP")
RECENT = re.compile(r"\sRE(?:SH|TS|FZ)?(?:RA|DZ|SN|GR|GS|PL)")


def is_wet(wx) -> bool:
    """True if a METAR weather group has precipitation at the airport (VC = nearby doesn't count)."""
    return bool(wx) and any(PRECIP.search(tok) for tok in wx.split() if not tok.startswith("VC"))


def rain_summary(db: sqlite3.Connection, now: datetime) -> tuple:
    """Hours of rain per local day, and the current spell, from the METAR weather groups.
    METARs say whether it's raining, not how much, so this counts time, not millimetres.
    Each report stands for the time until the next one, capped at an hour."""
    reports = [(local(o), wx, raw or "") for o, wx, raw in db.execute("SELECT obs, wx, raw FROM metar ORDER BY obs")]
    by_day, covered = {}, set()
    utc = lambda d: d.astimezone(timezone.utc)
    for i, (t, wx, _) in enumerate(reports):
        covered.add(t.date())
        nxt = reports[i + 1][0] if i + 1 < len(reports) else min(now, t + timedelta(minutes=30))
        span = min(utc(nxt) - utc(t), timedelta(hours=1))
        if is_wet(wx) and span.total_seconds() > 0:
            by_day[t.date()] = by_day.get(t.date(), 0) + span.total_seconds() / 3600
    spell = None
    if reports:
        last_t, last_wx, last_raw = reports[-1]
        wet_now = is_wet(last_wx)
        i = len(reports) - 1
        if wet_now:   # walk back to the start of this wet spell
            while i > 0 and is_wet(reports[i - 1][1]) and utc(reports[i][0]) - utc(reports[i - 1][0]) <= METAR_GAP:
                i -= 1
            since, from_start = reports[i][0], False
        else:         # walk back to the first dry report after the last wet one
            while i > 0 and not is_wet(reports[i - 1][1]):
                i -= 1
            since, from_start = reports[i][0], i == 0
        spell = {"now": wet_now, "since": since.isoformat(), "sinceStart": from_start,
                 "justStopped": not wet_now and bool(RECENT.search(" " + last_raw)), "at": last_t.isoformat()}
    return by_day, covered, spell


def summarise(db: sqlite3.Connection, now: datetime) -> dict:
    rows = [(local(ts), t, c, wm) for ts, t, c, wm in
            db.execute("SELECT ts, temp, conditions, wind_mph FROM obs ORDER BY ts")]
    metars = [(local(o), t, d, ws, wg, q) for o, t, d, ws, wg, q in
              db.execute("SELECT obs, temp, dewp, wspd, wgst, qnh FROM metar ORDER BY obs")]

    # Temperature series: the METARs where we have them (timestamped at the observation, and they
    # keep coming when the website's reading drops out), the website's reading before that.
    m_start = metars[0][0] if metars else None
    site = [(t, v) for t, v, _, _ in rows if m_start is None or t < m_start]
    series = with_gaps(site, GAP) + with_gaps([(t, v) for t, v, *_ in metars], METAR_GAP)
    temps = [(t, v) for t, v in series if v is not None]

    # Last 48 hours: every reading, repeats included, so the chart can mark each one (about 70
    # METARs). Missing readings stay as null so the app can tell a real gap from a steady spell.
    cutoff = now - timedelta(hours=HOURS)
    hours = [{"t": t.isoformat(timespec="seconds"), "temp": v} for t, v in series if t >= cutoff]
    pressure = thin([(t, q) for t, _, _, _, _, q in metars if t >= cutoff and q is not None], "hpa")

    rain_by_day, rain_covered, rain_spell = rain_summary(db, now)

    # Last 14 days: observed range vs the forecast issued before noon that day.
    days = []
    first_day = (now - timedelta(days=DAYS - 1)).date()
    for i in range(DAYS):
        day = first_day + timedelta(days=i)
        obs = [(t, v) for t, v in temps if t.date() == day]
        if not obs:
            continue
        lo = min(obs, key=lambda o: o[1])
        hi = max(obs, key=lambda o: o[1])
        key = day.isoformat()
        fc = db.execute(
            "SELECT max, min, icon FROM forecast WHERE date = ? AND issued <= ? ORDER BY issued DESC LIMIT 1",
            (key, f"{key}T12:00:00"),
        ).fetchone() or db.execute(
            "SELECT max, min, icon FROM forecast WHERE date = ? ORDER BY issued LIMIT 1", (key,)
        ).fetchone()
        levels = sorted({lvl for (lvl,) in db.execute(
            "SELECT DISTINCT level FROM warning WHERE substr(start,1,10) <= ? AND substr(finish,1,10) >= ?",
            (key, key))})
        days.append({
            "date": key,
            "min": lo[1], "minAt": lo[0].strftime("%H:%M"),
            "max": hi[1], "maxAt": hi[0].strftime("%H:%M"),
            "forecastMax": fc[0] if fc else None, "forecastMin": fc[1] if fc else None,
            "icon": fc[2] if fc else None,
            "warnings": levels,
            # Hours of rain or drizzle at the airport (to the nearest half hour); null before the METARs.
            "rainHours": round(rain_by_day.get(day, 0) * 2) / 2 if day in rain_covered else None,
        })

    records = {}
    if temps:
        cold = min(temps, key=lambda o: o[1])
        warm = max(temps, key=lambda o: o[1])
        records["coldest"] = {"temp": cold[1], "at": cold[0].isoformat()}
        records["warmest"] = {"temp": warm[1], "at": warm[0].isoformat()}
    winds = [(t, wm) for t, _, _, wm in rows if wm is not None] + \
            [(t, round(ws * KT_MPH)) for t, _, _, ws, _, _ in metars if ws is not None]
    if winds:
        windy = max(winds, key=lambda o: o[1])
        records["windiest"] = {"mph": windy[1], "at": windy[0].isoformat()}
    gusts = [(t, round(wg * KT_MPH)) for t, _, _, _, wg, _ in metars if wg is not None]
    if gusts:
        gust = max(gusts, key=lambda o: o[1])
        records["gustiest"] = {"mph": gust[1], "at": gust[0].isoformat()}
    if metars:
        qs = [(t, q) for t, *_, q in metars if q is not None]
        if qs:
            hi_q, lo_q = max(qs, key=lambda o: o[1]), min(qs, key=lambda o: o[1])
            records["pressureHigh"] = {"hpa": hi_q[1], "at": hi_q[0].isoformat()}
            records["pressureLow"] = {"hpa": lo_q[1], "at": lo_q[0].isoformat()}
    if rain_by_day:
        wd, wh = max(rain_by_day.items(), key=lambda o: o[1])
        records["wettest"] = {"hours": round(wh * 2) / 2, "date": wd.isoformat()}
    records["warningsIssued"] = db.execute("SELECT COUNT(*) FROM warning").fetchone()[0]

    return {
        "generatedAt": now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "since": rows[0][0].isoformat() if rows else None,
        "observations": len(rows),
        "metars": len(metars),
        "metarSince": metars[0][0].isoformat() if metars else None,
        "hours": hours,
        "pressure": pressure,
        "rain": rain_spell,
        "days": days,
        "records": records,
    }


def tides_pointer():
    """Where the app finds today's tides: the short-lived gist written by tides.py. Only the gist ID
    goes in history.json (whose revisions are kept forever), never the ADMIRALTY data itself."""
    try:
        with open(os.path.expanduser("~/.local/state/iom-weather/tides-gist.json"), encoding="utf-8") as f:
            ptr = json.load(f)
        made = datetime.fromisoformat(ptr["generatedAt"].replace("Z", "+00:00"))
        if datetime.now(timezone.utc) - made > timedelta(hours=24):
            return None   # tides.py has stopped running: don't point at data older than the licence allows
        return {"gist": ptr["current"], "generatedAt": ptr["generatedAt"]}
    except (OSError, ValueError, KeyError):
        return None


def patch_gist(files: dict) -> None:
    gist_id, token = os.environ["GIST_ID"], os.environ["GIST_TOKEN"]
    body = json.dumps({"files": {name: {"content": text} for name, text in files.items()}}).encode()
    req = urllib.request.Request(
        f"https://api.github.com/gists/{gist_id}", data=body, method="PATCH",
        headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                 "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json",
                 "User-Agent": "iom-weather-history"},
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        r.read()


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    weather_path, dry = sys.argv[1], "--dry-run" in sys.argv
    with open(weather_path, encoding="utf-8") as f:
        weather_text = f.read()
    weather = json.loads(weather_text)

    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    db = sqlite3.connect(DB_PATH)
    db.executescript(SCHEMA)
    record(db, weather)
    fetch_metars(db)
    history = summarise(db, datetime.now(TZ))
    history["tides"] = tides_pointer()
    history_text = json.dumps(history, indent=1)

    if dry:
        print(history_text)
        return 0
    patch_gist({"weather.json": weather_text, "history.json": history_text})
    cur = weather.get("current") or {}
    print(f"Updated gist: issued {weather.get('issuedOn')}, {len(weather.get('warnings', []))} warning(s), "
          f"current {cur.get('temp')}C, history {history['observations']} obs")
    return 0


if __name__ == "__main__":
    sys.exit(main())
