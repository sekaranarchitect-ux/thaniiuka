// Cities and settlement stations, copied from the rain dashboard (rain-observed.html).
// Each Kalshi rain market runs 00:00 to 23:59 in the city's own time zone and settles on that station's NWS Daily Climate Report (CLI).
const ET = "America/New_York", CT = "America/Chicago", MT = "America/Denver", PT = "America/Los_Angeles",
  AK = "America/Anchorage", HI = "Pacific/Honolulu";

export const CITIES = [
  ["New York City", "KNYC", ET], ["Chicago", "KORD", CT], ["Austin", "KAUS", CT], ["Miami", "KMIA", ET], ["Orlando", "KMCO", ET],
  ["Denver", "KDEN", MT], ["Philadelphia", "KPHL", ET], ["Los Angeles", "KLAX", PT], ["Las Vegas", "KLAS", PT],
  ["New Orleans", "KMSY", CT], ["San Francisco", "KSFO", PT], ["Washington DC", "KDCA", ET], ["Seattle", "KSEA", PT],
  ["Boston", "KBOS", ET], ["Atlanta", "KATL", ET], ["Minneapolis", "KMSP", CT], ["Dallas", "KDFW", CT],
  ["San Antonio", "KSAT", CT], ["Houston", "KHOU", CT], ["Oklahoma City", "KOKC", CT], ["Newark", "KEWR", ET],
  ["Trenton", "KTTN", ET], ["Detroit", "KDTW", ET], ["Milwaukee", "KMKE", CT], ["Lexington", "KLEX", ET],
  ["Columbus, OH", "KCMH", ET], ["Providence", "KPVD", ET], ["College Station", "KCLL", CT], ["Pittsburgh", "KPIT", ET],
  ["Albuquerque", "KABQ", MT], ["Springfield, MO", "KSGF", CT], ["Indianapolis", "KIND", ET], ["St. Louis", "KSTL", CT],
  ["Tampa", "KTPA", ET], ["West Palm Beach", "KDJT", ET], ["Louisville", "KSDF", ET], ["San Diego", "KSAN", PT],
  ["Cleveland", "KCLE", ET], ["St. Petersburg", "KPIE", ET], ["Anchorage", "PANC", AK], ["Sacramento", "KSAC", PT],
  ["Honolulu", "PHNL", HI], ["Madison", "KMSN", CT], ["Des Moines", "KDSM", CT], ["Portland, ME", "KPWM", ET],
  ["Napa", "KAPC", PT], ["Jacksonville", "KJAX", ET], ["San Jose", "KSJC", PT], ["Pensacola", "KPNS", CT],
  ["Ontario, CA", "KONT", PT], ["Wichita", "KICT", CT], ["Gainesville", "KGNV", ET], ["Cincinnati / Covington", "KCVG", ET]
].map(([city, station, tz]) => ({ city, station, tz }));

// Hawaii/Florida: forecasts run hot, so our chance is held close to NWS (same rule as the dashboard)
export const TROPICAL = new Set(["Honolulu", "Miami", "Jacksonville", "Tampa", "West Palm Beach", "Gainesville", "Pensacola", "Orlando"]);
// Showery cities: corrected chance (v2) is capped at the NWS chance
export const SHOWERY = new Set([...TROPICAL, "Los Angeles", "San Antonio"]);
// Palm Beach airport report was renamed PBI -> DJT in July 2026; try both
export const CLI_LOCS = { KDJT: ["PBI", "DJT"] };

const ALIASES = [[/\bnyc\b|new york/, "New York City"], [/\bla\b|los angeles/, "Los Angeles"], [/\bd\.?c\.?\b|washington/, "Washington DC"],
  [/\bsf\b|san francisco/, "San Francisco"], [/philly|philadelphia/, "Philadelphia"], [/\bokc\b|oklahoma city/, "Oklahoma City"],
  [/st\.? louis|saint louis/, "St. Louis"], [/st\.? petersburg|saint petersburg/, "St. Petersburg"],
  [/cincinnati|covington/, "Cincinnati / Covington"], [/columbus/, "Columbus, OH"], [/springfield/, "Springfield, MO"],
  [/portland/, "Portland, ME"], [/ontario/, "Ontario, CA"], [/palm beach/, "West Palm Beach"]];

// Match a Kalshi market/series title to one of our cities (longest name wins, so "San Antonio" beats "San")
export function cityFromText(text) {
  const t = " " + String(text || "").toLowerCase() + " ";
  for (const [re, c] of ALIASES) if (re.test(t)) return c;
  let best = null;
  for (const c of CITIES) {
    const n = c.city.toLowerCase().split(",")[0].split("/")[0].trim();
    if (n && t.includes(" " + n) && (!best || n.length > best.n.length)) best = { c: c.city, n };
  }
  return best ? best.c : null;
}
export const cityByName = name => CITIES.find(c => c.city === name);
