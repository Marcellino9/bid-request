declare const cache: { get(key: string): Promise<number[] | null> };

function erf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t
            - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}

async function applyShading(bid: number, segment: string): Promise<number> {
  const raw = await cache.get(`history:${segment}`);
  const history: number[] = Array.isArray(raw) ? raw : [];
  if (history.length < 50) return bid;
  const logs = history.filter(v => v > 0).map(Math.log).sort((a, b) => a - b);
  if (logs.length < 50) return bid;

  const median = logs[Math.floor(logs.length / 2)];
  const mad = logs
    .map(v => Math.abs(v - median))
    .sort((a, b) => a - b)[Math.floor(logs.length / 2)];
  const sigma = 1.4826 * mad;          
  const denom = sigma * Math.SQRT2 || 1e-9;

  let best = 1.0, bestSurplus = -Infinity;
  for (let c = 0.70; c <= 1.0001; c += 0.01) {
    const zc = (Math.log(c * bid) - median) / denom;
    const p = 0.5 * (1 + erf(zc));
    const surplus = p * (bid - c * bid);
    if (surplus > bestSurplus) { bestSurplus = surplus; best = c; }
  }
  return bid * Math.max(0.70, Math.min(1.0, best));
}
