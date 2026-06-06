// =====================================================================
//  Exercice 2.1 — Handler de bid request OpenRTB 2.6
//  Les commentaires "PIÈGE" signalent les subtilités volontaires.
// =====================================================================
 
// ---- Types OpenRTB 2.6 (réduits au périmètre de l'exercice) ----
// ---- Interfaces ----
export interface SChainNode { asi: string; sid: string; hp: number; rid?: string; }
export interface SChain { complete: number; ver: string; nodes: SChainNode[]; }
export interface Banner { w?: number; h?: number; format?: { w: number; h: number }[]; pos?: number; }
export interface Imp { id: string; banner?: Banner; bidfloor?: number; bidfloorcur?: string; }
export interface BidRequest {
  id: string;
  imp: Imp[];
  site?: { publisher?: { id?: string }; page?: string };
  app?:  { publisher?: { id?: string } };
  device?: { ip?: string; geo?: { country?: string }; type?: number };
  user?: { ext?: { eids?: any[] } };
  regs?: { gdpr?: number; ext?: { gdpr?: number } };  // 2.6 + legacy 2.5
  source?: { ext?: { schain?: SChain } };
  ext?: { schain?: SChain; consent?: string };
  cur?: string[];
  tmax?: number;
}
export interface DownstreamResponse {
  ok: boolean; partner: string;
  price?: number;
  cur?: string; adm?: string; crid?: string; nurl?: string;
}
export interface ArbitrageResult {
  bidResponse: any | null;
  winningPartner: string | null;
  valueToPublisher: number;
  billingLog: object[];
}


export interface CacheService {
  incr(key: string, ttl: number): Promise<number>;
  get(key: string): Promise<number | null>;
}
export interface DownstreamService {
  post(url: string, payload: any, timeoutMs: number): Promise<DownstreamResponse>;
}
declare const cache: CacheService;
declare const downstream: DownstreamService;
declare const PARTNER_ENDPOINT: Record<string, string>;
declare const FX: Record<string, number>;


const GLOBAL_DEADLINE_MS     = 80;
const PER_PARTNER_TIMEOUT_MS = 40;
const PUBLISHER_CUR          = 'EUR';
const DEFAULT_FLOOR          = 0.10;

const BLOCKED_COUNTRIES = new Set(['RU', 'BY', 'IR', 'KP', 'SY']);
const ALLOWED_DEVICE    = new Set([1, 2, 4]);
const ALLOWED_FORMATS   = new Set(['300x250', '728x90', '300x600', '320x50', '970x250']);
const ALLOWED_POS       = new Set([1, 2, 4, 7]);

const PARTNER_MARGIN: Record<string, number> = {
  magnite: 0.12, index_exchange: 0.14, openx: 0.10, triplelift: 0.15,
  pubmatic: 0.11, xandr: 0.13, criteo: 0.09, equativ: 0.12,
  appnexus: 0.13, smartyads: 0.16, bidswitch: 0.11, improve_digital: 0.14,
};
const PARTNERS = Object.keys(PARTNER_MARGIN);

// =====================================================================
//  TCF v2.2 consent helper
// =====================================================================
export function hasUserIdConsent(tcString?: string): boolean {
  if (!tcString) return false;
  try {
    const buf = Buffer.from(tcString.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    return buf.length >= 20 && (buf[19] & 0x80) !== 0;
  } catch {
    return false;
  }
}

// =====================================================================
//  1) Filtrage pre-bid
// =====================================================================
export async function passesPreBid(req: BidRequest): Promise<boolean> {
  const imp = req.imp?.[0];

  if (!imp || !imp.banner) return false;
  const country = req.device?.geo?.country;

  if (!country || BLOCKED_COUNTRIES.has(country)) return false;
  const dtype = req.device?.type;

  if (dtype === undefined || !ALLOWED_DEVICE.has(dtype)) return false;
  const sizes = imp.banner.format?.length
    ? imp.banner.format.map(f => `${f.w}x${f.h}`)
    : (imp.banner.w && imp.banner.h ? [`${imp.banner.w}x${imp.banner.h}`] : []);

  if (!sizes.some(s => ALLOWED_FORMATS.has(s))) return false;
  const pos = imp.banner.pos;
  if (pos === undefined || !ALLOWED_POS.has(pos)) return false;

  const ip = req.device?.ip;
  if (ip) {
    const count = await cache.incr(`freq:${ip}`, 3600);
    if (count > 1000) return false;
  }
  return true;
}

// =====================================================================
//  2) Floor de référence
// =====================================================================
export function hourKeyParis(): number {
  const parts = new Intl.DateTimeFormat('fr-FR', {
    timeZone: 'Europe/Paris', hour: '2-digit', hour12: false,
  }).formatToParts(new Date());
  return parseInt(parts.find(p => p.type === 'hour')!.value, 10) % 24;
}

export async function getFloor(req: BidRequest): Promise<number> {
  const pubId   = req.site?.publisher?.id ?? req.app?.publisher?.id ?? 'unknown';
  const country = req.device!.geo!.country!;
  const b       = req.imp[0].banner!;
  const fmt     = b.format?.length ? `${b.format[0].w}x${b.format[0].h}` : `${b.w}x${b.h}`;
  const key     = `floor:${pubId}:${country}:${fmt}:${hourKeyParis()}`;
  try {
    const cached = await cache.get(key);
    if (typeof cached === 'number' && cached > 0) return cached;
  } catch(e) {
    console.error(e)
  }
  return DEFAULT_FLOOR;
}

// =====================================================================
//  3) Construction de la requête sortante
// =====================================================================
export type Consent = { gdprApplies: boolean; allowEids: boolean };

export function getConsent(req: BidRequest): Consent {
  const gdprApplies = req.regs?.gdpr === 1 || req.regs?.ext?.gdpr === 1;
  const allowEids   = !gdprApplies || hasUserIdConsent(req.ext?.consent);
  return { gdprApplies, allowEids };
}

export function buildOutgoing(req: BidRequest, consent: Consent): any {
  const out = structuredClone(req);
  if (!consent.allowEids && out.user?.ext?.eids) delete out.user.ext.eids;
  out.source       = out.source ?? {};
  out.source.ext   = { ...(out.source.ext ?? {}), schain: buildSchain(req) };
  return out;
}

// =====================================================================
//  4) Appels downstream parallèles + double timeout (40 ms / 80 ms)
// =====================================================================
export async function callPartner(p: string, payload: any): Promise<DownstreamResponse | null> {
  try {
    const r = await downstream.post(PARTNER_ENDPOINT[p], payload, PER_PARTNER_TIMEOUT_MS);
    if (!r || !r.ok || !(r.price! > 0)) return null;
    return { ...r, partner: p };
  } catch {
    return null;
  }
}

export function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let t: ReturnType<typeof setTimeout>;
  const guard = new Promise<null>(res => { t = setTimeout(() => res(null), ms); });
  return Promise.race([p.finally(() => clearTimeout(t)), guard]);
}

export function toEur(price: number, cur?: string): number | null {
  if (!cur || cur === PUBLISHER_CUR) return price;
  const rate = FX[cur];
  return rate ? price * rate : null;
}

// =====================================================================
//  5) schain : APPEND de notre node sans écraser les hops existants
// =====================================================================
export function buildSchain(req: BidRequest): SChain {
  const existing = req.source?.ext?.schain ?? req.ext?.schain;
  const chain: SChain = existing
    ? { complete: existing.complete, ver: existing.ver, nodes: [...existing.nodes] }
    : { complete: 1, ver: '1.0', nodes: [] };
  chain.nodes.push({ asi: 'jvnlab.com', sid: 'jvn-001', hp: 1 });
  return chain;
}

// =====================================================================
//  6) Handler principal
// =====================================================================
export async function handleBidRequest(req: BidRequest): Promise<ArbitrageResult> {
  const noBid: ArbitrageResult =
    { bidResponse: null, winningPartner: null, valueToPublisher: 0, billingLog: [] };

  if (!req?.imp?.length) return noBid;
  if (!(await passesPreBid(req))) return noBid;

  const floor    = await getFloor(req);
  const consent  = getConsent(req);
  const outgoing = buildOutgoing(req, consent);
  const calls   = PARTNERS.map(p => callPartner(p, outgoing));
  const settled = await withDeadline(Promise.allSettled(calls), GLOBAL_DEADLINE_MS);

  let responses: DownstreamResponse[] = [];
  if (settled) {
    for (const s of settled)
      if (s.status === 'fulfilled' && s.value) responses.push(s.value);
  } else {
    const quick = await Promise.allSettled(calls.map(c => withDeadline(c, 0)));
    for (const s of quick)
      if (s.status === 'fulfilled' && s.value) responses.push(s.value);
  }
  if (responses.length === 0) return noBid;

  const billingLog: object[] = [];
  let best: { partner: string; net: number; gross: number; r: DownstreamResponse } | null = null;

  for (const r of responses) {
    const grossEur = toEur(r.price!, r.cur);
    if (grossEur === null) continue;
    const net = grossEur * (1 - PARTNER_MARGIN[r.partner]);
    billingLog.push({
      auctionId: req.id, partner: r.partner, grossEur,
      margin: PARTNER_MARGIN[r.partner], netEur: net, floor, crid: r.crid,
    });
    if (net >= floor && (!best || net > best.net))
      best = { partner: r.partner, net, gross: grossEur, r };
  }
  if (!best) return { ...noBid, billingLog };

  const bidResponse = {
    id: req.id,
    cur: PUBLISHER_CUR,
    seatbid: [{
      seat: 'jvnlab',
      bid: [{
        impid: req.imp[0].id,
        price: best.net,
        adm:   best.r.adm,
        crid:  best.r.crid,
        nurl:  best.r.nurl,
        ext: {
          prebid: { meta: { mediaType: 'banner' } },
          schain: buildSchain(req),
        },
      }],
    }],
  };

  return { bidResponse, winningPartner: best.partner, valueToPublisher: best.net, billingLog };
}
