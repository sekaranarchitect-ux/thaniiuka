"""One-time: NWS ASOS equipment list -> rain gauge type for our airports (data/gauges.json). Standard library only."""
import io, json, re, sys, urllib.request, zipfile
import xml.etree.ElementTree as ET
URL = "https://www.weather.gov/media/asos/ASOS%20Sites%20by%20Equipment%20As%20Of%203_18_2025.xlsx"
want = set(json.loads(sys.argv[1])); out = {"source": URL, "gauges": {}, "sheets": {}}
try:
    raw = urllib.request.urlopen(urllib.request.Request(URL, headers={"User-Agent": "Mozilla/5.0 rain-paper-bot"}), timeout=90).read()
    z = zipfile.ZipFile(io.BytesIO(raw)); n = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    if sum(i.file_size for i in z.infolist()) > 200e6: raise ValueError("file too large")
    ss = ["".join(t.text or "" for t in si.iter("{%s}t" % n["m"])) for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall("m:si", n)] if "xl/sharedStrings.xml" in z.namelist() else []
    for name in sorted(x for x in z.namelist() if re.match(r"xl/worksheets/sheet\d+\.xml$", x)):
        rows = []
        for r in ET.fromstring(z.read(name)).iter("{%s}row" % n["m"]):
            d = {}
            for c in r.findall("m:c", n):
                v = c.find("m:v", n); t = v.text if v is not None else "".join(x.text or "" for x in c.iter("{%s}t" % n["m"]))
                if t is None or t == "": continue
                d[re.sub(r"\d", "", c.get("r"))] = ss[int(t)] if c.get("t") == "s" else t
            rows.append(d)
        out["sheets"][name] = {"rows": len(rows), "head": [list(r.values())[:30] for r in rows[:3]]}
        for r in rows:
            vals = [str(v).strip() for v in r.values()]; ids = {x for v in vals for x in (v, "K" + v) if x in want}
            if len(ids) != 1: continue
            s = ids.pop(); txt = " ".join(vals).upper(); g = out["gauges"].setdefault(s, [])
            for k in ("AWPAG", "AHTB"):
                if k in txt and k not in g: g.append(k)
            out.setdefault("sample", {}).setdefault(s, vals[:25]) if len(out.get("sample", {})) < 3 else None
except Exception as e: out["error"] = repr(e)[:300]
json.dump(out, open("data/gauges.json", "w"), indent=1)
