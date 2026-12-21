'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {report} = require('../scripts/report-usage.cjs');

const env = {
  SUPABASE_ORG_SLUG:'inbox-test',
  SUPABASE_ACCESS_TOKEN:'sbp_test_token',
  SUPABASE_PROJECT_REF:'a'.repeat(20),
  SUPABASE_SECRET_KEY:'sb_secret_for_test',
};
const now = Date.parse('2026-06-09T11:21:58Z');
const aggregates = {egress:'sum', realtime_peak_connections:'max', realtime_messages:'sum',
  monthly_active_users:'last', function_invocations:'sum'};

function fixture(quantities={}, mutate=()=>{}) {
  const calls = [];
  const request = async (path, options) => {
    const url = new URL(path);
    calls.push({url,...options});
    if (options.method === 'POST') return {ok:true};
    const id = url.pathname.split('/').at(-1);
    const variant = url.searchParams.get('variants');
    const quantity = quantities[variant || id] ?? 0;
    const data = id === 'subscription' ? {
      id:env.SUPABASE_ORG_SLUG, type:'billing_subscription', attributes:{
        billing_cycle:{start:'2026-05-27T12:20:00+03:00', end:'2026-06-27T12:20:00+03:00'}, plan:{id:'free'},
      },
    } : {
      id, type:'organization_usage_meter',
      attributes:{start_at:'2026-05-27T09:00:00Z', end_at:'2026-06-09T12:00:00Z',
        aggregation:aggregates[id], summary:{quantity, variants:variant ? [{variant,quantity}] : []}},
    };
    mutate(data);
    return {ok:true, json:async()=>({data})};
  };
  return {calls, request};
}

test('dry run uses the real cycle, independent egress variants and no project credentials', async () => {
  const {calls, request} = fixture({cached:3_999_999_999, uncached:3_000_000_000});
  const {SUPABASE_ORG_SLUG, SUPABASE_ACCESS_TOKEN} = env;
  const result = await report({env:{SUPABASE_ORG_SLUG, SUPABASE_ACCESS_TOKEN}, now, request});
  assert.equal(result.highestPercent,79);
  assert.equal(result.mode,'dry-run');
  assert.equal(result.pauseWritten,false);
  assert.equal(calls.length,7);
  for (const [index,{url,headers,redirect,signal}] of calls.entries()) {
    assert.equal(url.origin,'https://api.supabase.com');
    assert.ok(url.pathname.startsWith('/v2/organizations/inbox-test/'));
    assert.deepEqual(headers,{Authorization:'Bearer ' + SUPABASE_ACCESS_TOKEN});
    assert.equal(redirect,'error');
    assert.ok(signal instanceof AbortSignal);
    assert.equal(url.searchParams.has('project_refs'),false);
    if (index) {
      assert.equal(url.searchParams.get('start_at'),'2026-05-27T09:20:00.000Z');
      assert.equal(url.searchParams.get('end_at'),'2026-06-09T11:21:58.000Z');
    }
  }
  assert.deepEqual(calls.slice(1).map(({url})=>url.searchParams.get('variants')),
    ['uncached','cached',null,null,'platform',null]);
});

test('80% of any meter pauses only with --apply and sends just the percentage', async () => {
  for (const [meter,quantity] of Object.entries({cached:4e9, uncached:4e9, realtime_messages:1_600_000,
    realtime_peak_connections:160, platform:40_000, function_invocations:400_000})) {
    const {calls, request} = fixture({[meter]:quantity});
    assert.equal((await report({env, now, request})).pauseWritten,false);
    assert.equal(calls.length,7);
    const result = await report({env, now, request, args:['--apply']});
    assert.equal(result.highestPercent,80);
    assert.equal(result.pauseWritten,true);
    const writes = calls.filter(c=>c.method==='POST');
    assert.equal(writes.length,1);
    assert.equal(writes[0].url.href,'https://' + env.SUPABASE_PROJECT_REF + '.supabase.co/rest/v1/rpc/gk_report_usage');
    assert.equal(writes[0].redirect,'error');
    assert.deepEqual(writes[0].headers,{apikey:env.SUPABASE_SECRET_KEY, 'Content-Type':'application/json'});
    assert.deepEqual(JSON.parse(writes[0].body),{p_percent:80});
    assert.ok(!JSON.stringify(result).includes(env.SUPABASE_SECRET_KEY));
  }
});

test('low measurements cannot reopen a manual or previous pause', async () => {
  const {calls,request} = fixture({realtime_peak_connections:159});
  assert.equal((await report({env, now, request, args:['--apply']})).pauseWritten,false);
  assert.equal(calls.length,7);
});

test('rejects an unknown cycle, plan, stale, partial or malformed meter before any write', async () => {
  for (const change of [
    x => {if (x.type==='billing_subscription') x.id='other';},
    x => {if (x.attributes.plan) x.attributes.plan.id='pro';},
    x => {if (x.attributes.billing_cycle) x.attributes.billing_cycle.end='2026-06-01T00:00:00Z';},
    x => {if (x.id==='function_invocations') x.attributes.summary.quantity=-1;},
    x => {if (x.id==='function_invocations') x.attributes.summary.quantity='0';},
    x => {if (x.id==='function_invocations') delete x.attributes.summary;},
    x => {if (x.id==='function_invocations') x.attributes.end_at='2026-06-01T00:00:00Z';},
    x => {if (x.id==='function_invocations') x.id='other';},
    x => {if (x.id==='realtime_peak_connections') x.attributes.aggregation='sum';},
    x => {if (x.id==='egress') x.attributes.summary.variants=[];},
  ]) {
    const {calls,request} = fixture({uncached:5e9},change);
    await assert.rejects(report({env, now, request, args:['--apply']}));
    assert.ok(calls.every(c=>c.method!=='POST'));
  }
});

test('invalid target, token or arguments cause no traffic', async () => {
  const {calls,request} = fixture();
  for (const patch of [
    {SUPABASE_ORG_SLUG:'../x'}, {SUPABASE_ACCESS_TOKEN:env.SUPABASE_SECRET_KEY},
    {SUPABASE_PROJECT_REF:'host.invalid/'}, {SUPABASE_PROJECT_REF:'x@example.com'},
    {SUPABASE_SECRET_KEY:'sb_publishable_for_test'}, {SUPABASE_SECRET_KEY:env.SUPABASE_ACCESS_TOKEN},
    {SUPABASE_SECRET_KEY:undefined},
  ]) await assert.rejects(report({env:{...env,...patch},now,request,args:['--apply']}));
  await assert.rejects(report({env,now,request,args:['--key','private']}),e=>!e.message.includes('private'));
  assert.equal(calls.length,0);
});

test('redirects, HTTP errors, timeout and provider content do not leak keys or trigger a reset', async () => {
  const secret = env.SUPABASE_SECRET_KEY + env.SUPABASE_ACCESS_TOKEN;
  for (const failure of [
    async()=>({ok:false,status:403,statusText:secret}), async()=>({ok:true,redirected:true}),
    async()=>{throw Error(secret);}, async()=>({ok:true,json(){throw Error(secret);}}),
  ]) {
    await assert.rejects(report({env,now,request:failure,args:['--apply']}),
      e=>e.message==='Supabase isteği başarısız. /billing/subscription');
  }
  const api = fixture({cached:5e9});
  const request = async (url,opts) => {
    if(opts.method==='POST') throw Error(secret);
    return api.request(url,opts);
  };
  await assert.rejects(report({env,now,request,args:['--apply']}),
    e=>e.message==='Supabase isteği başarısız. gk_report_usage');
});

test('legacy project key must have service role and match the project', async () => {
  const {request,calls} = fixture({realtime_messages:2_200_000});
  const settings = {...env, SUPABASE_SECRET_KEY:undefined};
  const jwt = claims => 'eyJ0.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.test';
  for (const claims of [{ref:env.SUPABASE_PROJECT_REF,role:'anon'}, {ref:'other',role:'service_role'}]) {
    settings.SUPABASE_SERVICE_ROLE_KEY = jwt(claims);
    await assert.rejects(report({env:settings,now,request,args:['--apply']}));
  }
  assert.equal(calls.length,0);
  settings.SUPABASE_SERVICE_ROLE_KEY = jwt({ref:env.SUPABASE_PROJECT_REF,role:'service_role'});
  const result = await report({env:settings,now,request,args:['--apply']});
  assert.equal(result.highestPercent,110);
  assert.equal(calls.at(-1).headers.Authorization,'Bearer ' + settings.SUPABASE_SERVICE_ROLE_KEY);
});
