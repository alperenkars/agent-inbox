'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Keep the install atomic, including the Auth guard. Each input is a complete
// migration enclosed by one transaction. Fail the build if that ever changes.
function sourceSQL() {
  const folder = path.resolve(__dirname, '../backend');
  const files = fs.readdirSync(folder).filter(x => /^\d{3}_[a-z0-9_]+\.sql$/.test(x)).sort();
  if (!files.length) throw Error('Missing migrations');
  const migrations = files.map((name, index) => {
    const source = fs.readFileSync(path.join(folder, name), 'utf8');
    if (Number(name.slice(0, 3)) !== index + 1 ||
        (source.match(/^begin;\s*$/gim) || []).length !== 1 ||
        (source.match(/^commit;\s*$/gim) || []).length !== 1) throw Error('Unexpected migration: ' + name);
    return '-- ' + name + '\n' + source.replace(/^begin;\s*$/im, 'set local search_path to default;')
      .replace(/^commit;\s*$/im, '').trim();
  });
  return [
    '-- Agent Inbox. Run once in a new, empty Supabase project only.',
    'begin;',
    "do $$ begin if exists (select 1 from auth.users) or exists (select 1 from pg_tables where schemaname = 'public') then",
    "  raise exception 'Please use a new, empty Supabase project.';",
    'end if; end $$;',
    ...migrations,
    // This marker exposes no profile, usage or session information.
    "create function public.gk_network_version() returns integer language sql stable security invoker set search_path='' as $$ select 1 $$;",
    'revoke all on function public.gk_network_version() from public;',
    'grant execute on function public.gk_network_version() to anon, authenticated;',
    "notify pgrst, 'reload schema';",
    'commit;'
  ].join('\n\n');
}

module.exports = sourceSQL;
