#!/usr/bin/env python3
"""Rain-start history: once precipitation is reported at the airport (and less than 0.01 in has been measured so far),
how often does the market day end with 0.01 in or more?  Also: on a day with nothing reported so far, how often does it
still rain later?  Built from the Iowa State Mesonet archive of airport reports (public) and its copy of the NWS Daily
Climate Reports (the settlement source).  Only the summary table (counts) is saved: data/onset_table.json.

Usage: onset_history.py '<json list of [station, timezone]>'      (run by the bot in the background; takes 10-30 min)
Testing: set IEM_DIR to a folder with files named <STATION>_metar.csv and <STATION>_cli.json instead of downloading."""
import csv, io, json, os, re, sys, time, urllib.request
from datetime import datetime, timedelta, timezone, date
from zoneinfo import ZoneInfo

OUT = os.environ.get("ONSET_OUT", os.path.join("data", "onset_table.json"))
IEM = "https://mesonet.agron.iastate.edu"
LOCAL = os.environ.get("IEM_DIR")
UA = {"User-Agent": "rain-paper-bot (research; contact via github)"}
BUCKETS = [(0, 1), (1, 2), (2, 4), (4, 8), (8, 14), (14, 24.1)]
PRECIP = re.compile(r"^(\+|-)?(TS|SH|FZ|BL|DR)?((RA|DZ|SN|SG|PL|GR|GS|UP|IC)+)$")

def get(url, tries=3):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r: return r.read().decode("utf8", "replace")
        except Exception as e:
            last = e; time.sleep(5 * (i + 1))
    raise last

def precip_of(raw):
    body = raw.upper().split(" RMK")[0]
    best = None
    for tok in body.split():
        if tok.startswith("VC") or len(tok) > 12: continue
        m = PRECIP.match(tok)
        if not m: continue
        k = m.group(3)
        kind = "storm" if "TS" in (m.group(2) or "") else "snow" if re.search(r"SN|SG|PL|IC|GS|GR", k) else "drizzle" if ("DZ" in k and "RA" not in k) else "rain"
        inten = {"+": "heavy", "-": "light"}.get(m.group(1), "moderate")
        rank = {"light": 1, "moderate": 2, "heavy": 3}[inten] + (1 if kind == "storm" else 0)
        if not best or rank > best[2]: best = (kind, inten, rank)
    return best

def groups(p):
    kind, inten, _ = p
    ig = "light" if inten == "light" and kind != "storm" else "heavier"
    kg = "snow" if kind == "snow" else "drizzle" if kind == "drizzle" else "rain"
    return ig, kg

def bucket(h):
    for a, b in BUCKETS:
        if a <= h < b: return f"{a}-{int(b) if b == int(b) else 24}"
    return None

def seasons(today):
    out = []
    for y in range(today.year - 3, today.year + 1):
        a, b = date(y, 11, 1), date(y + 1, 3, 31)
        if a >= today: continue
        out.append((a, min(b, today - timedelta(days=1))))
    return out

def metar_rows(st, today):
    if LOCAL:
        return list(csv.reader(open(os.path.join(LOCAL, f"{st}_metar.csv"))))[1:]
    rows = []
    sid = st[1:] if st.startswith("K") else st
    for a, b in seasons(today):
        url = (f"{IEM}/cgi-bin/request/asos.py?station={sid}&data=metar&year1={a.year}&month1={a.month}&day1={a.day}"
               f"&year2={b.year}&month2={b.month}&day2={b.day}&tz=Etc/UTC&format=onlycomma&latlon=no&missing=M&trace=T&direct=no&report_type=3&report_type=4")
        txt = get(url); time.sleep(1)
        rows += list(csv.reader(io.StringIO(txt)))[1:]
    return rows

def cli_days(st, today):
    """date -> 1 (0.01 in or more), 0 (none or trace); from the NWS Daily Climate Reports archived by Iowa State."""
    out = {}
    if LOCAL:
        js = [json.load(open(os.path.join(LOCAL, f"{st}_cli.json")))]
    else:
        js = []
        for y in range(today.year - 3, today.year + 1):
            try: js.append(json.loads(get(f"{IEM}/json/cli.py?station={st}&year={y}"))); time.sleep(1)
            except Exception: pass
    for j in js:
        for r in j.get("results", []):
            v, d = r.get("precip"), r.get("valid")
            if d is None or v is None or v == "M": continue
            if v == "T": v = 0.0001
            try: v = float(v)
            except Exception: continue
            out[d] = 1 if v >= 0.0095 else 0
    return out

def p_total(raw):
    m = re.search(r"\bP(\d{4})\b", raw)
    return int(m.group(1)) / 100 if m else None

def build(st, tz, today):
    z = ZoneInfo(tz)
    rows = metar_rows(st, today)
    labels = cli_days(st, today)
    seen, reps = set(), []
    for r in rows:
        if len(r) < 3: continue
        try: t = datetime.strptime(r[1][:16], "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc)
        except Exception: continue
        raw = r[2]
        if (t, raw) in seen: continue
        seen.add((t, raw)); reps.append((t, raw))
    reps.sort()
    # automated stations (AO1/AO2) report hourly amounts; some (Orlando) carry no amounts, so only the weather counts there
    has_p = sum(1 for _, raw in reps if re.search(r" AO[12]A?\b", raw)) > 0.5 * max(1, len(reps))
    days = {}
    for t, raw in reps:
        days.setdefault(t.astimezone(z).date().isoformat(), []).append((t, raw))
    onset, dry, used = {}, {}, 0
    from_cli = 0
    for d, lst in days.items():
        y = labels.get(d)
        if y is None and has_p and len(lst) >= 20:            # no climate report: add up the routine hourly amounts instead
            y = 1 if sum((p_total(raw) or 0) for _, raw in lst if not raw.startswith("SPECI")) >= 0.0095 else 0
        elif y is not None: from_cli += 1
        if y is None: continue
        used += 1
        dd = date.fromisoformat(d)
        end = datetime(dd.year, dd.month, dd.day, tzinfo=z) + timedelta(days=1)
        total, pending, wet_so_far, done_on, done_dry = 0.0, 0.0, False, set(), set()
        for t, raw in lst:
            is_speci = raw.startswith("SPECI")
            pv = p_total(raw)
            if pv is not None:
                if is_speci: pending = max(pending, pv)
                else: total += pv; pending = 0.0
            so_far = total + pending
            if has_p and so_far >= 0.0095: break               # already decided: nothing to learn after this
            h = (end - t).total_seconds() / 3600
            b = bucket(h)
            if b is None: continue
            p = precip_of(raw)
            if p:
                wet_so_far = True
                ig, kg = groups(p)
                k = f"{b}|{ig}|{kg}"
                if k not in done_on:                             # one count per day per situation
                    done_on.add(k); c = onset.setdefault(k, [0, 0]); c[0] += 1; c[1] += y
            elif not wet_so_far and not is_speci and so_far < 0.0005 and b not in done_dry:
                done_dry.add(b); c = dry.setdefault(b, [0, 0]); c[0] += 1; c[1] += y
    return {"days": used, "days_from_climate_report": from_cli, "reports": len(reps), "has_amounts": has_p, "onset": onset, "dry": dry}

def main():
    stations = json.loads(sys.argv[1])
    today = datetime.now(timezone.utc).date()
    res = {"built": datetime.now(timezone.utc).isoformat(timespec="seconds"), "source": "Iowa State Mesonet: airport reports (METAR/SPECI) and NWS Daily Climate Reports",
           "seasons": [f"{a}..{b}" for a, b in seasons(today)], "buckets_hours_left": [f"{a}-{b}" for a, b in BUCKETS], "stations": {}, "pooled": {"onset": {}, "dry": {}}, "errors": {}}
    for st, tz in stations:
        try:
            r = build(st, tz, today)
        except Exception as e:
            res["errors"][st] = f"{type(e).__name__}: {str(e)[:120]}"; continue
        res["stations"][st] = r
        for part in ("onset", "dry"):
            for k, (n, y) in r[part].items():
                c = res["pooled"][part].setdefault(k, [0, 0]); c[0] += n; c[1] += y
        os.makedirs(os.path.dirname(OUT) or ".", exist_ok=True)
        json.dump({**res, "complete": False}, open(OUT + ".tmp", "w"), indent=0)
    res["complete"] = True
    json.dump(res, open(OUT + ".tmp", "w"), indent=0); os.replace(OUT + ".tmp", OUT)
    print(f"onset table: {len(res['stations'])} stations, {sum(s['days'] for s in res['stations'].values())} station-days, errors {len(res['errors'])}")

if __name__ == "__main__":
    main()
