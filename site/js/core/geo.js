// Coordinates: Louisiana South State Plane (EPSG:3452, NAD83, US survey feet) -> WGS84, bbox check.
// Lambert Conformal Conic 2SP inverse (Snyder 1987, eqs 15-1..15-11) on GRS80; NAD83 ~ WGS84 at the
// metre level, which is what pyproj does for this pair too. Mirrors clean.state_plane_to_lonlat.

const A = 6378137.0;
const F = 1 / 298.257222101;
const E2 = 2 * F - F * F;
const E = Math.sqrt(E2);
const US_FT = 1200 / 3937;
const D2R = Math.PI / 180;

// +proj=lcc +lat_0=28.5 +lon_0=-91.3333333333333 +lat_1=30.7 +lat_2=29.3 +x_0=999999.99998984 +y_0=0
const LCC = { lat0: 28.5, lon0: -91.3333333333333, lat1: 30.7, lat2: 29.3, x0: 999999.99998984, y0: 0 };

const m = (phi) => Math.cos(phi) / Math.sqrt(1 - E2 * Math.sin(phi) ** 2);
const t = (phi) => Math.tan(Math.PI / 4 - phi / 2) / ((1 - E * Math.sin(phi)) / (1 + E * Math.sin(phi))) ** (E / 2);

const phi1 = LCC.lat1 * D2R, phi2 = LCC.lat2 * D2R, phi0 = LCC.lat0 * D2R;
const N = (Math.log(m(phi1)) - Math.log(m(phi2))) / (Math.log(t(phi1)) - Math.log(t(phi2)));
const FF = m(phi1) / (N * t(phi1) ** N);
const RHO0 = A * FF * t(phi0) ** N;

/** State Plane feet (x, y) -> [lon, lat] in degrees. NaN for missing input. */
export function statePlaneToLonLat(xFt, yFt) {
  const blank = (v) => v == null || (typeof v === "string" && v.trim() === "");
  if (blank(xFt) || blank(yFt)) return [NaN, NaN];
  const x = Number(xFt), y = Number(yFt);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return [NaN, NaN];
  const X = x * US_FT - LCC.x0, Y = RHO0 - (y * US_FT - LCC.y0);
  const rho = Math.sign(N) * Math.sqrt(X * X + Y * Y);
  const theta = Math.atan2(X, Y);
  const tt = (rho / (A * FF)) ** (1 / N);
  let phi = Math.PI / 2 - 2 * Math.atan(tt);
  for (let i = 0; i < 15; i++) {
    const es = E * Math.sin(phi);
    const next = Math.PI / 2 - 2 * Math.atan(tt * ((1 - es) / (1 + es)) ** (E / 2));
    if (Math.abs(next - phi) < 1e-14) { phi = next; break; }
    phi = next;
  }
  return [theta / N / D2R + LCC.lon0, phi / D2R];
}

export function inBbox(lat, lon, bbox) {
  return Number.isFinite(lat) && Number.isFinite(lon) &&
    lat >= bbox.min_lat && lat <= bbox.max_lat && lon >= bbox.min_lon && lon <= bbox.max_lon;
}

/** Socrata point/location in any of its shapes -> [lon, lat] (NaN if unusable). */
export function parsePoint(v) {
  if (v == null || v === "") return [NaN, NaN];
  if (typeof v === "object") {
    if (Array.isArray(v.coordinates)) return [Number(v.coordinates[0]), Number(v.coordinates[1])];
    if ("latitude" in v && "longitude" in v) return [Number(v.longitude), Number(v.latitude)];
    return [NaN, NaN];
  }
  const s = String(v);
  let mm = s.match(/POINT\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*\)/i);          // WKT: lon lat
  if (mm) return [Number(mm[1]), Number(mm[2])];
  mm = s.match(/\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/);                     // "(lat, lon)"
  if (mm) return [Number(mm[2]), Number(mm[1])];
  return [NaN, NaN];
}
