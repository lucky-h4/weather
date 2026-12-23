<#
.SYNOPSIS
  Scrapes weather.gov.im and produces a tidy weather.json.

.DESCRIPTION
  - 5 day forecast comes from the JSON feed the site's own widget uses:
      https://weather.gov.im/_api/listings/5-day-weather-forecast
  - Current conditions and weather warnings are scraped from the homepage HTML.
  - Sea state, sea temperature and coastal warnings per day come from the coastal (shipping)
    forecast RSS: https://weather.gov.im/5-day-coastal-forecast/rss5dayshippingforecast
  - The latest EGNS METAR and TAF come from aviationweather.gov.
  - Ferry sailings and their status come from https://www.steam-packet.com/sailing-status

  If GIST_ID and GIST_TOKEN environment variables are set, the result is
  written to weather.json in that gist. Otherwise it is written to -OutFile.

.EXAMPLE
  pwsh ./scripts/scrape.ps1 -OutFile ./weather.json
#>
param(
  [string]$OutFile = "weather.json",
  [string]$HomeHtmlFile,   # optional: parse a saved homepage instead of fetching (testing)
  [string]$FeedJsonFile,   # optional: parse a saved feed instead of fetching (testing)
  [string]$SailingsHtmlFile # optional: parse a saved sailing status page instead of fetching (testing)
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Base = 'https://weather.gov.im'
# The site sits behind a WAF that rejects non-browser user agents.
$Headers = @{
  'User-Agent'      = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36'
  'Accept-Language' = 'en-GB,en;q=0.9'
}

function Get-Remote([string]$Url, [string]$Accept) {
  $h = $Headers.Clone(); $h['Accept'] = $Accept
  for ($i = 1; $i -le 3; $i++) {
    try {
      $r = Invoke-WebRequest -Uri $Url -Headers $h -TimeoutSec 30
      $body = $r.Content
      if ($body -is [byte[]]) { $body = [Text.Encoding]::UTF8.GetString($body) }
      if ($body -match 'Request Rejected') { throw "WAF rejected request to $Url" }
      return $body
    } catch {
      if ($i -eq 3) { throw }
      Write-Warning "Attempt $i for $Url failed: $($_.Exception.Message). Retrying..."
      Start-Sleep -Seconds (5 * $i)
    }
  }
}

function ConvertFrom-Html([string]$Html) {
  if (-not $Html) { return '' }
  $t = $Html -replace '(?i)<br\s*/?>', ' ' -replace '<[^>]+>', ''
  $t = [System.Net.WebUtility]::HtmlDecode($t)
  return ($t -replace '[\s ]+', ' ').Trim()
}

function Get-Paragraphs([string]$Html) {
  [regex]::Matches($Html, '(?is)<p[^>]*>(.*?)</p>') |
    ForEach-Object { ConvertFrom-Html $_.Groups[1].Value } |
    Where-Object { $_ }
}

# StrictMode-safe field access: a missing field comes back as $null instead of stopping the script.
# The feeds drop fields now and then (e.g. no sunTimes on the furthest-out forecast day).
function Get-Prop($Obj, [string]$Name) {
  if ($null -ne $Obj -and $Obj.PSObject.Properties[$Name]) { return $Obj.PSObject.Properties[$Name].Value }
  return $null
}
function Get-First($List) { foreach ($x in $List) { if ($x) { return $x } }; return $null }   # first non-empty item

function Get-Match([string]$Text, [string]$Pattern) {
  $m = [regex]::Match($Text, $Pattern, 'IgnoreCase, Singleline')
  if ($m.Success) { return (ConvertFrom-Html $m.Groups[1].Value) } else { return $null }
}

# ---------- Fetch ----------
$feedRaw = if ($FeedJsonFile) { Get-Content -Raw $FeedJsonFile } else { Get-Remote "$Base/_api/listings/5-day-weather-forecast" 'application/json' }
$homeHtml = if ($HomeHtmlFile) { Get-Content -Raw -Encoding utf8 $HomeHtmlFile } else { Get-Remote "$Base/" 'text/html,application/xhtml+xml' }

$feed = $feedRaw | ConvertFrom-Json
$forecasts = @(Get-Prop $feed 'forecasts') | Where-Object { $_ -and (Get-Prop $_ 'forecastDate') }
if ($forecasts.Count -eq 0) { throw 'Forecast feed returned no forecasts' }

# ---------- Forecast days ----------
# Every field is read with Get-Prop: a day missing something (sun times, comments) is kept, with that field empty.
$days = foreach ($f in $forecasts) {
  # "19-11-2026 00:00:00" -> "2026-11-19"
  $d = [datetime]::ParseExact((Get-Prop $f 'forecastDate').Substring(0, 10), 'dd-MM-yyyy', $null)
  $sun = Get-Prop $f 'sunTimes'
  [ordered]@{
    date          = $d.ToString('yyyy-MM-dd')
    icon          = Get-Prop $f 'icon'
    maxTemp       = Get-Prop $f 'maxTemp'
    minTemp       = Get-Prop $f 'minTemp'
    windDirection = Get-Prop $f 'windDirection'
    windSpeed     = Get-Prop $f 'windSpeed'
    windComments  = Get-Prop $f 'windComments'
    visibility    = Get-Prop $f 'visibility'
    rainfall      = Get-Prop $f 'averageRainfall'
    rainComments  = Get-Prop $f 'rainfallComments'
    forecast      = @(Get-Paragraphs (Get-Prop $f 'forecastContent'))
    warning       = Get-Prop $f 'warnings'
    sunrise       = Get-Prop $sun 'sunrise'
    sunset        = Get-Prop $sun 'sunset'
  }
}
$days = @($days | Sort-Object { $_.date })   # the feed doesn't always list the days in order
# Issue time and forecaster: from the first day that has them.
$issuedRaw = Get-First @($forecasts | ForEach-Object { Get-Prop $_ 'issuedOn' })
$forecaster = Get-First @($forecasts | ForEach-Object { Get-Prop $_ 'forecasterName' })
# "2026-11-19 11:30:00" -> "2026-11-19T11:30:00" (Isle of Man local time)
$issuedOn = if ($issuedRaw) { $issuedRaw -replace ' ', 'T' } else { $null }

# ---------- Coastal (shipping) forecast: sea state, sea temperature, marine warnings ----------
# From the RSS feed: one item whose description is HTML with an <h2> per day ("Today", "Tomorrow",
# "Sunday, 20 December 2026") and <h3> sections ("Warnings)", "State of sea)", "Sea Temperature").
# Optional: if it fails, each day just has no `sea`.
function Get-CoastalForecast([string]$Xml) {
  $doc = [xml]$Xml
  $item = $doc.SelectSingleNode('//item')
  if (-not $item) { return @{} }
  $html = $item.SelectSingleNode('description').InnerText
  # The guid is the issue time in local time, e.g. 2026-12-18T06:00:00.000: "Today" is that date.
  $base = [datetime]::ParseExact($item.SelectSingleNode('guid').InnerText.Substring(0, 10), 'yyyy-MM-dd', $null)
  $gb = [Globalization.CultureInfo]::GetCultureInfo('en-GB')
  $out = @{}
  $i = 0
  foreach ($day in [regex]::Matches($html, '(?is)<h2>(.*?)</h2>(.*?)(?=<h2>|$)')) {
    $head = ConvertFrom-Html $day.Groups[1].Value
    $date = switch -Regex ($head) {
      '^Today' { $base; break }
      '^Tomorrow' { $base.AddDays(1); break }
      default {
        $parsed = [datetime]::MinValue
        if ([datetime]::TryParseExact($head, 'dddd, d MMMM yyyy', $gb, 'None', [ref]$parsed)) { $parsed } else { $base.AddDays($i) }
      }
    }
    $sea = [ordered]@{ warnings = $null; wind = $null; state = $null; weather = $null; visibility = $null; seaTemp = $null }
    foreach ($s in [regex]::Matches($day.Groups[2].Value, '(?is)<h3>(.*?)</h3>(.*?)(?=<h3>|$)')) {
      $label = (ConvertFrom-Html $s.Groups[1].Value).Trim(' ', ')', ':').ToLower()
      $value = ConvertFrom-Html $s.Groups[2].Value
      switch ($label) {
        'warnings' { if ($value -notmatch '^(nil|none)\.?$') { $sea.warnings = $value } }
        'wind' { $sea.wind = $value }
        'state of sea' { $sea.state = $value }
        'weather' { $sea.weather = $value }
        'visibility' { $sea.visibility = $value }
        'sea temperature' { if ($value -match '(-?\d+(?:\.\d+)?)') { $sea.seaTemp = [double]$Matches[1] } }
      }
    }
    $out[$date.ToString('yyyy-MM-dd')] = $sea
    $i++
  }
  return $out
}

$coastal = @{}
try {
  $coastal = Get-CoastalForecast (Get-Remote "$Base/5-day-coastal-forecast/rss5dayshippingforecast" 'application/rss+xml, application/xml')
} catch {
  Write-Warning "Coastal forecast failed: $($_.Exception.Message)"
}
foreach ($d in $days) { $d['sea'] = if ($coastal.ContainsKey($d.date)) { $coastal[$d.date] } else { $null } }

# ---------- Ferry sailings (Steam Packet) ----------
# The status page lists about 5 days of sailings: an <h3> per day, then one "itemRow <status>" per
# sailing, where <status> is scheduled, ontime, departed, arrived, delayed, atrisk or cancelled.
# Optional: if it fails or the layout changes, sailings is null and the app shows nothing.
function Get-Sailings([string]$Html) {
  $start = $Html.IndexOf('latestSailingsWrapper')
  if ($start -lt 0) { return $null }
  $body = $Html.Substring($start)
  $gb = [Globalization.CultureInfo]::GetCultureInfo('en-GB')
  $items = @(foreach ($day in ($body -split '<h3>' | Select-Object -Skip 1)) {
    $date = [datetime]::MinValue
    $head = ConvertFrom-Html ($day -split '</h3>')[0]
    if (-not [datetime]::TryParseExact($head, 'dddd, d MMMM yyyy', $gb, 'None', [ref]$date)) { continue }
    foreach ($row in ($day -split '<div class="itemRow ' | Select-Object -Skip 1)) {
      $depart = Get-Match $row 'class="departure">.*?class="value">(.*?)</div>'
      if ($depart -notmatch '^\d{2}:\d{2}$') { continue }
      [ordered]@{
        depart = "$($date.ToString('yyyy-MM-dd'))T${depart}:00"   # Isle of Man local time
        from   = Get-Match $row 'class="departure">.*?class="destination">(.*?)</div>'
        to     = Get-Match $row 'class="arrival">.*?class="destination">(.*?)</div>'
        status = ($row -split '"')[0].Trim().ToLower()
        label  = Get-Match $row 'class="status">\s*<div class="value">(.*?)</div>'
        # Steam Packet's note on this sailing, e.g. why it's at risk or when they'll decide.
        message = if ($note = Get-Match $row 'class="message">(.*?)</div>') { $note } else { $null }
      }
    }
  })
  if ($items.Count -eq 0) { return $null }
  return [ordered]@{ updated = Get-Match $body 'class="time">(.*?)</span>'; items = $items }
}

$sailings = $null
try {
  $sailHtml = if ($SailingsHtmlFile) { Get-Content -Raw -Encoding utf8 $SailingsHtmlFile }
    else { (Invoke-WebRequest -Uri 'https://www.steam-packet.com/sailing-status' -Headers @{ 'User-Agent' = 'iom-weather-pwa' } -TimeoutSec 20).Content }
  $sailings = Get-Sailings $sailHtml
  if (-not $sailings) { Write-Warning 'Sailing status: no sailings found on the page (layout changed?)' }
} catch {
  Write-Warning "Sailing status failed: $($_.Exception.Message)"
}

# ---------- Current conditions (homepage) ----------
# The airport observations are often missing (e.g. overnight). When that happens `current` is null
# and `currentNote` keeps the block's visible text, so we can see what the site said.
function Get-Clean([string]$Value) {
  if (-not $Value -or $Value -match '^(n/?a|-+|null|none|nil|unknown|not available|unavailable|no data.*)$') { return $null }
  return $Value
}
$current = $null
$currentNote = $null
$cw = [regex]::Match($homeHtml, '(?is)<section class="current-weather".*?</section>')
if ($cw.Success) {
  $s = $cw.Value
  $temp = Get-Clean (Get-Match $s 'current-weather__item--temperature.*?class="sr-only">\s*is\s*(-?\d+(?:\.\d+)?)')
  if ($temp -and ([double]$temp -lt -25 -or [double]$temp -gt 40)) { $temp = $null }   # implausible for the IOM
  $c = [ordered]@{
    location   = Get-Clean (Get-Match $s 'current-weather__location">(.*?)</h2>')
    temp       = $temp
    conditions = Get-Clean (Get-Match $s 'Current weather conditions are:</span>\s*<span>(.*?)</span>')
    wind       = Get-Clean (Get-Match $s 'Wind speed and direction:</span>\s*<span>(.*?)</span>')
  }
  if ($c.temp -or $c.conditions -or $c.wind) { $current = $c }
  else { $currentNote = (ConvertFrom-Html $s); if ($currentNote.Length -gt 300) { $currentNote = $currentNote.Substring(0, 300) } }
} else {
  $currentNote = 'No current-weather block on the homepage'
}

# ---------- Airport METAR + TAF (aviationweather.gov, NOAA) ----------
# The same Ronaldsway observations, sent out on the aviation network: every 30 min (hourly overnight),
# with dew point, pressure, visibility and cloud. Optional: if it fails, the rest of the scrape still runs.
$AwBase = 'https://aviationweather.gov/api/data'
# It's usually quick but now and then returns a 502 or stalls, so try up to 3 times with a short timeout.
function Get-Aw([string]$Query) {
  for ($i = 1; $i -le 3; $i++) {
    try { return Invoke-RestMethod -Uri "$AwBase/$Query" -Headers @{ 'User-Agent' = 'iom-weather-pwa'; 'Accept' = 'application/json' } -TimeoutSec 10 }
    catch {
      if ($i -eq 3) { Write-Warning "aviationweather.gov $Query failed: $($_.Exception.Message)"; return $null }
      Start-Sleep -Seconds 2
    }
  }
}
function ConvertFrom-Epoch($Seconds) {
  if ($null -eq $Seconds) { return $null }
  return [DateTimeOffset]::FromUnixTimeSeconds([long]$Seconds).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ssZ')
}
function Get-Clouds($Obj) {
  # Leading comma: keep a one-layer list as a list (PowerShell unrolls arrays returned from functions).
  return , @(foreach ($c in @(Get-Prop $Obj 'clouds')) { if ($c) { [ordered]@{ cover = Get-Prop $c 'cover'; base = Get-Prop $c 'base' } } })
}
# Visibility in metres. METARs give it in metres (9999 = 10 km or more); the decoded field is statute miles.
function Get-VisMetres($Visib, [string]$Raw) {
  if ($Raw -match '\sCAVOK\s') { return 10000 }
  if ($Raw -match '(?<=\s)(\d{4})(?:NDV)?(?=\s)') { $v = [int]$Matches[1]; return $(if ($v -ge 9999) { 10000 } else { $v }) }
  if ("$Visib" -match '^(\d+(?:\.\d+)?)\+?$') { $m = [double]$Matches[1] * 1609; return $(if ("$Visib".EndsWith('+')) { 10000 } else { [int]([math]::Round($m / 100) * 100) }) }
  return $null
}

$metar = $null
$m = Get-First (Get-Aw 'metar?ids=EGNS&format=json')
if ($m) {
  $raw = Get-Prop $m 'rawOb'
  $metar = [ordered]@{
    obsTime = ConvertFrom-Epoch (Get-Prop $m 'obsTime')
    temp    = Get-Prop $m 'temp'
    dewp    = Get-Prop $m 'dewp'
    wdir    = Get-Prop $m 'wdir'      # degrees, or "VRB"
    wspd    = Get-Prop $m 'wspd'      # knots
    wgst    = Get-Prop $m 'wgst'      # knots
    visM    = Get-VisMetres (Get-Prop $m 'visib') $raw
    qnh     = Get-Prop $m 'altim'     # hPa
    cavok   = [bool]($raw -match '\sCAVOK\s')
    clouds  = Get-Clouds $m
    wx      = Get-Prop $m 'wxString'
    fltCat  = Get-Prop $m 'fltCat'
    raw     = $raw
  }
}

$taf = $null
$t = Get-First (Get-Aw 'taf?ids=EGNS&format=json')
if ($t) {
  $taf = [ordered]@{
    issued  = Get-Prop $t 'issueTime'
    from    = ConvertFrom-Epoch (Get-Prop $t 'validTimeFrom')
    to      = ConvertFrom-Epoch (Get-Prop $t 'validTimeTo')
    raw     = Get-Prop $t 'rawTAF'
    periods = @(foreach ($f in @(Get-Prop $t 'fcsts')) {
      if (-not $f) { continue }
      [ordered]@{
        from   = ConvertFrom-Epoch (Get-Prop $f 'timeFrom')
        to     = ConvertFrom-Epoch (Get-Prop $f 'timeTo')
        change = Get-Prop $f 'fcstChange'   # null (base), FM, BECMG, TEMPO, PROB
        prob   = Get-Prop $f 'probability'
        wdir   = Get-Prop $f 'wdir'
        wspd   = Get-Prop $f 'wspd'
        wgst   = Get-Prop $f 'wgst'
        visM   = Get-VisMetres (Get-Prop $f 'visib') ''
        wx     = Get-Prop $f 'wxString'
        clouds = Get-Clouds $f
      }
    })
  }
}

# ---------- Warnings (homepage) ----------
$warnings = @(
  foreach ($m in [regex]::Matches($homeHtml, '(?is)<section class="weather-alert weather-alert--(\w+)".*?</section>')) {
    $s = $m.Value
    $main = [regex]::Match($s, '(?is)weather-alert__content-main">(.*?)(?:<dl>|</div>)').Groups[1].Value
    [ordered]@{
      level      = $m.Groups[1].Value.ToLower()
      heading    = Get-Match $s 'weather-alert__introduction">(.*?)</span>'
      dates      = Get-Match $s 'weather-alert__introduction-dates">(.*?)</span>'
      details    = @(Get-Paragraphs $main)
      areas      = Get-Match $s '<dt>\s*Areas likely to be affected\s*</dt>\s*<dd>(.*?)</dd>'
      forecaster = Get-Match $s '<dt>\s*Forecaster\s*</dt>\s*<dd>(.*?)</dd>'
      issued     = Get-Match $s '<dt>\s*Issued\s*</dt>\s*<dd>\s*<time datetime="([^"]+)"'
      from       = Get-Match $s '<dt>\s*From\s*</dt>\s*<dd>\s*<time datetime="([^"]+)"'
      to         = Get-Match $s '<dt>\s*To\s*</dt>\s*<dd>\s*<time datetime="([^"]+)"'
    }
  }
)

$result = [ordered]@{
  fetchedAt  = [datetime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
  issuedOn   = $issuedOn
  forecaster = $forecaster
  source     = $Base
  current    = $current
  currentNote = $currentNote
  metar      = $metar
  taf        = $taf
  sailings   = $sailings
  warnings   = $warnings
  days       = @($days)
}
$json = $result | ConvertTo-Json -Depth 10

# ---------- Output ----------
if ($env:GIST_ID -and $env:GIST_TOKEN) {
  $body = @{ files = @{ 'weather.json' = @{ content = $json } } } | ConvertTo-Json -Depth 5
  Invoke-RestMethod -Method Patch -Uri "https://api.github.com/gists/$($env:GIST_ID)" -Body $body `
    -ContentType 'application/json' -Headers @{
      Authorization          = "Bearer $($env:GIST_TOKEN)"
      Accept                 = 'application/vnd.github+json'
      'X-GitHub-Api-Version' = '2022-11-28'
    } | Out-Null
  Write-Host "Updated gist $($env:GIST_ID): issued $issuedOn, $($warnings.Count) warning(s), current $(if ($current) { "$($current.temp)C" } else { 'unavailable' })"
} else {
  [IO.File]::WriteAllText([IO.Path]::GetFullPath($OutFile, (Get-Location).Path), $json)
  Write-Host "Wrote $OutFile"
}
