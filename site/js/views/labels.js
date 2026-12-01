// Plain-language names for every code shown to users (no internal column names in the UI).
export const CATEGORY = {
  shooting: "Shootings", shots_fired: "Shots fired", violent: "Violent crime", property: "Property crime",
  domestic: "Domestic", disturbance: "Disturbance & complaints", traffic: "Traffic", alarm: "Alarms",
  proactive: "Proactive patrol & stops", medical_mental: "Medical / mental health", welfare: "Welfare checks & missing persons",
  admin: "Administrative", test: "CAD tests", shotspotter: "ShotSpotter alerts", other: "Other", unmapped: "Unmapped",
};
export const INITIATED = ["Resident-initiated", "Officer-initiated", "ShotSpotter (sensor)"];
export const CONDITION = { streetlight: "Streetlight outages", illegal_dumping: "Illegal dumping",
  blight: "Blight / property maintenance", other: "All other 311" };
export const STAGE = { calls: "Calls for service", conf: "Confirmed incidents", rep: "Filed police reports" };
export const MEASURE = {
  count: "Count", per1k: "Per 1,000 residents per year", rate_conf: "Call → confirmed rate",
  rate_conf_rep: "Confirmed → report rate", rate_call_rep: "Call → report rate",
};
export const MEASURE_HELP = {
  count: "Number of records in each hexagon for the chosen stage and filters.",
  per1k: "Count ÷ residents (ACS 2022, block groups clipped to land) × 1,000 ÷ years shown. Hexes under the minimum population are grey.",
  rate_conf: "Share of calls closed as Report to follow or Necessary action taken (draft definition, pending review).",
  rate_conf_rep: "Share of confirmed incidents with an Electronic Police Report record. Months where EPR wasn't published are left out.",
  rate_call_rep: "Share of calls that were confirmed and have a police report. Months where EPR wasn't published are left out.",
};
export const DAYTYPE = { all: "All days", weekday: "Weekdays", weekend: "Weekends", event: "Event days only",
  no_event: "Exclude event days", no_confounder: "Exclude confounders (hurricanes, COVID stay-home, Jan 1 2025)" };
export const EVENT = { mardi_gras_day: "Mardi Gras day", lundi_gras: "Lundi Gras", parade_day: "Carnival parade days",
  jazz_fest: "Jazz Fest", essence_fest: "Essence Fest", southern_decadence: "Southern Decadence", bayou_classic: "Bayou Classic",
  sugar_bowl: "Sugar Bowl", super_bowl_lix: "Super Bowl LIX", new_years_day: "New Year's Day", july_4: "July 4",
  halloween: "Halloween", new_years_eve: "New Year's Eve" };
export const OVERLAY = {
  hotspot_eb_rate_call_to_report: "Hot/cold spots: call → report",
  hotspot_eb_rate_confirmed: "Hot/cold spots: call → confirmed",
  hotspot_resident_calls_per_1k: "Hot/cold spots: resident calls per 1,000",
  resid_resident_calls: "Model residual: resident calls",
  underreport_gunfire: "Under-reporting flags (gunfire)",
};
export const TOD = { overnight: "00–06", morning: "06–12", afternoon: "12–18", evening: "18–24" };
export const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export const catLabel = (c) => CATEGORY[c] || c.replace(/_/g, " ");
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Place the shared tooltip near a viewport point, kept on screen. */
export function placeTip(el, x, y) {
  el.hidden = false;
  const r = el.getBoundingClientRect();
  el.style.left = Math.max(4, Math.min(x + 14, innerWidth - r.width - 8)) + "px";
  el.style.top = Math.max(4, Math.min(y + 14, innerHeight - r.height - 8)) + "px";
}
