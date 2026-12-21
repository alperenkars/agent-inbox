// Optional operator job. Never bundle with the clients or run on install.
'use strict';

// Free plan, organization-wide. Quantities are in the usage meter's base
// unit, including decimal bytes (not displayed GB). Egress has two budgets.
const meters = [
  ['egress', 'uncached', 'sum', 5_000_000_000],
  ['egress', 'cached', 'sum', 5_000_000_000],
  ['realtime_messages', null, 'sum', 2_000_000],
  ['realtime_peak_connections', null, 'max', 200],
  ['monthly_active_users', 'platform', 'last', 50_000],
  ['function_invocations', null, 'sum', 500_000],
];

function writeTarget(env) {
  const ref = env.SUPABASE_PROJECT_REF;
  const key = env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
  if (!/^[a-z0-9]{20}$/.test(ref || '')) throw Error('Geçersiz SUPABASE_PROJECT_REF.');
  const headers = {apikey:key, 'Content-Type':'application/json'};
  if (!/^sb_secret_[a-zA-Z0-9_-]+$/.test(key || '')) {
    // Sanity check only. The project gateway authenticates legacy JWTs.
    let claims;
    try {
      if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(key))
        claims = JSON.parse(Buffer.from(key.split('.')[1], 'base64url'));
    } catch {}
    if (claims?.ref !== ref || claims?.role !== 'service_role')
      throw Error('Projenin sunucu anahtarını kontrol et.');
    headers.Authorization = 'Bearer ' + key;
  }
  return {url:'https://' + ref + '.supabase.co/rest/v1/rpc/gk_report_usage', headers};
}

// Neither response bodies, request headers nor fetch exceptions reach logs.
async function call(request, url, options, label) {
  try {
    const response = await request(url, {...options, redirect:'error', signal:AbortSignal.timeout(10_000)});
    if (response.ok && !response.redirected)
      return options.method === 'POST' ? undefined : (await response.json()).data;
  } catch {}
  throw Error('Supabase isteği başarısız. ' + label);
}

async function report({env=process.env, args=[], request=fetch, now=Date.now()}={}) {
  const apply = args.length === 1 && args[0] === '--apply';
  if (args.length && !apply) throw Error('Kullanım: node scripts/report-usage.cjs [--apply]');
  const slug = env.SUPABASE_ORG_SLUG;
  const token = env.SUPABASE_ACCESS_TOKEN;
  if (!/^[\w-]{1,100}$/.test(slug || '') || !/^[\w.-]+$/.test(token || '') ||
      /^(sb_secret_|sb_publishable_|eyJ)/.test(token))
    throw Error('SUPABASE_ORG_SLUG ve SUPABASE_ACCESS_TOKEN gerekli.');
  const target = apply && writeTarget(env);
  const base = 'https://api.supabase.com/v2/organizations/' + slug;
  const get = path => call(request, base + path, {headers:{Authorization:'Bearer ' + token}}, path.split('?')[0]);
  const billing = await get('/billing/subscription');
  const {billing_cycle:cycle, plan} = billing?.attributes || {};
  const start = Date.parse(cycle?.start);
  if (billing?.type !== 'billing_subscription' || billing.id !== slug || plan?.id !== 'free' ||
      !(start < now && now < Date.parse(cycle?.end)) || now - start > 60 * 86400_000)
    throw Error('Free plan veya geçerli fatura dönemi doğrulanamadı.');

  const usage = {};
  const hour = 3_600_000;
  for (const [meter, variant, aggregation, quota] of meters) {
    const params = new URLSearchParams({start_at:new Date(start).toISOString(), end_at:new Date(now).toISOString()});
    if (variant) params.set('variants',variant);
    const result = await get('/usage/meters/' + meter + '?' + params);
    const attr = result?.attributes;
    const quantity = attr?.summary?.quantity;
    const variants = attr?.summary?.variants;
    if (result?.type !== 'organization_usage_meter' || result.id !== meter ||
        attr?.aggregation !== aggregation || !Number.isSafeInteger(quantity) || quantity < 0 ||
        Date.parse(attr.start_at) !== Math.floor(start / hour) * hour ||
        Date.parse(attr.end_at) !== Math.ceil(now / hour) * hour ||
        (variant && !(Array.isArray(variants) && ((quantity === 0 && !variants.length) ||
          (variants.length === 1 && variants[0]?.variant === variant && variants[0].quantity === quantity)))))
      throw Error('Kullanım verisi doğrulanamadı. ' + meter);
    usage[variant ? meter + '.' + variant : meter] = Math.floor(quantity / (quota / 100));
  }

  // A late or partial report must never reopen registration. Only write a
  // pause after all reads succeed. An operator resets it after reviewing usage.
  const percent = Math.max(...Object.values(usage));
  const write = apply && percent >= 80;
  if (write) await call(request, target.url, {
    method:'POST', headers:target.headers, body:JSON.stringify({p_percent:percent}),
  },'gk_report_usage');
  return {mode:apply ? 'apply' : 'dry-run', usagePercent:usage, highestPercent:percent, pauseWritten:write};
}

if (require.main === module) {
  report({args:process.argv.slice(2)}).then(value => console.log(JSON.stringify(value))).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = {report};
