begin;
drop function if exists api.supabase_availability_probe();
revoke usage on schema api from anon;
commit;
