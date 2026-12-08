-- Checks a save's grant check reads the person's grants in one query, however many they hold. A restricted person holds
-- 1,000 grants in one scope, and a grant in a second scope with a grant limited to their own records beside it. Their
-- preview in the second scope is given the grant not limited to their own records, and never pages through their
-- grants with fabrik_get_authorisations. A preview in a scope they may only read is refused as before. The counts
-- are the functions' calls in this transaction, from pg_stat_xact_user_functions. Run.sh grants postgres
-- track_functions. Upgrade 0050-grant-lookup. Ends in an error, so nothing is kept.
begin;
set local track_functions = 'all';
-- The calls of a fabrik function so far in this transaction.
create function pg_temp.calls(p_name text) returns bigint language sql as $calls$
 select coalesce(sum(calls),0) from pg_stat_xact_user_functions where schemaname='fabrik' and funcname=p_name
$calls$;
do $t$
declare h uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); admin_id uuid; person_id uuid; bulk uuid; s uuid; none uuid; g uuid;
 n bigint; r jsonb; problem text; started timestamptz; took numeric;
begin
 insert into auth.users(id) values(h),(p);
 admin_id:=fabrik_private.provision_first_administrator(h,'Checks administrator');
 person_id:=fabrik_private.provision_actor(admin_id,p,'Checks person','human',null,'restricted',false);
 insert into fabrik.scope(code,display_name,description,created_by) values('checks_bulk','Checks bulk','Rolled back',admin_id) returning scope_id into bulk;
 insert into fabrik.scope(code,display_name,description,created_by) values('checks_save','Checks save','Rolled back',admin_id) returning scope_id into s;
 insert into fabrik.scope(code,display_name,description,created_by) values('checks_none','Checks none','Rolled back',admin_id) returning scope_id into none;
 perform fabrik_private.provision_grant(admin_id,gen_random_uuid(),person_id,none,array['evidence'],null::uuid,array['read'],null::timestamptz,'Checks read grant',false);
 perform fabrik_private.provision_grant(admin_id,gen_random_uuid(),person_id,bulk,array['evidence'],null::uuid,array['read'],null::timestamptz,'Checks bulk grant',false)
 from generate_series(1,1000);
 perform fabrik_private.provision_grant(admin_id,gen_random_uuid(),person_id,s,array['evidence'],null::uuid,
  array['read','create','edit'],null::timestamptz,'Checks own grant',true);
 g:=(fabrik_private.provision_grant(admin_id,gen_random_uuid(),person_id,s,array['evidence'],null::uuid,
  array['read','create','edit'],null::timestamptz,'Checks grant',false)->>'authorisation_id')::uuid;

 perform set_config('request.jwt.claims',jsonb_build_object('sub',p,'role','authenticated')::text,true);
 execute 'set local role authenticated';
 n:=pg_temp.calls('fabrik_get_authorisations');
 started:=clock_timestamp();
 r:=fabrik.fabrik_add_record('checks_save','evidence','Checks evidence','Checks','{"summary":"Seen","standing":"stated"}',null,true);
 took:=round(extract(epoch from clock_timestamp()-started)*1000,1);
 if (r->>'authorisation_id')::uuid is distinct from g then
  raise exception 'FAIL grant lookup: the preview took grant %, not %, %',r->>'authorisation_id',g,r;
 end if;
 if pg_temp.calls('fabrik_get_authorisations')<>n then
  raise exception 'FAIL grant lookup: the grant check paged through the grants with fabrik_get_authorisations % times, in % ms',
   pg_temp.calls('fabrik_get_authorisations')-n,took;
 end if;
 -- fabrik answers a refusal as {"refused": true, "problem": ...}, or raises it.
 begin
  r:=fabrik.fabrik_add_record('checks_none','evidence','Checks refused','Checks','{"summary":"Seen","standing":"stated"}',null,true);
  problem:=case when r->'refused'='true'::jsonb then r->>'problem' end;
 exception when insufficient_privilege then problem:=sqlerrm;
 end;
 if problem is null then raise exception 'FAIL grant lookup: a preview in a scope they may only read was not refused, %',r; end if;
 if problem<>'No grant of yours covers create on evidence records in Checks none. An administrator can grant it, or approve this exact change' then
  raise exception 'FAIL grant lookup: the refusal reads "%"',problem;
 end if;
 execute 'reset role';
 raise exception 'PASS: grant lookup (one query, % ms for a preview by a person with 1,003 grants)',took;
end $t$;
