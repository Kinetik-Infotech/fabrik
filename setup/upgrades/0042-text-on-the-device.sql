-- 0042-text-on-the-device
-- base: 122c5bd
-- redeploy: none
-- fabrik_claim_text claims waiting files for the person's computer to read, in the scopes where they may open files and
-- add or change them, as fabrik_claim_embedding claims parts, and fabrik_record_text keeps what it read, checking that
-- right again. They need file search's upgrade 0018-text-on-the-device, and refuse without it. The same text is in
-- setup.sql. Safe to run twice. Run as the postgres login.

-- A person's computer reads a waiting file's text first, as it makes vectors, in the scopes where they may open files
-- and add or change them. The hosted worker reads only what no computer read after worker_wait(). It needs file
-- search's upgrade 0018-text-on-the-device.
-- Claims up to p_limit waiting files, at most 20, for 10 minutes, and says how many wait in the person's scopes, as
-- waiting, stopping at 10,000. With p_limit 0 it claims nothing. With p_file it claims that file alone. A file over
-- 50 MB is left to the hosted worker.
create or replace function fabrik.fabrik_claim_text(p_limit integer default 5, p_file uuid default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text[]; claimed jsonb;
begin
 a:=fabrik_private.current_actor();
 if p_limit is null or p_limit not between 0 and 20 then raise exception 'p_limit is 0 through 20' using errcode='22023'; end if;
 if to_regprocedure('file_search.claim_text_for_device(uuid,text[],integer,uuid)') is null then
  raise exception 'This project''s file search reads files in a hosted function alone: ask the administrator to apply file search''s upgrade 0018-text-on-the-device' using errcode='55000';
 end if;
 b:=fabrik_private.embedding_buckets();
 select coalesce(jsonb_agg(jsonb_build_object('version_id',c.version_id,'file',c.object_id,'bucket',c.bucket_id,'name',c.name,
  'size',c.size,'mimetype',c.mimetype)),'[]'::jsonb) into claimed
 from file_search.claim_text_for_device(a.actor_id,b,p_limit,p_file) c;
 return jsonb_build_object('claimed',claimed,'claim_minutes',10,'waiting',file_search.waiting_text_for_device(b));
end $$;

-- Keeps the text the person's computer read of a file it claimed: p_outcome is extracted, no_text, unsupported or
-- failed, and p_chunks, p_sections and p_chunker are as file-search-worker gives them. Refused for a file not claimed by
-- the person, a claim over 10 minutes old, or a file in a scope where they may no longer add or change files.
create or replace function fabrik.fabrik_record_text(p_version_id uuid, p_outcome text, p_chunks jsonb default null, p_error text default null,
 p_sections jsonb default null, p_chunker smallint default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; n integer;
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.record_text_for_device(uuid,text[],uuid,text,jsonb,text,jsonb,smallint)') is null then
  raise exception 'This project''s file search reads files in a hosted function alone: ask the administrator to apply file search''s upgrade 0018-text-on-the-device' using errcode='55000';
 end if;
 n:=file_search.record_text_for_device(a.actor_id, fabrik_private.embedding_buckets(), p_version_id, p_outcome, p_chunks, p_error, p_sections, p_chunker);
 return jsonb_build_object('version_id',p_version_id,'chunks',n,
  'state',(select v.state from file_search.file_version v where v.version_id=p_version_id));
end $$;
revoke all on function fabrik.fabrik_claim_text(integer,uuid), fabrik.fabrik_record_text(uuid,text,jsonb,text,jsonb,smallint) from public, anon;
grant execute on function fabrik.fabrik_claim_text(integer,uuid), fabrik.fabrik_record_text(uuid,text,jsonb,text,jsonb,smallint) to authenticated;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0042-text-on-the-device') on conflict (id) do nothing;
