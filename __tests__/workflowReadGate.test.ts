export {};
const { createWorkflowReadGate } = require('../utils/workflowReadGate');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const deferred = () => {
  let resolve!: (value?: any) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const response = () => {
  const res: any = { set: jest.fn(), status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
};
const turn = () => new Promise(resolve => setImmediate(resolve));

describe('workflow read backpressure', () => {
  test('60 concurrent reads never start more than two handlers, and overflow is explicit', async () => {
    const gate = createWorkflowReadGate({ maxActive: 2, maxQueued: 48, waitMs: 5000 });
    let active = 0, peak = 0, started = 0;
    const blockers = Array.from({ length: 60 }, deferred);
    const replies = blockers.map(response);
    const handler = gate(async (req: any, res: any) => {
      started++; peak = Math.max(peak, ++active);
      try { await blockers[req.i].promise; res.json({ i: req.i }); }
      finally { active--; }
    });
    const all = replies.map((res: any, i: number) => handler({ i }, res));
    await turn();
    expect(started).toBe(2);
    expect(replies.filter(r => r.status.mock.calls[0]?.[0] === 503)).toHaveLength(10);
    for (let i = 0; i < 50; i += 2) {
      blockers[i].resolve(); blockers[i + 1].resolve(); await turn();
    }
    await Promise.all(all);
    expect(peak).toBe(2); expect(started).toBe(50);
    expect(replies[59].set).toHaveBeenCalledWith('Retry-After', '10');
  });

  test('a timed-out queued request never runs and rejection releases a slot', async () => {
    const gate = createWorkflowReadGate({ maxActive: 1, maxQueued: 2, waitMs: 10 });
    const blocked = deferred();
    const fn = jest.fn(() => blocked.promise);
    const wrap = gate(fn);
    const first = wrap({}, response());
    const secondRes = response();
    const second = wrap({}, secondRes);
    await second;
    expect(fn).toHaveBeenCalledTimes(1);
    expect(secondRes.status).toHaveBeenCalledWith(503);
    blocked.reject(new Error('test failure'));
    await expect(first).rejects.toThrow('test failure');
    const after = response();
    await gate(async (_req: any, res: any) => res.json({ ok: true }))({}, after);
    expect(after.json).toHaveBeenCalledWith({ ok: true });
  });

  test('a queued disconnected client is skipped', async () => {
    const gate = createWorkflowReadGate({ maxActive: 1, maxQueued: 2, waitMs: 1000 });
    const blocked = deferred();
    const fn = jest.fn(() => blocked.promise);
    const wrap = gate(fn);
    const first = wrap({}, response());
    const req: any = {};
    const second = wrap(req, response());
    req.aborted = true;
    blocked.resolve();
    await Promise.all([first, second]);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('portal task refresh scheduling', () => {
  test('coalesces overlapping polls, prioritizes the latest explicit full load and keeps one in flight', async () => {
    const html = fs.readFileSync(path.join(__dirname, '../portal/workflow.html'), 'utf8');
    const start = html.indexOf('    let taskRefreshActive=false');
    const end = html.indexOf('    async function refreshChangedNow', start);
    expect(start).toBeGreaterThan(-1); expect(end).toBeGreaterThan(start);
    const blockers = [deferred(), deferred(), deferred()];
    const calls: string[] = [];
    const invoke = (name: string) => (options: any) => {
      calls.push(name + ':' + String(options.arrive)); return blockers[calls.length - 1].promise;
    };
    const context: any = vm.createContext({ state: { user: {} }, casesRequestId: 0, loadAllNow: invoke('full'), refreshChangedNow: invoke('delta') });
    vm.runInContext(html.slice(start, end), context);
    const first = context.refreshChanged();
    const poll = context.refreshChanged({ arrive: true });
    const full = context.loadAll({ summary: true });
    const anotherPoll = context.refreshChanged({ arrive: true });
    expect(calls).toEqual(['delta:false']);
    expect(poll).toBe(full); expect(full).toBe(anotherPoll);
    expect(context.casesRequestId).toBe(1);
    blockers[0].resolve(); await turn();
    expect(calls).toEqual(['delta:false', 'full:true']);
    const third = context.refreshChanged();
    blockers[1].resolve(); await turn();
    expect(calls).toEqual(['delta:false', 'full:true', 'delta:false']);
    blockers[2].resolve(); await Promise.all([first,poll,full,anotherPoll,third]);
  });
});

describe('portal scrolled pages', () => {
  function pageFunctions(context: any) {
    const html = fs.readFileSync(path.join(__dirname, '../portal/workflow.html'), 'utf8');
    const start = html.indexOf('    async function fetchCaseList(');
    const end = html.indexOf("    window.addEventListener('scroll',moreCheck,", start);
    expect(start).toBeGreaterThan(-1); expect(end).toBeGreaterThan(start);
    return vm.runInContext(html.slice(start, end), context);
  }
  test('a superseded refresh stops fetching remaining pages', async () => {
    const first = deferred();
    const api = jest.fn(() => first.promise);
    const context: any = vm.createContext({ casesRequestId: 1, api, casesParams: (p: number) => 'page='+p });
    pageFunctions(context);
    const pending = context.fetchCaseList(5, 0, 1);
    context.casesRequestId=2;
    first.resolve({cases:[]});
    expect(await pending).toBeNull();
    expect(api).toHaveBeenCalledTimes(1);
  });
  test('scroll overload backs off even when the sentinel is repeatedly checked', async () => {
    let now=1000;
    const error:any=new Error('busy');error.status=503;
    const api=jest.fn().mockRejectedValue(error);
    const sentinel={textContent:'',getClientRects:()=>[{}],getBoundingClientRect:()=>({top:0})};
    const callbacks: any[]=[];
    const context: any=vm.createContext({casesRequestId:1,state:{page:1,pages:3,cases:[]},scrollMode:()=>true,
      $:()=>sentinel,api,casesParams:(p:number)=>'page='+p,show:jest.fn(),innerHeight:100,
      Date:{now:()=>now},setTimeout:(fn:any,delay:number)=>callbacks.push({fn,delay})});
    pageFunctions(context);
    await context.loadMore();
    expect(callbacks[0].delay).toBe(10000);
    await context.loadMore();
    expect(api).toHaveBeenCalledTimes(1);
    now+=10000;
    await context.loadMore();
    expect(api).toHaveBeenCalledTimes(2);
  });
});
