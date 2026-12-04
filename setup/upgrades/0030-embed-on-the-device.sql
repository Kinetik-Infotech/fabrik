-- 0030-embed-on-the-device
-- base: 1ee7fe9
-- redeploy: fabrik-apps
-- The fabrik command makes file search's vectors on the computer of the person signed in. fabrik_claim_embedding
-- claims files' parts waiting for their vector in the scopes where the person may open files and add or change them, for 10
-- minutes; fabrik_record_embedding keeps one part's vector only from the person who claimed it, while the claim holds;
-- and fabrik_waiting_embedding counts what still waits. They call what file search's upgrade 0011-embed-on-the-device
-- adds, and say to apply it until it is there. run_function runs all three. The same text is in setup.sql. Safe to run
-- twice. Run as the postgres login.

-- The scopes where the signed-in person may open files and add or change them, as fabrik's storage rules decide it: a
-- grant on the whole scope with read, and with create or edit; or every scope that is not private, for an
-- administrator. A vector changes what everyone's search finds, so reading a scope alone is not enough.
create or replace function fabrik_private.embedding_buckets() returns text[]
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(array_agg(distinct b order by b), '{}'::text[]) from fabrik_storage.usable_buckets('read') b
 where b in (select fabrik_storage.usable_buckets('create') union select fabrik_storage.usable_buckets('edit'))
$$;
revoke all on function fabrik_private.embedding_buckets() from public, anon, authenticated;

-- How many parts wait for their vector that the person's computer may make, claimed or not, as waiting, and how many
-- more wait in the scopes they only read, for someone who may add or change files there, as waiting_for_others.
create or replace function fabrik_private.embedding_waiting(p_buckets text[]) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare w jsonb:=file_search.waiting_for_device(p_buckets);
 r jsonb:=file_search.waiting_for_device(array(select fabrik_storage.usable_buckets('read')));
begin
 return jsonb_build_object('waiting', w, 'waiting_for_others', jsonb_build_object(
   'chunks', greatest(0, (r->>'chunks')::bigint-(w->>'chunks')::bigint),
   'sentences', greatest(0, (r->>'sentences')::bigint-(w->>'sentences')::bigint)));
end $$;
revoke all on function fabrik_private.embedding_waiting(text[]) from public, anon, authenticated;

-- Claims up to p_limit parts waiting for their vector, 0 through 50, as {kind, id, body}, chunks before sentences, and
-- says how many still wait. p_file, a stored file's id, as upload_file gives it, claims only that file's parts, and
-- file then gives the state of its current content, such as waiting while the worker has not yet taken its text, or
-- null for a file the person may not open and change, or that file search does not index.
create or replace function fabrik.fabrik_claim_embedding(p_limit integer default 50, p_file uuid default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text[]; claimed jsonb;
begin
 a:=fabrik_private.current_actor();
 if p_limit is null or p_limit not between 0 and 50 then raise exception 'p_limit is 0 through 50' using errcode='22023'; end if;
 if to_regprocedure('file_search.claim_for_device(uuid,text[],integer,uuid)') is null then
  raise exception 'This project''s file search makes its vectors in a hosted function alone: ask the administrator to apply file search''s upgrade 0011-embed-on-the-device' using errcode='55000';
 end if;
 b:=fabrik_private.embedding_buckets();
 select coalesce(jsonb_agg(jsonb_build_object('kind',c.kind,'id',c.id,'body',c.body)),'[]'::jsonb) into claimed
 from file_search.claim_for_device(a.actor_id,b,p_limit,p_file) c;
 return jsonb_build_object('claimed',claimed,'claim_minutes',10)||fabrik_private.embedding_waiting(b)
  ||case when p_file is null then '{}'::jsonb else jsonb_build_object('file',(select jsonb_build_object('state',v.state,'error',v.error)
   from file_search.file_version v where v.object_id=p_file and v.bucket_id=any(b) order by v.queued_at desc limit 1)) end;
end $$;

-- Keeps one claimed part's vector, 384 numbers as '[n,n,...]', or the reason it was not made, as p_error. p_kind is
-- chunk or sentence, as the claim gave it. Refused, and logged, for a part another person claimed, one whose claim is
-- over 10 minutes old, or one in a scope where the person may no longer open and change files. recorded is false for a
-- part that no longer waits, such as one whose file was replaced.
create or replace function fabrik.fabrik_record_embedding(p_kind text, p_id uuid, p_embedding text, p_error text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; m text; c text;
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.record_for_device(uuid,text[],text,uuid,text,text)') is null then
  raise exception 'This project''s file search makes its vectors in a hosted function alone: ask the administrator to apply file search''s upgrade 0011-embed-on-the-device' using errcode='55000';
 end if;
 return jsonb_build_object('kind',p_kind,'id',p_id,
  'recorded',file_search.record_for_device(a.actor_id,fabrik_private.embedding_buckets(),p_kind,p_id,p_embedding,p_error));
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if c not like '%file_search.record_for_device%' then raise; end if;
 return fabrik_private.log_refusal('fabrik_record_embedding',m,
  (select v.bucket_id from file_search.file_version v where v.version_id=coalesce(
    (select k.version_id from file_search.chunk k where p_kind='chunk' and k.chunk_id=p_id),
    (select k.version_id from file_search.chunk_sentence s join file_search.chunk k on k.chunk_id=s.chunk_id where p_kind='sentence' and s.sentence_id=p_id))),
  null,null);
end $$;

-- How many parts wait for their vector, for fabrik embed and a search's answer to report.
create or replace function fabrik.fabrik_waiting_embedding() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 perform fabrik_private.read_actor();
 if to_regprocedure('file_search.waiting_for_device(text[])') is null then
  raise exception 'This project''s file search makes its vectors in a hosted function alone: ask the administrator to apply file search''s upgrade 0011-embed-on-the-device' using errcode='55000';
 end if;
 return fabrik_private.embedding_waiting(fabrik_private.embedding_buckets());
end $$;
revoke all on function fabrik.fabrik_claim_embedding(integer,uuid), fabrik.fabrik_record_embedding(text,uuid,text,text),
 fabrik.fabrik_waiting_embedding() from public, anon;
grant execute on function fabrik.fabrik_claim_embedding(integer,uuid), fabrik.fabrik_record_embedding(text,uuid,text,text),
 fabrik.fabrik_waiting_embedding() to authenticated;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0030-embed-on-the-device') on conflict (id) do nothing;
