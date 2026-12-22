import { spawnSync } from "node:child_process";
import { CITIES } from "../src/cities.js";
spawnSync("python3", ["server/gauges.py", JSON.stringify([...new Set(CITIES.map(c => c.station))])], { stdio: "inherit", timeout: 180000 });
