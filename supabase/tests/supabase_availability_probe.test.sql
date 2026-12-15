begin;

select plan(13);

select has_function(
  'api',
  'supabase_availability_probe',
  array[]::text[],
  'availability probe exists without arguments'
);
select function_lang_is(
  'api',
  'supabase_availability_probe',
  array[]::text[],
  'sql',
  'availability probe is a SQL function'
);
select function_returns(
  'api',
  'supabase_availability_probe',
  array[]::text[],
  'jsonb',
  'availability probe returns jsonb'
);
select volatility_is(
  'api',
  'supabase_availability_probe',
  array[]::text[],
  'stable',
  'availability probe is read-only stable'
);
select isnt_definer(
  'api',
  'supabase_availability_probe',
  array[]::text[],
  'availability probe uses caller privileges'
);
select ok(
  has_schema_privilege('anon', 'api', 'USAGE'),
  'anon can resolve the exposed api schema'
);
select ok(
  has_function_privilege('anon', 'api.supabase_availability_probe()', 'EXECUTE'),
  'anon can execute only the dedicated probe'
);
select ok(
  not has_function_privilege('authenticated', 'api.supabase_availability_probe()', 'EXECUTE'),
  'authenticated has no explicit probe access'
);
select ok(
  not has_function_privilege('service_role', 'api.supabase_availability_probe()', 'EXECUTE'),
  'service role is unnecessary for the probe'
);
select is(
  (
    select count(*)::integer
    from pg_catalog.pg_proc procedure_row
    join pg_catalog.pg_namespace namespace_row on namespace_row.oid = procedure_row.pronamespace
    where namespace_row.nspname = 'api'
      and procedure_row.proname <> 'supabase_availability_probe'
      and has_function_privilege('anon', procedure_row.oid, 'EXECUTE')
  ),
  0::integer,
  'schema usage does not expose another api function to anon'
);

set local role anon;
select is(
  api.supabase_availability_probe() ->> 'ok',
  'true',
  'anon receives a successful minimal probe'
);
select ok(
  (api.supabase_availability_probe() ->> 'databaseTime')::timestamptz is not null,
  'probe proves execution in PostgreSQL with a database timestamp'
);
select is(
  (select count(*)::integer from pg_catalog.jsonb_object_keys(api.supabase_availability_probe())),
  2::integer,
  'probe returns no business data'
);
reset role;

select * from finish();
rollback;
