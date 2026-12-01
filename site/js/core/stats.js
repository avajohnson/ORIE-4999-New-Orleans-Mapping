// Rate helpers shared by the map, tooltips, tables and exports.

/** Empirical-Bayes posterior mean of a rate (Beta prior by method of moments) - mirrors
 *  funnel.eb_beta_binomial. k, n: arrays. Returns array (null where n == 0). */
export function ebRates(k, n, minTrials = 1) {
  const use = [];
  for (let i = 0; i < n.length; i++) if (n[i] >= minTrials && n[i] > 0) use.push(i);
  if (use.length < 2) return n.map((v, i) => (v > 0 ? k[i] / v : null));
  let K = 0, N = 0;
  for (const i of use) { K += k[i]; N += n[i]; }
  const mu = K / N;
  let num = 0, den = 0, inv = 0;
  for (const i of use) { const p = k[i] / n[i]; num += n[i] * (p - mu) ** 2; den += n[i]; inv += 1 / n[i]; }
  const varObs = num / den;
  const varBinom = mu * (1 - mu) * (inv / use.length);
  const tau2 = Math.max(varObs - varBinom, 1e-8);
  const s = Math.max(mu * (1 - mu) / tau2 - 1, 1e-6);
  const a = mu * s, b = (1 - mu) * s;
  return n.map((v, i) => (v > 0 ? (k[i] + a) / (v + a + b) : null));
}

/** Display suppression: counts below min are "<min"; rates need a denominator >= min. */
export const suppressCount = (n, min) => (n > 0 && n < min ? `<${min}` : null);
export const rateAllowed = (den, min) => den >= min;

export const fmtInt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
export const fmt1 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
export const pct = (v) => (v == null || !Number.isFinite(v) ? "–" : (v * 100).toFixed(1) + "%");
export const pp = (v) => {
  if (v == null || !Number.isFinite(v)) return "–";
  const x = v * 100, d = Math.abs(x) >= 1 ? 1 : Math.abs(x) >= 0.1 ? 2 : 3;     // keep small smoothed gaps readable
  return (x > 0 ? "+" : "") + x.toFixed(d) + " pts";
};

/** Quantile breaks (k classes -> k-1 breaks) of finite values. */
export function quantileBreaks(values, k) {
  const v = values.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return [];
  return Array.from({ length: k - 1 }, (_, i) => v[Math.min(v.length - 1, Math.floor(((i + 1) * v.length) / k))]);
}
