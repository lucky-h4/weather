#!/usr/bin/env python3
"""
Tide times for Douglas, Isle of Man, for the IOM weather app. Runs on node1 from cron twice a day.

Source: the ADMIRALTY UK Tidal API (Discovery tier). If the subscription includes Douglas (station
0468) its own predictions are used. Otherwise Douglas is predicted from Liverpool (Gladstone Dock,
0451) with the model below.

Liverpool -> Douglas model. Fitted to one week (17-24 Dec 2026, neaps to springs) of ADMIRALTY
predictions for both ports, compared by hand. Douglas lags Liverpool by more at neaps than at springs,
so the time difference depends on Liverpool's tidal range (height difference to the neighbouring
high or low water):
  high water: Douglas = Liverpool + (49.7 - 4.30 * range) min, height 0.733 * Liverpool
  low water:  Douglas = Liverpool + (44.9 - 7.31 * range) min, height 0.742 * Liverpool - 0.2
That week it was within 10 min (high water) and 13 min (low water), and 0.2 m. The range is clamped
to the fitted span. Check it against EasyTide now and then, and refit if it drifts.

Licence (ADMIRALTY API terms of use): data may be cached for at most 24 hours, and may only be on an
internet-reachable computer to deliver it to the intended user. So the tides go in a small secret gist
of their own, replaced on every run: each gist is deleted on the run after next (~24 hours after it
was made), and the main gist, whose revision history is permanent, only ever holds a pointer to it.
The app must show: "Contains ADMIRALTY® data: © Crown copyright and database right".

Usage:
  tides.py                  # needs ADMIRALTY_KEY and GIST_TOKEN in the environment
  tides.py --dry-run        # fetch and print tides.json, publish nothing
  tides.py --liverpool FILE # testing: Liverpool events from a saved API response; prints, publishes nothing
Standard library only.
"""
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

API = "https://admiraltyapi.azure-api.net/uktidalapi/api/V1/Stations/{}/TidalEvents?duration=7"
DOUGLAS, LIVERPOOL = "0468", "0451"
STATE = os.path.expanduser("~/.local/state/iom-weather")
POINTER = os.path.join(STATE, "tides-gist.json")   # {"current": id, "previous": id, "generatedAt": ...}
ATTRIBUTION = "Contains ADMIRALTY® data: © Crown copyright and database right"

# Liverpool -> Douglas (see docstring)
MODEL = {
    "HW": {"lag": (49.7, -4.30), "height": (0.733, 0.0)},
    "LW": {"lag": (44.9, -7.31), "height": (0.742, -0.2)},
}
RANGE_FIT = (4.0, 8.2)   # Liverpool ranges the model was fitted over (m)


def fetch_events(station: str, key: str):
    """ADMIRALTY TidalEvents for a station, or None if the subscription doesn't include it."""
    req = urllib.request.Request(API.format(station), headers={"Ocp-Apim-Subscription-Key": key,
                                                               "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        if e.code in (401, 403, 404):
            if e.code == 401:
                raise SystemExit("ADMIRALTY API rejected the key (401). Check ADMIRALTY_KEY.")
            return None
        raise


def parse(events) -> list:
    """API events -> [{type: HW|LW, t: aware UTC datetime, h: metres}], oldest first."""
    out = []
    for e in events or []:
        kind = {"HighWater": "HW", "LowWater": "LW"}.get(e.get("EventType"))
        when, height = e.get("DateTime"), e.get("Height")
        if not kind or not when or height is None:
            continue
        t = datetime.fromisoformat(when.rstrip("Z").split(".")[0]).replace(tzinfo=timezone.utc)
        out.append({"type": kind, "t": t, "h": float(height)})
    return sorted(out, key=lambda x: x["t"])


def douglas_from_liverpool(lpool: list) -> list:
    out = []
    for i, e in enumerate(lpool):
        # Range: height difference to the next opposite event (the previous one for the last event).
        nb = next((x for x in lpool[i + 1:] if x["type"] != e["type"]), None) or \
             next((x for x in reversed(lpool[:i]) if x["type"] != e["type"]), None)
        if nb is None:
            continue
        rng = min(max(abs(e["h"] - nb["h"]), RANGE_FIT[0]), RANGE_FIT[1])
        m = MODEL[e["type"]]
        lag = m["lag"][0] + m["lag"][1] * rng
        out.append({"type": e["type"], "t": e["t"] + timedelta(minutes=lag),
                    "h": m["height"][0] * e["h"] + m["height"][1]})
    return out


def as_json(events: list, method: str) -> dict:
    return {
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "station": "Douglas",
        "method": method,
        "note": ("ADMIRALTY predictions for Douglas" if method == "douglas"
                 else "Predicted from Liverpool (Gladstone Dock) ADMIRALTY predictions; approximate"),
        "attribution": ATTRIBUTION,
        "events": [{"type": e["type"], "t": e["t"].strftime("%Y-%m-%dT%H:%MZ"), "h": round(e["h"], 1)}
                   for e in events],
    }


def gh(method: str, path: str, token: str, body=None):
    req = urllib.request.Request(
        f"https://api.github.com{path}", method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                 "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "iom-weather-tides",
                 **({"Content-Type": "application/json"} if body is not None else {})})
    with urllib.request.urlopen(req, timeout=30) as r:
        raw = r.read()
        return json.loads(raw) if raw else None


def publish(doc: dict, token: str) -> str:
    """New secret gist with tides.json; keep the previous one (so a phone following a slightly old
    pointer still finds it) and delete anything older."""
    os.makedirs(STATE, exist_ok=True)
    try:
        with open(POINTER, encoding="utf-8") as f:
            ptr = json.load(f)
    except (OSError, ValueError):
        ptr = {}
    new = gh("POST", "/gists", token, {
        "description": "IOM weather: Douglas tides (temporary, replaced twice a day)",
        "public": False,
        "files": {"tides.json": {"content": json.dumps(doc, ensure_ascii=False, indent=1)}},
    })["id"]
    stale = [g for g in [ptr.get("previous")] + ptr.get("undeleted", []) if g]
    undeleted = []
    for gid in stale:
        try:
            gh("DELETE", f"/gists/{gid}", token)
        except urllib.error.HTTPError as e:
            if e.code != 404:
                print(f"couldn't delete old tides gist {gid}: HTTP {e.code}", file=sys.stderr)
                undeleted.append(gid)
    with open(POINTER + ".tmp", "w", encoding="utf-8") as f:
        json.dump({"current": new, "previous": ptr.get("current"), "generatedAt": doc["generatedAt"],
                   "undeleted": undeleted}, f)
    os.replace(POINTER + ".tmp", POINTER)
    return new


def main() -> int:
    args = sys.argv[1:]
    if "--liverpool" in args:
        with open(args[args.index("--liverpool") + 1], encoding="utf-8") as f:
            doc = as_json(douglas_from_liverpool(parse(json.load(f))), "liverpool")
        print(json.dumps(doc, ensure_ascii=False, indent=1))
        return 0

    key = os.environ.get("ADMIRALTY_KEY")
    if not key:
        print("ADMIRALTY_KEY not set: add it to ~/.config/iom-weather/env", file=sys.stderr)
        return 2
    douglas = parse(fetch_events(DOUGLAS, key))
    if douglas:
        doc = as_json(douglas, "douglas")
    else:
        lpool = parse(fetch_events(LIVERPOOL, key))
        if not lpool:
            print("No tidal events for Douglas or Liverpool", file=sys.stderr)
            return 1
        doc = as_json(douglas_from_liverpool(lpool), "liverpool")

    if "--dry-run" in args:
        print(json.dumps(doc, ensure_ascii=False, indent=1))
        return 0
    gid = publish(doc, os.environ["GIST_TOKEN"])
    print(f"{datetime.now(timezone.utc).isoformat(timespec='seconds')} tides: {doc['method']}, "
          f"{len(doc['events'])} events, gist {gid[:7]}…")
    return 0


if __name__ == "__main__":
    sys.exit(main())
