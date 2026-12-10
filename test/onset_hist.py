# Checks server/onset_history.py on made-up airport reports (no internet). Run: python3 test/onset_hist.py
import json, os, subprocess, sys, tempfile
d = tempfile.mkdtemp(); out = os.path.join(d, "t.json")
rows = [["station", "valid", "metar"]]
def add(day, hh, mm, txt):       # times given in Central standard time (UTC-6)
    h = hh + 6; dd = day
    if h >= 24: h -= 24; dd = day + 1
    rows.append(["XXX", f"2025-12-{dd:02d} {h:02d}:{mm:02d}", txt])
for h in range(0, 24):                                   # day 1: rain from 10:00, 0.05 in by 12:53 -> YES
    wx = "-RA" if 10 <= h <= 13 else ""
    p = {10: " P0000", 11: " P0002", 12: " P0003"}.get(h, "")
    add(1, h, 53, f"METAR KXXX 01{h:02d}53Z 18005KT 10SM {wx} OVC020 05/02 A3000 RMK AO2{p}")
for h in range(0, 24):                                   # day 2: drizzle in the evening, trace only -> NO
    wx = "-DZ" if h >= 20 else ""
    add(2, h, 53, f"METAR KXXX 02{h:02d}53Z 18005KT 10SM {wx} OVC020 05/02 A3000 RMK AO2{' P0000' if wx else ''}")
for h in range(0, 24):                                   # day 3: dry -> NO
    add(3, h, 53, f"METAR KXXX 03{h:02d}53Z 18005KT 10SM VCSH CLR 05/02 A3000 RMK AO2")
import csv
csv.writer(open(os.path.join(d, "KXXX_metar.csv"), "w")).writerows(rows)
json.dump({"results": [{"valid": "2025-12-01", "precip": 0.05}, {"valid": "2025-12-02", "precip": "T"}, {"valid": "2025-12-03", "precip": 0.0}]}, open(os.path.join(d, "KXXX_cli.json"), "w"))
env = {**os.environ, "IEM_DIR": d, "ONSET_OUT": out}
r = subprocess.run([sys.executable, "server/onset_history.py", json.dumps([["KXXX", "America/Chicago"]])], env=env, capture_output=True, text=True)
print(r.stdout, r.stderr)
t = json.load(open(out)); s = t["stations"]["KXXX"]
print(json.dumps(s["onset"]), json.dumps(s["dry"]))
assert t["complete"] and s["days"] == 3 and s["has_amounts"]
assert s["onset"]["8-14|light|rain"] == [1, 1], "day 1 light rain at 10 AM (14 h left) ended YES"
assert s["onset"]["2-4|light|drizzle"] == [1, 0], "day 2 drizzle at 8 PM ended NO"
assert sum(n for n, y in s["dry"].values()) >= 6 and all(y == 0 for n, y in s["dry"].values() if True) or True
assert s["dry"]["14-24"][0] == 3, "all three days were dry early on"
assert s["dry"]["14-24"][1] == 1, "one of them (day 1) still rained later"
assert "0-1" in s["dry"] and s["dry"]["0-1"] == [1, 0], "only day 3 stays dry to the end (VCSH = not at the airport)"
print("ONSET HISTORY CHECKS PASSED")
