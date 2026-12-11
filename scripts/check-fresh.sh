#!/bin/sh
# Push an alert (ntfy) when the gist's weather.json stops updating, and an all-clear when it recovers.
# Checks the published file itself, so it catches anything that stops updates reaching the phone:
# the scraper crashing, node1's cron stopping, the gist API refusing the token...
#
# Runs from cron on node1 every 15 minutes. Config (not in the repo):
#   ~/.config/iom-weather/alert  NTFY_URL=https://ntfy.sh/<private topic>   (chmod 600)
#   ~/.config/iom-weather/env    GIST_ID=...                                 (the scraper's secrets)
# Optional: ALERT_AFTER_MIN (default 60), REMIND_HOURS (default 6).
set -eu
CONF="$HOME/.config/iom-weather"
STATE="$HOME/.local/state/iom-weather"
LOG="$HOME/.local/state/iom-weather.log"
FLAG="$STATE/alert-down"
. "$CONF/alert"
GIST_ID=$(set -a; . "$CONF/env"; printf %s "$GIST_ID")
AFTER=${ALERT_AFTER_MIN:-60}
REMIND=${REMIND_HOURS:-6}
mkdir -p "$STATE"

send() {   # send TITLE TAGS PRIORITY MESSAGE
  curl -fsS -m 20 -H "Title: $1" -H "Tags: $2" -H "Priority: $3" -d "$4" "$NTFY_URL" >/dev/null
}

# Minutes since the published weather.json was scraped. If the gist can't be read right now,
# skip this check rather than alert on a one-off blip.
age=$(curl -fsS -m 20 "https://gist.githubusercontent.com/raw/$GIST_ID/weather.json?t=$(date +%s)" \
  | python3 -c 'import json, sys, datetime as d
w = json.load(sys.stdin)
t = d.datetime.fromisoformat(w["fetchedAt"].replace("Z", "+00:00"))
print(int((d.datetime.now(d.timezone.utc) - t).total_seconds() // 60))') || { echo "$(date -Is) couldn't read the gist, skipping"; exit 0; }

if [ "$age" -ge "$AFTER" ]; then
  # Down: alert once, then remind every REMIND hours while it stays down.
  if [ ! -f "$FLAG" ] || [ -n "$(find "$FLAG" -mmin +$((REMIND * 60)))" ]; then
    hours=$((age / 60)); mins=$((age % 60))
    err=$(tail -n 60 "$LOG" 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g' | grep -E 'Exception|failed|error|cannot|Traceback|[A-Za-z]Error' | tail -n 1 | cut -c1-200 || true)
    send "IOM weather not updating" "warning" "high" \
      "No update for ${hours}h ${mins}m.${err:+ Last error: $err} Check ~/.local/state/iom-weather.log on node1."
    touch "$FLAG"
    echo "$(date -Is) stale for ${age} min, alert sent"
  else
    echo "$(date -Is) still stale (${age} min), already alerted"
  fi
elif [ -f "$FLAG" ]; then
  send "IOM weather updating again" "white_check_mark" "default" "Back to normal: last update ${age} min ago."
  rm -f "$FLAG"
  echo "$(date -Is) recovered, all-clear sent"
fi
