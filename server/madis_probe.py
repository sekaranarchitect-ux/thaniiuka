#!/usr/bin/env python3
"""One-off check of MADIS public 5-minute airport data (HFMETAR). Prints file names, the variables that matter, and sample rows.
Raw MADIS data stays on this server; nothing is saved to GitHub."""
import gzip, io, re, sys, urllib.request
BASE = "https://madis-data.ncep.noaa.gov/madisPublic1/data/LDAD/hfmetar/netCDF/"
STNS = {"KMSP", "KDFW", "KAUS", "KORD", "KNYC", "KSEA", "KLEX", "KATL", "KHOU", "KDEN"}
def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "rain-paper-bot"}), timeout=60) as r:
        return r.read()
html = get(BASE).decode("utf8", "replace")
files = sorted(set(re.findall(r'href="([^"]+?\.gz)"', html)))
print("files in listing:", len(files)); print("newest:", files[-6:])
lm = re.findall(r'href="(%s)".*?(\d{4}-\d{2}-\d{2} \d{2}:\d{2})' % re.escape(files[-1]), html, re.S)
print("newest file listed at:", lm[:1])
from netCDF4 import Dataset
raw = gzip.decompress(get(BASE + files[-1]))
ds = Dataset("x", memory=raw)
keys = [v for v in ds.variables if re.search(r"prec|pcp|station|time|weather|wx|lat|lon|provider|dataProvider", v, re.I)]
print("\nvariables of interest:")
for v in keys:
    x = ds.variables[v]
    print(f"  {v}: dims={x.dimensions} units={getattr(x,'units','')} long_name={getattr(x,'long_name','')}")
print("\nall variable names:", ", ".join(list(ds.variables)[:200]))
import numpy as np
def chars(a):
    return ["".join(c.decode() if isinstance(c, bytes) else str(c) for c in row if c not in (b"", b"\x00")).strip() for row in np.ma.filled(a, b"")]
sid = next((v for v in ("stationId", "stationName", "providerId") if v in ds.variables), None)
ids = chars(ds.variables[sid][:]) if sid else []
print(f"\nrecords: {len(ids)}; sample rows for our stations:")
pv = [v for v in ds.variables if re.search(r"prec|pcp", v, re.I) and len(ds.variables[v].dimensions) == 1]
tv = "observationTime" if "observationTime" in ds.variables else None
for i, s in enumerate(ids):
    if s in STNS:
        row = {v: (None if np.ma.is_masked(ds.variables[v][i]) else float(ds.variables[v][i])) for v in pv}
        t = float(ds.variables[tv][i]) if tv else None
        print(" ", s, "obsTime", t, row)
