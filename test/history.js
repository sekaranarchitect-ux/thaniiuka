import assert from "node:assert"; import { quotes, mosRows } from "../server/rain_history.js";
assert.deepEqual(quotes([{ end_period_ts: 5, yes_bid: { close_dollars: "0.5600" }, yes_ask: { close_dollars: "0.5900" } }, { end_period_ts: 6, yes_bid: { close: "0.0700" }, yes_ask: { close: "0.0900" } }, { end_period_ts: 7, yes_bid: {}, yes_ask: {} }]), [[5, 56, 59], [6, 7, 9]]);
const r = mosRows("station,model,runtime,ftime,p06,p12,q06\nKDEN,NBS,2026-07-02 18:00:00,2026-07-03 06:00:00,40,,5\nKDEN,NBS,2026-07-02 18:00:00,2026-07-03 03:00:00,,,\nKDEN,NBS,2026-07-02 06:00:00,2026-07-03 06:00:00,40,,\nKDEN,NBS,2026-07-02 18:00:00+00,2026-07-03 12:00:00+00:00,20,45,0\n", [18]);
assert.deepEqual(r, { "2026-07-02T18:00": [[Date.UTC(2026, 6, 3, 6) / 1000, 40, null, 5], [Date.UTC(2026, 6, 3, 12) / 1000, 20, 45, 0]] });
assert.throws(() => mosRows("Invalid request", [0]), /unexpected columns/);
console.log("HISTORY JOB CHECKS PASSED");
