#!/usr/bin/env python3
"""Fetch MADIS public 5-minute airport (HFMETAR) data for our stations and keep 30 hours of it in .omcache/hf.json.
Called by the bot each run. Raw MADIS data stays on this server (.omcache is never saved to GitHub).
Usage: hf_fetch.py KMSP,KDFW,...   Prints one status line."""
import gzip, json, os, re, sys, time, urllib.request
BASE = os.environ.get("MADIS_HF_BASE", "https://madis-data.ncep.noaa.gov/madisPublic1/data/LDAD/hfmetar/netCDF/")
CACHE = os.environ.get("OM_CACHE", ".omcache")
OUT, META = os.path.join(CACHE, "hf.json"), os.path.join(CACHE, "hf_meta.json")
KEEP = 30 * 3600

def get(url, timeout=60):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "rain-paper-bot"}), timeout=timeout) as r:
        return r.read()

def text(row):
    return "".join(c.decode("latin-1") if isinstance(c, bytes) else str(c) for c in row if c not in (b"", b"\x00")).strip()

def main():
    want = set(s.strip() for s in (sys.argv[1] if len(sys.argv) > 1 else "").split(",") if s.strip())
    os.makedirs(CACHE, exist_ok=True)
    try: store = json.load(open(OUT))
    except Exception: store = {"stations": {}}
    try: meta = json.load(open(META))
    except Exception: meta = {}
    html = get(BASE).decode("utf8", "replace")
    listing = re.findall(r'href="(\d{8}_\d{4}\.gz)".*?(\d{4}-\d{2}-\d{2} \d{2}:\d{2})', html, re.S)
    if not listing:
        print("hf: no files listed"); return
    listing.sort()
    import numpy as np
    from netCDF4 import Dataset
    fetched = 0
    # Always refresh the current and previous hour; also backfill up to 30 hours (so the whole local day is covered),
    # at most MAX_FILES per run so each run stays short. Older hourly files don't change once complete.
    window = listing[-31:]
    todo = [x for x in window[-2:] if meta.get(x[0]) != x[1]] + [x for x in reversed(window[:-2]) if meta.get(x[0]) != x[1]]
    for name, modified in todo[:int(os.environ.get("HF_MAX_FILES", "6"))]:
        ds = Dataset("x", memory=gzip.decompress(get(BASE + name)))
        ids = [text(r) for r in np.ma.filled(ds.variables["stationId"][:], b"")]
        obs = np.ma.filled(ds.variables["observationTime"][:], np.nan)
        rcv = np.ma.filled(ds.variables["receivedTime"][:], np.nan)
        acc = ds.variables["precipAccum"][:]
        wx = [text(r) for r in np.ma.filled(ds.variables["presWx"][:], b"")] if "presWx" in ds.variables else None
        dd = None
        if "precipAccumDD" in ds.variables:                     # QC summary letter per record (e.g. V = verified, Z = no QC, X/B = failed)
            dd = [(c.decode("latin-1") if isinstance(c, bytes) else str(c)).strip() for c in np.ma.filled(ds.variables["precipAccumDD"][:], b"")]
        for i, sid in enumerate(ids):
            if want and sid not in want:
                if ("K" + sid) in want: sid = "K" + sid          # some files list airports without the leading K
                else: continue
            if np.isnan(obs[i]): continue
            a = None if np.ma.is_masked(acc[i]) or not np.isfinite(float(acc[i])) else round(float(acc[i]), 3)
            recs = store["stations"].setdefault(sid, {})
            key = str(int(obs[i])); prev = recs.get(key)
            seen = prev[5] if prev and len(prev) > 5 else int(time.time())   # when this server first got the reading
            recs[key] = [int(obs[i]), None if np.isnan(rcv[i]) else int(rcv[i]), a, wx[i] if wx else "", (dd[i] if dd else ""), seen]
        meta[name] = modified; fetched += 1
        json.dump(store, open(OUT, "w")); json.dump(meta, open(META, "w"))   # save after each file in case the run is cut short
    cut = time.time() - KEEP
    for sid in list(store["stations"]):
        recs = store["stations"][sid]
        for k in [k for k in recs if int(k) < cut]: del recs[k]
    store["updated"] = int(time.time())
    for k in [k for k in meta if k not in dict(listing[-32:])]: del meta[k]
    json.dump(store, open(OUT, "w")); json.dump(meta, open(META, "w"))
    newest = max((r[0] for s in store["stations"].values() for r in s.values()), default=0)
    missing = len([x for x in window if meta.get(x[0]) != x[1]])
    gone = sorted(want - set(store["stations"])) if want else []
    print(f"hf: no data for {' '.join(gone)}; " if gone else "", end="")
    print(f"hf: files fetched {fetched} (still to backfill {missing}), stations {len(store['stations'])}, newest obs {int((time.time()-newest)/60) if newest else '?'} min ago")

if __name__ == "__main__":
    try: main()
    except Exception as e: print("hf: failed:", type(e).__name__, str(e)[:200])
