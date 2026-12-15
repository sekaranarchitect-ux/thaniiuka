# Rain paper bot

A fully automatic **paper-trading** bot for Kalshi's daily "Where will it rain?" markets.
It reads Kalshi prices and the weather data by itself every 5 minutes (in 28-minute jobs started twice an hour), decides what it *would* buy, settles each trade from the official NWS climate report the next morning, and messages your phone. **It never places a real order and needs no Kalshi login.**

Results: **SUMMARY.md** (front page of the repository), including a daily **scoreboard** of our model vs NWS vs the market price for every city · every trade: `data/trades.csv` · every Kalshi price it saw, every half hour: `data/prices/`.

## What it does on every run

1. Reads all open Kalshi rain markets (Yes/No bid and ask) for today and tomorrow.
2. For each city, works out our chance of 0.01 in or more, the same way as the dashboard (NWS, NBM, GFS and ECMWF ensembles → v1 → corrected v2), plus rain already measured at the airport (hourly airport reports).
3. Runs three paper accounts ("books") side by side, $10 per trade:
   - **A_careful**: buys only when *both* our chance and the NWS chance beat the price by 10+ points, the sources roughly agree (ensemble within 35 points of NWS), and no rain is forecast within 3 hours of midnight (the Austin/Minneapolis trap).
   - **B_loose**: same idea, our chance only, no filters. Shows whether the filters are worth it.
   - **C_snipe**: buys YES once 0.02 in or more has been measured and YES is still 96¢ or less; buys NO in the last 2 hours of a day with nothing measured and nothing forecast.
   - **A_careful_exit / B_loose_exit**: identical buying rules to A and B, but they also **sell early at the bid** when (1) the bid is 5+ points above what we think the position is worth, (2) rain is expected within 3 hours of midnight (40%+) and nothing is measured yet, or (3) a NO has already been beaten by measured rain. Comparing each pair shows whether selling early saves money.
   - **D_all** (research): at **7 PM Central** (for tomorrow) and **9 AM Central** (for today), a **$1** bet on every city where our chance differs from the market midpoint by 3+ points, on our side, only if the order book offers a price below our value. It measures where our model makes money.
   - On the server it also reads **MADIS public 5-minute airport data** (HFMETAR) and uses it alongside the hourly reports for rain already measured. The raw MADIS files stay on the server (`.omcache/`) and are never saved here.
4. Fills against the real Kalshi order book (only the shares actually on offer, up to a price limit) and pays Kalshi's fee (7% × contracts × price × (1 − price)).
5. Settles finished days from the final NWS Daily Climate Report, the same report Kalshi settles on.
6. Messages your phone (ntfy): new paper trades, settled trades, and a daily summary at 8 AM Central.

Rules are in **config.json**: edit a number there and the next run uses it.

## Radar nowcast and live dashboard (Dec 15)

- **Nowcast** (`src/nowcast.js`): every new NOAA MRMS 2-minute radar rain grid, the bot keeps a ~350 km window around each airport, finds the storm motion by matching the newest window with one ~10 minutes older, and moves the rain along it for up to 3 hours. Result per airport: arrival time, minutes of rain, expected rain, and the % of 9 track variations (speed ±20%, direction ±15°) giving 0.01 in before midnight.
- **Upwind airports** (`src/nearby.js`): every US airport report, refreshed each minute by aviationweather.gov; airports within 150 km reporting precipitation, marked upwind when they lie where the rain is coming from.
- **Phone**: 🛰 "Rain heading for …" when rain is moving toward a city with no 0.01 in yet (60%+ of tracks, arriving within 60 min, YES 95¢ or less), and 📋 a list of today's open cities at 8 AM and 3 PM CT. Settings: `nowcast_alert`, `daily_rundown` in config.json.
- **Dashboard**: http://198.199.80.112:8080 (served by `src/web.js` on the server, refreshed every 30 seconds from `www/nowcast.json`, which the bot rewrites every minute; not saved to GitHub).
- Logs: price log and tick log gain `ncEta`, `ncPct`, `ncAmt`, `upRain`; the speed race in SUMMARY.md gets nowcast and upwind rows.

## Setup (about 10 minutes, once)

1. **Create a free GitHub account** at github.com if you don't have one.
2. **New repository** (the "+" at top right → New repository). Name it `rain-paper-bot`.
   - **Public** is recommended: GitHub Actions is free and unlimited for public repositories. Nothing secret is stored in the files (your ntfy topic goes in a secret, step 4).
   - **Private** works too, but the free plan includes 2,000 minutes a month, which every-10-minutes would exceed. If you choose private, change `*/10` to `*/30` in `.github/workflows/paper-bot.yml`.
3. **Upload the files**: on the new repository page click **"uploading an existing file"**, then drag in *everything* from the unzipped `rain-paper-bot` folder (`src`, `test`, `data`, `config.json`, `package.json`, `README.md`, `.gitignore`, and the `.github` folder). Click **Commit changes**.
   - On a Mac, `.github` and `.gitignore` are hidden in Finder: press **Cmd + Shift + .** to show them.
   - If the `.github` folder doesn't upload, create it by hand: **Add file → Create new file**, type the name `.github/workflows/paper-bot.yml`, paste the contents of that file, **Commit**.
4. **Phone messages**: **Settings → Secrets and variables → Actions → New repository secret**. Name: `NTFY_TOPIC`. Value: a *new* topic name just for the bot, e.g. your usual topic plus `-bot`. Then subscribe to that topic in the ntfy app.
5. **Allow the bot to save its log**: **Settings → Actions → General → Workflow permissions → "Read and write permissions" → Save**.
6. **Start it**: **Actions** tab → enable workflows if asked → **Rain paper bot** → **Run workflow**. After a minute or two, open the run and the "Run the bot" step. You should see a line like
   `sources {"kalshi":"106 city-day markets ...","nws":"53/53",...}`.
   From then on it runs by itself every 10 minutes.

If the first run shows `"kalshi":"0 city-day markets"` or an error, copy that log line and send it to Claude: Kalshi's market layout is the one thing that could not be tested before going live.

## Good to know

- **Paper results are optimistic for the snipe book.** The bot assumes it gets the ask price it saw. Real bots act within seconds; at a 10-minute pace a real order would often find the price already gone. Treat C_snipe as "how much is left over for a slow trader".
- **GitHub runs scheduled jobs a few minutes late**, sometimes more at busy times. That's fine for testing the rules.
- **Before any real money**: let it run at least 2 weeks, then compare the books in SUMMARY.md. A book is worth considering only if it is profitable after fees over 50+ settled trades.
- Test without internet: `npm test` (uses made-up data).

## Running on your own server (faster: every minute)

On a fresh Ubuntu server (e.g. a DigitalOcean Droplet), open the console and run:

```
curl -fsSL https://raw.githubusercontent.com/sekaranarchitect-ux/thaniiuka/main/server/setup.sh -o setup.sh && sudo bash setup.sh
```

It asks for a GitHub token (fine-grained, this repository only, Contents: read and write) and your ntfy topic, installs Node.js, and starts the bot as a service that runs every minute and saves results here every 5 minutes. Watch it with `journalctl -u rainbot -f`. When the server is running, turn off the GitHub schedule so the two don't run at once.
