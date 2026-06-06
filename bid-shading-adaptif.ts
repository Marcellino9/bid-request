// =====================================================================
//  Exercice 2.2 — Bid shading adaptatif
//
 
interface SegStat { n: number; muLog: number; varLog: number; }
function erf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t
            - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}
 
export class BidShader {
  private alpha = 0.05;    
  private minSamples = 30;     
  private store = new Map<string, SegStat>();
  private parents(seg: string): string[] {
    const [, country, format] = seg.split('|');
    return [`*|${country}|${format}`, `*|*|${format}`, `*|*|*`];
  }

  private resolve(seg: string): SegStat | null {
    const s = this.store.get(seg);
    if (s && s.n >= this.minSamples) return s;
    for (const p of this.parents(seg)) {
      const ps = this.store.get(p);
      if (ps && ps.n >= this.minSamples) return ps;
    }
    return s ?? null;
  }

  private winProb(b: number, s: SegStat): number {
    if (b <= 0) return 0;
    const sd = Math.sqrt(Math.max(s.varLog, 1e-9));
    const z = (Math.log(b) - s.muLog) / (sd * Math.SQRT2);
    return 0.5 * (1 + erf(z));
  }
 
  predict(segment: string, originalBid: number): number {
    const s = this.resolve(segment);
    if (!s || s.n < this.minSamples || originalBid <= 0) return 1.0;
    let bestCoef = 1.0, bestSurplus = -Infinity;
    for (let c = 0.70; c <= 1.0001; c += 0.005) {
      const b = c * originalBid;
      const surplus = this.winProb(b, s) * (originalBid - b);
      if (surplus > bestSurplus) { bestSurplus = surplus; bestCoef = c; }
    }
    return Math.max(0.70, Math.min(1.0, bestCoef));
  }
 
  update(segment: string, observedClearPrice: number, won: boolean): void {
    if (!won || !(observedClearPrice > 0)) return;
 
    const x = Math.log(observedClearPrice);
    const cur = this.store.get(segment) ?? { n: 0, muLog: x, varLog: 0.25 };
    const a = cur.n === 0 ? 1 : this.alpha;
    const newMu  = (1 - a) * cur.muLog + a * x;
    const diff   = x - cur.muLog;
    const newVar = cur.n === 0 ? 0.25 : (1 - a) * cur.varLog + a * diff * diff;
    this.store.set(segment, { n: cur.n + 1, muLog: newMu, varLog: newVar });
    for (const p of this.parents(segment)) {
      const pc = this.store.get(p) ?? { n: 0, muLog: x, varLog: 0.25 };
      const pa = pc.n === 0 ? 1 : this.alpha;
      const pMu = (1 - pa) * pc.muLog + pa * x;
      const pd  = x - pc.muLog;
      this.store.set(p, {
        n: pc.n + 1, muLog: pMu,
        varLog: pc.n === 0 ? 0.25 : (1 - pa) * pc.varLog + pa * pd * pd,
      });
    }
  }
}