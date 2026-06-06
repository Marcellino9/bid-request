import {
  passesPreBid, getFloor, getConsent, buildOutgoing,
  buildSchain, toEur, withDeadline, hasUserIdConsent, handleBidRequest,
  BidRequest, CacheService, DownstreamService, SChain,
} from './bid-request';

// ---- Global mocks (injected like the runtime would) ----
let mockCache: jest.Mocked<CacheService>;
let mockDownstream: jest.Mocked<DownstreamService>;

const ALL_ENDPOINTS = Object.fromEntries(
  ['magnite','index_exchange','openx','triplelift','pubmatic','xandr',
   'criteo','equativ','appnexus','smartyads','bidswitch','improve_digital']
    .map(p => [p, `http://${p}.test/bid`])
);

beforeEach(() => {
  mockCache = { incr: jest.fn().mockResolvedValue(1), get: jest.fn().mockResolvedValue(null) };
  mockDownstream = { post: jest.fn().mockResolvedValue({ ok: false, partner: '' }) };
  (global as any).cache          = mockCache;
  (global as any).downstream     = mockDownstream;
  (global as any).PARTNER_ENDPOINT = ALL_ENDPOINTS;
  (global as any).FX             = { USD: 0.92, GBP: 1.16, JPY: 0.0061 };
});

// ---- Fixture ----
function makeReq(overrides: Partial<BidRequest> = {}): BidRequest {
  return {
    id: 'req-1',
    imp: [{ id: 'imp-1', banner: { w: 300, h: 250, pos: 1 } }],
    device: { ip: '1.2.3.4', geo: { country: 'FR' }, type: 1 },
    ...overrides,
  };
}

// =====================================================================
//  passesPreBid
// =====================================================================
describe('passesPreBid', () => {
  it('accepts a fully valid request', async () => {
    expect(await passesPreBid(makeReq())).toBe(true);
  });

  it('rejects when imp array is empty', async () => {
    expect(await passesPreBid(makeReq({ imp: [] }))).toBe(false);
  });

  it('rejects when banner is absent', async () => {
    expect(await passesPreBid(makeReq({ imp: [{ id: 'i1' }] }))).toBe(false);
  });

  it('rejects a blocked country', async () => {
    expect(await passesPreBid(makeReq({ device: { geo: { country: 'RU' }, type: 1 } }))).toBe(false);
  });

  it('rejects when country is missing', async () => {
    expect(await passesPreBid(makeReq({ device: { geo: {}, type: 1 } }))).toBe(false);
  });

  it('rejects an unknown device type', async () => {
    expect(await passesPreBid(makeReq({ device: { ip: '1.2.3.4', geo: { country: 'FR' }, type: 3 } }))).toBe(false);
  });

  it('rejects when device type is missing', async () => {
    expect(await passesPreBid(makeReq({ device: { ip: '1.2.3.4', geo: { country: 'FR' } } }))).toBe(false);
  });

  it('rejects an unsupported format via w/h', async () => {
    const req = makeReq({ imp: [{ id: 'i1', banner: { w: 160, h: 600, pos: 1 } }] });
    expect(await passesPreBid(req)).toBe(false);
  });

  it('accepts when ONE format in the array is allowed', async () => {
    const req = makeReq({
      imp: [{ id: 'i1', banner: { format: [{ w: 160, h: 600 }, { w: 300, h: 250 }], pos: 1 } }],
    });
    expect(await passesPreBid(req)).toBe(true);
  });

  it('rejects pos=0 (unknown) — falsy trap', async () => {
    const req = makeReq({ imp: [{ id: 'i1', banner: { w: 300, h: 250, pos: 0 } }] });
    expect(await passesPreBid(req)).toBe(false);
  });

  it('rejects when pos is undefined', async () => {
    const req = makeReq({ imp: [{ id: 'i1', banner: { w: 300, h: 250 } }] });
    expect(await passesPreBid(req)).toBe(false);
  });

  it('rejects when frequency cap is exceeded', async () => {
    mockCache.incr.mockResolvedValue(1001);
    expect(await passesPreBid(makeReq())).toBe(false);
  });

  it('does not call cache.incr when no IP (no Redis write for free rejects)', async () => {
    const req = makeReq({ device: { geo: { country: 'FR' }, type: 1 } });
    await passesPreBid(req);
    expect(mockCache.incr).not.toHaveBeenCalled();
  });

  it('does not call cache.incr for already-rejected request (geo check first)', async () => {
    await passesPreBid(makeReq({ device: { ip: '1.2.3.4', geo: { country: 'RU' }, type: 1 } }));
    expect(mockCache.incr).not.toHaveBeenCalled();
  });
});

// =====================================================================
//  getFloor
// =====================================================================
describe('getFloor', () => {
  it('returns the cached floor when Redis has a valid value', async () => {
    mockCache.get.mockResolvedValue(0.45);
    expect(await getFloor(makeReq())).toBe(0.45);
  });

  it('falls back to DEFAULT_FLOOR on cache miss', async () => {
    mockCache.get.mockResolvedValue(null);
    expect(await getFloor(makeReq())).toBe(0.10);
  });

  it('falls back to DEFAULT_FLOOR when cached value is 0 (never 0)', async () => {
    mockCache.get.mockResolvedValue(0);
    expect(await getFloor(makeReq())).toBe(0.10);
  });

  it('falls back to DEFAULT_FLOOR when Redis throws', async () => {
    mockCache.get.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await getFloor(makeReq())).toBe(0.10);
  });

  it('uses app.publisher.id when site is absent', async () => {
    mockCache.get.mockResolvedValue(0.30);
    const req = makeReq({ app: { publisher: { id: 'pub-app' } } });
    const floor = await getFloor(req);
    expect(floor).toBe(0.30);
    expect(mockCache.get).toHaveBeenCalledWith(expect.stringContaining('pub-app'));
  });
});

// =====================================================================
//  hasUserIdConsent + getConsent
// =====================================================================
describe('hasUserIdConsent', () => {
  it('returns false when string is absent', () => {
    expect(hasUserIdConsent(undefined)).toBe(false);
    expect(hasUserIdConsent('')).toBe(false);
  });

  it('returns false when base64 payload is too short', () => {
    expect(hasUserIdConsent('dG9vc2hvcnQ=')).toBe(false); // "tooshort" (8 bytes < 20)
  });
});

describe('getConsent', () => {
  it('allows eids when GDPR does not apply', () => {
    const c = getConsent(makeReq({ regs: { gdpr: 0 } }));
    expect(c.gdprApplies).toBe(false);
    expect(c.allowEids).toBe(true);
  });

  it('blocks eids when GDPR applies and no consent string', () => {
    const c = getConsent(makeReq({ regs: { gdpr: 1 } }));
    expect(c.gdprApplies).toBe(true);
    expect(c.allowEids).toBe(false);
  });

  it('reads GDPR flag from legacy regs.ext.gdpr (OpenRTB 2.5)', () => {
    const req = makeReq({ regs: { ext: { gdpr: 1 } } });
    const c = getConsent(req);
    expect(c.gdprApplies).toBe(true);
  });

  it('allows eids when no regs object at all', () => {
    const c = getConsent(makeReq({ regs: undefined }));
    expect(c.allowEids).toBe(true);
  });
});

// =====================================================================
//  buildSchain
// =====================================================================
describe('buildSchain', () => {
  it('creates a new chain when none exists', () => {
    const chain = buildSchain(makeReq());
    expect(chain.nodes).toHaveLength(1);
    expect(chain.nodes[0]).toMatchObject({ asi: 'jvnlab.com', sid: 'jvn-001', hp: 1 });
    expect(chain.complete).toBe(1);
  });

  it('appends our node to an existing source.ext.schain', () => {
    const existing: SChain = { complete: 1, ver: '1.0', nodes: [{ asi: 'pub.com', sid: 's1', hp: 1 }] };
    const req = makeReq({ source: { ext: { schain: existing } } });
    const chain = buildSchain(req);
    expect(chain.nodes).toHaveLength(2);
    expect(chain.nodes[0].asi).toBe('pub.com');
    expect(chain.nodes[1].asi).toBe('jvnlab.com');
  });

  it('falls back to ext.schain (legacy placement)', () => {
    const existing: SChain = { complete: 0, ver: '1.0', nodes: [{ asi: 'ssp.com', sid: 's2', hp: 0 }] };
    const req = makeReq({ ext: { schain: existing } });
    const chain = buildSchain(req);
    expect(chain.nodes).toHaveLength(2);
  });

  it('preserves complete=0 from upstream — does not lie about chain transparency', () => {
    const existing: SChain = { complete: 0, ver: '1.0', nodes: [] };
    const req = makeReq({ source: { ext: { schain: existing } } });
    expect(buildSchain(req).complete).toBe(0);
  });

  it('does not mutate the original request', () => {
    const existing: SChain = { complete: 1, ver: '1.0', nodes: [{ asi: 'pub.com', sid: 's1', hp: 1 }] };
    const req = makeReq({ source: { ext: { schain: existing } } });
    buildSchain(req);
    expect(req.source!.ext!.schain!.nodes).toHaveLength(1);
  });
});

// =====================================================================
//  buildOutgoing
// =====================================================================
describe('buildOutgoing', () => {
  it('strips eids when GDPR applies without consent', () => {
    const req = makeReq({ user: { ext: { eids: [{ source: 'id5.io', uids: [] }] } } });
    const out = buildOutgoing(req, { gdprApplies: true, allowEids: false });
    expect(out.user?.ext?.eids).toBeUndefined();
  });

  it('preserves eids when consent allows', () => {
    const eids = [{ source: 'id5.io', uids: [] }];
    const req  = makeReq({ user: { ext: { eids } } });
    const out  = buildOutgoing(req, { gdprApplies: false, allowEids: true });
    expect(out.user.ext.eids).toEqual(eids);
  });

  it('injects our schain node into outgoing source.ext', () => {
    const out = buildOutgoing(makeReq(), { gdprApplies: false, allowEids: true });
    expect(out.source.ext.schain.nodes.at(-1).asi).toBe('jvnlab.com');
  });

  it('does not mutate the original request', () => {
    const req = makeReq();
    buildOutgoing(req, { gdprApplies: false, allowEids: true });
    expect(req.source).toBeUndefined();
  });
});

// =====================================================================
//  toEur
// =====================================================================
describe('toEur', () => {
  it('returns price unchanged when currency is EUR', () => {
    expect(toEur(1.5, 'EUR')).toBe(1.5);
  });

  it('returns price unchanged when currency is absent', () => {
    expect(toEur(1.5, undefined)).toBe(1.5);
  });

  it('converts USD using FX table', () => {
    expect(toEur(1.0, 'USD')).toBeCloseTo(0.92);
  });

  it('returns null for unknown currency', () => {
    expect(toEur(1.0, 'XYZ')).toBeNull();
  });
});

// =====================================================================
//  withDeadline
// =====================================================================
describe('withDeadline', () => {
  it('resolves with value when promise completes before deadline', async () => {
    const p = Promise.resolve(42);
    expect(await withDeadline(p, 100)).toBe(42);
  });

  it('resolves with null when deadline fires first', async () => {
    const p = new Promise<number>(res => setTimeout(() => res(42), 200));
    expect(await withDeadline(p, 10)).toBeNull();
  });
});

// =====================================================================
//  handleBidRequest — integration
// =====================================================================
describe('handleBidRequest', () => {
  function mockPartnerResponse(partner: string, price: number, cur = 'EUR') {
    mockDownstream.post.mockImplementation(async (url: string) => {
      if (url.includes(partner)) return { ok: true, partner, price, cur, adm: '<ad/>', crid: 'c1' };
      return { ok: false, partner: '' };
    });
  }

  it('returns no-bid when imp array is empty', async () => {
    const result = await handleBidRequest(makeReq({ imp: [] }));
    expect(result.bidResponse).toBeNull();
    expect(result.winningPartner).toBeNull();
  });

  it('returns no-bid when pre-bid filtering rejects the request', async () => {
    const result = await handleBidRequest(makeReq({ device: { geo: { country: 'RU' }, type: 1 } }));
    expect(result.bidResponse).toBeNull();
  });

  it('returns no-bid when all partners return no response', async () => {
    mockDownstream.post.mockResolvedValue({ ok: false, partner: '' });
    const result = await handleBidRequest(makeReq());
    expect(result.bidResponse).toBeNull();
  });

  it('selects the winning partner and returns net value to publisher', async () => {
    mockPartnerResponse('criteo', 1.0); // margin 9% → net 0.91
    const result = await handleBidRequest(makeReq());
    expect(result.winningPartner).toBe('criteo');
    expect(result.valueToPublisher).toBeCloseTo(0.91);
    expect(result.bidResponse).not.toBeNull();
    expect(result.bidResponse.cur).toBe('EUR');
  });

  it('wins by net value, not gross — high-margin partner loses to lower-gross/lower-margin', async () => {
    // smartyads: gross=1.20, margin=16% → net=1.008
    // criteo:    gross=1.10, margin= 9% → net=1.001
    // magnite:   gross=1.15, margin=12% → net=1.012  ← wins on net
    mockDownstream.post.mockImplementation(async (url: string) => {
      if (url.includes('smartyads')) return { ok: true, partner: 'smartyads', price: 1.20, cur: 'EUR' };
      if (url.includes('criteo'))    return { ok: true, partner: 'criteo',    price: 1.10, cur: 'EUR' };
      if (url.includes('magnite'))   return { ok: true, partner: 'magnite',   price: 1.15, cur: 'EUR' };
      return { ok: false, partner: '' };
    });
    const result = await handleBidRequest(makeReq());
    expect(result.winningPartner).toBe('magnite');
  });

  it('returns no-bid (with billingLog) when all net prices are below the floor', async () => {
    mockCache.get.mockResolvedValue(2.00); // floor = 2 EUR
    mockPartnerResponse('criteo', 1.0);   // net = 0.91 < 2.00
    const result = await handleBidRequest(makeReq());
    expect(result.bidResponse).toBeNull();
    expect(result.billingLog.length).toBeGreaterThan(0);
  });

  it('logs floor in every billing entry', async () => {
    mockCache.get.mockResolvedValue(0.50);
    mockPartnerResponse('criteo', 1.0);
    const result = await handleBidRequest(makeReq());
    for (const entry of result.billingLog as any[]) {
      expect(entry.floor).toBe(0.50);
    }
  });

  it('filters out responses in unknown currency', async () => {
    mockDownstream.post.mockResolvedValue({ ok: true, partner: 'criteo', price: 1.0, cur: 'XYZ' });
    const result = await handleBidRequest(makeReq());
    expect(result.bidResponse).toBeNull();
  });

  it('converts non-EUR bid to EUR correctly', async () => {
    mockPartnerResponse('criteo', 1.0, 'USD'); // 1 USD × 0.92 = 0.92 EUR × 0.91 = ~0.837 net
    const result = await handleBidRequest(makeReq());
    expect(result.winningPartner).toBe('criteo');
    expect(result.valueToPublisher).toBeCloseTo(1.0 * 0.92 * (1 - 0.09));
  });

  it('includes schain with jvnlab node in bidResponse', async () => {
    mockPartnerResponse('criteo', 1.0);
    const result = await handleBidRequest(makeReq());
    const schain = result.bidResponse.seatbid[0].bid[0].ext.schain;
    expect(schain.nodes.at(-1).asi).toBe('jvnlab.com');
  });

  it('propagates schain to outgoing requests (partners see our node)', async () => {
    mockPartnerResponse('criteo', 1.0);
    await handleBidRequest(makeReq());
    const payload = mockDownstream.post.mock.calls[0][1];
    expect(payload.source.ext.schain.nodes.at(-1).asi).toBe('jvnlab.com');
  });
});
