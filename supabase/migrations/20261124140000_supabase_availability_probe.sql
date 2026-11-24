begin;

do $preflight$
begin
  if to_regprocedure('api.supabase_availability_probe()') is not null then
    raise exception 'Supabase availability probe already exists';
  end if;
end
$preflight$;

create function api.supabase_availability_probe()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $function$
  select pg_catalog.jsonb_build_object(
    'ok', true,
    'databaseTime', pg_catalog.statement_timestamp()
  );
$function$;

comment on function api.supabase_availability_probe() is
  'Probe operacional minimo e somente leitura; nao acessa tabelas nem dados de negocio.';

revoke all on function api.supabase_availability_probe() from public, anon, authenticated, service_role;
grant usage on schema api to anon;
grant execute on function api.supabase_availability_probe() to anon;

commit;
