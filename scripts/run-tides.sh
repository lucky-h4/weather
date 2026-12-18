#!/bin/sh
# Douglas tides -> a short-lived secret gist (see scripts/tides.py). Run by cron on node1 twice a day.
# Needs ADMIRALTY_KEY and GIST_TOKEN in ~/.config/iom-weather/env.
set -eu
export PATH="/usr/local/bin:/usr/bin:/bin"
exec 9>/tmp/iom-weather.lock
flock -w 300 9   # wait for the weather scraper if it's mid-run (they share the checkout)
cd "$HOME/weather"
git pull -q --ff-only || echo "$(date -Is) git pull failed, using existing copy"
set -a; . "$HOME/.config/iom-weather/env"; set +a
python3 scripts/tides.py
