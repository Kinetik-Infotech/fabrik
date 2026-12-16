-- File search for a Supabase project: the text of files in chosen Storage buckets, found by
-- lexical keyword search and by semantic similarity, merged by reciprocal rank fusion.
-- Run once, as postgres, in the SQL Editor or through apply_migration.
--
-- Access follows the project's own Storage rules: a search runs as the signed-in user, and finds
-- chunks only of files that user could open. It names no project and holds no data.
-- Choose the buckets to index by adding them to file_search.indexed_bucket.

create extension if not exists vector with schema extensions;

create schema file_search;
revoke all on schema file_search from public;
grant usage on schema file_search to authenticated;

-- The upgrades this build already contains, and each upgrade applied later. See the skill's
-- Upgrades section.
create table file_search.schema_upgrade (
 id text primary key check (id ~ '^[0-9]{4}-[a-z0-9-]+$'),
 applied_at timestamptz not null default clock_timestamp(),
 applied_by_login name not null default session_user
);
revoke all on file_search.schema_upgrade from public, anon, authenticated;

-- The buckets whose files are indexed. A search across every bucket ranks each bucket marked
-- ranked_apart on its own, and returns its hits as a list of their own, and leaves out each
-- bucket not searched_by_default. A search that names a bucket searches it.
create table file_search.indexed_bucket (
 bucket_id text primary key,
 added_at timestamptz not null default clock_timestamp(),
 ranked_apart boolean not null default false,
 searched_by_default boolean not null default true
);

-- One row per content of a stored file, or per version of a record. The rows are the queue: each
-- carries its state, attempts and last error, and where the file was last seen. Once a newer version of the same
-- file or record is read, drop_replaced deletes the older versions' text and embeddings and retires them. A deleted
-- file's versions are retired, never removed; its text and embeddings stay until purged on request.
-- A record's version names the record, the version and its number, and holds the text to index,
-- its title then each payload value on its own line, until the worker has read it. Its bucket is
-- the record's scope, and its name the version's title. A newer version of the record retires it.
create table file_search.file_version (
 version_id uuid primary key default gen_random_uuid(),
 object_id uuid,
 content_tag text not null,
 bucket_id text not null,
 name text not null,
 record_id uuid,
 record_version_id uuid unique,
 version_number integer check (version_number>0),
 body text,
 queued_at timestamptz not null default clock_timestamp(),
 state text not null default 'waiting'
  check (state in ('waiting','extracted','no_text','unsupported','failed','retired','purged')),
 attempts integer not null default 0 check (attempts>=0),
 last_attempt_at timestamptz,
 error text,
 finished_at timestamptz,
 chunker smallint not null default 4,
 unique (object_id, content_tag),
 constraint file_version_source check ((object_id is not null and record_id is null and record_version_id is null and version_number is null and body is null)
  or (object_id is null and record_id is not null and record_version_id is not null and version_number is not null))
);
create index file_version_latest on file_search.file_version(object_id, queued_at desc);
create index file_version_record on file_search.file_version(record_id, queued_at desc) where record_id is not null;
create index file_version_place on file_search.file_version(bucket_id, name);
create index file_version_waiting on file_search.file_version(last_attempt_at) where state='waiting';

create table file_search.chunk (
 chunk_id uuid primary key default gen_random_uuid(),
 version_id uuid not null references file_search.file_version(version_id),
 object_id uuid,
 record_id uuid,
 ordinal integer not null check (ordinal>=0),
 place text,
 body text not null check (length(body) between 1 and 4000),
 words tsvector generated always as (to_tsvector('english'::regconfig, body)) stored,
 embedding extensions.vector(384),
 state text not null default 'waiting' check (state in ('waiting','embedded','failed','retired')),
 attempts integer not null default 0 check (attempts>=0),
 last_attempt_at timestamptz,
 error text,
 embedded_at timestamptz,
 section_ordinal integer,
 unique (version_id, ordinal),
 constraint chunk_source check ((object_id is null)<>(record_id is null))
);
create index chunk_record on file_search.chunk(record_id) where record_id is not null;
create index chunk_words on file_search.chunk using gin(words);
create index chunk_waiting on file_search.chunk(last_attempt_at) where state='waiting';

-- Whether a waiting row may be tried now: fewer than five tries, and none in the last five minutes.
-- Every claim and every claimable view tests a row with it, on the row's own columns.
create or replace function file_search.may_try(p_attempts integer, p_last_attempt_at timestamptz) returns boolean
language sql volatile set search_path=pg_catalog as $$
 select p_attempts<5 and (p_last_attempt_at is null or p_last_attempt_at<clock_timestamp()-interval '5 minutes')
$$;
revoke all on function file_search.may_try(integer,timestamptz) from public, anon, authenticated;

-- Each section of a file's text, whole: a Markdown heading's part, a PDF page, a sheet, or the
-- whole of any other file. A search returns the section around each of its hits.
create table if not exists file_search.section (
 version_id uuid not null references file_search.file_version(version_id),
 object_id uuid,
 record_id uuid,
 ordinal integer not null check (ordinal>=0),
 place text,
 body text not null,
 primary key (version_id, ordinal),
 constraint section_source check ((object_id is null)<>(record_id is null))
);
create index if not exists section_object on file_search.section(object_id);

-- Each sentence of a chunk, up to 40, with its own vector, made after the chunks' vectors. An
-- explained search compares each hit's sentences with the question, to show which sentence is
-- nearest. A sentence ends at a line break, or at a full stop, question mark or exclamation mark
-- before a capital, a digit, a quote or a bracket.
create table if not exists file_search.chunk_sentence (
 sentence_id uuid primary key default gen_random_uuid(),
 chunk_id uuid not null references file_search.chunk(chunk_id) on delete cascade,
 object_id uuid not null,
 ordinal integer not null check (ordinal>=0),
 body text not null check (length(body) between 1 and 2000),
 embedding extensions.vector(384),
 state text not null default 'waiting' check (state in ('waiting','embedded','failed','retired')),
 attempts integer not null default 0 check (attempts>=0),
 last_attempt_at timestamptz,
 error text,
 embedded_at timestamptz,
 unique (chunk_id, ordinal)
);
create index if not exists chunk_sentence_claim on file_search.chunk_sentence(last_attempt_at nulls first, chunk_id, ordinal) where state='waiting';
alter table file_search.chunk_sentence enable row level security;
drop policy if exists "File search: files the user can open" on file_search.chunk_sentence;
create policy "File search: files the user can open" on file_search.chunk_sentence for select to authenticated
 using (exists (select 1 from storage.objects o where o.id = object_id));
revoke all on file_search.chunk_sentence from public, anon, authenticated;
grant select on file_search.chunk_sentence to authenticated;

-- Each call to file-search-worker, until its answer is in. pg_net keeps answers for hours only,
-- so an answer that is not a success is kept here, with its status and reason, for a month.
create table file_search.worker_call (
 call_id bigint generated always as identity primary key,
 request_id bigint,
 job text not null check (job in ('extract','embed','graph')),
 called_at timestamptz not null default clock_timestamp(),
 answered_at timestamptz,
 status integer,
 problem text
);
create index worker_call_unanswered on file_search.worker_call(request_id) where answered_at is null;
create index worker_call_problems on file_search.worker_call(answered_at) where problem is not null;
alter table file_search.worker_call enable row level security;

-- When the last call of each job that answered with success was made. worker_call forgets a
-- success, so a failure that claimed nothing is set aside once a later call of its job succeeds.
create table file_search.worker_success (
 job text primary key check (job in ('extract','embed','graph')),
 called_at timestamptz not null
);
alter table file_search.worker_success enable row level security;

-- Each file or chunk a call to file-search-worker claimed, and when its outcome was recorded. A
-- claim with no outcome, on a call that went wrong, is the row the run was at when it stopped.
-- A call that succeeds is forgotten, and its claims with it.
create table file_search.worker_claim (
 claim_id bigint generated always as identity primary key,
 call_id bigint not null references file_search.worker_call(call_id) on delete cascade,
 version_id uuid not null references file_search.file_version(version_id),
 chunk_id uuid references file_search.chunk(chunk_id) on delete cascade,
 object_id uuid,
 record_id uuid,
 claimed_at timestamptz not null default clock_timestamp(),
 recorded_at timestamptz,
 constraint worker_claim_source check ((object_id is null)<>(record_id is null))
);
create index worker_claim_call on file_search.worker_claim(call_id);
create index worker_claim_version on file_search.worker_claim(version_id);
create index worker_claim_chunk on file_search.worker_claim(chunk_id);
create index worker_claim_object on file_search.worker_claim(object_id);
-- No approximate vector index: pgvector's HNSW applies a filter only after choosing its nearest
-- candidates, so a small bucket among large ones could lose every semantic match. The exact scan
-- compares the question with every chunk the user can see, which is right at this size.

-- The records the signed-in user may read and that are not deleted. This build reads none; the
-- project that indexes records replaces it with its own check, run once per statement.
create or replace function file_search.readable_records() returns setof uuid
language sql stable security definer set search_path=pg_catalog as $$
 select null::uuid where false
$$;
revoke all on function file_search.readable_records() from public, anon;
grant execute on function file_search.readable_records() to authenticated;

-- A signed-in user sees versions and chunks only of files they can open under Storage's rules,
-- and of records readable_records gives.
alter table file_search.file_version enable row level security;
alter table file_search.chunk enable row level security;
create policy "File search: files the user can open" on file_search.file_version for select to authenticated
 using (exists (select 1 from storage.objects o where o.id = object_id));
create policy "File search: records the user can read" on file_search.file_version for select to authenticated
 using (record_id in (select file_search.readable_records()));
create policy "File search: files the user can open" on file_search.chunk for select to authenticated
 using (exists (select 1 from storage.objects o where o.id = object_id));
create policy "File search: records the user can read" on file_search.chunk for select to authenticated
 using (record_id in (select file_search.readable_records()));
grant select on file_search.file_version, file_search.chunk to authenticated;
-- A signed-in user sees how each bucket is searched only for a bucket holding a file they can open,
-- or a record they can read.
alter table file_search.indexed_bucket enable row level security;
create policy "File search: buckets the user can open a file in" on file_search.indexed_bucket for select to authenticated
 using (exists (select 1 from storage.objects o where o.bucket_id = indexed_bucket.bucket_id));
create policy "File search: buckets the user can read a record in" on file_search.indexed_bucket for select to authenticated
 using (exists (select 1 from file_search.file_version f where f.bucket_id = indexed_bucket.bucket_id and f.record_id is not null
  and f.state not in ('retired','purged')));
grant select on file_search.indexed_bucket to authenticated;
alter table file_search.section enable row level security;
create policy "File search: files the user can open" on file_search.section for select to authenticated
 using (exists (select 1 from storage.objects o where o.id = object_id));
create policy "File search: records the user can read" on file_search.section for select to authenticated
 using (record_id in (select file_search.readable_records()));
grant select on file_search.section to authenticated;
alter table file_search.worker_claim enable row level security;
create policy "File search: files the user can open" on file_search.worker_claim for select to authenticated
 using (exists (select 1 from storage.objects o where o.id = object_id));
create policy "File search: records the user can read" on file_search.worker_claim for select to authenticated
 using (record_id in (select file_search.readable_records()));
grant select on file_search.worker_claim to authenticated;

-- The graph: the things the files name, such as people, products, suppliers and places, and how
-- they relate. Each chunk is read once, by an agent or by the graph reader below, and what was found
-- is saved with save_extraction; the database itself calls no language model. An entity merges
-- with one of the same normalised name and type, and a relation with one between the same two
-- entities, in either direction. Each source keeps its
-- own description, so nothing needs to be summarised. A user sees an entity or a relation only
-- through a chunk of a file they can open.
create table if not exists file_search.entity (
 entity_id uuid primary key default gen_random_uuid(),
 name text not null check (length(name) between 1 and 200),
 name_key text not null,
 entity_type text not null check (length(entity_type) between 1 and 100),
 type_key text not null,
 embedding extensions.vector(384),
 state text not null default 'waiting' check (state in ('waiting','embedded','failed')),
 attempts integer not null default 0 check (attempts>=0),
 last_attempt_at timestamptz,
 error text,
 embedded_at timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 unique (name_key, type_key)
);
create index if not exists entity_waiting on file_search.entity(last_attempt_at) where state='waiting';

create table if not exists file_search.relation (
 relation_id uuid primary key default gen_random_uuid(),
 source_id uuid not null references file_search.entity(entity_id) on delete cascade,
 target_id uuid not null references file_search.entity(entity_id) on delete cascade,
 created_at timestamptz not null default clock_timestamp(),
 check (source_id<>target_id)
);
create unique index if not exists relation_pair on file_search.relation(least(source_id, target_id), greatest(source_id, target_id));
create index if not exists relation_source_entity on file_search.relation(source_id);
create index if not exists relation_target_entity on file_search.relation(target_id);

-- Each chunk an entity or a relation came from, with what that chunk says of it, and who saved it:
-- the id the project gives the saver, and their name. Each source keeps the entity's name and type as
-- its own chunk spells them, and a reader sees only these: the shared entity keeps the first save's
-- spelling, which may come from a file the reader cannot open. A relation's keywords are kept only here, with
-- the chunk that gave them: a relation is shared by every file that names it.
create table if not exists file_search.entity_source (
 entity_id uuid not null references file_search.entity(entity_id) on delete cascade,
 chunk_id uuid not null references file_search.chunk(chunk_id) on delete cascade,
 object_id uuid not null,
 name text not null check (length(name) between 1 and 200),
 entity_type text not null check (length(entity_type) between 1 and 100),
 description text not null check (length(description) between 1 and 2000),
 saved_by uuid not null,
 saved_by_name text,
 saved_at timestamptz not null default clock_timestamp(),
 primary key (entity_id, chunk_id)
);
create index if not exists entity_source_chunk on file_search.entity_source(chunk_id);

create table if not exists file_search.relation_source (
 relation_id uuid not null references file_search.relation(relation_id) on delete cascade,
 chunk_id uuid not null references file_search.chunk(chunk_id) on delete cascade,
 object_id uuid not null,
 keywords text[] not null default '{}',
 description text not null check (length(description) between 1 and 2000),
 saved_by uuid not null,
 saved_by_name text,
 saved_at timestamptz not null default clock_timestamp(),
 primary key (relation_id, chunk_id)
);
create index if not exists relation_source_chunk on file_search.relation_source(chunk_id);

-- One row for each chunk whose entities and relations were saved. A chunk is extracted once.
create table if not exists file_search.chunk_extraction (
 chunk_id uuid primary key references file_search.chunk(chunk_id) on delete cascade,
 object_id uuid not null,
 entities integer not null check (entities>=0),
 relations integer not null check (relations>=0),
 saved_by uuid not null,
 saved_by_name text,
 saved_at timestamptz not null default clock_timestamp()
);
create index if not exists chunk_extraction_object on file_search.chunk_extraction(object_id);

alter table file_search.entity enable row level security;
alter table file_search.relation enable row level security;
alter table file_search.entity_source enable row level security;
alter table file_search.relation_source enable row level security;
alter table file_search.chunk_extraction enable row level security;
-- An entity or a relation is seen through a file the user can open, checked for each one by its own sources: offset 0
-- keeps the planner from checking them all at once, which reads the sources of every file the user can open each time
-- a search takes a few entities from entity_meaning.
drop policy if exists "File search: through files the user can open" on file_search.entity;
create policy "File search: through files the user can open" on file_search.entity for select to authenticated
 using (exists (select 1 from file_search.entity_source s join storage.objects o on o.id=s.object_id where s.entity_id=entity.entity_id offset 0));
drop policy if exists "File search: through files the user can open" on file_search.relation;
create policy "File search: through files the user can open" on file_search.relation for select to authenticated
 using (exists (select 1 from file_search.relation_source s join storage.objects o on o.id=s.object_id where s.relation_id=relation.relation_id offset 0));
drop policy if exists "File search: files the user can open" on file_search.entity_source;
create policy "File search: files the user can open" on file_search.entity_source for select to authenticated
 using (exists (select 1 from storage.objects o where o.id = object_id));
drop policy if exists "File search: files the user can open" on file_search.relation_source;
create policy "File search: files the user can open" on file_search.relation_source for select to authenticated
 using (exists (select 1 from storage.objects o where o.id = object_id));
drop policy if exists "File search: files the user can open" on file_search.chunk_extraction;
create policy "File search: files the user can open" on file_search.chunk_extraction for select to authenticated
 using (exists (select 1 from storage.objects o where o.id = object_id));
revoke all on file_search.entity, file_search.relation, file_search.entity_source, file_search.relation_source,
 file_search.chunk_extraction from public, anon, authenticated;
grant select on file_search.entity_source, file_search.relation_source, file_search.chunk_extraction to authenticated;
-- Of the shared entity and relation, only what joins them and finds them: their spelling and times may
-- come from another bucket's file.
grant select (entity_id, name_key, type_key, embedding, state) on file_search.entity to authenticated;
grant select (relation_id, source_id, target_id) on file_search.relation to authenticated;

-- A name or a type as entities merge on it: lower case, with its spaces run together, and without
-- quotes or punctuation at either end.
create or replace function file_search.graph_key(p text) returns text
language sql immutable set search_path=pg_catalog as $$
 select lower(btrim(regexp_replace(coalesce(p, ''), '\s+', ' ', 'g'), ' "''`.,;:!?()[]{}<>'))
$$;

-- The chunks of a bucket whose entities and relations have not been saved, of each file's latest
-- extracted content, with their text, file and place, in file and chunk order; and how many wait in
-- all, and how many of the bucket's files still wait for their text. A chunk an open batch of the
-- graph reader holds is counted apart, as in_batch, and a chunk whose read failed 3 times is listed
-- apart, with its reason. Only the project's own functions call it, after checking the caller may
-- read the bucket.
create or replace function file_search.unextracted(p_bucket text, p_limit integer) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare result jsonb;
begin
 if p_limit is null or p_limit not between 1 and 50 then raise exception 'Limit must be 1 through 50' using errcode='22023'; end if;
 with latest as (
  select distinct on (f.object_id) f.version_id, f.object_id, f.state
  from file_search.file_version f where f.state not in ('retired','purged')
  order by f.object_id, f.queued_at desc),
 files as (
  select l.version_id, l.state, o.name from latest l join storage.objects o on o.id=l.object_id where o.bucket_id=p_bucket),
 unread as (
  select c.chunk_id, c.ordinal, c.place, c.body, f.name, t.state as attempt_state, t.error,
   c.chunk_id in (select file_search.graph_held_chunks()) as held
  from file_search.chunk c join files f on f.version_id=c.version_id and f.state='extracted'
  left join file_search.chunk_extraction_attempt t on t.chunk_id=c.chunk_id
  where not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)),
 waiting as (select * from unread where not held and attempt_state is distinct from 'failed'),
 page as (select * from waiting order by name, ordinal limit p_limit),
 failed as (select * from unread where attempt_state='failed' order by name, ordinal limit p_limit)
 select jsonb_build_object(
  'chunks', coalesce((select jsonb_agg(jsonb_build_object('chunk_id', p.chunk_id, 'file', p.name, 'place', p.place, 'text', p.body)
    order by p.name, p.ordinal) from page p), '[]'::jsonb),
  'waiting', (select count(*) from waiting),
  'in_batch', (select count(*) from unread where held),
  'failed', (select count(*) from unread where attempt_state='failed'),
  'failed_chunks', coalesce((select jsonb_agg(jsonb_build_object('chunk_id', x.chunk_id, 'file', x.name, 'place', x.place, 'text', x.body, 'error', x.error)
    order by x.name, x.ordinal) from failed x), '[]'::jsonb),
  'awaiting_text', (select count(*) from files where state='waiting'))
 into result;
 return result;
end $$;

-- Saves one chunk's entities and relations, once. p_entities is [{name, type, description}] and
-- p_relations [{source, target, keywords, description}], each relation naming two of the chunk's
-- entities by name. Each entity merges by its normalised name and type, and each relation by its two
-- entities; each keeps this chunk as a source, with its description. p_saved_by and p_saved_by_name
-- name who saved it. Only the project's own functions call it, after checking the caller may read
-- the chunk and may add to its bucket. Returns what it saved, or that the chunk was saved before,
-- and never whether an entity or a relation already existed, which another bucket may hold.
-- With p_replace, a chunk saved before has its earlier extraction deleted first, with the entities
-- and relations only it supported; the project's function decides who may replace one.
create or replace function file_search.save_extraction(p_chunk uuid, p_entities jsonb, p_relations jsonb,
 p_saved_by uuid, p_saved_by_name text, p_replace boolean default false) returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare c record; e jsonb; r jsonb; ents jsonb:=coalesce(p_entities, '[]'::jsonb); rels jsonb:=coalesce(p_relations, '[]'::jsonb);
 eid uuid; rid uuid; a uuid; b uuid; kw text[]; n_e integer:=0; n_r integer:=0; k text; keys jsonb:='{}'::jsonb;
begin
 if p_saved_by is null then raise exception 'Name who saved the extraction' using errcode='22023'; end if;
 if jsonb_typeof(ents)<>'array' or jsonb_typeof(rels)<>'array' then raise exception 'Entities and relations are each a list' using errcode='22023'; end if;
 if jsonb_array_length(ents)>100 or jsonb_array_length(rels)>200 then
  raise exception 'A chunk takes at most 100 entities and 200 relations' using errcode='22023'; end if;
 select k.chunk_id, k.object_id, k.withheld, v.state as version_state into c from file_search.chunk k join file_search.file_version v on v.version_id=k.version_id
  where k.chunk_id=p_chunk for update of k;
 if c.chunk_id is null or c.object_id is null or c.version_state in ('retired','purged') then raise exception 'No such chunk' using errcode='22023'; end if;
 -- A chunk withheld since it was claimed, as an attachment of an email triage found suspect, takes no extraction.
 if c.withheld then return jsonb_build_object('chunk_id', p_chunk, 'saved', false, 'reason', 'This chunk is withheld from the graph'); end if;
 if exists (select 1 from file_search.chunk_extraction where chunk_id=p_chunk) then
  if not coalesce(p_replace, false) then
   return jsonb_build_object('chunk_id', p_chunk, 'saved', false, 'reason', 'This chunk''s extraction was saved before');
  end if;
  delete from file_search.entity_source where chunk_id=p_chunk;
  delete from file_search.relation_source where chunk_id=p_chunk;
  delete from file_search.chunk_extraction where chunk_id=p_chunk;
  perform file_search.delete_unsupported();
 end if;
 -- Each entity once, its descriptions in this chunk joined.
 for e in select jsonb_build_object('name', min(x->>'name'), 'type', min(x->>'type'),
   'description', string_agg(btrim(x->>'description'), ' ' order by o))
  from jsonb_array_elements(ents) with ordinality t(x, o)
  group by file_search.graph_key(x->>'name'), file_search.graph_key(x->>'type') loop
  if length(btrim(coalesce(e->>'name', ''))) not between 1 and 200 or length(btrim(coalesce(e->>'type', ''))) not between 1 and 100
   or file_search.graph_key(e->>'name')='' or file_search.graph_key(e->>'type')='' then
   raise exception 'Each entity has a name of 1 to 200 characters and a type of 1 to 100' using errcode='22023'; end if;
  if length(btrim(coalesce(e->>'description', ''))) not between 1 and 2000 then
   raise exception 'Each entity has a description of 1 to 2,000 characters: %', e->>'name' using errcode='22023'; end if;
  insert into file_search.entity(name, name_key, entity_type, type_key)
  values (btrim(e->>'name'), file_search.graph_key(e->>'name'), btrim(e->>'type'), file_search.graph_key(e->>'type'))
  on conflict (name_key, type_key) do nothing returning entity_id into eid;
  if eid is null then
   select entity_id into eid from file_search.entity where name_key=file_search.graph_key(e->>'name') and type_key=file_search.graph_key(e->>'type');
  end if;
  insert into file_search.entity_source(entity_id, chunk_id, object_id, name, entity_type, description, saved_by, saved_by_name)
  values (eid, p_chunk, c.object_id, btrim(e->>'name'), btrim(e->>'type'), btrim(e->>'description'), p_saved_by, p_saved_by_name);
  k:=file_search.graph_key(e->>'name');
  if keys ? k then raise exception 'Two entities in this chunk share the name "%": give each a different name', e->>'name' using errcode='22023'; end if;
  keys:=keys||jsonb_build_object(k, eid);
  n_e:=n_e+1;
 end loop;
 -- Each relation once, between two entities of this chunk, named by name.
 for r in select x from jsonb_array_elements(rels) x loop
  a:=(keys->>file_search.graph_key(r->>'source'))::uuid;
  b:=(keys->>file_search.graph_key(r->>'target'))::uuid;
  if a is null or b is null then
   raise exception 'A relation names an entity this chunk does not: % to %', r->>'source', r->>'target' using errcode='22023'; end if;
  if a=b then raise exception 'A relation joins two different entities: %', r->>'source' using errcode='22023'; end if;
  if length(btrim(coalesce(r->>'description', ''))) not between 1 and 2000 then
   raise exception 'Each relation has a description of 1 to 2,000 characters: % to %', r->>'source', r->>'target' using errcode='22023'; end if;
  select coalesce(array_agg(distinct lower(btrim(w))) filter (where btrim(w)<>''), '{}') into kw
  from jsonb_array_elements_text(case jsonb_typeof(r->'keywords') when 'array' then r->'keywords'
   when 'string' then to_jsonb(string_to_array(r->>'keywords', ',')) else '[]'::jsonb end) w;
  select relation_id into rid from file_search.relation
  where least(source_id, target_id)=least(a, b) and greatest(source_id, target_id)=greatest(a, b);
  if rid is null then
   insert into file_search.relation(source_id, target_id) values (a, b)
   on conflict (least(source_id, target_id), greatest(source_id, target_id)) do nothing returning relation_id into rid;
   if rid is null then
    select relation_id into rid from file_search.relation
    where least(source_id, target_id)=least(a, b) and greatest(source_id, target_id)=greatest(a, b);
   end if;
  end if;
  insert into file_search.relation_source(relation_id, chunk_id, object_id, keywords, description, saved_by, saved_by_name)
  values (rid, p_chunk, c.object_id, kw, btrim(r->>'description'), p_saved_by, p_saved_by_name)
  on conflict (relation_id, chunk_id) do update set keywords=(select array_agg(distinct w order by w) from unnest(relation_source.keywords||excluded.keywords) w),
   description=left(relation_source.description||' '||excluded.description, 2000);
  n_r:=n_r+1;
 end loop;
 insert into file_search.chunk_extraction(chunk_id, object_id, entities, relations, saved_by, saved_by_name)
 values (p_chunk, c.object_id, n_e, n_r, p_saved_by, p_saved_by_name);
 return jsonb_build_object('chunk_id', p_chunk, 'saved', true, 'entities', n_e, 'relations', n_r,
  'replaced', coalesce(p_replace, false));
end $$;

-- The entities waiting for their vector, for file-search-worker's graph job. An entity's vector is
-- made from its name and type alone: an entity is shared by every file that names it, and its
-- descriptions come from files a searcher may not open.
create or replace view file_search.claimable_entity with (security_invoker=true) as
 select w.* from file_search.entity w
 where w.state='waiting' and file_search.may_try(w.attempts, w.last_attempt_at);
revoke all on file_search.claimable_entity from public, anon, authenticated;

create or replace function file_search.claim_entities(p_limit integer)
returns table(entity_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 with picked as materialized (
  select w.entity_id from file_search.entity w
  where w.state='waiting' and file_search.may_try(w.attempts, w.last_attempt_at)
  order by w.created_at, w.entity_id limit greatest(1, least(p_limit, 50)) for update of w skip locked),
 claimed as (
  update file_search.entity e set attempts=e.attempts+1, last_attempt_at=clock_timestamp()
  from picked p where e.entity_id=p.entity_id
  returning e.entity_id, e.name, e.entity_type)
 select c.entity_id, c.name||' ('||c.entity_type||')' from claimed c
$$;

-- One entity's vector, as '[n,n,...]', recorded as soon as it is made; or its error.
create or replace function file_search.record_entity_vector(p_entity_id uuid, p_embedding text, p_error text)
returns boolean language plpgsql volatile set search_path=pg_catalog as $$
begin
 if p_embedding is not null then
  update file_search.entity set embedding=p_embedding::extensions.vector, state='embedded', embedded_at=clock_timestamp(), error=null
  where entity_id=p_entity_id and state='waiting';
 else
  update file_search.entity set error=left(p_error, 2000), state=case when attempts>=5 then 'failed' else 'waiting' end
  where entity_id=p_entity_id and state='waiting';
 end if;
 return found;
end $$;

-- The entities and relations no chunk supports any more, deleted. purge calls it once a file's
-- chunks are gone.
create or replace function file_search.delete_unsupported() returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer; m integer;
begin
 delete from file_search.relation r where not exists (select 1 from file_search.relation_source s where s.relation_id=r.relation_id);
 get diagnostics n=row_count;
 delete from file_search.entity e where not exists (select 1 from file_search.entity_source s where s.entity_id=e.entity_id);
 get diagnostics m=row_count;
 return n+m;
end $$;

revoke all on function file_search.graph_key(text), file_search.unextracted(text,integer),
 file_search.save_extraction(uuid,jsonb,jsonb,uuid,text,boolean), file_search.claim_entities(integer),
 file_search.record_entity_vector(uuid,text,text), file_search.delete_unsupported()
 from public, anon, authenticated;
grant execute on function file_search.graph_key(text) to authenticated;

-- A file in an indexed bucket is queued once its content has landed, once per content.
-- A move keeps the file's id and content, so it is not queued again; search reads its name live.
-- A copy of a connected system, a Parquet file under sources/, is not queued: the intake records its rows with take_rows.
-- A deleted file, or one moved out of the indexed buckets, has its versions retired, and so has a copy's content that
-- changed or that the intake never recorded. Deleting a copy brings back the newest earlier copy of each row it held.
-- A content that comes back becomes the file's newest version again, queued now. A retired or failed one is extracted if
-- its chunks remain, else waiting, with its attempts reset. One already extracted, with no text or unsupported goes on
-- replaced_backlog, so the schedule deletes the other versions' text. Only the file's current content's chunks wait for
-- their vectors.
create function file_search.queue_object() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare restored uuid; restored_state text;
begin
 if tg_op='UPDATE' then
  update file_search.file_version set bucket_id=new.bucket_id, name=new.name
  where object_id=new.id and (bucket_id is distinct from new.bucket_id or name is distinct from new.name);
 end if;
 if tg_op='DELETE' then
  update file_search.file_version set state='retired', finished_at=clock_timestamp(), error='The file was deleted'
  where object_id=old.id and state not in ('retired','purged');
  if starts_with(old.name, 'sources/') and lower(old.name) like '%.parquet' then
   perform file_search.settle_rows(old.bucket_id, old.id);
  end if;
  return old;
 end if;
 if not exists(select 1 from file_search.indexed_bucket where bucket_id=new.bucket_id) then
  if tg_op='UPDATE' then
   update file_search.file_version set state='retired', finished_at=clock_timestamp(), error='The file left the indexed buckets'
   where object_id=new.id and state not in ('retired','purged');
  end if;
  return new;
 end if;
 if starts_with(new.name, 'sources/') and lower(new.name) like '%.parquet' then
  if tg_op='UPDATE' then
   update file_search.file_version set state='retired', finished_at=clock_timestamp(), error='A copy of a connected system is read by its rows'
   where object_id=new.id and state not in ('retired','purged')
    and (content_tag<>coalesce(new.metadata->>'eTag', new.updated_at::text)
     or not exists (select 1 from file_search.chunk c where c.version_id=file_version.version_id and c.row_key is not null));
   if found then perform file_search.settle_rows(new.bucket_id, new.id); end if;
  end if;
  return new;
 end if;
 if new.metadata is null then return new; end if;
 insert into file_search.file_version(object_id, content_tag, bucket_id, name)
 values (new.id, coalesce(new.metadata->>'eTag', new.updated_at::text), new.bucket_id, new.name)
 on conflict (object_id, content_tag) do update set
  state=case when file_version.state not in ('retired','failed') then file_version.state
   when exists(select 1 from file_search.chunk c where c.version_id=file_version.version_id) then 'extracted' else 'waiting' end,
  attempts=case when file_version.state in ('retired','failed') then 0 else file_version.attempts end,
  error=case when file_version.state in ('retired','failed') then null else file_version.error end,
  finished_at=case when file_version.state in ('retired','failed') then null else file_version.finished_at end,
  queued_at=clock_timestamp()
 where file_version.state in ('retired','failed') or exists(select 1 from file_search.file_version later
  where later.object_id=file_version.object_id and later.queued_at>file_version.queued_at)
 returning version_id, state into restored, restored_state;
 if restored_state in ('extracted','no_text','unsupported') then
  insert into file_search.replaced_backlog(version_id) values (restored) on conflict (version_id) do nothing;
 end if;
 perform file_search.chunks_follow_content(new.id, coalesce(new.metadata->>'eTag', new.updated_at::text));
 return new;
end $$;
revoke all on function file_search.queue_object() from public, anon, authenticated;
create trigger file_search_queue after insert or update or delete on storage.objects
 for each row execute function file_search.queue_object();

-- The text indexed for a record's version: its title, then each payload value on its own line as
-- "key: value". A value inside an object or a list is keyed by its path, with dots, a list's items
-- numbered from 0. A null, an empty object and an empty list give no line.
create or replace function file_search.record_text(p_title text, p_payload jsonb) returns text
language sql immutable set search_path=pg_catalog as $$
 with recursive walk(path, value, ord) as (
  select e.k, e.v, array[e.n] from jsonb_each(case when jsonb_typeof(p_payload)='object' then p_payload else '{}'::jsonb end) with ordinality e(k, v, n)
  union all
  select w.path||'.'||e.k, e.v, w.ord||e.n from walk w
  cross join lateral jsonb_each(case jsonb_typeof(w.value) when 'object' then w.value
   when 'array' then (select coalesce(jsonb_object_agg((a.n-1)::text, a.x), '{}'::jsonb) from jsonb_array_elements(w.value) with ordinality a(x, n))
   else '{}'::jsonb end) with ordinality e(k, v, n))
 select concat_ws(E'\n', nullif(btrim(p_title), ''),
  string_agg(w.path||': '||case when jsonb_typeof(w.value)='string' then w.value#>>'{}' else w.value::text end, E'\n' order by w.ord))
 from walk w where jsonb_typeof(w.value) not in ('object','array','null')
$$;

-- Queues a record's new version, with its text, in the bucket of the record's scope, and retires
-- the record's earlier versions, so a search finds only the latest. The project that indexes records
-- calls it as each version is saved. Safe to run twice for one version.
create or replace function file_search.queue_record(p_record_id uuid, p_record_version_id uuid, p_version_number integer,
 p_bucket text, p_title text, p_payload jsonb) returns uuid
language plpgsql volatile set search_path=pg_catalog as $$
declare v uuid;
begin
 update file_search.file_version set state='retired', finished_at=clock_timestamp(), error='A newer version of the record replaced it', body=null
 where record_id=p_record_id and record_version_id<>p_record_version_id and state not in ('retired','purged');
 insert into file_search.file_version(record_id, record_version_id, version_number, content_tag, bucket_id, name, body)
 values (p_record_id, p_record_version_id, p_version_number, 'version '||p_version_number, p_bucket, left(btrim(p_title), 500),
  file_search.record_text(p_title, p_payload))
 on conflict (record_version_id) do nothing returning version_id into v;
 return v;
end $$;

-- A record moved to another scope is found in that scope's bucket.
create or replace function file_search.move_record(p_record_id uuid, p_bucket text) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 update file_search.file_version set bucket_id=p_bucket where record_id=p_record_id and bucket_id is distinct from p_bucket;
 get diagnostics n=row_count;
 return n;
end $$;

-- A deleted record's text and embeddings are deleted at once, with the entities and relations only
-- they supported, and its versions are marked purged, each named Deleted, as fabrik's erasure names
-- them, so no copy of its title stays. Returns how many chunks it deleted.
create or replace function file_search.purge_record(p_record_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 delete from file_search.chunk where record_id=p_record_id;
 get diagnostics n=row_count;
 perform file_search.delete_unsupported();
 delete from file_search.section where record_id=p_record_id;
 update file_search.file_version set state='purged', finished_at=clock_timestamp(), body=null, name='Deleted',
  error='The record was deleted, with its text and embeddings'
 where record_id=p_record_id;
 return n;
end $$;
revoke all on function file_search.record_text(text,jsonb), file_search.queue_record(uuid,uuid,integer,text,text,jsonb),
 file_search.move_record(uuid,text), file_search.purge_record(uuid) from public, anon, authenticated;

-- Index a bucket, queueing the files already in it; or stop indexing one, retiring its files'
-- versions. Each returns how many files it queued or retired.
create function file_search.index_bucket(p_bucket text) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 insert into file_search.indexed_bucket(bucket_id) values (p_bucket) on conflict (bucket_id) do nothing;
 with queued as (
  insert into file_search.file_version(object_id, content_tag, bucket_id, name)
  select o.id, coalesce(o.metadata->>'eTag', o.updated_at::text), o.bucket_id, o.name from storage.objects o
  where o.bucket_id=p_bucket and o.metadata is not null
  on conflict (object_id, content_tag) do update set
   state=case when file_version.state not in ('retired','failed') then file_version.state
    when exists(select 1 from file_search.chunk c where c.version_id=file_version.version_id) then 'extracted' else 'waiting' end,
   attempts=case when file_version.state in ('retired','failed') then 0 else file_version.attempts end,
   error=case when file_version.state in ('retired','failed') then null else file_version.error end,
   finished_at=case when file_version.state in ('retired','failed') then null else file_version.finished_at end,
   queued_at=clock_timestamp()
  where file_version.state in ('retired','failed') or exists(select 1 from file_search.file_version later
   where later.object_id=file_version.object_id and later.queued_at>file_version.queued_at)
  returning version_id, state, name),
 listed as (
  insert into file_search.replaced_backlog(version_id)
  select q.version_id from queued q
  where q.state in ('extracted','no_text','unsupported') and not (starts_with(q.name, 'sources/') and lower(q.name) like '%.parquet')
  on conflict (version_id) do nothing)
 select count(*) into n from queued;
 return n;
end $$;

create function file_search.unindex_bucket(p_bucket text) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 delete from file_search.indexed_bucket where bucket_id=p_bucket;
 update file_search.file_version v set state='retired', finished_at=clock_timestamp(), error='The bucket is no longer indexed'
 from storage.objects o where o.id=v.object_id and o.bucket_id=p_bucket and v.state not in ('retired','purged');
 get diagnostics n=row_count;
 return n;
end $$;

-- Delete a deleted file's text and embeddings, on request. The file must already be gone from
-- its bucket; its versions stay, marked purged, as the record that it was indexed. purge takes
-- the stored file's id, as file-search-purge does; purge_file takes the bucket and name the file
-- was last seen under, skipping any file still there under that name. Each returns how many
-- chunks it deleted. The entities and relations only its chunks supported go with them.
create function file_search.purge(p_object_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 if exists(select 1 from storage.objects where id=p_object_id) then
  raise exception 'Delete the file from its bucket first' using errcode='55000';
 end if;
 delete from file_search.chunk where object_id=p_object_id;
 get diagnostics n=row_count;
 perform file_search.delete_unsupported();
 delete from file_search.section where object_id=p_object_id;
 update file_search.file_version set state='purged', finished_at=clock_timestamp(),
  error='Its text and embeddings were deleted on request'
 where object_id=p_object_id and state<>'purged';
 return n;
end $$;

create function file_search.purge_file(p_bucket text, p_name text) returns integer
language sql volatile set search_path=pg_catalog as $$
 select coalesce(sum(file_search.purge(v.object_id)), 0)::integer
 from (select distinct object_id from file_search.file_version f
  where f.bucket_id=p_bucket and f.name=p_name
   and not exists(select 1 from storage.objects o where o.id=f.object_id)) v
$$;

-- A chunk's sentences, up to 40, each holding at least two letters or digits.
create or replace function file_search.sentences_of(p_body text) returns table(ordinal integer, body text)
language sql immutable set search_path=pg_catalog as $$
 select (row_number() over (order by x.n) - 1)::integer, left(btrim(x.s), 2000)
 from regexp_split_to_table(p_body, E'\\n+|(?<=[.!?])[ \\t]+(?=[[:upper:][:digit:]"''(\\[])') with ordinality x(s, n)
 where length(regexp_replace(x.s, '[^[:alnum:]]', '', 'g'))>=2
 order by x.n limit 40
$$;

-- Each sentence of a version's chunks, waiting for its vector, in a bucket searched by default. A
-- bucket searched only by name, such as a person's sessions, keeps its chunks' sentences unsplit.
-- Each sentence is held from the start while its part is superseded, withheld or failed, taken from the part the insert
-- already reads. Upgrade 0025-writes-in-batches. Safe to run twice.
create or replace function file_search.split_sentences(p_version_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 insert into file_search.chunk_sentence(chunk_id, object_id, ordinal, body, held)
 select c.chunk_id, c.object_id, x.ordinal, x.body, (c.superseded or c.withheld or c.state='failed') from file_search.chunk c
 join storage.objects o on o.id=c.object_id left join file_search.indexed_bucket b on b.bucket_id=o.bucket_id
 cross join lateral file_search.sentences_of(c.body) x
 where c.version_id=p_version_id and coalesce(b.searched_by_default, true) on conflict (chunk_id, ordinal) do nothing;
 get diagnostics n=row_count;
 return n;
end $$;

-- The rows a claim may take now: waiting, and may_try; for a chunk, of a version not retired or
-- purged. The dispatcher and the worker read these, and each claim tests the same conditions.
create view file_search.claimable_file with (security_invoker=true) as
 select w.* from file_search.file_version w
 where w.state='waiting' and file_search.may_try(w.attempts, w.last_attempt_at);
create view file_search.claimable_chunk with (security_invoker=true) as
 select w.* from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
 where w.state='waiting' and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at);
revoke all on file_search.claimable_file, file_search.claimable_chunk from public, anon, authenticated;

-- The worker functions. Only the file-search-worker hosted function calls them, connected as
-- postgres. A row is tried five times, at most once every five minutes.
-- p_call is the worker_call the claim is made for; each row claimed is recorded against it. A
-- record's version comes with its text as record_text, which the worker reads in place of a file.
create function file_search.claim_files(p_limit integer, p_call bigint default null)
returns table(version_id uuid, bucket_id text, name text, record_text text)
language plpgsql volatile set search_path=pg_catalog as $$
#variable_conflict use_column
begin
 -- A version whose file is gone, or which a newer content has replaced, is retired unread.
 update file_search.file_version v set state='retired', finished_at=clock_timestamp(), error='The file is no longer in storage'
 where v.state='waiting' and v.object_id is not null and not exists(select 1 from storage.objects o where o.id=v.object_id);
 update file_search.file_version v set state='retired', finished_at=clock_timestamp(), error='A newer content replaced it'
 where v.state='waiting' and exists(select 1 from file_search.file_version n
  where n.object_id=v.object_id and n.queued_at>v.queued_at and n.state not in ('retired','purged'));
 -- The rows are picked once, in a materialized step, then updated: a LIMIT ... SKIP LOCKED subquery inside the
 -- UPDATE can be planned to run again for each row, each run skipping the rows already locked and taking more.
 -- Each claim tests the columns of the rows it locks: once another run commits its claim of a row, the lock's
 -- recheck reads them as that run left them, and passes the row by. A view in a subquery is read as the
 -- statement began, and would let two runs take one row. claim_chunks locks its chunk's version too, so a
 -- version retired during the claim is read as retired.
 return query
 with picked as materialized (
  select w.version_id from file_search.file_version w
  where w.state='waiting' and file_search.may_try(w.attempts, w.last_attempt_at)
  order by w.queued_at limit greatest(1, least(p_limit, 20)) for update skip locked),
 claimed as (
  update file_search.file_version f set attempts=f.attempts+1, last_attempt_at=clock_timestamp()
  from picked p
  where f.version_id=p.version_id and (f.object_id is null or exists(select 1 from storage.objects o where o.id=f.object_id))
  returning f.version_id, f.object_id, f.record_id, f.bucket_id, f.name, f.body),
 noted as (
  insert into file_search.worker_claim(call_id, version_id, object_id, record_id)
  select p_call, c.version_id, c.object_id, c.record_id from claimed c where p_call is not null)
 select c.version_id, coalesce(o.bucket_id, c.bucket_id), coalesce(o.name, c.name), case when c.record_id is not null then coalesce(c.body, '') end
 from claimed c left join storage.objects o on o.id=c.object_id;
end $$;

-- p_state is extracted, no_text, unsupported or failed; p_chunks is [{ordinal, place, body, section}]
-- and p_sections [{ordinal, place, body}]. A failure keeps the row waiting until its fifth attempt.
-- The chunker the deployed file-search-worker must have before it re-reads files an older one chunked. Each upgrade that
-- changes how text is chunked raises it, and the worker's own CHUNKER in text.ts with it.
create or replace function file_search.current_chunker() returns smallint
language sql immutable set search_path=pg_catalog as $$ select 4::smallint $$;
revoke all on function file_search.current_chunker() from public, anon, authenticated;

create index if not exists file_version_chunker on file_search.file_version(chunker) where state='extracted';

-- Called by file-search-worker with its own chunker before it takes files. A worker older than current_chunker() does
-- nothing, so an upgrade applied before the new worker is deployed queues nothing for the old one to read. Each file
-- version read by an older chunker either waits to be read again, when it is a file's current content and a chat its
-- chunker read wrongly (a chunk holding a WhatsApp message id, or a section holding more than one day line), or is
-- marked as read by the current chunker. Returns how many wait again.
create or replace function file_search.requeue_stale(p_chunker smallint) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare cur smallint:=file_search.current_chunker(); v uuid[];
begin
 if p_chunker is null or p_chunker<cur or not pg_try_advisory_xact_lock(hashtext('file_search.requeue_stale')) then return 0; end if;
 select coalesce(array_agg(f.version_id), '{}') into v from file_search.file_version f
 join storage.objects o on o.id=f.object_id and f.content_tag=coalesce(o.metadata->>'eTag', o.updated_at::text)
 where f.state='extracted' and f.chunker<cur
  and (exists(select 1 from file_search.chunk c where c.version_id=f.version_id and c.body like '%<!-- wa:%')
   or exists(select 1 from file_search.section s where s.version_id=f.version_id
    and s.body ~ '(^|\n)## \d{4}-\d{2}-\d{2}[ \t]*\n.*\n## \d{4}-\d{2}-\d{2}[ \t]*(\n|$)'));
 delete from file_search.chunk where version_id=any(v);
 delete from file_search.section where version_id=any(v);
 if cardinality(v)>0 then perform file_search.delete_unsupported(); end if;
 update file_search.file_version set state='waiting', chunker=cur, attempts=0, last_attempt_at=null, error=null, finished_at=null
 where version_id=any(v);
 update file_search.file_version set chunker=cur where state='extracted' and chunker<cur;
 return cardinality(v);
end $$;
revoke all on function file_search.requeue_stale(smallint) from public, anon, authenticated;

create or replace function file_search.record_file_text(p_version_id uuid, p_state text, p_chunks jsonb, p_error text, p_sections jsonb default null,
 p_chunker smallint default null)
returns integer language plpgsql volatile set search_path=pg_catalog as $$
declare f file_search.file_version; n integer:=0;
begin
 if p_state='extracted' and p_sections is null then
  raise exception 'Extracted text needs its sections: redeploy file-search-worker' using errcode='22023';
 end if;
 select * into f from file_search.file_version where version_id=p_version_id for update;
 update file_search.worker_claim set recorded_at=clock_timestamp()
 where claim_id=(select k.claim_id from file_search.worker_claim k
  where k.version_id=p_version_id and k.chunk_id is null and k.recorded_at is null order by k.claimed_at desc limit 1);
 if f.version_id is null or f.state<>'waiting' then return 0; end if;
 if p_state not in ('extracted','no_text','unsupported','failed') then raise exception 'Unknown file state %', p_state using errcode='22023'; end if;
 if p_state='failed' then
  update file_search.file_version set error=left(p_error, 2000),
   state=case when attempts>=5 then 'failed' else 'waiting' end,
   finished_at=case when attempts>=5 then clock_timestamp() end
  where version_id=p_version_id;
  return 0;
 end if;
 if p_state='extracted' then
  insert into file_search.section(version_id, object_id, record_id, ordinal, place, body)
  select p_version_id, f.object_id, f.record_id, (x->>'ordinal')::integer, x->>'place', x->>'body'
  from jsonb_array_elements(coalesce(p_sections, '[]'::jsonb)) x;
  insert into file_search.chunk(version_id, object_id, record_id, ordinal, place, body, section_ordinal)
  select p_version_id, f.object_id, f.record_id, (x->>'ordinal')::integer, x->>'place', x->>'body', (x->>'section')::integer
  from jsonb_array_elements(coalesce(p_chunks, '[]'::jsonb)) x;
  get diagnostics n=row_count;
  perform file_search.split_sentences(p_version_id);
 end if;
 -- A file that is not read says why, in words its owner can act on.
 update file_search.file_version set state=case when p_state='extracted' and n=0 then 'no_text' else p_state end,
  error=case when p_state='unsupported' then 'fabrik reads PDF, .xlsx, .xls, .ods, .docx, Markdown and plain text files. Save this file as one of those.'
   when p_state='no_text' or n=0 then 'This file has no text to read, such as a scanned document.' end,
  finished_at=clock_timestamp(), body=null,
  chunker=case when p_state='extracted' then coalesce(p_chunker, file_search.current_chunker()) else chunker end
 where version_id=p_version_id;
 perform file_search.drop_replaced(p_version_id);
 return n;
end $$;

create function file_search.claim_chunks(p_limit integer, p_call bigint default null)
returns table(chunk_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 with picked as materialized (
  select w.chunk_id from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
  where w.state='waiting' and file_search.may_try(w.attempts, w.last_attempt_at) and v.state not in ('retired','purged')
  order by w.chunk_id limit greatest(1, least(p_limit, 50)) for update of w skip locked for share of v skip locked),
 claimed as (
  update file_search.chunk c set attempts=c.attempts+1, last_attempt_at=clock_timestamp()
  from picked p where c.chunk_id=p.chunk_id
  returning c.chunk_id, c.version_id, c.object_id, c.record_id, c.body),
 noted as (
  insert into file_search.worker_claim(call_id, version_id, chunk_id, object_id, record_id)
  select p_call, c.version_id, c.chunk_id, c.object_id, c.record_id from claimed c where p_call is not null)
 select c.chunk_id, c.body from claimed c
$$;

-- One chunk's vector, as '[n,n,...]', recorded as soon as it is made; or its error.
create function file_search.record_chunk_vector(p_chunk_id uuid, p_embedding text, p_error text)
returns boolean language plpgsql volatile set search_path=pg_catalog as $$
begin
 update file_search.worker_claim set recorded_at=clock_timestamp()
 where claim_id=(select k.claim_id from file_search.worker_claim k
  where k.chunk_id=p_chunk_id and k.recorded_at is null order by k.claimed_at desc limit 1);
 if p_embedding is not null then
  update file_search.chunk set embedding=p_embedding::extensions.vector, state='embedded', embedded_at=clock_timestamp(), error=null
  where chunk_id=p_chunk_id and state='waiting';
 else
  update file_search.chunk set error=left(p_error, 2000), state=case when attempts>=5 then 'failed' else 'waiting' end
  where chunk_id=p_chunk_id and state='waiting';
 end if;
 return found;
end $$;

-- The sentences a claim may take now, as for a chunk, once their chunk has its vector.
create or replace view file_search.claimable_sentence with (security_invoker=true) as
 select w.* from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
 join file_search.file_version v on v.version_id=c.version_id
 where w.state='waiting' and c.state='embedded' and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at);
revoke all on file_search.claimable_sentence from public, anon, authenticated;

-- The embed job takes sentences once no chunk waits, those never tried first, a chunk's together,
-- from the index of waiting sentences. A retired file's sentences are retired, so the claim never
-- walks past them. It takes sentences in that order while their lengths add up to no more than
-- p_chars, and always one. It locks the next sentences no other claim holds before it adds up their lengths.
create or replace function file_search.claim_sentences(p_limit integer, p_chars integer)
returns table(sentence_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 with locked as materialized (
  select w.sentence_id, w.body, w.last_attempt_at, w.chunk_id, w.ordinal
  from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
  where w.state='waiting' and c.state='embedded' and file_search.may_try(w.attempts, w.last_attempt_at)
  order by w.last_attempt_at nulls first, w.chunk_id, w.ordinal limit greatest(1, least(p_limit, 50))
  for update of w skip locked),
 picked as materialized (
  select l.sentence_id from (select l.sentence_id, row_number() over k as n, sum(length(l.body)) over k as total
   from locked l
   window k as (order by l.last_attempt_at nulls first, l.chunk_id, l.ordinal rows between unbounded preceding and current row)) l
  where l.n=1 or l.total<=p_chars)
 update file_search.chunk_sentence s set attempts=s.attempts+1, last_attempt_at=clock_timestamp()
 from picked p where s.sentence_id=p.sentence_id
 returning s.sentence_id, s.body
$$;
-- The claim of a count alone, as a worker deployed before 0005-worker-budget calls it.
create or replace function file_search.claim_sentences(p_limit integer)
returns table(sentence_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 select * from file_search.claim_sentences(p_limit, 2147483647)
$$;

-- A retired version's waiting chunks and sentences are retired, and a version that comes back makes them wait again,
-- so no claim passes over them. A purged version's chunks are deleted with it.
create or replace function file_search.retire_chunks(p_version_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 update file_search.chunk_sentence s set state='retired' from file_search.chunk c
 where c.version_id=p_version_id and s.chunk_id=c.chunk_id and s.state='waiting';
 update file_search.chunk set state='retired' where version_id=p_version_id and state='waiting';
 get diagnostics n=row_count;
 return n;
end $$;
revoke all on function file_search.retire_chunks(uuid) from public, anon, authenticated;
create or replace function file_search.chunks_follow_version() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if new.state='retired' then
  perform file_search.retire_chunks(new.version_id);
 elsif old.state='retired' and new.state<>'purged' then
  update file_search.chunk set state='waiting' where version_id=new.version_id and state='retired';
  update file_search.chunk_sentence s set state='waiting' from file_search.chunk c
  where c.version_id=new.version_id and s.chunk_id=c.chunk_id and s.state='retired';
 end if;
 return null;
end $$;
revoke all on function file_search.chunks_follow_version() from public, anon, authenticated;
create trigger chunks_follow_version after update of state on file_search.file_version
 for each row when (old.state is distinct from new.state) execute function file_search.chunks_follow_version();

-- A file's older content keeps its version and its embedded chunks, and its waiting chunks and sentences are
-- retired. The current content's retired chunks and sentences wait again, unless its version is retired or purged.
-- queue_object calls it each time a file's content lands. Returns how many chunks it retired.
create or replace function file_search.chunks_follow_content(p_object_id uuid, p_content_tag text) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 update file_search.chunk_sentence s set state='retired' from file_search.chunk c, file_search.file_version v
 where v.object_id=p_object_id and v.content_tag<>p_content_tag and c.version_id=v.version_id and s.chunk_id=c.chunk_id
  and s.state='waiting';
 update file_search.chunk c set state='retired' from file_search.file_version v
 where v.object_id=p_object_id and v.content_tag<>p_content_tag and c.version_id=v.version_id and c.state='waiting';
 get diagnostics n=row_count;
 update file_search.chunk c set state='waiting' from file_search.file_version v
 where v.object_id=p_object_id and v.content_tag=p_content_tag and v.state not in ('retired','purged')
  and c.version_id=v.version_id and c.state='retired';
 update file_search.chunk_sentence s set state='waiting' from file_search.chunk c, file_search.file_version v
 where v.object_id=p_object_id and v.content_tag=p_content_tag and v.state not in ('retired','purged')
  and c.version_id=v.version_id and s.chunk_id=c.chunk_id and s.state='retired';
 return n;
end $$;
revoke all on function file_search.chunks_follow_content(uuid,text) from public, anon, authenticated;

-- One sentence's vector, as '[n,n,...]', recorded as soon as it is made; or its error.
create or replace function file_search.record_sentence_vector(p_sentence_id uuid, p_embedding text, p_error text)
returns boolean language plpgsql volatile set search_path=pg_catalog as $$
begin
 if p_embedding is not null then
  update file_search.chunk_sentence set embedding=p_embedding::extensions.vector, state='embedded', embedded_at=clock_timestamp(), error=null
  where sentence_id=p_sentence_id and state='waiting';
 else
  update file_search.chunk_sentence set error=left(p_error, 2000), state=case when attempts>=5 then 'failed' else 'waiting' end
  where sentence_id=p_sentence_id and state='waiting';
 end if;
 return found;
end $$;

-- A row claimed five times without an answer, from a worker that stopped, fails for good.
-- Calls the worker for a job through pg_net, and notes the call so its answer can be checked.
-- The call's id goes with it, and the worker records each row it claims against it.
create function file_search.call_worker(p_job text) returns bigint
language plpgsql volatile set search_path=pg_catalog as $$
declare address text; secret text; request bigint; call bigint;
begin
 select decrypted_secret into address from vault.decrypted_secrets where name='file_search_project_url';
 select decrypted_secret into secret from vault.decrypted_secrets where name='file_search_worker_secret';
 if address is null or secret is null then raise exception 'Run schedule.sql first: the project address or worker secret is missing from Vault' using errcode='55000'; end if;
 insert into file_search.worker_call(job) values (p_job) returning call_id into call;
 request:=net.http_post(url:=address||'/functions/v1/file-search-worker', body:=jsonb_build_object('job', p_job, 'call', call),
  headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||secret), timeout_milliseconds:=150000);
 update file_search.worker_call set request_id=request where call_id=call;
 return request;
end $$;

-- Reads the answers pg_net has to the worker's calls. A success is forgotten, after its job's
-- latest success is recorded in worker_success; anything else is kept with its status and reason,
-- as is a call with no answer after an hour. Returns how many calls went wrong.
create function file_search.record_worker_answers() returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare failed integer; unanswered integer;
begin
 with succeeded as (
  delete from file_search.worker_call w using net._http_response r
  where w.answered_at is null and r.id=w.request_id and r.status_code between 200 and 299 and r.error_msg is null
  returning w.job, w.called_at)
 insert into file_search.worker_success(job, called_at) select job, max(called_at) from succeeded group by job
 on conflict (job) do update set called_at=greatest(file_search.worker_success.called_at, excluded.called_at);
 update file_search.worker_call w set answered_at=clock_timestamp(), status=r.status_code,
  problem=left(coalesce(r.error_msg, nullif(r.content, ''), 'The worker gave no reason'), 2000)
 from net._http_response r where w.answered_at is null and r.id=w.request_id;
 get diagnostics failed=row_count;
 update file_search.worker_call set answered_at=clock_timestamp(), problem='No answer was recorded'
 where answered_at is null and called_at<clock_timestamp()-interval '1 hour';
 get diagnostics unanswered=row_count;
 delete from file_search.worker_call where answered_at<clock_timestamp()-interval '30 days';
 return failed+unanswered;
end $$;

-- The most recent run that claimed a file (p_chunk_id null) or a chunk and went wrong, as a
-- sentence to add to its error; with none, the most recent run of its job that went wrong.
create function file_search.last_problem(p_version_id uuid, p_chunk_id uuid) returns text
language sql stable set search_path=pg_catalog as $$
 select coalesce(
  (select format('. The last run that took it and went wrong, at %s UTC, answered %s: %s',
    to_char(w.answered_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI'), coalesce(w.status::text, 'nothing'), w.problem)
   from file_search.worker_call w join file_search.worker_claim k on k.call_id=w.call_id
   where w.problem is not null
    and (k.chunk_id=p_chunk_id or (p_chunk_id is null and k.chunk_id is null and k.version_id=p_version_id))
   order by w.answered_at desc limit 1),
  (select format('. The last %s run that went wrong, at %s UTC, answered %s: %s', w.job,
    to_char(w.answered_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI'), coalesce(w.status::text, 'nothing'), w.problem)
   from file_search.worker_call w where w.job=case when p_chunk_id is null then 'extract' else 'embed' end
    and w.problem is not null order by w.answered_at desc limit 1), '')
$$;

-- How many of the worker's runs went wrong in the last day and left work unfinished: a row they
-- claimed is still waiting, or they claimed none and no later run of their job has succeeded.
-- Every search reports it.
create function file_search.failed_worker_runs() returns integer
language sql stable security definer set search_path=pg_catalog as $$
 select count(*)::integer from file_search.worker_call w
 where w.problem is not null and w.answered_at>clock_timestamp()-interval '1 day'
  and ((not exists (select 1 from file_search.worker_claim k where k.call_id=w.call_id)
    and not exists (select 1 from file_search.worker_success s where s.job=w.job and s.called_at>w.called_at))
   or exists (select 1 from file_search.worker_claim k
    left join file_search.file_version v on k.chunk_id is null and v.version_id=k.version_id
    left join file_search.chunk c on c.chunk_id=k.chunk_id
    where k.call_id=w.call_id and coalesce(c.state, v.state)='waiting'))
$$;

-- The worker's runs that went wrong in the last day and left work unfinished, newest first: a row
-- they claimed is still waiting, or they claimed none and no later run of their job has succeeded.
-- Every search lists the newest 5, each with the files it claimed that the signed-in user can open.
create function file_search.worker_problems()
returns table(call_id bigint, job text, called_at timestamptz, answered_at timestamptz, status integer, problem text)
language sql stable security definer set search_path=pg_catalog as $$
 select w.call_id, w.job, w.called_at, w.answered_at, w.status, w.problem from file_search.worker_call w
 where w.problem is not null and w.answered_at>clock_timestamp()-interval '1 day'
  and ((not exists (select 1 from file_search.worker_claim k where k.call_id=w.call_id)
    and not exists (select 1 from file_search.worker_success s where s.job=w.job and s.called_at>w.called_at))
   or exists (select 1 from file_search.worker_claim k
    left join file_search.file_version v on k.chunk_id is null and v.version_id=k.version_id
    left join file_search.chunk c on c.chunk_id=k.chunk_id
    where k.call_id=w.call_id and coalesce(c.state, v.state)='waiting'))
 order by w.answered_at desc, w.call_id desc
$$;

create or replace function file_search.expire_exhausted() returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare files integer; chunks integer; entities integer; sentences integer;
begin
 update file_search.file_version set state='failed', finished_at=clock_timestamp(),
  error=coalesce(error, 'No answer after five attempts'||file_search.last_problem(version_id, null))
 where state='waiting' and attempts>=5 and last_attempt_at<clock_timestamp()-interval '5 minutes';
 get diagnostics files=row_count;
 update file_search.chunk set state='failed', error=coalesce(error, 'No answer after five attempts'||file_search.last_problem(version_id, chunk_id))
 where state='waiting' and attempts>=5 and last_attempt_at<clock_timestamp()-interval '5 minutes';
 get diagnostics chunks=row_count;
 update file_search.entity set state='failed', error=coalesce(error, 'No answer after five attempts')
 where state='waiting' and attempts>=5 and last_attempt_at<clock_timestamp()-interval '5 minutes';
 get diagnostics entities=row_count;
 update file_search.chunk_sentence set state='failed', error=coalesce(error, 'No answer after five attempts')
 where state='waiting' and attempts>=5 and last_attempt_at<clock_timestamp()-interval '5 minutes';
 get diagnostics sentences=row_count;
 return files+chunks+entities+sentences;
end $$;

-- Whether a job has a row a claim would take now.
create or replace function file_search.has_work(p_job text) returns boolean
language sql stable set search_path=pg_catalog as $$
 select case p_job
  when 'extract' then exists(select 1 from file_search.claimable_file)
   or exists(select 1 from file_search.file_version where state='extracted' and chunker<file_search.current_chunker())
  when 'embed' then exists(select 1 from file_search.claimable_chunk) or exists(select 1 from file_search.claimable_sentence)
  when 'graph' then exists(select 1 from file_search.claimable_entity)
  else false end
$$;

-- Whether a call for a job went out in the last three minutes and has no answer yet: a run, or
-- a chain of runs each queuing the next, is still at work on it.
create function file_search.job_running(p_job text) returns boolean
language sql stable set search_path=pg_catalog as $$
 select exists(select 1 from file_search.worker_call where job=p_job and answered_at is null
  and called_at>clock_timestamp()-interval '3 minutes')
$$;

-- Called every minute by the schedule schedule.sql sets up. Records the worker's answers, fails
-- exhausted rows, deletes the text of 50 versions from replaced_backlog, then asks the worker to take text, and separately to make chunks' vectors and
-- entities' vectors, while each kind of work waits and no run of that kind is already at work.
-- net and vault are Supabase's own, so this runs only once schedule.sql has run.
create function file_search.dispatch() returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare address text; secret text; calls integer:=0;
begin
 perform file_search.record_worker_answers();
 perform file_search.expire_exhausted();
 perform file_search.drop_replaced_backlog(50);
 select decrypted_secret into address from vault.decrypted_secrets where name='file_search_project_url';
 select decrypted_secret into secret from vault.decrypted_secrets where name='file_search_worker_secret';
 if address is null or secret is null then raise exception 'Run schedule.sql first: the project address or worker secret is missing from Vault' using errcode='55000'; end if;
 if file_search.has_work('extract') and not file_search.job_running('extract') then
  perform file_search.call_worker('extract');
  calls:=calls+1;
 end if;
 if file_search.has_work('embed') and not file_search.job_running('embed') then
  perform file_search.call_worker('embed');
  calls:=calls+1;
 end if;
 if file_search.has_work('graph') and not file_search.job_running('graph') then
  perform file_search.call_worker('graph');
  calls:=calls+1;
 end if;
 return calls;
end $$;
revoke all on function file_search.index_bucket(text), file_search.unindex_bucket(text),
 file_search.purge(uuid), file_search.purge_file(text,text),
 file_search.claim_files(integer,bigint), file_search.record_file_text(uuid,text,jsonb,text,jsonb,smallint),
 file_search.claim_chunks(integer,bigint), file_search.record_chunk_vector(uuid,text,text),
 file_search.expire_exhausted(), file_search.dispatch(),
 file_search.call_worker(text), file_search.record_worker_answers(), file_search.last_problem(uuid,uuid),
 file_search.has_work(text), file_search.job_running(text),
 file_search.failed_worker_runs(), file_search.worker_problems(),
 file_search.split_sentences(uuid), file_search.claim_sentences(integer), file_search.claim_sentences(integer,integer), file_search.record_sentence_vector(uuid,text,text)
 from public, anon, authenticated;
grant execute on function file_search.failed_worker_runs(), file_search.worker_problems() to authenticated;

-- The part of a section a search returns. A section of at most p_cap characters comes back whole.
-- A longer one comes back as the p_cap characters around its hits, p_hits being the text of each
-- hit's chunk, best first. The worker cut those chunks from the section with its spaces and tabs
-- run together, so the part is taken from the section written the same way. A sheet's part starts
-- with the sheet's first row, its column names, and holds whole rows. Any other section's part holds
-- whole paragraphs where it can, else whole lines. A sheet whose first row alone takes more than half
-- of p_cap comes back without it. start and end place the part in the section, so before and after
-- are how many characters were left out on each side.
create or replace function file_search.section_part(p_body text, p_place text, p_hits text[], p_cap integer)
returns jsonb language plpgsql immutable set search_path=pg_catalog as $$
declare n text; len integer; head text:=''; first integer:=1; budget integer; h text; p integer;
 lo integer; hi integer; a integer; b integer; seps text[]; sep text; k integer; done boolean;
begin
 if length(p_body)<=p_cap then return jsonb_build_object('text', p_body, 'truncated', false); end if;
 n:=btrim(regexp_replace(regexp_replace(p_body, E'\r\n?', E'\n', 'g'), E'[ \t]+', ' ', 'g'), E' \n');
 len:=length(n);
 if p_place like 'sheet %' and strpos(n, E'\n')>0 then
  head:=left(n, strpos(n, E'\n')-1);
  first:=strpos(n, E'\n')+1;
  seps:=array[E'\n'];
  if length(head)+1>p_cap/2 then head:=''; first:=1; end if;
 else
  seps:=array[E'\n\n', E'\n'];
 end if;
 budget:=p_cap-length(head)-case when head='' then 0 else 1 end;
 -- The best hit first, then each further hit while the span holding them fits.
 foreach h in array coalesce(p_hits, '{}'::text[]) loop
  p:=strpos(n, h);
  if p=0 then p:=strpos(n, left(h, 100)); h:=left(h, 100); end if;
  if p=0 then continue; end if;
  if lo is null then lo:=greatest(p, first); hi:=greatest(p+length(h), lo);
  elsif greatest(hi, p+length(h))-least(lo, greatest(p, first))<=budget then
   lo:=least(lo, greatest(p, first)); hi:=greatest(hi, p+length(h));
  end if;
 end loop;
 if lo is null then lo:=first; hi:=first; end if;
 if hi-lo>budget then hi:=lo+budget; end if;
 a:=lo-(budget-(hi-lo))/2;
 if a<first then a:=first; end if;
 b:=a+budget;
 if b>len+1 then b:=len+1; a:=greatest(first, b-budget); end if;
 -- Whole rows or paragraphs: the start moves forward to the next break before the hits, and the end
 -- back to the last break after them.
 if a>first then
  done:=false;
  foreach sep in array seps loop
   exit when done;
   if substr(n, a-length(sep), length(sep))=sep then done:=true; continue; end if;
   k:=strpos(substr(n, a, lo-a+length(sep)), sep);
   if k>0 then a:=a+k-1+length(sep); done:=true; end if;
  end loop;
 end if;
 if b<=len then
  done:=false;
  foreach sep in array seps loop
   exit when done;
   if substr(n, b, length(sep))=sep then done:=true; continue; end if;
   k:=strpos(reverse(substr(n, hi, b-hi)), reverse(sep));
   if k>0 then b:=b-k-length(sep)+1; done:=true; end if;
  end loop;
 end if;
 return jsonb_build_object(
  'text', case when head='' then '' else head||E'\n' end||substr(n, a, b-a),
  'truncated', true, 'start', a-1, 'end', b-1, 'length', len,
  'before', a-first, 'after', len+1-b);
end $$;
revoke all on function file_search.section_part(text,text,text[],integer) from public, anon;
grant execute on function file_search.section_part(text,text,text[],integer) to authenticated;

-- Search, run as the signed-in user, so Storage's rules decide which files it covers. The
-- lexical half is PostgreSQL full-text search; the semantic half compares the question's
-- vector, made by the file-search hosted function, with each chunk's by cosine similarity. The
-- graph half finds the entities closest to the question's vector, walks their relations two steps
-- either way, and ranks the chunks behind the entities and relations it reached, each weighed by
-- its seed's similarity over one more than its steps. It sees an entity or a relation only through
-- a chunk the user can open, of the files searched. Reciprocal rank fusion merges the three. The
-- floor for weak semantic matches is off until it is measured on the project's own files.
-- A search across every bucket leaves out the buckets not searched by default, and runs the three
-- rankings and their fusion twice: once over the buckets ranked apart, returned as reference_hits,
-- and once over the rest, returned as hits. Each run keeps its own pool and its own limit.
-- Each hit gives its rank in each way that found it, its similarity where the meaning search found
-- it, and its graph weight where the graph found it. stages gives the graph walk as edges, each from
-- the entity it was walked from. An explained search also gives where each hit's chunk falls in its
-- section's text, and each hit's sentences placed there, with their similarity to the question from
-- the vectors the embed job stored. Its sections give their text again as marked, each of the
-- question's words between U+E000 and U+E001.
-- A record's latest version is searched beside the files, in its scope's bucket, when readable_records
-- gives the record. Its hit names the version's title as its file, with its record_id and version_number.
-- A row of a connected system's copy is searched in its newest copy alone, and its hit names the row as row: its
-- source, object and key.
drop function if exists file_search.search(text,real[],text,integer);
create or replace function file_search.search(p_query text, p_embedding real[] default null,
 p_bucket text default null, p_limit integer default 10, p_explain boolean default false) returns jsonb
language plpgsql stable security invoker set search_path=pg_catalog
 set hnsw.ef_search=100 set hnsw.iterative_scan=relaxed_order as $$
declare q tsquery; word text; wq tsquery; v extensions.vector; vh extensions.halfvec; result jsonb; e_started timestamptz; e_list text; e_at integer; e_hit jsonb; e_text text;
 e_pos integer; e_upto integer; e_a integer; e_b integer; e_sentences jsonb; e_row record; e_found jsonb; e_waiting bigint; waiting_e jsonb;
 fusion_k constant integer:=60; pool constant integer:=50; meaning_floor constant double precision:=0;
 section_cap constant integer:=8000; seeds constant integer:=10; steps constant integer:=2;
 -- Where each count of what waits stops, given then in at_least.
 count_cap constant integer:=100;
begin
 if auth.uid() is null then raise exception 'Sign in to search files' using errcode='42501'; end if;
 if p_query is null or length(btrim(p_query)) not between 1 and 1000 then raise exception 'The question must be 1 through 1000 characters' using errcode='22023'; end if;
 if p_limit is null or p_limit not between 1 and 50 then raise exception 'Limit must be 1 through 50' using errcode='22023'; end if;
 if p_embedding is not null and cardinality(p_embedding)<>384 then raise exception 'A question vector has 384 numbers' using errcode='22023'; end if;
 -- The word half finds a part that holds any of the question's words. A word joined by a hyphen,
 -- such as e-mail, is one word, so its parts are found only together. A question with a quoted
 -- phrase, or a word marked with a leading - before a letter, is read as a web search. The phrase
 -- and the exclusion then hold, and a negative number such as -10 stays a word.
 if p_query ~ '"' or p_query ~ '(^|[[:space:]])-[[:alpha:]]' then q:=websearch_to_tsquery('english'::regconfig, p_query);
 else
  for word in select t from regexp_split_to_table(btrim(p_query), '[[:space:]]+') t loop
   -- A stop word such as "the" holds no lexeme, and is passed over without a notice.
   continue when length(to_tsvector('english'::regconfig, word))=0;
   wq:=plainto_tsquery('english'::regconfig, word);
   q:=case when q is null then wq else q || wq end;
  end loop;
  if q is null then q:=plainto_tsquery('english'::regconfig, p_query); end if;
 end if;
 if p_embedding is not null then v:=p_embedding::extensions.vector; vh:=v::extensions.halfvec(384); end if;
 -- Every part is reached through an index: its words through chunk_words, its vector through chunk_meaning, the graph's
 -- entities through entity_meaning and their relations and sources by their keys. A part is searched when its file's
 -- or record's version is in ready, which is read once and held in a hash, so no step reads every part the user can
 -- open. The words, the nearest parts and entities, and the entities waiting are read as file search's owner, each
 -- keeping only the versions readable_versions gives. Upgrades 0022-search-by-index and 0023-search-as-owner.
 with recursive visible as materialized (
  -- Each file the user can open in the buckets searched, at its latest version not retired, and each record's latest
  -- version. apart marks a file or a record in a bucket ranked apart, in a search across every bucket. A file's bucket
  -- and name are read live from Storage; a record's are its scope's and its version's title.
  select l.version_id, l.state, o.bucket_id, o.name, null::uuid as record_id, null::integer as version_number,
   coalesce(b.ranked_apart, false) as apart
  from storage.objects o left join file_search.indexed_bucket b on b.bucket_id=o.bucket_id
  cross join lateral (select f.version_id, f.state from file_search.file_version f
   where f.object_id=o.id and f.state not in ('retired','purged') order by f.queued_at desc limit 1) l
  where p_bucket is null and coalesce(b.searched_by_default, true)
  union all
  select l.version_id, l.state, o.bucket_id, o.name, null::uuid, null::integer, false
  from storage.objects o
  cross join lateral (select f.version_id, f.state from file_search.file_version f
   where f.object_id=o.id and f.state not in ('retired','purged') order by f.queued_at desc limit 1) l
  where o.bucket_id=p_bucket
  union all
  select r.version_id, r.state, r.bucket_id, r.name, r.record_id, r.version_number, p_bucket is null and coalesce(b.ranked_apart, false)
  from (select distinct on (f.record_id) f.version_id, f.state, f.bucket_id, f.name, f.record_id, f.version_number
   from file_search.file_version f where f.record_id is not null and f.state not in ('retired','purged')
   order by f.record_id, f.queued_at desc) r
  left join file_search.indexed_bucket b on b.bucket_id=r.bucket_id
  where case when p_bucket is null then coalesce(b.searched_by_default, true) else r.bucket_id=p_bucket end),
 -- The versions whose parts each run searches, and the files' among them, whose parts are read for the graph.
 ready as materialized (select version_id, apart, record_id is null as is_file from visible where state='extracted'),
 ready_main as materialized (select version_id from ready where not apart),
 ready_apart as materialized (select version_id from ready where apart),
 -- The parts whose words match, from chunk_words through word_matches, every one of them ranked, as a newer file
 -- ranks as an older one does: no part beyond those is read.
 by_words as (
  select w.chunk_id, w.apart, w.rank from (
   select m.chunk_id, m.apart, row_number() over (partition by m.apart order by m.score desc, m.chunk_id) as rank
   from (select x.chunk_id, x.score, (x.version_id in (select version_id from ready_apart)) is true as apart
    from file_search.word_matches(q, array(select version_id from ready)) x) m) w
  where w.rank<=pool),
 -- The nearest parts of the files searched, from chunk_meaning through nearest_parts, each part's similarity from its
 -- own vector.
 near as (
  select x.chunk_id, false as apart, 1-x.distance as similarity from file_search.nearest_parts(v, array(select version_id from ready_main), pool) x
  union all
  select x.chunk_id, true, 1-x.distance from file_search.nearest_parts(v, array(select version_id from ready_apart), pool) x),
 by_meaning as (
  select n.chunk_id, n.apart, n.similarity, row_number() over (partition by n.apart order by n.similarity desc, n.chunk_id) as rank
  from near n where n.similarity>=meaning_floor),
 -- The graph, as far as it rests on the chunks searched, walked once for each run. Its seeds are the entities nearest
 -- the question that a part searched in the run names, from entity_meaning through nearest_entities.
 seed as (
  select x.entity_id, false as apart, 1-x.distance as similarity from file_search.nearest_entities(v, array(select version_id from ready_main), seeds) x
  union all
  select x.entity_id, true, 1-x.distance from file_search.nearest_entities(v, array(select version_id from ready_apart), seeds) x),
 -- Each step follows the relations of the entities reached so far, either way, through their
 -- indexes, that rest on a chunk searched in the same run.
 walk(entity_id, from_id, relation_id, similarity, step, apart) as (
  select entity_id, null::uuid, null::uuid, similarity, 0, apart from seed
  union all
  select g.to_id, w.entity_id, g.relation_id, w.similarity, w.step+1, w.apart from walk w
  cross join lateral (
   select r.relation_id, r.target_id as to_id from file_search.relation r where r.source_id=w.entity_id
   union all
   select r.relation_id, r.source_id from file_search.relation r where r.target_id=w.entity_id) g
  where w.step<steps
   and exists (select 1 from file_search.relation_source s join file_search.chunk c on c.chunk_id=s.chunk_id
    where s.relation_id=g.relation_id and not c.superseded and not c.withheld
     and case when w.apart then c.version_id in (select version_id from ready_apart) else c.version_id in (select version_id from ready_main) end)),
 -- Each entity and relation at the step of its strongest path, in each run.
 reached as (
  select distinct on (w.apart, w.entity_id) w.entity_id, w.apart, w.step, w.similarity/(w.step+1) as weight from walk w
  order by w.apart, w.entity_id, w.similarity/(w.step+1) desc, w.step),
 walked as (
  select distinct on (w.apart, w.relation_id) w.relation_id, w.from_id, w.entity_id as to_id, w.apart, w.step, w.similarity/w.step as weight from walk w where w.relation_id is not null
  order by w.apart, w.relation_id, w.similarity/w.step desc, w.step),
 graph_chunks as (
  select x.chunk_id, x.apart, sum(x.weight) as weight from (
   select s.chunk_id, r.apart, r.weight from reached r join file_search.entity_source s on s.entity_id=r.entity_id
   union all
   select s.chunk_id, w.apart, w.weight from walked w join file_search.relation_source s on s.relation_id=w.relation_id) x
  join file_search.chunk c on c.chunk_id=x.chunk_id and not c.superseded and not c.withheld
     and case when x.apart then c.version_id in (select version_id from ready_apart) else c.version_id in (select version_id from ready_main) end
  group by x.chunk_id, x.apart having sum(x.weight)>0),
 by_graph as (
  select g.chunk_id, g.apart, g.weight, g.rank from (
   select g.chunk_id, g.apart, g.weight, row_number() over (partition by g.apart order by g.weight desc, g.chunk_id) as rank
   from graph_chunks g) g
  where g.rank<=pool),
 fused as (
  select x.chunk_id, x.apart, sum(1.0/(fusion_k+x.rank)) as score, array_agg(x.half order by x.half desc) as found,
   jsonb_build_object('words', max(x.rank) filter (where x.half='words'), 'meaning', max(x.rank) filter (where x.half='meaning'),
    'graph', max(x.rank) filter (where x.half='graph')) as ranks,
   max(x.measure) filter (where x.half='meaning') as similarity, max(x.measure) filter (where x.half='graph') as graph_weight
  from (select chunk_id, apart, rank, 'words' as half, null::double precision as measure from by_words
        union all select chunk_id, apart, rank, 'meaning', similarity from by_meaning
        union all select chunk_id, apart, rank, 'graph', weight from by_graph) x
  group by x.chunk_id, x.apart),
 top as (
  select t.* from (
   select f.chunk_id, f.apart, f.score, f.found, f.ranks, f.similarity, f.graph_weight, c.version_id, c.section_ordinal, s.bucket_id, s.name, c.place, c.body,
    s.record_id, s.version_number, c.row_source, c.row_object, c.row_key,
    row_number() over (partition by f.apart order by f.score desc, f.chunk_id) as pos
   from fused f join file_search.chunk c on c.chunk_id=f.chunk_id join visible s on s.version_id=c.version_id) t
  where t.pos<=p_limit),
 -- Each section a hit falls in, once, in the order of its best hit, the reference hits' first.
 hit_sections as (
  select x.version_id, x.ordinal, x.place, x.body, t.bucket_id, t.name, t.record_id, t.version_number, t.apart, min(t.pos) as best,
   array_agg(t.body order by t.pos) as hit_bodies
  from top t join file_search.section x on x.version_id=t.version_id and x.ordinal=t.section_ordinal
  group by x.version_id, x.ordinal, x.place, x.body, t.bucket_id, t.name, t.record_id, t.version_number, t.apart),
 numbered as (select h.*, (row_number() over (order by h.apart desc, h.best) - 1)::integer as idx from hit_sections h),
 -- Each section's part as returned, and its text again with the question's words marked.
 parts as (
  select n.*, x.part, case when p_explain and numnode(q)>0 then ts_headline('english'::regconfig, x.part->>'text', q,
    'HighlightAll=true, StartSel='||chr(57344)||', StopSel='||chr(57345)) end as marked
  from numbered n cross join lateral (select file_search.section_part(n.body, n.place, n.hit_bodies, section_cap) as part) x),
 hit as (
  select t.chunk_id, t.apart, t.score, jsonb_build_object(
     'bucket', t.bucket_id, 'file', t.name, 'place', t.place,
     'snippet', case when 'words'=any(t.found) then ts_headline('english'::regconfig, t.body, q, 'MaxFragments=1,MaxWords=40,MinWords=15') else left(t.body, 300) end,
     'found', to_jsonb(t.found), 'fusion_score', round(t.score::numeric, 6), 'ranks', t.ranks, 'chunk_id', t.chunk_id,
     'similarity', round(t.similarity::numeric, 4), 'graph_weight', round(t.graph_weight::numeric, 4),
     'section', p.idx)
     -- A record's hit names the record and the version found.
     || case when t.record_id is not null then jsonb_build_object('record_id', t.record_id, 'version_number', t.version_number) else '{}'::jsonb end
     -- A row's hit names the row.
     || case when t.row_key is not null then jsonb_build_object('row', jsonb_build_object('source', t.row_source, 'object', t.row_object,
      'key', t.row_key)) else '{}'::jsonb end
     -- An explained search gives where the hit's chunk falls in its section's text, in characters
     -- from 0, its spaces matched as any run of spaces; null where the section's part leaves it out.
     || case when p_explain then jsonb_build_object('chunk', case when c.at>0 then jsonb_build_object('start', c.at-1, 'end', c.upto-1) end) else '{}'::jsonb end
     -- A hit the graph found names the entities and relations behind it that its run's walk reached.
     || case when 'graph'=any(t.found) then jsonb_build_object(
      -- Each name and type as the hit's own chunk spells it.
      'entities', coalesce((select jsonb_agg(jsonb_build_object('entity_id', s.entity_id, 'name', s.name, 'type', s.entity_type, 'steps', r.step, 'description', s.description)
        order by r.step, s.name) from reached r
        join file_search.entity_source s on s.entity_id=r.entity_id and s.chunk_id=t.chunk_id where r.apart=t.apart), '[]'::jsonb),
      'relations', coalesce((select jsonb_agg(jsonb_build_object('source', a.name, 'target', b.name, 'keywords', to_jsonb(s.keywords),
         'steps', w.step, 'description', s.description) order by w.step, a.name, b.name)
        from walked w join file_search.relation l on l.relation_id=w.relation_id
        join file_search.relation_source s on s.relation_id=w.relation_id and s.chunk_id=t.chunk_id
        join file_search.entity_source a on a.entity_id=l.source_id and a.chunk_id=t.chunk_id
        join file_search.entity_source b on b.entity_id=l.target_id and b.chunk_id=t.chunk_id
        where w.apart=t.apart), '[]'::jsonb))
      else '{}'::jsonb end as body
  from top t left join parts p on p.version_id=t.version_id and p.ordinal=t.section_ordinal
  cross join lateral (select case when p_explain then regexp_replace(regexp_replace(t.body, '([^[:alnum:][:space:]])', '\\\1', 'g'), '[[:space:]]+', '[[:space:]]+', 'g') end as pattern) r
  cross join lateral (select regexp_instr(p.part->>'text', r.pattern) as at, regexp_instr(p.part->>'text', r.pattern, 1, 1, 1) as upto) c)
 select jsonb_build_object(
  'hits', coalesce((select jsonb_agg(h.body order by h.score desc, h.chunk_id) from hit h where not h.apart), '[]'::jsonb),
  'reference_hits', coalesce((select jsonb_agg(h.body order by h.score desc, h.chunk_id) from hit h where h.apart), '[]'::jsonb),
  'sections', coalesce((select jsonb_agg(jsonb_build_object(
     'bucket', p.bucket_id, 'file', p.name, 'place', p.place)
     || case when p.record_id is not null then jsonb_build_object('record_id', p.record_id, 'version_number', p.version_number) else '{}'::jsonb end
     || p.part || case when p_explain then jsonb_build_object('marked', p.marked) else '{}'::jsonb end
     order by p.idx) from parts p), '[]'::jsonb),
  'stages', jsonb_build_object(
     'words', (select count(*) from by_words),
     'meaning', (select count(*) from by_meaning),
     'graph', (select count(*) from by_graph),
     -- Each seed's name and type as the earliest chunk its run searched spells it, the reference
     -- run's first.
     'graph_seeds', coalesce((select jsonb_agg(jsonb_build_object('entity_id', x.entity_id, 'name', n.name, 'type', n.entity_type, 'similarity', round(x.similarity::numeric, 4))
        order by x.apart desc, x.similarity desc, n.name) from seed x
        cross join lateral (select s.name, s.entity_type from file_search.entity_source s join file_search.chunk c on c.chunk_id=s.chunk_id
         where s.entity_id=x.entity_id and not c.superseded and not c.withheld
          and case when x.apart then c.version_id in (select version_id from ready_apart) else c.version_id in (select version_id from ready_main) end
         order by s.saved_at, s.chunk_id limit 1) n), '[]'::jsonb),
     -- Each relation the walk took, from the entity it was walked from to the one it reached, at the
     -- step of its strongest path, the reference run's first. Its names and keywords are as the
     -- earliest chunk its run searched that holds the relation spells them.
     'graph_walk', coalesce((select jsonb_agg(jsonb_build_object('from', w.from_id, 'from_name', n.from_name, 'relation', w.relation_id,
        'keywords', to_jsonb(n.keywords), 'to', w.to_id, 'to_name', n.to_name, 'step', w.step, 'weight', round(w.weight::numeric, 4))
        order by w.apart desc, w.step, w.weight desc, n.from_name, n.to_name) from walked w
        cross join lateral (select a.name as from_name, b.name as to_name, s.keywords from file_search.relation_source s
         join file_search.chunk c on c.chunk_id=s.chunk_id and not c.superseded and not c.withheld
          and case when w.apart then c.version_id in (select version_id from ready_apart) else c.version_id in (select version_id from ready_main) end
         join file_search.entity_source a on a.entity_id=w.from_id and a.chunk_id=s.chunk_id
         join file_search.entity_source b on b.entity_id=w.to_id and b.chunk_id=s.chunk_id
         where s.relation_id=w.relation_id order by s.saved_at, s.chunk_id limit 1) n), '[]'::jsonb),
     'suppressed', (select count(*) from near where similarity<meaning_floor),
     'fused', (select count(*) from fused),
     'returned', (select count(*) from top),
     'floor', case when meaning_floor>0 then meaning_floor end,
     'awaiting_text', (select count(*) from visible where state='waiting'),
     'failed_text', (select count(*) from visible where state='failed'),
     'unsupported', (select count(*) from visible where state='unsupported'),
     'no_text', (select count(*) from visible where state='no_text'),
     -- The files this user can open that search cannot read, newest first, each with its reason.
     'unreadable', coalesce((select jsonb_agg(jsonb_build_object('bucket', u.bucket_id, 'file', u.name, 'state', u.state, 'error', u.error)
        order by u.finished_at desc nulls last, u.name)
       from (select s.bucket_id, s.name, s.state, f.error, f.finished_at from visible s
        join file_search.file_version f on f.version_id=s.version_id
        where s.state in ('unsupported','no_text','failed')
        order by f.finished_at desc nulls last, s.name limit 20) u), '[]'::jsonb),
     -- Each count of what waits reads only what waits, through an index that holds nothing else, and stops at
     -- count_cap; at_least names the counts that stopped.
     'awaiting_vector', (select count(*) from (select 1 from ready r cross join lateral (select 1 from file_search.chunk c
       where c.version_id=r.version_id and c.state='waiting' and not c.superseded and not c.withheld) c limit count_cap) x),
     'failed_vector', (select count(*) from (select 1 from ready r cross join lateral (select 1 from file_search.chunk c
       where c.version_id=r.version_id and c.state='failed' and not c.superseded and not c.withheld) c limit count_cap) x),
     -- Files' chunks not yet read for the graph, without those an open batch holds or whose read failed 3
     -- times, then those failed, with their reasons, and entities still waiting for a vector.
     'awaiting_extraction', (select count(*) from (select 1 from ready r cross join lateral (select c.chunk_id from file_search.chunk c
       where c.version_id=r.version_id and not c.graph_read and not c.superseded and not c.withheld) c
       where r.is_file and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=c.chunk_id and t.state='failed')
        and c.chunk_id not in (select file_search.graph_held_chunks()) limit count_cap) x),
     'failed_extraction', (select count(*) from (select 1 from file_search.chunk_extraction_attempt t join file_search.chunk c on c.chunk_id=t.chunk_id
       where t.state='failed' and not c.graph_read and c.version_id in (select version_id from ready) and not c.superseded and not c.withheld
       limit count_cap) x),
     'failed_extraction_parts', coalesce((select jsonb_agg(jsonb_build_object('bucket', u.bucket_id, 'file', u.name, 'place', u.place, 'error', u.error)
        order by u.bucket_id, u.name, u.place)
       from (select s.bucket_id, s.name, c.place, t.error from file_search.chunk_extraction_attempt t join file_search.chunk c on c.chunk_id=t.chunk_id
        join visible s on s.version_id=c.version_id and s.state='extracted'
        where t.state='failed' and not c.graph_read and not c.superseded and not c.withheld
        order by s.bucket_id, s.name, c.place limit 20) u), '[]'::jsonb),
     'awaiting_entity_vector', (select to_jsonb(w) from file_search.waiting_entities(array(select version_id from ready), count_cap) w),
     'failed_worker_runs', file_search.failed_worker_runs(),
     -- The newest 5 runs that went wrong, with the files each claimed that this user can open.
     -- in_flight marks a file with a claim and no outcome: the run stopped while it was at that file.
     'worker_problems', coalesce((select jsonb_agg(jsonb_build_object(
        'job', p.job, 'called_at', p.called_at, 'answered_at', p.answered_at, 'status', p.status, 'problem', p.problem,
        'files', coalesce((select jsonb_agg(jsonb_build_object('bucket', f.bucket_id, 'file', f.name, 'in_flight', f.in_flight)
           order by f.bucket_id, f.name)
          from (select o.bucket_id, o.name, bool_or(k.recorded_at is null) as in_flight
           from file_search.worker_claim k join storage.objects o on o.id=k.object_id
           where k.call_id=p.call_id and (p_bucket is null or o.bucket_id=p_bucket)
           group by o.bucket_id, o.name) f), '[]'::jsonb))
        order by p.answered_at desc, p.call_id desc)
       from (select * from file_search.worker_problems() w order by w.answered_at desc, w.call_id desc limit 5) p), '[]'::jsonb)),
  'degraded', case when v is null then 'The semantic search did not run: no question vector was given.' end)
 into result;
 -- The waiting entities' count also stops after the 10,000 it looks at.
 waiting_e:=result->'stages'->'awaiting_entity_vector';
 result:=jsonb_set(result, '{stages,awaiting_entity_vector}', waiting_e->'found');
 result:=jsonb_set(result, '{stages,at_least}', coalesce((select jsonb_agg(e.k order by e.k) from jsonb_each(result->'stages') e(k, n)
  where (e.k in ('awaiting_vector','failed_vector','awaiting_extraction','failed_extraction') and e.n=to_jsonb(count_cap))
   or (e.k='awaiting_entity_vector' and (waiting_e->>'stopped')::boolean)), '[]'::jsonb));
 if p_explain then
  e_started:=clock_timestamp();
  -- Every hit's sentences in one read, since each read checks again which files the user may open.
  select coalesce(jsonb_object_agg(x.chunk_id, x.found), '{}'), coalesce(sum(x.waiting), 0) into e_found, e_waiting from (
   select s.chunk_id, count(*) filter (where s.state='waiting') as waiting,
    coalesce(jsonb_agg(jsonb_build_object(
      'pattern', regexp_replace(regexp_replace(s.body, '([^[:alnum:][:space:]])', '\\\1', 'g'), '[[:space:]]+', '[[:space:]]+', 'g'),
      'similarity', round(greatest(0, least(1, 1-(s.embedding operator(extensions.<=>) v)))::numeric, 4)) order by s.ordinal)
     filter (where s.state='embedded' and v is not null), '[]') as found
   from file_search.chunk_sentence s
   where s.chunk_id=any(array(select (h->>'chunk_id')::uuid from jsonb_array_elements((result->'hits')||(result->'reference_hits')) h))
   group by s.chunk_id) x;
  foreach e_list in array array['hits','reference_hits'] loop
   for e_at in 0..jsonb_array_length(result->e_list)-1 loop
    e_hit:=result->e_list->e_at;
    continue when jsonb_typeof(e_hit->'chunk')<>'object';
    -- Each sentence placed in order from the chunk's start, its spaces matched as any run of spaces.
    e_text:=result->'sections'->((e_hit->>'section')::integer)->>'text';
    e_pos:=(e_hit->'chunk'->>'start')::integer+1; e_upto:=(e_hit->'chunk'->>'end')::integer+1; e_sentences:='[]';
    for e_row in select x->>'pattern' as pattern, x->'similarity' as similarity from jsonb_array_elements(coalesce(e_found->(e_hit->>'chunk_id'), '[]')) x loop
     e_a:=regexp_instr(e_text, e_row.pattern, e_pos);
     continue when e_a=0 or e_a>=e_upto;
     e_b:=regexp_instr(e_text, e_row.pattern, e_pos, 1, 1);
     e_sentences:=e_sentences||jsonb_build_object('start', e_a-1, 'end', e_b-1, 'similarity', e_row.similarity);
     e_pos:=e_b;
    end loop;
    result:=jsonb_set(result, array[e_list, e_at::text, 'sentences'], e_sentences);
   end loop;
  end loop;
  result:=jsonb_set(result, '{stages,awaiting_sentence_vector}', to_jsonb(e_waiting))
   || jsonb_build_object('explain_ms', round(extract(epoch from clock_timestamp()-e_started)*1000));
 end if;
 return jsonb_set(jsonb_set(result, '{hits}', coalesce((select jsonb_agg(h - 'chunk_id' order by n) from jsonb_array_elements(result->'hits') with ordinality e(h, n)), '[]'::jsonb)),
  '{reference_hits}', coalesce((select jsonb_agg(h - 'chunk_id' order by n) from jsonb_array_elements(result->'reference_hits') with ordinality e(h, n)), '[]'::jsonb));
end $$;
revoke all on function file_search.search(text,real[],text,integer,boolean) from public, anon;
grant execute on function file_search.search(text,real[],text,integer,boolean) to authenticated;

-- The graph reader. A hosted function the project deploys reads each waiting chunk with a language
-- model, through a batch API, and saves what it finds with save_extraction, under the name the
-- project gives it. One batch is open at a time. claim_unextracted takes the waiting chunks of the
-- buckets the project names into a new batch, and holds them until the batch closes. A chunk whose
-- read fails is left waiting, with its attempts counted, and is marked failed after 3 attempts.
-- Each batch keeps its tokens and cost, and no batch is sent once the month's cost reaches the cap.
create table if not exists file_search.graph_settings (
 id boolean primary key default true check (id),
 monthly_cap_usd numeric(10,2) not null default 100 check (monthly_cap_usd>=0),
 batch_size integer not null default 1000 check (batch_size between 1 and 10000)
);
insert into file_search.graph_settings(id) values (true) on conflict (id) do nothing;

create table if not exists file_search.graph_batch (
 batch_id uuid primary key default gen_random_uuid(),
 api_batch_id text unique,
 model text,
 chunks uuid[] not null,
 claimed_at timestamptz not null default clock_timestamp(),
 sent_at timestamptz,
 ended_at timestamptz,
 closed_at timestamptz,
 saved integer not null default 0 check (saved>=0),
 failed integer not null default 0 check (failed>=0),
 retried integer not null default 0 check (retried>=0),
 input_tokens bigint not null default 0 check (input_tokens>=0),
 cache_write_tokens bigint not null default 0 check (cache_write_tokens>=0),
 cache_read_tokens bigint not null default 0 check (cache_read_tokens>=0),
 output_tokens bigint not null default 0 check (output_tokens>=0),
 cost_usd numeric(12,6) not null default 0 check (cost_usd>=0),
 problem text,
 dropped integer not null default 0 check (dropped>=0)
);
create unique index if not exists graph_batch_one_open on file_search.graph_batch((true)) where closed_at is null;
create index if not exists graph_batch_sent on file_search.graph_batch(sent_at);

-- Each chunk whose read failed: its attempts, its last reason, and whether it is waiting or failed.
-- A user sees it only for a file they can open.
create table if not exists file_search.chunk_extraction_attempt (
 chunk_id uuid primary key references file_search.chunk(chunk_id) on delete cascade,
 object_id uuid not null,
 attempts integer not null default 0 check (attempts>=0),
 state text not null default 'waiting' check (state in ('waiting','failed')),
 error text,
 last_attempt_at timestamptz
);

-- Each entity or relation a batch's read gave that close_graph_batch dropped before its save, with
-- the reason. The part's other entities and relations are saved. Only the project's own functions
-- and postgres read it.
create table if not exists file_search.graph_drop (
 drop_id bigint generated always as identity primary key,
 batch_id uuid not null references file_search.graph_batch(batch_id) on delete cascade,
 chunk_id uuid not null references file_search.chunk(chunk_id) on delete cascade,
 reason text not null,
 item jsonb not null,
 dropped_at timestamptz not null default clock_timestamp()
);
create index if not exists graph_drop_batch on file_search.graph_drop(batch_id);
create index if not exists graph_drop_chunk on file_search.graph_drop(chunk_id);
alter table file_search.graph_settings enable row level security;
alter table file_search.graph_batch enable row level security;
alter table file_search.chunk_extraction_attempt enable row level security;
alter table file_search.graph_drop enable row level security;
revoke all on file_search.graph_settings, file_search.graph_batch, file_search.chunk_extraction_attempt, file_search.graph_drop from public, anon, authenticated;
revoke all on sequence file_search.graph_drop_drop_id_seq from public, anon, authenticated;
drop policy if exists "File search: files the user can open" on file_search.chunk_extraction_attempt;
create policy "File search: files the user can open" on file_search.chunk_extraction_attempt for select to authenticated
 using (exists (select 1 from storage.objects o where o.id = object_id));
grant select on file_search.chunk_extraction_attempt to authenticated;

-- The chunks the open batch holds, by id alone, for a search's counts.
create or replace function file_search.graph_held_chunks() returns setof uuid
language sql stable security definer set search_path=pg_catalog as $$
 select unnest(b.chunks) from file_search.graph_batch b where b.closed_at is null
$$;

-- The month's cost of the batches sent, in dollars.
create or replace function file_search.graph_month_cost() returns numeric
language sql stable set search_path=pg_catalog as $$
 select coalesce(sum(b.cost_usd), 0) from file_search.graph_batch b
 where b.sent_at>=date_trunc('month', clock_timestamp() at time zone 'UTC') at time zone 'UTC'
$$;

-- The chunks of the named buckets waiting for their graph, of each file's latest extracted content:
-- none saved, none failed and none held by an open batch. Their keys alone: a claim reads the text of
-- the chunks it takes.
drop function if exists file_search.graph_waiting(text[]);
create or replace function file_search.graph_waiting(p_buckets text[]) returns table(chunk_id uuid, bucket_id text, name text, ordinal integer)
language sql stable set search_path=pg_catalog as $$
 with held as (select unnest(b.chunks) as chunk_id from file_search.graph_batch b where b.closed_at is null),
 latest as (
  select distinct on (f.object_id) f.version_id, f.object_id, f.state
  from file_search.file_version f where f.state not in ('retired','purged')
  order by f.object_id, f.queued_at desc)
 select c.chunk_id, o.bucket_id, o.name, c.ordinal
 from latest l join storage.objects o on o.id=l.object_id and o.bucket_id=any(p_buckets)
 join file_search.chunk c on c.version_id=l.version_id
 where l.state='extracted'
  and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)
  and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=c.chunk_id and t.state='failed')
  and not exists (select 1 from held h where h.chunk_id=c.chunk_id)
$$;

-- Whether the graph reader has work: an open batch, or a waiting chunk while the month's cost is
-- under the cap.
create or replace function file_search.graph_has_work(p_buckets text[]) returns boolean
language sql stable set search_path=pg_catalog as $$
 select exists (select 1 from file_search.graph_batch where closed_at is null)
  or (file_search.graph_month_cost()<(select monthly_cap_usd from file_search.graph_settings)
   and exists (select 1 from file_search.graph_waiting(p_buckets)))
$$;

-- The open batch, or null. A batch claimed and never sent for 10 minutes is closed first, and its
-- chunks wait again.
create or replace function file_search.open_graph_batch() returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare b file_search.graph_batch;
begin
 update file_search.graph_batch set closed_at=clock_timestamp(), problem='The batch was claimed and never sent'
 where closed_at is null and sent_at is null and claimed_at<clock_timestamp()-interval '10 minutes';
 select * into b from file_search.graph_batch where closed_at is null;
 if b.batch_id is null then return null; end if;
 return jsonb_build_object('batch_id', b.batch_id, 'api_batch_id', b.api_batch_id, 'parts', cardinality(b.chunks),
  'claimed_at', b.claimed_at, 'sent_at', b.sent_at);
end $$;

-- Claims up to p_limit waiting chunks of the named buckets into a new batch, in bucket, file and
-- chunk order, and gives each with its text. Claims nothing while a batch is open, or once the
-- month's cost reaches the cap.
create or replace function file_search.claim_unextracted(p_buckets text[], p_limit integer) returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare s file_search.graph_settings; spent numeric; got jsonb; b uuid;
begin
 if p_limit is null or p_limit not between 1 and 10000 then raise exception 'Limit must be 1 through 10,000' using errcode='22023'; end if;
 perform pg_advisory_xact_lock(hashtextextended('file_search.graph_batch', 19483));
 if exists (select 1 from file_search.graph_batch where closed_at is null) then
  return jsonb_build_object('claimed', false, 'reason', 'A batch is open');
 end if;
 select * into s from file_search.graph_settings;
 spent:=file_search.graph_month_cost();
 if spent>=s.monthly_cap_usd then
  return jsonb_build_object('claimed', false, 'capped', true,
   'reason', format('This month''s cost, $%s, has reached the cap of $%s', round(spent, 2), s.monthly_cap_usd));
 end if;
 select jsonb_agg(jsonb_build_object('chunk_id', w.chunk_id, 'bucket', w.bucket_id, 'file', w.name, 'place', w.place, 'text', w.body)
  order by w.bucket_id, w.name, w.ordinal) into got
 from (select g.chunk_id, g.bucket_id, g.name, g.ordinal, c.place, c.body
  from (select * from file_search.graph_waiting(p_buckets) k order by k.bucket_id, k.name, k.ordinal limit p_limit) g
  join file_search.chunk c on c.chunk_id=g.chunk_id) w;
 if got is null then return jsonb_build_object('claimed', false, 'reason', 'No part is waiting'); end if;
 insert into file_search.graph_batch(chunks) select array_agg((x->>'chunk_id')::uuid) from jsonb_array_elements(got) x
 returning batch_id into b;
 return jsonb_build_object('claimed', true, 'batch_id', b, 'chunks', got);
end $$;
-- Records that a claimed batch was sent, with the batch API's id for it and the model.
create or replace function file_search.graph_batch_sent(p_batch uuid, p_api_batch_id text, p_model text) returns boolean
language plpgsql volatile set search_path=pg_catalog as $$
begin
 if p_api_batch_id is null or length(p_api_batch_id) not between 1 and 200 then raise exception 'Give the batch API''s id' using errcode='22023'; end if;
 update file_search.graph_batch set api_batch_id=p_api_batch_id, model=p_model, sent_at=clock_timestamp()
 where batch_id=p_batch and sent_at is null and closed_at is null;
 return found;
end $$;

-- Closes a claimed batch that was not sent, with the reason. Its chunks wait again.
create or replace function file_search.graph_batch_unsent(p_batch uuid, p_problem text) returns boolean
language plpgsql volatile set search_path=pg_catalog as $$
begin
 update file_search.graph_batch set closed_at=clock_timestamp(), problem=left(coalesce(p_problem, 'Not sent'), 2000)
 where batch_id=p_batch and sent_at is null and closed_at is null;
 return found;
end $$;

-- Counts one failed read of a chunk, with its reason. The third marks it failed. A chunk deleted
-- since it was claimed is left alone.
create or replace function file_search.fail_extraction(p_chunk uuid, p_reason text) returns text
language plpgsql volatile set search_path=pg_catalog as $$
declare s text;
begin
 insert into file_search.chunk_extraction_attempt as t (chunk_id, object_id, attempts, state, error, last_attempt_at)
 select c.chunk_id, c.object_id, 1, 'waiting', left(coalesce(p_reason, 'No reason given'), 2000), clock_timestamp()
 from file_search.chunk c where c.chunk_id=p_chunk
 on conflict (chunk_id) do update set attempts=t.attempts+1, error=excluded.error, last_attempt_at=excluded.last_attempt_at,
  state=case when t.attempts+1>=3 then 'failed' else 'waiting' end
 returning t.state into s;
 return s;
end $$;

-- Trims one read before its save. Of two entities with one name and different types, the first is
-- kept. A relation whose source or target names no kept entity, or that joins an entity to itself,
-- is dropped. Gives the kept entities and relations, and each dropped item with its reason. Lists
-- that are not lists are given back as they came, for save_extraction to refuse.
create or replace function file_search.trim_extraction(p_entities jsonb, p_relations jsonb) returns jsonb
language plpgsql immutable set search_path=pg_catalog as $$
declare e jsonb; r jsonb; k text; a text; b text; types jsonb:='{}'::jsonb;
 ents jsonb:='[]'::jsonb; rels jsonb:='[]'::jsonb; dropped jsonb:='[]'::jsonb;
begin
 if jsonb_typeof(coalesce(p_entities, 'null'))<>'array' or jsonb_typeof(coalesce(p_relations, 'null'))<>'array' then
  return jsonb_build_object('entities', p_entities, 'relations', p_relations, 'dropped', '[]'::jsonb); end if;
 for e in select x from jsonb_array_elements(p_entities) x loop
  k:=file_search.graph_key(e->>'name');
  if types ? k and types->>k<>file_search.graph_key(e->>'type') then
   dropped:=dropped||jsonb_build_array(jsonb_build_object('reason', 'Two entities share one name', 'item', e));
   continue;
  end if;
  types:=types||jsonb_build_object(k, file_search.graph_key(e->>'type'));
  ents:=ents||jsonb_build_array(e);
 end loop;
 for r in select x from jsonb_array_elements(p_relations) x loop
  a:=file_search.graph_key(r->>'source'); b:=file_search.graph_key(r->>'target');
  if not (types ? a and types ? b) then
   dropped:=dropped||jsonb_build_array(jsonb_build_object('reason', 'A relation names an entity the part does not list', 'item', r));
  elsif a=b then
   dropped:=dropped||jsonb_build_array(jsonb_build_object('reason', 'A relation joins an entity to itself', 'item', r));
  else
   rels:=rels||jsonb_build_array(r);
  end if;
 end loop;
 return jsonb_build_object('entities', ents, 'relations', rels, 'dropped', dropped);
end $$;

-- Closes a sent batch with its results, once. p_results is [{chunk_id, entities, relations}] for a
-- read, [{chunk_id, error}] for an answer that failed, or [{chunk_id, retry}] for a request the batch
-- API did not answer, such as an error on its side, which leaves the chunk waiting with no attempt
-- counted. A read may carry dropped, [{reason, item}], the items the project dropped before it.
-- Each read is trimmed with trim_extraction, its drops and those are kept in graph_drop, and it is
-- saved with save_extraction under
-- p_saved_by and p_saved_by_name, and a save it refuses counts as a failed read. A chunk of the batch
-- with no result counts as a failed read too. p_usage holds the batch's input_tokens,
-- cache_write_tokens, cache_read_tokens, output_tokens, cost_usd and ended_at, and any problem.
create or replace function file_search.close_graph_batch(p_batch uuid, p_results jsonb, p_usage jsonb,
 p_saved_by uuid, p_saved_by_name text) returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare b file_search.graph_batch; r jsonb; ch uuid; res jsonb; t jsonb; n_saved integer:=0; n_failed integer:=0; n_skipped integer:=0; n_retried integer:=0; n_dropped integer:=0; seen uuid[]:='{}';
begin
 if p_saved_by is null then raise exception 'Name who saved the extraction' using errcode='22023'; end if;
 if jsonb_typeof(coalesce(p_results, 'null'))<>'array' then raise exception 'The results are a list' using errcode='22023'; end if;
 select * into b from file_search.graph_batch where batch_id=p_batch for update;
 if b.batch_id is null or b.sent_at is null then raise exception 'No such sent batch' using errcode='22023'; end if;
 if b.closed_at is not null then return jsonb_build_object('batch_id', p_batch, 'closed', false, 'reason', 'The batch was closed before'); end if;
 for r in select x from jsonb_array_elements(p_results) x loop
  ch:=case when (r->>'chunk_id') ~ '^[0-9a-f-]{36}$' then (r->>'chunk_id')::uuid end;
  continue when ch is null or not ch=any(b.chunks) or ch=any(seen);
  seen:=seen||ch;
  if r ? 'retry' then
   n_retried:=n_retried+1;
   continue;
  end if;
  if r ? 'error' then
   perform file_search.fail_extraction(ch, r->>'error');
   n_failed:=n_failed+1;
   continue;
  end if;
  begin
   t:=file_search.trim_extraction(r->'entities', r->'relations');
   -- Items the project dropped before the batch was closed, such as one that fits none of its classes, are kept too.
   t:=jsonb_set(t, '{dropped}', coalesce(case when jsonb_typeof(r->'dropped')='array' then r->'dropped' end, '[]'::jsonb)||(t->'dropped'));
   res:=file_search.save_extraction(ch, t->'entities', t->'relations', p_saved_by, p_saved_by_name, false);
   if (res->>'saved')::boolean then
    n_saved:=n_saved+1;
    insert into file_search.graph_drop(batch_id, chunk_id, reason, item)
    select p_batch, ch, d->>'reason', d->'item' from jsonb_array_elements(t->'dropped') d;
    n_dropped:=n_dropped+jsonb_array_length(t->'dropped');
   else n_skipped:=n_skipped+1; end if;
  exception when others then
   perform file_search.fail_extraction(ch, sqlerrm);
   n_failed:=n_failed+1;
  end;
 end loop;
 for ch in select x from unnest(b.chunks) x where not x=any(seen) loop
  perform file_search.fail_extraction(ch, 'No result came back for this part');
  n_failed:=n_failed+1;
 end loop;
 update file_search.graph_batch set closed_at=clock_timestamp(), saved=n_saved, failed=n_failed, retried=n_retried, dropped=n_dropped,
  ended_at=coalesce((p_usage->>'ended_at')::timestamptz, clock_timestamp()),
  input_tokens=coalesce((p_usage->>'input_tokens')::bigint, 0), cache_write_tokens=coalesce((p_usage->>'cache_write_tokens')::bigint, 0),
  cache_read_tokens=coalesce((p_usage->>'cache_read_tokens')::bigint, 0), output_tokens=coalesce((p_usage->>'output_tokens')::bigint, 0),
  cost_usd=coalesce((p_usage->>'cost_usd')::numeric, 0), problem=coalesce(p_usage->>'problem', problem)
 where batch_id=p_batch;
 return jsonb_build_object('batch_id', p_batch, 'closed', true, 'saved', n_saved, 'failed', n_failed, 'retried', n_retried, 'dropped', n_dropped, 'saved_before', n_skipped);
end $$;

-- Each part of a file's latest extracted content, from p_from on, with its text and where its graph
-- stands: read, with who saved it and its counts; failed, with the reason; in a batch; or waiting.
-- Only the project's own functions call it, after checking the caller may read the bucket.
create or replace function file_search.file_parts(p_bucket text, p_name text, p_from integer, p_limit integer) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare v file_search.file_version; result jsonb;
begin
 if p_limit is null or p_limit not between 1 and 50 then raise exception 'Limit must be 1 through 50' using errcode='22023'; end if;
 select f.* into v from file_search.file_version f join storage.objects o on o.id=f.object_id
 where o.bucket_id=p_bucket and o.name=p_name and f.state not in ('retired','purged') order by f.queued_at desc limit 1;
 if v.version_id is null then raise exception 'No file "%" in this scope', p_name using errcode='22023'; end if;
 select jsonb_build_object('file', p_name, 'state', v.state,
  'parts', (select count(*) from file_search.chunk c where c.version_id=v.version_id),
  'chunks', coalesce(jsonb_agg(jsonb_build_object('chunk_id', c.chunk_id, 'ordinal', c.ordinal, 'place', c.place, 'text', c.body,
    'graph', case when x.chunk_id is not null then 'read' when t.state='failed' then 'failed'
     when c.chunk_id in (select file_search.graph_held_chunks()) then 'in batch' else 'waiting' end,
    'saved_by_name', x.saved_by_name, 'entities', x.entities, 'relations', x.relations,
    'error', case when x.chunk_id is null then t.error end) order by c.ordinal), '[]'::jsonb))
 into result
 from (select * from file_search.chunk k where k.version_id=v.version_id and k.ordinal>=coalesce(p_from, 0) order by k.ordinal limit p_limit) c
 left join file_search.chunk_extraction x on x.chunk_id=c.chunk_id
 left join file_search.chunk_extraction_attempt t on t.chunk_id=c.chunk_id;
 return result;
end $$;

revoke all on function file_search.graph_month_cost(), file_search.graph_waiting(text[]), file_search.graph_has_work(text[]),
 file_search.open_graph_batch(), file_search.claim_unextracted(text[],integer), file_search.graph_batch_sent(uuid,text,text),
 file_search.graph_batch_unsent(uuid,text), file_search.fail_extraction(uuid,text), file_search.trim_extraction(jsonb,jsonb),
 file_search.close_graph_batch(uuid,jsonb,jsonb,uuid,text),
 file_search.file_parts(text,text,integer,integer)
 from public, anon, authenticated;
revoke all on function file_search.graph_held_chunks() from public, anon;
grant execute on function file_search.graph_held_chunks() to authenticated;

-- Adds entities and relations to a chunk whose extraction was saved before, and keeps what is there. p_entities and
-- p_relations take the shape save_extraction takes. A relation may name an entity this call gives or one the chunk
-- already holds, this call's first. An entity or a relation the chunk already holds is kept as it was saved, with its
-- description, keywords and saver. The chunk's counts are those it holds after. Only the
-- project's own functions call it, after checking the caller may read the chunk and may add to its bucket. Returns how
-- many entities and relations were added, and how many the chunk holds.
create or replace function file_search.add_extraction(p_chunk uuid, p_entities jsonb, p_relations jsonb,
 p_saved_by uuid, p_saved_by_name text) returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare c record; e jsonb; r jsonb; ents jsonb:=coalesce(p_entities, '[]'::jsonb); rels jsonb:=coalesce(p_relations, '[]'::jsonb);
 eid uuid; rid uuid; a uuid; b uuid; kw text[]; n_e integer:=0; n_r integer:=0; k text; keys jsonb:='{}'::jsonb; given jsonb:='{}'::jsonb;
 n integer; held_e integer; held_r integer;
begin
 if p_saved_by is null then raise exception 'Name who saved the extraction' using errcode='22023'; end if;
 if jsonb_typeof(ents)<>'array' or jsonb_typeof(rels)<>'array' then raise exception 'Entities and relations are each a list' using errcode='22023'; end if;
 if jsonb_array_length(ents)>100 or jsonb_array_length(rels)>200 then
  raise exception 'A chunk takes at most 100 entities and 200 relations' using errcode='22023'; end if;
 select k.chunk_id, k.object_id, k.withheld, v.state as version_state into c from file_search.chunk k join file_search.file_version v on v.version_id=k.version_id
  where k.chunk_id=p_chunk for update of k;
 if c.chunk_id is null or c.object_id is null or c.version_state in ('retired','purged') then raise exception 'No such chunk' using errcode='22023'; end if;
 -- A chunk withheld since it was claimed, as an attachment of an email triage found suspect, takes no extraction.
 if c.withheld then return jsonb_build_object('chunk_id', p_chunk, 'saved', false, 'reason', 'This chunk is withheld from the graph'); end if;
 if not exists (select 1 from file_search.chunk_extraction where chunk_id=p_chunk) then
  raise exception 'This chunk is not read yet: save its extraction first' using errcode='22023'; end if;
 -- The entities the chunk holds, by name, which this call's own entities then take the place of.
 select coalesce(jsonb_object_agg(x.k, x.entity_id), '{}'::jsonb) into keys from (
  select distinct on (file_search.graph_key(s.name)) file_search.graph_key(s.name) as k, s.entity_id
  from file_search.entity_source s where s.chunk_id=p_chunk order by file_search.graph_key(s.name), s.saved_at, s.entity_id) x;
 for e in select jsonb_build_object('name', min(x->>'name'), 'type', min(x->>'type'),
   'description', string_agg(btrim(x->>'description'), ' ' order by o))
  from jsonb_array_elements(ents) with ordinality t(x, o)
  group by file_search.graph_key(x->>'name'), file_search.graph_key(x->>'type') loop
  if length(btrim(coalesce(e->>'name', ''))) not between 1 and 200 or length(btrim(coalesce(e->>'type', ''))) not between 1 and 100
   or file_search.graph_key(e->>'name')='' or file_search.graph_key(e->>'type')='' then
   raise exception 'Each entity has a name of 1 to 200 characters and a type of 1 to 100' using errcode='22023'; end if;
  if length(btrim(coalesce(e->>'description', ''))) not between 1 and 2000 then
   raise exception 'Each entity has a description of 1 to 2,000 characters: %', e->>'name' using errcode='22023'; end if;
  k:=file_search.graph_key(e->>'name');
  if given ? k then raise exception 'Two entities in this chunk share the name "%": give each a different name', e->>'name' using errcode='22023'; end if;
  insert into file_search.entity(name, name_key, entity_type, type_key)
  values (btrim(e->>'name'), k, btrim(e->>'type'), file_search.graph_key(e->>'type'))
  on conflict (name_key, type_key) do nothing returning entity_id into eid;
  if eid is null then
   select entity_id into eid from file_search.entity where name_key=k and type_key=file_search.graph_key(e->>'type');
  end if;
  insert into file_search.entity_source(entity_id, chunk_id, object_id, name, entity_type, description, saved_by, saved_by_name)
  values (eid, p_chunk, c.object_id, btrim(e->>'name'), btrim(e->>'type'), btrim(e->>'description'), p_saved_by, p_saved_by_name)
  on conflict (entity_id, chunk_id) do nothing;
  get diagnostics n=row_count;
  n_e:=n_e+n;
  given:=given||jsonb_build_object(k, eid);
 end loop;
 keys:=keys||given;
 for r in select x from jsonb_array_elements(rels) x loop
  a:=(keys->>file_search.graph_key(r->>'source'))::uuid;
  b:=(keys->>file_search.graph_key(r->>'target'))::uuid;
  if a is null or b is null then
   raise exception 'A relation names an entity this chunk does not: % to %', r->>'source', r->>'target' using errcode='22023'; end if;
  if a=b then raise exception 'A relation joins two different entities: %', r->>'source' using errcode='22023'; end if;
  if length(btrim(coalesce(r->>'description', ''))) not between 1 and 2000 then
   raise exception 'Each relation has a description of 1 to 2,000 characters: % to %', r->>'source', r->>'target' using errcode='22023'; end if;
  select coalesce(array_agg(distinct lower(btrim(w))) filter (where btrim(w)<>''), '{}') into kw
  from jsonb_array_elements_text(case jsonb_typeof(r->'keywords') when 'array' then r->'keywords'
   when 'string' then to_jsonb(string_to_array(r->>'keywords', ',')) else '[]'::jsonb end) w;
  select relation_id into rid from file_search.relation
  where least(source_id, target_id)=least(a, b) and greatest(source_id, target_id)=greatest(a, b);
  if rid is null then
   insert into file_search.relation(source_id, target_id) values (a, b)
   on conflict (least(source_id, target_id), greatest(source_id, target_id)) do nothing returning relation_id into rid;
   if rid is null then
    select relation_id into rid from file_search.relation
    where least(source_id, target_id)=least(a, b) and greatest(source_id, target_id)=greatest(a, b);
   end if;
  end if;
  insert into file_search.relation_source(relation_id, chunk_id, object_id, keywords, description, saved_by, saved_by_name)
  values (rid, p_chunk, c.object_id, kw, btrim(r->>'description'), p_saved_by, p_saved_by_name)
  on conflict (relation_id, chunk_id) do nothing;
  get diagnostics n=row_count;
  n_r:=n_r+n;
 end loop;
 select count(*) into held_e from file_search.entity_source where chunk_id=p_chunk;
 select count(*) into held_r from file_search.relation_source where chunk_id=p_chunk;
 update file_search.chunk_extraction set entities=held_e, relations=held_r where chunk_id=p_chunk;
 return jsonb_build_object('chunk_id', p_chunk, 'saved', true, 'added_entities', n_e, 'added_relations', n_r,
  'entities', held_e, 'relations', held_r);
end $$;
revoke all on function file_search.add_extraction(uuid,jsonb,jsonb,uuid,text) from public, anon, authenticated;

-- ===================================================================
-- Vectors made on the computer of the person signed in, from upgrade 0011-embed-on-the-device.
-- ===================================================================
-- The fabrik command makes the vectors of chunks and sentences on the computer of the person signed in, and the
-- worker's embed job takes what has waited an hour, such as a record saved from claude.ai or the phone.
alter table file_search.chunk add column if not exists claimed_by uuid, add column if not exists claimed_at timestamptz;
alter table file_search.chunk_sentence add column if not exists claimed_by uuid, add column if not exists claimed_at timestamptz;
create index if not exists chunk_claim on file_search.chunk(chunk_id) where state='waiting' and attempts<5;
create index if not exists sentence_claim on file_search.chunk_sentence(chunk_id, ordinal) where state='waiting' and attempts<5;
-- The waiting chunks and sentences of one file, which the schedule's job sweep looks up one file at a time. Upgrade
-- 0019-sweep-indexes.
create index if not exists chunk_waiting_object on file_search.chunk(object_id) where state='waiting' and attempts<5;
create index if not exists sentence_waiting_object on file_search.chunk_sentence(object_id) where state='waiting' and attempts<5;
-- The chunks and sentences that wait after five attempts, which expire_exhausted fails every minute. Upgrade
-- 0019-sweep-indexes.
create index if not exists chunk_exhausted on file_search.chunk(last_attempt_at) where state='waiting' and attempts>=5;
create index if not exists sentence_exhausted on file_search.chunk_sentence(last_attempt_at) where state='waiting' and attempts>=5;

-- How long a chunk or sentence waits for a person's computer before the worker's embed job takes it.
create table if not exists file_search.worker_settings (
 only_row boolean primary key default true check (only_row),
 worker_wait interval not null default interval '1 hour' check (worker_wait>=interval '0')
);
insert into file_search.worker_settings default values on conflict (only_row) do nothing;
revoke all on file_search.worker_settings from public, anon, authenticated;
create or replace function file_search.worker_wait() returns interval
language sql stable set search_path=pg_catalog as $$
 select coalesce((select s.worker_wait from file_search.worker_settings s), interval '1 hour')
$$;
revoke all on function file_search.worker_wait() from public, anon, authenticated;

-- Whether a row a person's computer claimed is still theirs: a claim lasts 10 minutes.
create or replace function file_search.device_holds(p_claimed_at timestamptz) returns boolean
language sql volatile set search_path=pg_catalog as $$
 select p_claimed_at is not null and p_claimed_at>=clock_timestamp()-interval '10 minutes'
$$;
revoke all on function file_search.device_holds(timestamptz) from public, anon, authenticated;

-- The rows the worker's embed job may take now: as before, less those a computer holds, and only once they have waited
-- worker_wait, a file's chunk from when its text was taken and a sentence from when its chunk's vector was made. A
-- record's chunk waits for no one, since no person's computer makes its vector.
create or replace view file_search.claimable_chunk with (security_invoker=true) as
 select w.* from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
 where w.state='waiting' and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait());
revoke all on file_search.claimable_chunk from public, anon, authenticated;
create or replace view file_search.claimable_sentence with (security_invoker=true) as
 select w.* from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
 join file_search.file_version v on v.version_id=c.version_id
 where w.state='waiting' and c.state='embedded' and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and coalesce(c.embedded_at, '-infinity')<clock_timestamp()-file_search.worker_wait();
revoke all on file_search.claimable_sentence from public, anon, authenticated;

-- The worker's claim of chunks walks chunk_claim in its order and stops at its limit, locking each chunk's version as
-- it goes, so a version retired during the claim is read as retired.
create or replace function file_search.claim_chunks(p_limit integer, p_call bigint default null)
returns table(chunk_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 with picked as materialized (
  select w.chunk_id from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
  where w.state='waiting' and w.attempts<5 and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at) and v.state not in ('retired','purged')
   and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait())
  order by w.chunk_id limit greatest(1, least(p_limit, 50)) for update of w skip locked for share of v skip locked),
 claimed as (
  update file_search.chunk c set attempts=c.attempts+1, last_attempt_at=clock_timestamp()
  from picked p where c.chunk_id=p.chunk_id
  returning c.chunk_id, c.version_id, c.object_id, c.record_id, c.body),
 noted as (
  insert into file_search.worker_claim(call_id, version_id, chunk_id, object_id, record_id)
  select p_call, c.version_id, c.chunk_id, c.object_id, c.record_id from claimed c where p_call is not null)
 select c.chunk_id, c.body from claimed c
$$;
revoke all on function file_search.claim_chunks(integer,bigint) from public, anon, authenticated;

create or replace function file_search.claim_sentences(p_limit integer, p_chars integer)
returns table(sentence_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 with locked as materialized (
  select w.sentence_id, w.body, w.last_attempt_at, w.chunk_id, w.ordinal
  from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
  where w.state='waiting' and c.state='embedded' and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at)
   and coalesce(c.embedded_at, '-infinity')<clock_timestamp()-file_search.worker_wait()
  order by w.last_attempt_at nulls first, w.chunk_id, w.ordinal limit greatest(1, least(p_limit, 50))
  for update of w skip locked),
 picked as materialized (
  select l.sentence_id from (select l.sentence_id, row_number() over k as n, sum(length(l.body)) over k as total
   from locked l
   window k as (order by l.last_attempt_at nulls first, l.chunk_id, l.ordinal rows between unbounded preceding and current row)) l
  where l.n=1 or l.total<=p_chars)
 update file_search.chunk_sentence s set attempts=s.attempts+1, last_attempt_at=clock_timestamp()
 from picked p where s.sentence_id=p.sentence_id
 returning s.sentence_id, s.body
$$;
revoke all on function file_search.claim_sentences(integer,integer) from public, anon, authenticated;

-- A vector the worker makes leaves claimed_by and claimed_at empty, so they name only a person's computer.
create or replace function file_search.record_chunk_vector(p_chunk_id uuid, p_embedding text, p_error text)
returns boolean language plpgsql volatile set search_path=pg_catalog as $$
begin
 update file_search.worker_claim set recorded_at=clock_timestamp()
 where claim_id=(select k.claim_id from file_search.worker_claim k
  where k.chunk_id=p_chunk_id and k.recorded_at is null order by k.claimed_at desc limit 1);
 if p_embedding is not null then
  update file_search.chunk set embedding=p_embedding::extensions.vector, state='embedded', embedded_at=clock_timestamp(), error=null,
   claimed_by=null, claimed_at=null
  where chunk_id=p_chunk_id and state='waiting';
 else
  update file_search.chunk set error=left(p_error, 2000), state=case when attempts>=5 then 'failed' else 'waiting' end
  where chunk_id=p_chunk_id and state='waiting';
 end if;
 return found;
end $$;
revoke all on function file_search.record_chunk_vector(uuid,text,text) from public, anon, authenticated;
create or replace function file_search.record_sentence_vector(p_sentence_id uuid, p_embedding text, p_error text)
returns boolean language plpgsql volatile set search_path=pg_catalog as $$
begin
 if p_embedding is not null then
  update file_search.chunk_sentence set embedding=p_embedding::extensions.vector, state='embedded', embedded_at=clock_timestamp(), error=null,
   claimed_by=null, claimed_at=null
  where sentence_id=p_sentence_id and state='waiting';
 else
  update file_search.chunk_sentence set error=left(p_error, 2000), state=case when attempts>=5 then 'failed' else 'waiting' end
  where sentence_id=p_sentence_id and state='waiting';
 end if;
 return found;
end $$;
revoke all on function file_search.record_sentence_vector(uuid,text,text) from public, anon, authenticated;

-- A chunk or sentence a person's computer holds keeps its claim's 10 minutes before it fails for good.
create or replace function file_search.expire_exhausted() returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare files integer; chunks integer; entities integer; sentences integer;
begin
 update file_search.file_version set state='failed', finished_at=clock_timestamp(),
  error=coalesce(error, 'No answer after five attempts'||file_search.last_problem(version_id, null))
 where state='waiting' and attempts>=5 and last_attempt_at<clock_timestamp()-interval '5 minutes';
 get diagnostics files=row_count;
 update file_search.chunk set state='failed', error=coalesce(error, 'No answer after five attempts'||file_search.last_problem(version_id, chunk_id))
 where state='waiting' and attempts>=5 and last_attempt_at<clock_timestamp()-interval '5 minutes' and not file_search.device_holds(claimed_at);
 get diagnostics chunks=row_count;
 update file_search.entity set state='failed', error=coalesce(error, 'No answer after five attempts')
 where state='waiting' and attempts>=5 and last_attempt_at<clock_timestamp()-interval '5 minutes';
 get diagnostics entities=row_count;
 update file_search.chunk_sentence set state='failed', error=coalesce(error, 'No answer after five attempts')
 where state='waiting' and attempts>=5 and last_attempt_at<clock_timestamp()-interval '5 minutes' and not file_search.device_holds(claimed_at);
 get diagnostics sentences=row_count;
 return files+chunks+entities+sentences;
end $$;

-- A person's computer makes the vectors of the chunks and sentences waiting in the buckets p_buckets names: the
-- project's own functions name the buckets the person may open and change files in. A claim takes up to p_limit, at most
-- 50, for that person, for 10 minutes: the chunks of each file's or record's current content, then the sentences of
-- chunks that have their vector. With p_object, a stored file's id, it takes only that file's. Each claim counts an
-- attempt, and a row tried five times fails. A row whose claim is older than 10 minutes waits again for anyone. Only a
-- file's parts are claimed: a record's text is read under the record's own grants, which a bucket does not follow, so
-- the worker makes a record's vectors.
create or replace function file_search.claim_for_device(p_claimant uuid, p_buckets text[], p_limit integer, p_object uuid default null)
returns table(kind text, id uuid, body text)
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer:=greatest(0, least(coalesce(p_limit, 50), 50)); got integer;
begin
 if p_claimant is null then raise exception 'A claim names who claims it' using errcode='22023'; end if;
 if n=0 or coalesce(cardinality(p_buckets), 0)=0 then return; end if;
 return query
 with picked as materialized (
  select w.chunk_id from file_search.chunk w
  where w.state='waiting' and w.attempts<5 and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at) and w.object_id is not null and (p_object is null or w.object_id=p_object)
   and exists (select 1 from file_search.file_version v
    where v.version_id=w.version_id and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets))
  order by w.chunk_id limit n for update of w skip locked),
 claimed as (
  update file_search.chunk c set attempts=c.attempts+1, last_attempt_at=clock_timestamp(), claimed_by=p_claimant, claimed_at=clock_timestamp()
  from picked p where c.chunk_id=p.chunk_id
  returning c.chunk_id, c.body)
 select 'chunk'::text, c.chunk_id, c.body from claimed c;
 get diagnostics got=row_count;
 n:=n-got;
 if n=0 then return; end if;
 return query
 with picked as materialized (
  select w.sentence_id from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
  where w.state='waiting' and w.attempts<5 and c.state='embedded' and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at) and (p_object is null or w.object_id=p_object)
   and exists (select 1 from file_search.file_version v
    where v.version_id=c.version_id and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets))
  order by w.chunk_id, w.ordinal limit n for update of w skip locked),
 claimed as (
  update file_search.chunk_sentence s set attempts=s.attempts+1, last_attempt_at=clock_timestamp(), claimed_by=p_claimant, claimed_at=clock_timestamp()
  from picked p where s.sentence_id=p.sentence_id
  returning s.sentence_id, s.body)
 select 'sentence'::text, c.sentence_id, c.body from claimed c;
end $$;

-- One claimed row's vector, as '[n,n,...]', or its error, kept only from the person who claimed it, while the claim
-- holds and while its bucket is still one p_buckets names. Any other person's, one whose claim is older than 10
-- minutes, a record's, and one outside those buckets, are refused, and so is a vector that is not 384 numbers of length 1, within
-- 0.001, as gte-small's normalised vectors are. The row keeps who made its vector in claimed_by and claimed_at, so a
-- wrong one can be traced and made again. Returns false for a claimed row that no longer waits, such as one whose file
-- was replaced. An error leaves the row claimed, so it waits 10 minutes before anyone tries it again, and fails it on
-- its fifth attempt.
create or replace function file_search.record_for_device(p_claimant uuid, p_buckets text[], p_kind text, p_id uuid, p_embedding text, p_error text)
returns boolean language plpgsql volatile set search_path=pg_catalog as $$
declare who uuid; at timestamptz; st text; b text; obj uuid; v extensions.vector;
begin
 if p_kind is null or p_kind not in ('chunk','sentence') then
  raise exception 'The kind is chunk or sentence, as the claim gave it' using errcode='22023'; end if;
 if (p_embedding is null)=(p_error is null) then
  raise exception 'Give the vector or the error, not both' using errcode='22023'; end if;
 if p_kind='chunk' then
  select c.claimed_by, c.claimed_at, c.state, f.bucket_id, c.object_id into who, at, st, b, obj
  from file_search.chunk c join file_search.file_version f on f.version_id=c.version_id where c.chunk_id=p_id for update of c;
 else
  select s.claimed_by, s.claimed_at, s.state, f.bucket_id, s.object_id into who, at, st, b, obj
  from file_search.chunk_sentence s join file_search.chunk c on c.chunk_id=s.chunk_id
  join file_search.file_version f on f.version_id=c.version_id where s.sentence_id=p_id for update of s;
 end if;
 if who is distinct from p_claimant or not file_search.device_holds(at) then
  raise exception 'Refused: this % is not claimed by you, or its claim is over 10 minutes old. Claim it again', p_kind using errcode='42501'; end if;
 if obj is null or not (b=any(coalesce(p_buckets, '{}'))) then
  raise exception 'Refused: you may no longer make vectors for the scope this % is in', p_kind using errcode='42501'; end if;
 if st<>'waiting' then return false; end if;
 if p_embedding is not null then
  begin
   v:=p_embedding::extensions.vector;
  exception when others then
   raise exception 'A vector is 384 numbers, as ''[n,n,...]''' using errcode='22023';
  end;
  if extensions.vector_dims(v)<>384 then
   raise exception 'A vector is 384 numbers, and this one has %', extensions.vector_dims(v) using errcode='22023'; end if;
  if abs(extensions.vector_norm(v)-1)>0.001 then
   raise exception 'A vector''s length is 1, within 0.001, as gte-small makes it, and this one''s is %', round(extensions.vector_norm(v)::numeric, 4) using errcode='22023'; end if;
 end if;
 if p_kind='chunk' then
  if v is not null then
   update file_search.chunk set embedding=v, state='embedded', embedded_at=clock_timestamp(), error=null where chunk_id=p_id;
  else
   update file_search.chunk set error=left(p_error, 2000), state=case when attempts>=5 then 'failed' else 'waiting' end where chunk_id=p_id;
  end if;
 else
  if v is not null then
   update file_search.chunk_sentence set embedding=v, state='embedded', embedded_at=clock_timestamp(), error=null where sentence_id=p_id;
  else
   update file_search.chunk_sentence set error=left(p_error, 2000), state=case when attempts>=5 then 'failed' else 'waiting' end where sentence_id=p_id;
  end if;
 end if;
 return true;
end $$;

-- How many chunks and sentences of the buckets' files wait for their vector, claimed or not: sentences of chunks that
-- wait or have their vector, since a failed chunk's sentences are never claimed. A record's wait for the worker.
create or replace function file_search.waiting_for_device(p_buckets text[]) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object(
  'chunks', (select count(*) from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
   where w.state='waiting' and w.attempts<5 and w.object_id is not null and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets)),
  'sentences', (select count(*) from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
   join file_search.file_version v on v.version_id=c.version_id
   where w.state='waiting' and w.attempts<5 and c.state in ('waiting','embedded') and v.state not in ('retired','purged')
    and v.bucket_id=any(p_buckets)))
$$;
revoke all on function file_search.claim_for_device(uuid,text[],integer,uuid),
 file_search.record_for_device(uuid,text[],text,uuid,text,text), file_search.waiting_for_device(text[]) from public, anon, authenticated;

-- Up to 50 claimed rows' vectors, each as '[n,n,...]' of 384 numbers, or the reasons they were not made, from the
-- person who claimed them, as record_for_device keeps one: p_rows is [{kind, id, embedding}] or [{kind, id, error}],
-- kind chunk or sentence. Each kind is recorded in one statement. A row record_for_device refuses is refused here
-- under the same rules, left as it is, and given with its problem and its file's bucket, for the caller to log: one
-- another person claimed, whose claim is older than 10 minutes or that no one claimed, a record's, or one whose bucket
-- p_buckets no longer names. A row that no longer waits is passed over. A vector that is not of unit length, as
-- gte-small's normalised vectors are, is kept as the reason it was refused. Gives each row's outcome: kept, failed,
-- refused or passed over. Rows that are not as described are refused whole, so a caller can record them one at a
-- time. Upgrade 0025-writes-in-batches.
create or replace function file_search.record_batch_for_device(p_claimant uuid, p_buckets text[], p_rows jsonb)
returns table(kind text, id uuid, outcome text, problem text, bucket text)
language plpgsql volatile set search_path=pg_catalog as $$
#variable_conflict use_column
declare
 -- Postgres repeats a pattern at most 255 times, so the 384 numbers are counted by their commas.
 shape constant text:='^\[[-+0-9.eE]+(,[-+0-9.eE]+)*\]$';
 uuid_shape constant text:='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
 too_long constant text:='fabrik refused the vector made on this computer: it is not of unit length, as gte-small makes it with normalising';
begin
 if p_claimant is null then raise exception 'A record names who claimed the rows' using errcode='22023'; end if;
 if jsonb_typeof(coalesce(p_rows, 'null'))<>'array' or jsonb_array_length(p_rows) not between 1 and 50 then
  raise exception 'Give 1 to 50 rows, as a list' using errcode='22023'; end if;
 if exists(select 1 from jsonb_array_elements(p_rows) x
   where jsonb_typeof(x)<>'object' or coalesce(x->>'kind', '') not in ('chunk','sentence')
    or coalesce(x->>'id', '') !~ uuid_shape
    or (coalesce(jsonb_typeof(x->'embedding'), '')='string')=(coalesce(jsonb_typeof(x->'error'), '')='string')
    or (jsonb_typeof(x->'embedding')='string' and (replace(x->>'embedding', ' ', '') !~ shape
     or length(x->>'embedding')-length(replace(x->>'embedding', ',', ''))<>383)))
  or (select count(*) from jsonb_array_elements(p_rows))<>(select count(distinct (x->>'kind', x->>'id')) from jsonb_array_elements(p_rows) x) then
  raise exception 'Each row is {kind, id, embedding} or {kind, id, error}, once: kind chunk or sentence, and the embedding 384 numbers as ''[n,n,...]''' using errcode='22023';
 end if;

 return query
 with r as (select (x->>'id')::uuid as id, replace(x->>'embedding', ' ', '') as emb, x->>'error' as err from jsonb_array_elements(p_rows) x where x->>'kind'='chunk'),
 l as materialized (select c.chunk_id, c.claimed_by, c.claimed_at, c.state, c.object_id, f.bucket_id
  from file_search.chunk c join file_search.file_version f on f.version_id=c.version_id
  where c.chunk_id in (select r.id from r) order by c.chunk_id for update of c),
 d as materialized (select r.id, r.emb, l.bucket_id, case
   when l.chunk_id is null or l.claimed_by is distinct from p_claimant or not file_search.device_holds(l.claimed_at) then 'claim'
   when l.object_id is null or not coalesce(l.bucket_id=any(coalesce(p_buckets, '{}')), false) then 'scope'
   when l.state<>'waiting' then 'passed over'
   when r.emb is not null and abs(extensions.vector_norm(r.emb::extensions.vector)-1)<=0.001 then 'kept' else 'failed' end as outcome,
   coalesce(r.err, too_long) as err from r left join l on l.chunk_id=r.id),
 u as (update file_search.chunk c set
   embedding=case when d.outcome='kept' then d.emb::extensions.vector else c.embedding end,
   state=case when d.outcome='kept' then 'embedded' when c.attempts>=5 then 'failed' else 'waiting' end,
   embedded_at=case when d.outcome='kept' then clock_timestamp() else c.embedded_at end,
   error=case when d.outcome='kept' then null else left(d.err, 2000) end
  from d where c.chunk_id=d.id and d.outcome in ('kept','failed') returning 1)
 select 'chunk'::text, d.id, case when d.outcome in ('claim','scope') then 'refused' else d.outcome end,
  case d.outcome when 'claim' then 'Refused: this chunk is not claimed by you, or its claim is over 10 minutes old. Claim it again'
   when 'scope' then 'Refused: you may no longer make vectors for the scope this chunk is in' end,
  d.bucket_id from d;

 return query
 with r as (select (x->>'id')::uuid as id, replace(x->>'embedding', ' ', '') as emb, x->>'error' as err from jsonb_array_elements(p_rows) x where x->>'kind'='sentence'),
 l as materialized (select s.sentence_id, s.claimed_by, s.claimed_at, s.state, s.object_id, f.bucket_id
  from file_search.chunk_sentence s join file_search.chunk c on c.chunk_id=s.chunk_id
  join file_search.file_version f on f.version_id=c.version_id
  where s.sentence_id in (select r.id from r) order by s.sentence_id for update of s),
 d as materialized (select r.id, r.emb, l.bucket_id, case
   when l.sentence_id is null or l.claimed_by is distinct from p_claimant or not file_search.device_holds(l.claimed_at) then 'claim'
   when l.object_id is null or not coalesce(l.bucket_id=any(coalesce(p_buckets, '{}')), false) then 'scope'
   when l.state<>'waiting' then 'passed over'
   when r.emb is not null and abs(extensions.vector_norm(r.emb::extensions.vector)-1)<=0.001 then 'kept' else 'failed' end as outcome,
   coalesce(r.err, too_long) as err from r left join l on l.sentence_id=r.id),
 u as (update file_search.chunk_sentence s set
   embedding=case when d.outcome='kept' then d.emb::extensions.vector else s.embedding end,
   state=case when d.outcome='kept' then 'embedded' when s.attempts>=5 then 'failed' else 'waiting' end,
   embedded_at=case when d.outcome='kept' then clock_timestamp() else s.embedded_at end,
   error=case when d.outcome='kept' then null else left(d.err, 2000) end
  from d where s.sentence_id=d.id and d.outcome in ('kept','failed') returning 1)
 select 'sentence'::text, d.id, case when d.outcome in ('claim','scope') then 'refused' else d.outcome end,
  case d.outcome when 'claim' then 'Refused: this sentence is not claimed by you, or its claim is over 10 minutes old. Claim it again'
   when 'scope' then 'Refused: you may no longer make vectors for the scope this sentence is in' end,
  d.bucket_id from d;
end $$;
revoke all on function file_search.record_batch_for_device(uuid,text[],jsonb) from public, anon, authenticated;

-- ===================================================================
-- The rows of connected systems' copies, from upgrade 0017-intake.
-- ===================================================================
-- A row's chunks name its source, object and key, and the SHA-256 of their text. A row's older chunks are superseded,
-- and a search leaves them out. A withheld chunk is a saved attachment's, of an email triage found suspect: it stays,
-- and is never searched, embedded or read for the graph.
alter table file_search.chunk add column if not exists row_source text, add column if not exists row_object text,
 add column if not exists row_key text, add column if not exists body_hash text,
 add column if not exists superseded boolean not null default false,
 add column if not exists withheld boolean not null default false;
create index if not exists chunk_row on file_search.chunk(row_source, row_object, row_key) where row_key is not null;

-- Marks superseded every chunk of each row a stored file's chunks hold, in the bucket p_bucket, except the chunks of the
-- newest copy still stored: the one stored last, then the one taken last. Returns how many chunks changed.
create or replace function file_search.settle_rows(p_bucket text, p_object_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 with keys as (
  select distinct c.row_source, c.row_object, c.row_key from file_search.file_version f
  join file_search.chunk c on c.version_id=f.version_id
  where f.object_id=p_object_id and c.row_key is not null),
 held as (
  select c.chunk_id, c.row_source, c.row_object, c.row_key, c.version_id, o.created_at, f.queued_at
  from keys k join file_search.chunk c on c.row_source=k.row_source and c.row_object=k.row_object and c.row_key=k.row_key
  join file_search.file_version f on f.version_id=c.version_id and f.bucket_id=p_bucket
  left join storage.objects o on o.id=f.object_id and f.state not in ('retired','purged')),
 newest as (
  select distinct on (h.row_source, h.row_object, h.row_key) h.row_source, h.row_object, h.row_key, h.version_id
  from held h where h.created_at is not null
  order by h.row_source, h.row_object, h.row_key, h.created_at desc, h.queued_at desc, h.version_id),
 settled as (
  select h.chunk_id, n.version_id is distinct from h.version_id as superseded from held h
  left join newest n on n.row_source=h.row_source and n.row_object=h.row_object and n.row_key=h.row_key)
 update file_search.chunk c set superseded=s.superseded from settled s
 where c.chunk_id=s.chunk_id and c.superseded is distinct from s.superseded;
 get diagnostics n=row_count;
 return n;
end $$;

-- Records the text of a copy of a connected system, a Parquet file under sources/ in an indexed bucket, as the intake
-- made it: p_sections is [{ordinal, place, body}], one per row, and p_chunks [{ordinal, place, body, section, row_key,
-- body_hash}]. The copy's current content gets an extracted version, read by the chunker the worker has now, and its
-- sentences wait for their vectors. A chunk whose body_hash matches an embedded chunk of the same row in the same bucket
-- takes that chunk's vector, and each of its sentences the vector of the same sentence there. The older chunks of each
-- row are then superseded. Taking the same content twice gives the version the first made. Only the intake calls it,
-- connected as postgres. Returns the version, how many chunks it holds, and how many took an earlier vector.
create or replace function file_search.take_rows(p_bucket text, p_name text, p_source text, p_object text, p_sections jsonb, p_chunks jsonb)
returns jsonb language plpgsql volatile set search_path=pg_catalog as $$
declare obj uuid; tag text; v file_search.file_version; n integer; reused integer;
begin
 if coalesce(btrim(p_source), '')='' or coalesce(btrim(p_object), '')='' then
  raise exception 'A copy''s rows name their source and object' using errcode='22023'; end if;
 if not (starts_with(coalesce(p_name, ''), 'sources/') and lower(p_name) like '%.parquet') then
  raise exception 'take_rows records a copy of a connected system, a Parquet file under sources/' using errcode='22023'; end if;
 if jsonb_typeof(coalesce(p_sections, 'null'))<>'array' or jsonb_typeof(coalesce(p_chunks, 'null'))<>'array' then
  raise exception 'A copy''s sections and chunks are lists' using errcode='22023'; end if;
 if not exists (select 1 from file_search.indexed_bucket b where b.bucket_id=p_bucket) then
  raise exception 'The bucket % is not indexed', p_bucket using errcode='22023'; end if;
 select o.id, coalesce(o.metadata->>'eTag', o.updated_at::text) into obj, tag from storage.objects o
 where o.bucket_id=p_bucket and o.name=p_name order by o.created_at desc limit 1;
 if obj is null then raise exception 'No file "%" in the bucket %', p_name, p_bucket using errcode='22023'; end if;
 select * into v from file_search.file_version f where f.object_id=obj and f.content_tag=tag for update;
 if v.version_id is not null then
  if v.state='purged' or not exists (select 1 from file_search.chunk c where c.version_id=v.version_id) then
   raise exception 'This copy''s text was recorded before and is gone: store the copy again' using errcode='55000'; end if;
  if v.state<>'extracted' then
   update file_search.file_version set state='extracted', error=null, finished_at=clock_timestamp() where version_id=v.version_id;
   perform file_search.settle_rows(p_bucket, obj);
  end if;
  return jsonb_build_object('version_id', v.version_id, 'chunks', (select count(*) from file_search.chunk c where c.version_id=v.version_id),
   'reused', 0, 'taken_before', true);
 end if;
 insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at, chunker)
 values (obj, tag, p_bucket, p_name, 'extracted', clock_timestamp(), file_search.current_chunker()) returning * into v;
 insert into file_search.section(version_id, object_id, ordinal, place, body)
 select v.version_id, obj, (x->>'ordinal')::integer, x->>'place', x->>'body' from jsonb_array_elements(p_sections) x;
 insert into file_search.chunk(version_id, object_id, ordinal, place, body, section_ordinal, row_source, row_object, row_key, body_hash)
 select v.version_id, obj, (x->>'ordinal')::integer, x->>'place', x->>'body', (x->>'section')::integer, p_source, p_object,
  nullif(x->>'row_key', ''), coalesce(nullif(x->>'body_hash', ''), encode(sha256(convert_to(x->>'body', 'UTF8')), 'hex'))
 from jsonb_array_elements(p_chunks) x;
 get diagnostics n=row_count;
 -- The same text of the same row, already embedded, gives its vector.
 update file_search.chunk c set embedding=o.embedding, state='embedded', embedded_at=clock_timestamp(), error=null
 from file_search.chunk o join file_search.file_version f on f.version_id=o.version_id and f.bucket_id=p_bucket
 where c.version_id=v.version_id and c.row_key is not null and o.row_source=c.row_source and o.row_object=c.row_object
  and o.row_key=c.row_key and o.body_hash=c.body_hash and o.version_id<>v.version_id and o.state='embedded' and o.embedding is not null;
 get diagnostics reused=row_count;
 perform file_search.split_sentences(v.version_id);
 update file_search.chunk_sentence s set embedding=e.embedding, state='embedded', embedded_at=clock_timestamp(), error=null
 from file_search.chunk c, file_search.chunk o, file_search.file_version f, file_search.chunk_sentence e
 where c.version_id=v.version_id and s.chunk_id=c.chunk_id and s.state='waiting' and c.state='embedded'
  and o.row_source=c.row_source and o.row_object=c.row_object and o.row_key=c.row_key and o.body_hash=c.body_hash
  and o.version_id<>v.version_id and f.version_id=o.version_id and f.bucket_id=p_bucket
  and e.chunk_id=o.chunk_id and e.body=s.body and e.state='embedded' and e.embedding is not null;
 perform file_search.settle_rows(p_bucket, obj);
 return jsonb_build_object('version_id', v.version_id, 'chunks', n, 'reused', reused);
end $$;
revoke all on function file_search.settle_rows(text,uuid), file_search.take_rows(text,text,text,text,jsonb,jsonb) from public, anon, authenticated;

-- A superseded chunk, an older copy's of a row, and a withheld one, a suspect email's attachment's, are never searched,
-- so neither they nor their sentences wait for a vector or a graph: the claims, the worker's views and the counts of
-- what waits leave them out.
create or replace view file_search.claimable_chunk with (security_invoker=true) as
 select w.* from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
 where w.state='waiting' and not w.superseded and not w.withheld and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait());
revoke all on file_search.claimable_chunk from public, anon, authenticated;

create or replace view file_search.claimable_sentence with (security_invoker=true) as
 select w.* from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
 join file_search.file_version v on v.version_id=c.version_id
 where w.state='waiting' and c.state='embedded' and not c.superseded and not c.withheld and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and coalesce(c.embedded_at, '-infinity')<clock_timestamp()-file_search.worker_wait();
revoke all on file_search.claimable_sentence from public, anon, authenticated;

create or replace function file_search.claim_chunks(p_limit integer, p_call bigint default null)
returns table(chunk_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 with picked as materialized (
  select w.chunk_id from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
  where w.state='waiting' and w.attempts<5 and not w.superseded and not w.withheld and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at) and v.state not in ('retired','purged')
   and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait())
  order by w.chunk_id limit greatest(1, least(p_limit, 50)) for update of w skip locked for share of v skip locked),
 claimed as (
  update file_search.chunk c set attempts=c.attempts+1, last_attempt_at=clock_timestamp()
  from picked p where c.chunk_id=p.chunk_id
  returning c.chunk_id, c.version_id, c.object_id, c.record_id, c.body),
 noted as (
  insert into file_search.worker_claim(call_id, version_id, chunk_id, object_id, record_id)
  select p_call, c.version_id, c.chunk_id, c.object_id, c.record_id from claimed c where p_call is not null)
 select c.chunk_id, c.body from claimed c
$$;
revoke all on function file_search.claim_chunks(integer,bigint) from public, anon, authenticated;

create or replace function file_search.claim_sentences(p_limit integer, p_chars integer)
returns table(sentence_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 with locked as materialized (
  select w.sentence_id, w.body, w.last_attempt_at, w.chunk_id, w.ordinal
  from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
  where w.state='waiting' and c.state='embedded' and not c.superseded and not c.withheld and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at)
   and coalesce(c.embedded_at, '-infinity')<clock_timestamp()-file_search.worker_wait()
  order by w.last_attempt_at nulls first, w.chunk_id, w.ordinal limit greatest(1, least(p_limit, 50))
  for update of w skip locked),
 picked as materialized (
  select l.sentence_id from (select l.sentence_id, row_number() over k as n, sum(length(l.body)) over k as total
   from locked l
   window k as (order by l.last_attempt_at nulls first, l.chunk_id, l.ordinal rows between unbounded preceding and current row)) l
  where l.n=1 or l.total<=p_chars)
 update file_search.chunk_sentence s set attempts=s.attempts+1, last_attempt_at=clock_timestamp()
 from picked p where s.sentence_id=p.sentence_id
 returning s.sentence_id, s.body
$$;
revoke all on function file_search.claim_sentences(integer,integer) from public, anon, authenticated;

create or replace function file_search.claim_for_device(p_claimant uuid, p_buckets text[], p_limit integer, p_object uuid default null)
returns table(kind text, id uuid, body text)
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer:=greatest(0, least(coalesce(p_limit, 50), 50)); got integer;
begin
 if p_claimant is null then raise exception 'A claim names who claims it' using errcode='22023'; end if;
 if n=0 or coalesce(cardinality(p_buckets), 0)=0 then return; end if;
 return query
 with picked as materialized (
  select w.chunk_id from file_search.chunk w
  where w.state='waiting' and w.attempts<5 and not w.superseded and not w.withheld and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at) and w.object_id is not null and (p_object is null or w.object_id=p_object)
   and exists (select 1 from file_search.file_version v
    where v.version_id=w.version_id and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets))
  order by w.chunk_id limit n for update of w skip locked),
 claimed as (
  update file_search.chunk c set attempts=c.attempts+1, last_attempt_at=clock_timestamp(), claimed_by=p_claimant, claimed_at=clock_timestamp()
  from picked p where c.chunk_id=p.chunk_id
  returning c.chunk_id, c.body)
 select 'chunk'::text, c.chunk_id, c.body from claimed c;
 get diagnostics got=row_count;
 n:=n-got;
 if n=0 then return; end if;
 return query
 with picked as materialized (
  select w.sentence_id from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
  where w.state='waiting' and w.attempts<5 and c.state='embedded' and not c.superseded and not c.withheld and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at) and (p_object is null or w.object_id=p_object)
   and exists (select 1 from file_search.file_version v
    where v.version_id=c.version_id and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets))
  order by w.chunk_id, w.ordinal limit n for update of w skip locked),
 claimed as (
  update file_search.chunk_sentence s set attempts=s.attempts+1, last_attempt_at=clock_timestamp(), claimed_by=p_claimant, claimed_at=clock_timestamp()
  from picked p where s.sentence_id=p.sentence_id
  returning s.sentence_id, s.body)
 select 'sentence'::text, c.sentence_id, c.body from claimed c;
end $$;

create or replace function file_search.waiting_for_device(p_buckets text[]) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object(
  'chunks', (select count(*) from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
   where w.state='waiting' and w.attempts<5 and not w.superseded and not w.withheld and w.object_id is not null and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets)),
  'sentences', (select count(*) from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
   join file_search.file_version v on v.version_id=c.version_id
   where w.state='waiting' and w.attempts<5 and c.state in ('waiting','embedded') and not c.superseded and not c.withheld and v.state not in ('retired','purged')
    and v.bucket_id=any(p_buckets)))
$$;

create or replace function file_search.graph_waiting(p_buckets text[]) returns table(chunk_id uuid, bucket_id text, name text, ordinal integer)
language sql stable set search_path=pg_catalog as $$
 with held as (select unnest(b.chunks) as chunk_id from file_search.graph_batch b where b.closed_at is null),
 latest as (
  select distinct on (f.object_id) f.version_id, f.object_id, f.state
  from file_search.file_version f where f.state not in ('retired','purged')
  order by f.object_id, f.queued_at desc)
 select c.chunk_id, o.bucket_id, o.name, c.ordinal
 from latest l join storage.objects o on o.id=l.object_id and o.bucket_id=any(p_buckets)
 join file_search.chunk c on c.version_id=l.version_id and not c.superseded and not c.withheld
 where l.state='extracted'
  and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)
  and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=c.chunk_id and t.state='failed')
  and not exists (select 1 from held h where h.chunk_id=c.chunk_id)
$$;

create or replace function file_search.unextracted(p_bucket text, p_limit integer) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare result jsonb;
begin
 if p_limit is null or p_limit not between 1 and 50 then raise exception 'Limit must be 1 through 50' using errcode='22023'; end if;
 with latest as (
  select distinct on (f.object_id) f.version_id, f.object_id, f.state
  from file_search.file_version f where f.state not in ('retired','purged')
  order by f.object_id, f.queued_at desc),
 files as (
  select l.version_id, l.state, o.name from latest l join storage.objects o on o.id=l.object_id where o.bucket_id=p_bucket),
 unread as (
  select c.chunk_id, c.ordinal, c.place, c.body, f.name, t.state as attempt_state, t.error,
   c.chunk_id in (select file_search.graph_held_chunks()) as held
  from file_search.chunk c join files f on f.version_id=c.version_id and f.state='extracted'
  left join file_search.chunk_extraction_attempt t on t.chunk_id=c.chunk_id
  where not c.superseded and not c.withheld and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)),
 waiting as (select * from unread where not held and attempt_state is distinct from 'failed'),
 page as (select * from waiting order by name, ordinal limit p_limit),
 failed as (select * from unread where attempt_state='failed' order by name, ordinal limit p_limit)
 select jsonb_build_object(
  'chunks', coalesce((select jsonb_agg(jsonb_build_object('chunk_id', p.chunk_id, 'file', p.name, 'place', p.place, 'text', p.body)
    order by p.name, p.ordinal) from page p), '[]'::jsonb),
  'waiting', (select count(*) from waiting),
  'in_batch', (select count(*) from unread where held),
  'failed', (select count(*) from unread where attempt_state='failed'),
  'failed_chunks', coalesce((select jsonb_agg(jsonb_build_object('chunk_id', x.chunk_id, 'file', x.name, 'place', x.place, 'text', x.body, 'error', x.error)
    order by x.name, x.ordinal) from failed x), '[]'::jsonb),
  'awaiting_text', (select count(*) from files where state='waiting'))
 into result;
 return result;
end $$;
revoke all on function file_search.claim_for_device(uuid,text[],integer,uuid), file_search.waiting_for_device(text[]),
 file_search.graph_waiting(text[]), file_search.unextracted(text,integer) from public, anon, authenticated;

-- ===================================================================
-- Files' text read on the computer of the person signed in, from upgrade 0018-text-on-the-device.
-- ===================================================================
-- A file's text is read first on the computer of a person signed in who may change files in its scope, as its vectors
-- are made, with file-search-worker's own reader, bundled for the computer. claim_text_for_device claims up to 20 waiting
-- files of at most 50 MB in the buckets the person may change files in, for 10 minutes, and record_text_for_device keeps
-- what that computer read, from the claimant alone, through record_file_text. Each version records who read it, in
-- read_by: device or worker. The worker's claim_files, and so has_work('extract'), takes a file only once it has waited
-- worker_wait(), an hour unless worker_settings sets another, and never one a computer's claim of the last 10 minutes
-- holds. A record's version waits for no one, since no computer reads a record. waiting_text_for_device counts the files
-- that wait in a person's buckets, stopping at 10,000.
alter table file_search.file_version
 add column if not exists claimed_by uuid,
 add column if not exists claimed_at timestamptz,
 add column if not exists read_by text check (read_by in ('device','worker')),
 add column if not exists device_claims smallint not null default 0;
create index if not exists file_version_claim on file_search.file_version(queued_at, version_id) where state='waiting' and attempts<5;

-- The files the worker's extract job may take now: as before, less those a computer's claim holds, and a file only once
-- it has waited worker_wait() for a computer. has_work('extract') reads it.
create or replace view file_search.claimable_file with (security_invoker=true) as
 select w.* from file_search.file_version w
 where w.state='waiting' and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and (w.object_id is null or w.queued_at<clock_timestamp()-file_search.worker_wait());
revoke all on file_search.claimable_file from public, anon, authenticated;

-- A version whose file is gone, or which a newer content has replaced, is retired unread. Both claims call it first.
create or replace function file_search.retire_unreadable() returns void
language sql volatile set search_path=pg_catalog as $$
 update file_search.file_version v set state='retired', finished_at=clock_timestamp(), error='The file is no longer in storage'
 where v.state='waiting' and v.object_id is not null and not exists(select 1 from storage.objects o where o.id=v.object_id);
 update file_search.file_version v set state='retired', finished_at=clock_timestamp(), error='A newer content replaced it'
 where v.state='waiting' and exists(select 1 from file_search.file_version n
  where n.object_id=v.object_id and n.queued_at>v.queued_at and n.state not in ('retired','purged'));
$$;

-- The worker's claim of files to read: a record's version at once, and a file only once it has waited worker_wait() for
-- a computer, and while no computer's claim of the last 10 minutes holds it.
create or replace function file_search.claim_files(p_limit integer, p_call bigint default null)
returns table(version_id uuid, bucket_id text, name text, record_text text)
language plpgsql volatile set search_path=pg_catalog as $$
#variable_conflict use_column
begin
 perform file_search.retire_unreadable();
 -- The rows are picked once, in a materialized step, then updated: a LIMIT ... SKIP LOCKED subquery inside the
 -- UPDATE can be planned to run again for each row, each run skipping the rows already locked and taking more.
 -- Each claim tests the columns of the rows it locks: once another run commits its claim of a row, the lock's
 -- recheck reads them as that run left them, and passes the row by. A view in a subquery is read as the
 -- statement began, and would let two runs take one row.
 return query
 with picked as materialized (
  select w.version_id from file_search.file_version w
  where w.state='waiting' and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at)
   and (w.object_id is null or w.queued_at<clock_timestamp()-file_search.worker_wait())
  order by w.queued_at limit greatest(1, least(p_limit, 20)) for update skip locked),
 claimed as (
  update file_search.file_version f set attempts=f.attempts+1, last_attempt_at=clock_timestamp()
  from picked p
  where f.version_id=p.version_id and (f.object_id is null or exists(select 1 from storage.objects o where o.id=f.object_id))
  returning f.version_id, f.object_id, f.record_id, f.bucket_id, f.name, f.body),
 noted as (
  insert into file_search.worker_claim(call_id, version_id, object_id, record_id)
  select p_call, c.version_id, c.object_id, c.record_id from claimed c where p_call is not null)
 select c.version_id, coalesce(o.bucket_id, c.bucket_id), coalesce(o.name, c.name), case when c.record_id is not null then coalesce(c.body, '') end
 from claimed c left join storage.objects o on o.id=c.object_id;
end $$;

-- A computer's claim of up to 20 waiting files, of at most 50 MB, in the buckets p_buckets names, oldest first, for 10
-- minutes, and with p_object that file alone. A file the worker tried in the last five minutes may still be claimed:
-- whichever text is recorded first is kept. A claim uses none of the file's five attempts, so a computer that stops
-- before it records leaves the file to the next computer, or to the worker after the wait. A failure it records uses one.
-- Computers claim a file three times at most, so none holds it from the worker past half an hour; a version read again
-- starts its count again. A record's version is never claimed: a bucket does not follow a record's own grants.
create or replace function file_search.claim_text_for_device(p_claimant uuid, p_buckets text[], p_limit integer, p_object uuid default null)
returns table(version_id uuid, object_id uuid, bucket_id text, name text, size bigint, mimetype text)
language plpgsql volatile set search_path=pg_catalog as $$
#variable_conflict use_column
declare n integer:=greatest(0, least(coalesce(p_limit, 5), 20));
begin
 if p_claimant is null then raise exception 'A claim names who claims it' using errcode='22023'; end if;
 if n=0 or coalesce(cardinality(p_buckets), 0)=0 then return; end if;
 perform file_search.retire_unreadable();
 return query
 with picked as materialized (
  select w.version_id from file_search.file_version w
  where w.state='waiting' and w.attempts<5 and not file_search.device_holds(w.claimed_at) and w.device_claims<3
   and (p_object is null or w.object_id=p_object)
   and exists (select 1 from storage.objects o where o.id=w.object_id and o.bucket_id=any(p_buckets)
    and coalesce((o.metadata->>'size')::bigint, 0)<=52428800)
  order by w.queued_at, w.version_id limit n for update of w skip locked),
 claimed as (
  update file_search.file_version f set claimed_by=p_claimant, claimed_at=clock_timestamp(), device_claims=f.device_claims+1
  from picked p where f.version_id=p.version_id
  returning f.version_id, f.object_id)
 select c.version_id, c.object_id, o.bucket_id, o.name, (o.metadata->>'size')::bigint, o.metadata->>'mimetype'
 from claimed c join storage.objects o on o.id=c.object_id;
end $$;

-- A file's text, read by the computer that claimed it, while the claim holds and while the file is still in the buckets
-- p_buckets names. p_outcome, p_chunks, p_error, p_sections and p_chunker are as the worker gives record_file_text, and
-- p_chunker is the computer's CHUNKER, which must be the chunker file search reads with now. Any other person's, one
-- whose claim is older than 10 minutes, and one whose file is not in those buckets, are refused, and so is text no
-- reader gives: over 100 MB, more than 50,000 chunks or sections, a chunk over 2,000 characters, a place over 500, or an
-- ordinal, or a chunk's section, that is not a number. Returns the chunks it kept, or 0 for a version that no longer
-- waits, such as one the worker read first.
create or replace function file_search.record_text_for_device(p_claimant uuid, p_buckets text[], p_version_id uuid, p_outcome text,
 p_chunks jsonb, p_error text, p_sections jsonb, p_chunker smallint)
returns integer language plpgsql volatile set search_path=pg_catalog as $$
declare f file_search.file_version; n integer;
begin
 if p_chunker is distinct from file_search.current_chunker() then
  raise exception 'The text was cut by chunker %, and file search reads with chunker %: update the fabrik plugin', p_chunker, file_search.current_chunker() using errcode='22023'; end if;
 if p_outcome='extracted' and (jsonb_typeof(coalesce(p_chunks, 'null'))<>'array' or jsonb_typeof(coalesce(p_sections, 'null'))<>'array') then
  raise exception 'Extracted text gives its chunks and sections as lists' using errcode='22023'; end if;
 if octet_length(coalesce(p_chunks::text, ''))+octet_length(coalesce(p_sections::text, ''))>104857600
  or jsonb_array_length(coalesce(case when jsonb_typeof(p_chunks)='array' then p_chunks end, '[]'))>50000
  or jsonb_array_length(coalesce(case when jsonb_typeof(p_sections)='array' then p_sections end, '[]'))>50000
  or exists(select 1 from jsonb_array_elements(case when jsonb_typeof(p_sections)='array' then p_sections else '[]' end) x
   where length(coalesce(x->>'place', ''))>500 or jsonb_typeof(x->'ordinal')<>'number')
  or exists(select 1 from jsonb_array_elements(case when jsonb_typeof(p_chunks)='array' then p_chunks else '[]' end) x
   where length(coalesce(x->>'body', ''))>2000 or length(coalesce(x->>'place', ''))>500 or jsonb_typeof(x->'ordinal')<>'number' or jsonb_typeof(x->'section')<>'number') then
  raise exception 'This is not text the reader gives: at most 100 MB, 50,000 chunks and 50,000 sections, each chunk at most 2,000 characters, each place at most 500, with a number for each ordinal and a chunk''s section' using errcode='22023'; end if;
 select * into f from file_search.file_version where version_id=p_version_id for update;
 if f.version_id is null or f.claimed_by is distinct from p_claimant or not file_search.device_holds(f.claimed_at) then
  raise exception 'Refused: this file is not claimed by you, or its claim is over 10 minutes old. Claim it again' using errcode='42501'; end if;
 if not exists(select 1 from storage.objects o where o.id=f.object_id and o.bucket_id=any(coalesce(p_buckets, '{}'))) then
  raise exception 'Refused: you may no longer read this file for search' using errcode='42501'; end if;
 if f.state<>'waiting' then return 0; end if;
 -- A failure the computer records uses one of the file's five attempts, as the worker's claim does.
 if p_outcome='failed' then update file_search.file_version set attempts=attempts+1, last_attempt_at=clock_timestamp() where version_id=p_version_id; end if;
 n:=file_search.record_file_text(p_version_id, p_outcome, p_chunks, p_error, p_sections, p_chunker);
 update file_search.file_version set read_by='device' where version_id=p_version_id and state<>'waiting';
 return n;
end $$;

-- How many files wait to be read in the buckets p_buckets names, stopping at 10,000, with at_least true when it stopped.
create or replace function file_search.waiting_text_for_device(p_buckets text[]) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare cap constant integer:=10000; n integer;
begin
 select count(*) into n from (select 1 from file_search.file_version w join storage.objects o on o.id=w.object_id
  where w.state='waiting' and w.attempts<5 and w.device_claims<3 and o.bucket_id=any(coalesce(p_buckets, '{}')) limit cap+1) x;
 return jsonb_build_object('files', least(n, cap), 'at_least', n>cap);
end $$;

-- A version's text keeps who read it: the worker, unless a computer recorded it.
create or replace function file_search.mark_worker_read() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if new.state<>'waiting' and old.state='waiting' and new.read_by is null and new.state not in ('retired','purged') then new.read_by:='worker'; end if;
 -- A version read again, as requeue_stale makes it, waits with no reader and no claim.
 if new.state='waiting' and old.state<>'waiting' then new.read_by:=null; new.claimed_by:=null; new.claimed_at:=null; new.device_claims:=0; end if;
 return new;
end $$;
drop trigger if exists file_version_read_by on file_search.file_version;
create trigger file_version_read_by before update of state on file_search.file_version
 for each row execute function file_search.mark_worker_read();

revoke all on function file_search.retire_unreadable(), file_search.claim_files(integer,bigint),
 file_search.claim_text_for_device(uuid,text[],integer,uuid),
 file_search.record_text_for_device(uuid,text[],uuid,text,jsonb,text,jsonb,smallint),
 file_search.waiting_text_for_device(text[]), file_search.mark_worker_read() from public, anon, authenticated;

-- How far along file search's work is, for fabrik_work_status: files waiting for their text, parts and sentences
-- waiting for their vectors, and parts waiting to be read for connections, with what each did in the last hour. Upgrade
-- 0020-work-tally. Only files are counted: a record's parts have no file, and wait for no one.

-- A part keeps graph_read, true once chunk_extraction holds it, so a count of the parts still waiting to be read for
-- connections reads those parts alone, never every version.
alter table file_search.chunk add column if not exists graph_read boolean not null default false;
-- A part's graph_read follows chunk_extraction: true once its entities and relations are saved, false again while a
-- replacement takes them away.
create or replace function file_search.chunk_graph_read() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='INSERT' then
  update file_search.chunk set graph_read=true where chunk_id=new.chunk_id and not graph_read;
 else
  update file_search.chunk set graph_read=false where chunk_id=old.chunk_id and graph_read;
 end if;
 return null;
end $$;
revoke all on function file_search.chunk_graph_read() from public, anon, authenticated;
drop trigger if exists chunk_graph_read on file_search.chunk_extraction;
create trigger chunk_graph_read after insert or delete on file_search.chunk_extraction
 for each row execute function file_search.chunk_graph_read();
create index if not exists chunk_graph_waiting on file_search.chunk(version_id) include (chunk_id)
 where not graph_read and not superseded and not withheld;

-- A sentence is held while its part is superseded, withheld or failed: no claim takes it, and it waits for nothing.
-- held keeps that on the sentence itself, so the running counts below read whether a sentence waits from the sentence
-- alone, never from its part. A waiting sentence's part is never retired, since a part and its waiting sentences are
-- retired together.
alter table file_search.chunk_sentence add column if not exists held boolean not null default false;
-- The claim views select a part's and a sentence's every column, which Postgres fixes when a view is made, so they are
-- made again to carry graph_read and held. Upgrade 0020-work-tally.
create or replace view file_search.claimable_chunk with (security_invoker=true) as
 select w.* from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
 where w.state='waiting' and not w.superseded and not w.withheld and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait());
revoke all on file_search.claimable_chunk from public, anon, authenticated;

create or replace view file_search.claimable_sentence with (security_invoker=true) as
 select w.* from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
 join file_search.file_version v on v.version_id=c.version_id
 where w.state='waiting' and c.state='embedded' and not c.superseded and not c.withheld and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and coalesce(c.embedded_at, '-infinity')<clock_timestamp()-file_search.worker_wait();
revoke all on file_search.claimable_sentence from public, anon, authenticated;
-- A part's sentences follow it: held while it is superseded, withheld or failed, and not held again when it is not.
-- It runs as its owner, since the functions that supersede, withhold or fail a part run as other roles.
create or replace function file_search.sentence_held() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 update file_search.chunk_sentence set held=(new.superseded or new.withheld or new.state='failed')
 where chunk_id=new.chunk_id and held is distinct from (new.superseded or new.withheld or new.state='failed');
 return null;
end $$;
drop trigger if exists sentence_held on file_search.chunk;
create trigger sentence_held after update of superseded, withheld, state on file_search.chunk
 for each row when ((old.superseded or old.withheld or old.state='failed') is distinct from (new.superseded or new.withheld or new.state='failed'))
 execute function file_search.sentence_held();
revoke all on function file_search.sentence_held() from public, anon, authenticated;
-- A sentence inserted by any other writer takes its part's held once its statement ends: held while the part is
-- superseded, withheld or failed, and not held otherwise, whatever the insert gave, as the row trigger it replaces set
-- it. One update for the statement's sentences whose held differs from their part's, and none when none does, in place
-- of a trigger that read each sentence's part again. Upgrade 0025-writes-in-batches.
create or replace function file_search.sentences_held_at_insert() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select 1 from new_rows n join file_search.chunk c on c.chunk_id=n.chunk_id
   where n.held is distinct from (c.superseded or c.withheld or c.state='failed')) then
  update file_search.chunk_sentence s set held=(c.superseded or c.withheld or c.state='failed')
   from new_rows n join file_search.chunk c on c.chunk_id=n.chunk_id
   where s.sentence_id=n.sentence_id and n.held is distinct from (c.superseded or c.withheld or c.state='failed');
 end if;
 return null;
end $$;
drop trigger if exists sentences_held_at_insert on file_search.chunk_sentence;
create trigger sentences_held_at_insert after insert on file_search.chunk_sentence
 referencing new table as new_rows for each statement execute function file_search.sentences_held_at_insert();
revoke all on function file_search.sentences_held_at_insert() from public, anon, authenticated;

-- The files waiting for their text, and those read in the last hour, by bucket.
create index if not exists file_version_work_waiting on file_search.file_version(bucket_id) include (claimed_at, claimed_by)
 where state='waiting' and attempts<5 and object_id is not null;
create index if not exists file_version_work_done on file_search.file_version(finished_at) include (bucket_id)
 where state in ('extracted','no_text','unsupported') and object_id is not null;

-- Each file's parts, sentences and parts waiting to be read for connections, as of the changes settle_work has folded
-- in.
create table if not exists file_search.work_tally (
 object_id uuid not null,
 kind text not null check (kind in ('parts','sentences','connections','chunks','entity_mentions','relation_mentions')),
 waiting bigint not null default 0,
 primary key (object_id, kind)
);
create index if not exists work_tally_waiting on file_search.work_tally(kind, object_id) include (waiting) where waiting<>0;

-- Each statement's difference to a file's tally: waiting is the change in what waits, done what it finished, and
-- claimed_by the computer's actor that claimed what still waits. A computer records each vector in a call of its own,
-- so a file's changes come one row a vector. settle_work folds each into work_tally within a minute or two, and keeps
-- what was done and who claimed it as one settled row a file, kind and minute, for the last hour's counts. recheck
-- marks a count of a file's connections that a version's change made, which settle_work makes again once the
-- statements that ran beside it have ended.
create table if not exists file_search.work_change (
 at timestamptz not null default clock_timestamp(),
 object_id uuid not null,
 kind text not null check (kind in ('parts','sentences','connections','chunks','entity_mentions','relation_mentions')),
 waiting integer not null default 0,
 done integer not null default 0,
 claimed_by uuid,
 settled boolean not null default false,
 recheck boolean not null default false
);
create index if not exists work_change_at on file_search.work_change(at) where not settled;
create index if not exists work_change_settled on file_search.work_change(at) where settled;
create index if not exists work_change_waiting on file_search.work_change(kind, object_id) include (waiting) where waiting<>0;
create index if not exists work_change_done on file_search.work_change(kind, at) include (object_id, done) where done<>0;
create index if not exists work_change_claim on file_search.work_change(kind, at) include (object_id, claimed_by)
 where claimed_by is not null;
alter table file_search.work_tally enable row level security;
alter table file_search.work_change enable row level security;
revoke all on file_search.work_tally, file_search.work_change from public, anon, authenticated;

-- Whether a version's parts wait to be read for connections: it is extracted, and no newer version of its file waits
-- or was read.
create or replace function file_search.work_version_ok(p_version_id uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
 select exists (select 1 from file_search.file_version f where f.version_id=p_version_id and f.state='extracted'
  and not exists (select 1 from file_search.file_version n
   where n.object_id=f.object_id and n.queued_at>f.queued_at and n.state not in ('retired','purged')))
$$;
revoke all on function file_search.work_version_ok(uuid) from public, anon, authenticated;

-- How many of each file's parts wait to be read for connections now, counted from its parts: those of its latest
-- version, once extracted, not yet read, not superseded or withheld, and whose read has not failed.
create or replace function file_search.work_connections(p_objects uuid[]) returns table(object_id uuid, waiting bigint)
language sql stable set search_path=pg_catalog as $$
 select g.id, count(c.chunk_id) from unnest(p_objects) g(id)
 left join lateral (select v.version_id, v.state from file_search.file_version v
  where v.object_id=g.id and v.state not in ('retired','purged') order by v.queued_at desc limit 1) l on l.state='extracted'
 left join file_search.chunk c on c.version_id=l.version_id and not c.graph_read and not c.superseded and not c.withheld
  and not exists (select 1 from file_search.chunk_extraction_attempt a where a.chunk_id=c.chunk_id and a.state='failed')
 where g.id is not null
 group by g.id
$$;
revoke all on function file_search.work_connections(uuid[]) from public, anon, authenticated;

-- Sets each file's connections tally to what its parts give now, with one change of the difference. A version's
-- state or a new version changes which parts wait, all of a file's at once. A statement beside it, not yet committed,
-- such as the graph reader saving one of the file's parts, can leave the tally off by what that statement changed, so
-- with p_recheck each file gets a change marked recheck, even of nothing, and settle_work counts the file again once
-- that change is a minute old.
create or replace function file_search.work_recount_connections(p_objects uuid[], p_recheck boolean default false) returns void
language sql volatile set search_path=pg_catalog as $$
 insert into file_search.work_change(object_id, kind, waiting, recheck)
 select w.object_id, 'connections', (w.waiting-coalesce(t.n,0))::integer, p_recheck
 from file_search.work_connections(p_objects) w
 left join lateral (select sum(x.n) as n from (
   select k.waiting as n from file_search.work_tally k where k.object_id=w.object_id and k.kind='connections'
   union all
   select c.waiting from file_search.work_change c where c.object_id=w.object_id and c.kind='connections' and c.waiting<>0) x) t on true
 where w.waiting<>coalesce(t.n,0) or p_recheck
$$;
revoke all on function file_search.work_recount_connections(uuid[], boolean) from public, anon, authenticated;

-- Parts: what waits for a vector, what was embedded, who claimed what waits, what waits to be read for connections,
-- and who claimed what waits to be read for connections, from 0026-connections-on-the-device. A record's parts, which
-- have no file, are left out.
create or replace function file_search.chunk_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if tg_op='INSERT' then
  insert into file_search.work_change(object_id, kind, waiting, done)
  select d.object_id, d.kind, d.waiting, d.done from (
   select n.object_id, 'parts' as kind,
    (count(*) filter (where n.state='waiting' and n.attempts<5 and not n.superseded and not n.withheld))::integer as waiting,
    (count(*) filter (where n.state='embedded' and n.embedded_at is not null))::integer as done
   from new_rows n where n.object_id is not null group by n.object_id
   union all
   select n.object_id, 'connections', count(*)::integer, 0
   from new_rows n join (select distinct r.version_id from new_rows r where r.object_id is not null) v on v.version_id=n.version_id
   where n.object_id is not null and not n.graph_read and not n.superseded and not n.withheld and file_search.work_version_ok(v.version_id)
   group by n.object_id) d
  where d.waiting<>0 or d.done<>0;
 elsif tg_op='DELETE' then
  insert into file_search.work_change(object_id, kind, waiting)
  select o.object_id, 'parts', -n::integer from (
   select o.object_id, count(*) filter (where o.state='waiting' and o.attempts<5 and not o.superseded and not o.withheld) as n
   from old_rows o where o.object_id is not null group by o.object_id) o
  where o.n<>0;
  -- A deleted part's failed read is deleted before this runs, so which parts waited to be read for connections is no
  -- longer known from the rows: the files' connections are counted again from the parts left.
  perform file_search.work_recount_connections(array(select distinct o.object_id from old_rows o where o.object_id is not null), true);
 else
  with ch as (
   select n.object_id, n.version_id, n.chunk_id, n.claimed_by, n.claimed_at, o.claimed_at as was_claimed_at,
    n.graph_claimed_by, n.graph_claimed_at, o.graph_claimed_at as was_graph_claimed_at,
    (o.state='waiting' and o.attempts<5 and not o.superseded and not o.withheld) as was_waiting,
    (n.state='waiting' and n.attempts<5 and not n.superseded and not n.withheld) as waiting,
    (not o.graph_read and not o.superseded and not o.withheld) as was_graph,
    (not n.graph_read and not n.superseded and not n.withheld) as graph,
    (n.state='embedded' and n.embedded_at is not null
     and (o.state<>'embedded' or o.embedded_at is distinct from n.embedded_at)) as done
   from old_rows o join new_rows n on n.chunk_id=o.chunk_id where n.object_id is not null)
  insert into file_search.work_change(object_id, kind, waiting, done, claimed_by)
  select d.object_id, d.kind, d.waiting, d.done, d.claimed_by from (
   select c.object_id, 'parts' as kind,
    (count(*) filter (where c.waiting and not c.was_waiting)-count(*) filter (where c.was_waiting and not c.waiting))::integer as waiting,
    (count(*) filter (where c.done))::integer as done, null::uuid as claimed_by
   from ch c where c.waiting<>c.was_waiting or c.done group by c.object_id
   union all
   select c.object_id, 'parts', 0, 0, c.claimed_by from ch c
   where c.waiting and c.claimed_by is not null and c.claimed_at is distinct from c.was_claimed_at
   group by c.object_id, c.claimed_by
   union all
   select c.object_id, 'connections',
    (count(*) filter (where c.graph)-count(*) filter (where c.was_graph))::integer, 0, null::uuid
   from ch c join (select distinct x.version_id from ch x where x.graph<>x.was_graph) v on v.version_id=c.version_id
   where c.graph<>c.was_graph and file_search.work_version_ok(v.version_id)
    and not exists (select 1 from file_search.chunk_extraction_attempt a where a.chunk_id=c.chunk_id and a.state='failed')
   group by c.object_id
   union all
   select c.object_id, 'connections', 0, 0, c.graph_claimed_by from ch c
   where c.graph and c.graph_claimed_by is not null and c.graph_claimed_at is distinct from c.was_graph_claimed_at
   group by c.object_id, c.graph_claimed_by) d
  where d.waiting<>0 or d.done<>0 or d.claimed_by is not null;
 end if;
 return null;
end $$;
revoke all on function file_search.chunk_work() from public, anon, authenticated;
drop trigger if exists chunk_work_insert on file_search.chunk;
drop trigger if exists chunk_work_update on file_search.chunk;
drop trigger if exists chunk_work_delete on file_search.chunk;
create trigger chunk_work_insert after insert on file_search.chunk
 referencing new table as new_rows for each statement execute function file_search.chunk_work();
create trigger chunk_work_update after update on file_search.chunk
 referencing old table as old_rows new table as new_rows for each statement execute function file_search.chunk_work();
create trigger chunk_work_delete after delete on file_search.chunk
 referencing old table as old_rows for each statement execute function file_search.chunk_work();

-- Sentences: what waits for a vector, what was embedded, and who claimed what waits.
create or replace function file_search.sentence_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if tg_op='INSERT' then
  insert into file_search.work_change(object_id, kind, waiting, done)
  select d.object_id, 'sentences', d.waiting, d.done from (
   select n.object_id, (count(*) filter (where n.state='waiting' and n.attempts<5 and not n.held))::integer as waiting,
    (count(*) filter (where n.state='embedded' and n.embedded_at is not null))::integer as done
   from new_rows n group by n.object_id) d
  where d.waiting<>0 or d.done<>0;
 elsif tg_op='DELETE' then
  insert into file_search.work_change(object_id, kind, waiting)
  select d.object_id, 'sentences', -d.n from (
   select o.object_id, (count(*) filter (where o.state='waiting' and o.attempts<5 and not o.held))::integer as n
   from old_rows o group by o.object_id) d
  where d.n<>0;
 else
  with ch as (
   select n.object_id, n.claimed_by, n.claimed_at, o.claimed_at as was_claimed_at,
    (o.state='waiting' and o.attempts<5 and not o.held) as was_waiting,
    (n.state='waiting' and n.attempts<5 and not n.held) as waiting,
    (n.state='embedded' and n.embedded_at is not null
     and (o.state<>'embedded' or o.embedded_at is distinct from n.embedded_at)) as done
   from old_rows o join new_rows n on n.sentence_id=o.sentence_id)
  insert into file_search.work_change(object_id, kind, waiting, done, claimed_by)
  select d.object_id, 'sentences', d.waiting, d.done, d.claimed_by from (
   select c.object_id,
    (count(*) filter (where c.waiting and not c.was_waiting)-count(*) filter (where c.was_waiting and not c.waiting))::integer as waiting,
    (count(*) filter (where c.done))::integer as done, null::uuid as claimed_by
   from ch c where c.waiting<>c.was_waiting or c.done group by c.object_id
   union all
   select c.object_id, 0, 0, c.claimed_by from ch c
   where c.waiting and c.claimed_by is not null and c.claimed_at is distinct from c.was_claimed_at
   group by c.object_id, c.claimed_by) d
  where d.waiting<>0 or d.done<>0 or d.claimed_by is not null;
 end if;
 return null;
end $$;
revoke all on function file_search.sentence_work() from public, anon, authenticated;
drop trigger if exists sentence_work_insert on file_search.chunk_sentence;
drop trigger if exists sentence_work_update on file_search.chunk_sentence;
drop trigger if exists sentence_work_delete on file_search.chunk_sentence;
create trigger sentence_work_insert after insert on file_search.chunk_sentence
 referencing new table as new_rows for each statement execute function file_search.sentence_work();
create trigger sentence_work_update after update on file_search.chunk_sentence
 referencing old table as old_rows new table as new_rows for each statement execute function file_search.sentence_work();
create trigger sentence_work_delete after delete on file_search.chunk_sentence
 referencing old table as old_rows for each statement execute function file_search.sentence_work();

-- Versions: a new version, a version read, retired or brought back changes which of a file's parts wait to be read
-- for connections, and which version's parts and mentions its tally counts, so both are counted again from its parts.
create or replace function file_search.version_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare objs uuid[];
begin
 if tg_op='INSERT' then
  objs:=array(select distinct n.object_id from new_rows n where n.object_id is not null);
 elsif tg_op='DELETE' then
  objs:=array(select distinct o.object_id from old_rows o where o.object_id is not null);
 else
  objs:=array(select distinct n.object_id from old_rows o join new_rows n on n.version_id=o.version_id
   where n.object_id is not null and (o.state, o.queued_at) is distinct from (n.state, n.queued_at));
 end if;
 if cardinality(objs)>0 then
  perform file_search.work_recount_connections(objs, true);
  perform file_search.work_recount_graph(objs);
 end if;
 return null;
end $$;
revoke all on function file_search.version_work() from public, anon, authenticated;
drop trigger if exists version_work_insert on file_search.file_version;
drop trigger if exists version_work_update on file_search.file_version;
drop trigger if exists version_work_delete on file_search.file_version;
create trigger version_work_insert after insert on file_search.file_version
 referencing new table as new_rows for each statement execute function file_search.version_work();
create trigger version_work_update after update on file_search.file_version
 referencing old table as old_rows new table as new_rows for each statement execute function file_search.version_work();
create trigger version_work_delete after delete on file_search.file_version
 referencing old table as old_rows for each statement execute function file_search.version_work();

-- A part whose read failed waits to be read for connections no more, and waits again once that failure is gone. A
-- trigger reads only the transition tables its own event gives, so each event has its own function.
create or replace function file_search.attempt_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 with ch as (
  select coalesce(n.chunk_id, o.chunk_id) as chunk_id,
   (coalesce(n.state='failed',false)::integer-coalesce(o.state='failed',false)::integer) as failed
  from (select * from new_rows) n full join (select * from old_rows) o on o.chunk_id=n.chunk_id)
 insert into file_search.work_change(object_id, kind, waiting)
 select k.object_id, 'connections', -sum(c.failed)::integer
 from ch c join file_search.chunk k on k.chunk_id=c.chunk_id
 where c.failed<>0 and k.object_id is not null and not k.graph_read and not k.superseded and not k.withheld
  and file_search.work_version_ok(k.version_id)
 group by k.object_id having sum(c.failed)<>0;
 return null;
end $$;
create or replace function file_search.attempt_work_insert() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 insert into file_search.work_change(object_id, kind, waiting)
 select k.object_id, 'connections', -count(*)::integer
 from new_rows n join file_search.chunk k on k.chunk_id=n.chunk_id
 where n.state='failed' and k.object_id is not null and not k.graph_read and not k.superseded and not k.withheld
  and file_search.work_version_ok(k.version_id)
 group by k.object_id;
 return null;
end $$;
create or replace function file_search.attempt_work_delete() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 insert into file_search.work_change(object_id, kind, waiting)
 select k.object_id, 'connections', count(*)::integer
 from old_rows o join file_search.chunk k on k.chunk_id=o.chunk_id
 where o.state='failed' and k.object_id is not null and not k.graph_read and not k.superseded and not k.withheld
  and file_search.work_version_ok(k.version_id)
 group by k.object_id;
 return null;
end $$;
revoke all on function file_search.attempt_work(), file_search.attempt_work_insert(), file_search.attempt_work_delete()
 from public, anon, authenticated;
drop trigger if exists attempt_work_insert on file_search.chunk_extraction_attempt;
drop trigger if exists attempt_work_update on file_search.chunk_extraction_attempt;
drop trigger if exists attempt_work_delete on file_search.chunk_extraction_attempt;
create trigger attempt_work_insert after insert on file_search.chunk_extraction_attempt
 referencing new table as new_rows for each statement execute function file_search.attempt_work_insert();
create trigger attempt_work_update after update on file_search.chunk_extraction_attempt
 referencing old table as old_rows new table as new_rows for each statement execute function file_search.attempt_work();
create trigger attempt_work_delete after delete on file_search.chunk_extraction_attempt
 referencing old table as old_rows for each statement execute function file_search.attempt_work_delete();

-- Each part read for connections counts as done in the hour it was saved.
create or replace function file_search.extraction_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 insert into file_search.work_change(object_id, kind, done)
 select n.object_id, 'connections', count(*)::integer from new_rows n group by n.object_id;
 return null;
end $$;
revoke all on function file_search.extraction_work() from public, anon, authenticated;
drop trigger if exists extraction_work_insert on file_search.chunk_extraction;
create trigger extraction_work_insert after insert on file_search.chunk_extraction
 referencing new table as new_rows for each statement execute function file_search.extraction_work();

-- Folds the changes into each file's tally, at most 10,000 a run, oldest first, once each is a minute old, through
-- work_change_at alone: with sequential scans on, the planner reads the whole table once most changes are old. What
-- each change did and who claimed it stay for the last hour's counts as one settled row a file, kind and minute, and
-- each claim's latest time a file, kind and computer for ten minutes. Each file whose connections a version's change
-- counted again has its connections, parts and mentions counted again now, once the statements beside that count have
-- ended. Settled rows older than an hour are deleted, at most 10,000 a run, through work_change_settled. The schedule
-- runs it each minute. A computer records each vector in a call of its own, so a run folds far more than the hundreds
-- of changes a busy minute makes. Upgrades 0020-work-tally and 0027-graph-tally.
create or replace function file_search.settle_work() returns integer
language plpgsql volatile security definer set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare n integer; m integer; objs uuid[]; hour timestamptz:=clock_timestamp()-interval '1 hour';
begin
 with gone as (
  delete from file_search.work_change w where w.ctid=any(array(
   select x.ctid from file_search.work_change x where not x.settled and x.at<clock_timestamp()-interval '1 minute'
   order by x.at limit 10000))
  returning w.at, w.object_id, w.kind, w.waiting, w.done, w.claimed_by, w.recheck),
 folded as (
  insert into file_search.work_tally as t(object_id, kind, waiting)
  select g.object_id, g.kind, sum(g.waiting) from gone g where g.waiting<>0 group by g.object_id, g.kind
  on conflict (object_id, kind) do update set waiting=t.waiting+excluded.waiting returning 1),
 kept as (
  insert into file_search.work_change(at, object_id, kind, done, settled)
  select date_trunc('minute', g.at), g.object_id, g.kind, sum(g.done), true from gone g
  where g.done<>0 and g.at>=date_trunc('minute', hour) group by 1, 2, 3
  returning 1),
 claims as (
  insert into file_search.work_change(at, object_id, kind, claimed_by, settled)
  select max(g.at), g.object_id, g.kind, g.claimed_by, true from gone g
  where g.claimed_by is not null and g.at>=clock_timestamp()-interval '10 minutes' group by g.object_id, g.kind, g.claimed_by
  returning 1),
 again as (select coalesce(array_agg(distinct g.object_id), '{}') as objs from gone g where g.recheck)
 select (select count(*) from gone), (select a.objs from again a) into n, objs;
 if cardinality(objs)>0 then
  perform file_search.work_recount_connections(objs);
  perform file_search.work_recount_graph(objs);
 end if;
 with old as (
  delete from file_search.work_change w where w.ctid=any(array(
   select x.ctid from file_search.work_change x where x.settled and x.at<hour order by x.at limit 10000))
  returning 1)
 select count(*) into m from old;
 return n+m;
end $$;
revoke all on function file_search.settle_work() from public, anon, authenticated;

-- How much of file search's work waits, and how much was done in the last hour, in the buckets named, for
-- fabrik_work_status. Files waiting for their text are counted from their versions, through file_version_work_waiting
-- and file_version_work_done. Parts, sentences and parts waiting to be read for connections, in p_graph_buckets, are
-- counted from work_tally and the last hour's work_change, file by file, never from the parts and sentences
-- themselves, which change every minute while vectors are made and were read from disk when the cache was cold. Each
-- count stops at 100,000, with at_least true when it stopped there. A computer holds a claim when it claimed some of a
-- file's parts or sentences in the last ten minutes, for their vectors or, from 0026-connections-on-the-device, to read
-- them for connections, and some of them still wait: claimed_by_you for p_actor, and claimed_by_others for anyone else. A count is a number alone, never a file's name. hosted says which of the work the
-- hosted worker takes once it has waited: in fabrik it reads files' text and makes vectors always.
create or replace function file_search.work_counts(p_buckets text[], p_graph_buckets text[] default null, p_actor uuid default null)
returns jsonb language plpgsql stable set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare cap constant integer:=100000; since timestamptz:=clock_timestamp()-interval '1 hour';
 held timestamptz:=clock_timestamp()-interval '10 minutes'; b text[]:=coalesce(p_buckets,'{}');
 gb text[]:=array(select x from unnest(coalesce(p_graph_buckets,p_buckets,'{}')) x where x=any(coalesce(p_buckets,'{}')));
 n bigint; f bigint; d bigint; you boolean; other boolean; k text; bk text[]; t jsonb; out jsonb:='{}'::jsonb;
begin
 select count(*), coalesce(bool_or(x.claimed_at>=held and x.claimed_by=p_actor),false),
  coalesce(bool_or(x.claimed_at>=held and x.claimed_by is distinct from p_actor),false) into n, you, other
 from (select v.claimed_at, v.claimed_by from file_search.file_version v
  where v.bucket_id=any(b) and v.state='waiting' and v.attempts<5 and v.object_id is not null limit cap+1) x;
 select count(*) into d from (select 1 from file_search.file_version v
  where v.finished_at>=since and v.state in ('extracted','no_text','unsupported') and v.object_id is not null
   and v.bucket_id=any(b) limit cap+1) x;
 out:=jsonb_build_object('text',jsonb_build_object('waiting',least(n,cap),'files',least(n,cap),'done_last_hour',least(d,cap),
  'claimed_by_you',you,'claimed_by_others',other,'at_least',n>cap or d>cap));

 foreach k in array array['parts','sentences','connections'] loop
  bk:=case k when 'connections' then gb else b end;
  select count(*), coalesce(sum(s.n),0) into f, n from (
   select x.object_id, sum(x.n) as n from (
    select w.object_id, w.waiting as n from file_search.work_tally w where w.kind=k and w.waiting<>0
    union all
    select c.object_id, c.waiting from file_search.work_change c where c.kind=k and c.waiting<>0) x
   group by x.object_id having sum(x.n)>0) s
  join storage.objects o on o.id=s.object_id and o.bucket_id=any(bk);
  select coalesce(sum(c.done),0) into d from file_search.work_change c
   join storage.objects o on o.id=c.object_id and o.bucket_id=any(bk)
  where c.kind=k and c.done<>0 and c.at>=since;
  you:=false; other:=false;
  if n>0 then
   you:=exists (select 1 from file_search.work_change c join storage.objects o on o.id=c.object_id and o.bucket_id=any(bk)
    where c.kind=k and c.claimed_by is not null and c.at>=held and c.claimed_by=p_actor);
   other:=exists (select 1 from file_search.work_change c join storage.objects o on o.id=c.object_id and o.bucket_id=any(bk)
    where c.kind=k and c.claimed_by is not null and c.at>=held and c.claimed_by is distinct from p_actor);
  end if;
  t:=jsonb_build_object('waiting',least(n,cap),'files',f,'done_last_hour',least(d,cap),'at_least',n>cap or d>cap,
   'claimed_by_you',you,'claimed_by_others',other);
  out:=out||jsonb_build_object(k,t);
 end loop;

 return out||jsonb_build_object('hosted',jsonb_build_object('extract',true,'embed',true));
end $$;
revoke all on function file_search.work_counts(text[],text[],uuid) from public, anon, authenticated;

-- ===================================================================
-- Claims and counts of what waits for a vector, through indexes of the person's own files, from upgrade
-- 0021-claims-by-index.
-- ===================================================================
-- Each bucket's files, as their versions name them.
create index if not exists file_version_bucket_file on file_search.file_version(bucket_id, object_id) where object_id is not null;
-- The parts and sentences waiting for their vector, by file, with what a claim checks first.
create index if not exists chunk_device_waiting on file_search.chunk(object_id) include (chunk_id, claimed_at, last_attempt_at)
 where state='waiting' and attempts<5 and not superseded and not withheld;
create index if not exists sentence_device_waiting on file_search.chunk_sentence(object_id) include (sentence_id, claimed_at, last_attempt_at)
 where state='waiting' and attempts<5 and not held;

-- Claims up to p_limit rows waiting for their vector in the buckets p_buckets names. Parts come first, then the
-- sentences of parts that have their vector. With p_object, it claims that file's rows alone. It finds the buckets'
-- files once, by their versions. For each kind it walks chunk_device_waiting or sentence_device_waiting for those
-- files. It looks at 1,000 rows at most, leaving out rows tried in the last 5 minutes or claimed in the last 10. It
-- checks each row again in that order and takes the first it may, file by file. So a claim reads a bounded number of
-- pages however much waits. Upgrade 0021-claims-by-index.
create or replace function file_search.claim_for_device(p_claimant uuid, p_buckets text[], p_limit integer, p_object uuid default null)
returns table(kind text, id uuid, body text)
language plpgsql volatile set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare n integer:=greatest(0, least(coalesce(p_limit, 50), 50)); got integer; look constant integer:=1000;
 tried_by timestamptz:=clock_timestamp()-interval '5 minutes'; claimed_by_then timestamptz:=clock_timestamp()-interval '10 minutes';
 files uuid[];
begin
 if p_claimant is null then raise exception 'A claim names who claims it' using errcode='22023'; end if;
 if n=0 or coalesce(cardinality(p_buckets), 0)=0 then return; end if;
 files:=array(select distinct v.object_id from file_search.file_version v
  where v.bucket_id=any(p_buckets) and v.object_id is not null and (p_object is null or v.object_id=p_object));
 if cardinality(files)=0 then return; end if;
 return query
 with looked as (
  select w.chunk_id from file_search.chunk w
  where w.object_id=any(files) and w.state='waiting' and w.attempts<5 and not w.superseded and not w.withheld
   and (w.last_attempt_at is null or w.last_attempt_at<tried_by) and (w.claimed_at is null or w.claimed_at<claimed_by_then)
  order by w.object_id limit look),
 picked as materialized (
  select w.chunk_id from file_search.chunk w join looked l on l.chunk_id=w.chunk_id
  where w.state='waiting' and w.attempts<5 and not w.superseded and not w.withheld and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at)
   and exists (select 1 from file_search.file_version v
    where v.version_id=w.version_id and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets))
  limit n for update of w skip locked),
 claimed as (
  update file_search.chunk c set attempts=c.attempts+1, last_attempt_at=clock_timestamp(), claimed_by=p_claimant, claimed_at=clock_timestamp()
  from picked p where c.chunk_id=p.chunk_id
  returning c.chunk_id, c.body)
 select 'chunk'::text, c.chunk_id, c.body from claimed c;
 get diagnostics got=row_count;
 n:=n-got;
 if n=0 then return; end if;
 return query
 with looked as (
  select w.sentence_id from file_search.chunk_sentence w
  where w.object_id=any(files) and w.state='waiting' and w.attempts<5 and not w.held
   and (w.last_attempt_at is null or w.last_attempt_at<tried_by) and (w.claimed_at is null or w.claimed_at<claimed_by_then)
  order by w.object_id limit look),
 picked as materialized (
  select w.sentence_id from file_search.chunk_sentence w join looked l on l.sentence_id=w.sentence_id
  join file_search.chunk c on c.chunk_id=w.chunk_id
  where w.state='waiting' and w.attempts<5 and c.state='embedded' and not c.superseded and not c.withheld
   and file_search.may_try(w.attempts, w.last_attempt_at) and not file_search.device_holds(w.claimed_at)
   and exists (select 1 from file_search.file_version v
    where v.version_id=c.version_id and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets))
  limit n for update of w skip locked),
 claimed as (
  update file_search.chunk_sentence s set attempts=s.attempts+1, last_attempt_at=clock_timestamp(), claimed_by=p_claimant, claimed_at=clock_timestamp()
  from picked p where s.sentence_id=p.sentence_id
  returning s.sentence_id, s.body)
 select 'sentence'::text, c.sentence_id, c.body from claimed c;
end $$;

-- How many parts and sentences of the buckets' files wait for their vector, claimed or not. A part counts unless it
-- is superseded or withheld. A sentence counts unless it is held, so its part waits or has its vector. A retired
-- version's waiting parts and sentences are retired with it, so the count reads no version. Each count walks
-- chunk_device_waiting or sentence_device_waiting for the buckets' files. It stops at 10,000, and at_least is then
-- true. Upgrade 0021-claims-by-index.
create or replace function file_search.waiting_for_device(p_buckets text[]) returns jsonb
language plpgsql stable set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare cap constant integer:=10000; files uuid[]; ch bigint; se bigint;
begin
 files:=array(select distinct v.object_id from file_search.file_version v
  where v.bucket_id=any(coalesce(p_buckets, '{}')) and v.object_id is not null);
 select count(*) into ch from (select 1 from file_search.chunk w
  where w.object_id=any(files) and w.state='waiting' and w.attempts<5 and not w.superseded and not w.withheld limit cap+1) x;
 select count(*) into se from (select 1 from file_search.chunk_sentence w
  where w.object_id=any(files) and w.state='waiting' and w.attempts<5 and not w.held limit cap+1) x;
 return jsonb_build_object('chunks', least(ch, cap), 'sentences', least(se, cap), 'at_least', ch>cap or se>cap);
end $$;
revoke all on function file_search.claim_for_device(uuid,text[],integer,uuid), file_search.waiting_for_device(text[])
 from public, anon, authenticated;

-- A file's latest version: the newest by queued_at that is not retired or purged, found through file_version_latest.
-- Its parts, and the mentions in them, are the ones work_tally counts. Upgrade 0027-graph-tally.
create or replace function file_search.latest_version(p_object uuid) returns uuid
language sql stable set search_path=pg_catalog as $$
 select v.version_id from file_search.file_version v
 where v.object_id=p_object and v.state not in ('retired','purged') order by v.queued_at desc limit 1
$$;
revoke all on function file_search.latest_version(uuid) from public, anon, authenticated;

-- How many parts, entity mentions and relation mentions each file's latest version holds now, counted from its
-- parts, one file at a time. Upgrade 0027-graph-tally.
create or replace function file_search.graph_mentions(p_objects uuid[])
returns table(object_id uuid, chunks bigint, entity_mentions bigint, relation_mentions bigint)
language sql stable set search_path=pg_catalog set enable_seqscan=off as $$
 select g.id, coalesce(n.chunks,0), coalesce(n.entities,0), coalesce(n.relations,0)
 from unnest(p_objects) g(id)
 cross join lateral (select file_search.latest_version(g.id) as version_id offset 0) l
 left join lateral (select count(*) as chunks,
   sum((select count(*) from file_search.entity_source e where e.chunk_id=c.chunk_id)) as entities,
   sum((select count(*) from file_search.relation_source r where r.chunk_id=c.chunk_id)) as relations
  from file_search.chunk c where c.version_id=l.version_id) n on true
 where g.id is not null
$$;
revoke all on function file_search.graph_mentions(uuid[]) from public, anon, authenticated;

-- Sets each file's parts and mentions tally to what its latest version holds now, with one change of each difference.
-- Upgrade 0027-graph-tally.
create or replace function file_search.work_recount_graph(p_objects uuid[]) returns void
language sql volatile set search_path=pg_catalog as $$
 insert into file_search.work_change(object_id, kind, waiting)
 select m.object_id, k.kind, (k.n-coalesce(t.n,0))::integer
 from file_search.graph_mentions(p_objects) m
 cross join lateral (values ('chunks', m.chunks), ('entity_mentions', m.entity_mentions),
  ('relation_mentions', m.relation_mentions)) k(kind, n)
 left join lateral (select sum(x.n) as n from (
   select w.waiting as n from file_search.work_tally w where w.object_id=m.object_id and w.kind=k.kind
   union all
   select c.waiting from file_search.work_change c where c.object_id=m.object_id and c.kind=k.kind and c.waiting<>0) x) t on true
 where k.n<>coalesce(t.n,0)
$$;
revoke all on function file_search.work_recount_graph(uuid[]) from public, anon, authenticated;

-- Parts added to a file's latest version add to its count. Parts taken away count the file again. A record's parts,
-- which have no file, are left out. Upgrade 0027-graph-tally.
create or replace function file_search.chunk_count_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if tg_op='INSERT' then
  with v as materialized (select d.object_id, d.version_id from (select distinct r.object_id, r.version_id from new_rows r
    where r.object_id is not null offset 0) d
   where d.version_id=file_search.latest_version(d.object_id))
  insert into file_search.work_change(object_id, kind, waiting)
  select n.object_id, 'chunks', count(*)::integer from new_rows n
  join v on v.object_id=n.object_id and v.version_id=n.version_id
  group by n.object_id;
 else
  perform file_search.work_recount_graph(array(select distinct o.object_id from old_rows o where o.object_id is not null));
 end if;
 return null;
end $$;
revoke all on function file_search.chunk_count_work() from public, anon, authenticated;
drop trigger if exists chunk_count_insert on file_search.chunk;
drop trigger if exists chunk_count_delete on file_search.chunk;
create trigger chunk_count_insert after insert on file_search.chunk
 referencing new table as new_rows for each statement execute function file_search.chunk_count_work();
create trigger chunk_count_delete after delete on file_search.chunk
 referencing old table as old_rows for each statement execute function file_search.chunk_count_work();

-- Mentions saved in a part of a file's latest version add to its count. Mentions taken away, as a replaced reading
-- or a purged file takes them, count the file again. Upgrade 0027-graph-tally.
create or replace function file_search.mention_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare k text:=case tg_table_name when 'entity_source' then 'entity_mentions' else 'relation_mentions' end;
begin
 if tg_op='INSERT' then
  with p as materialized (select n.object_id, c.version_id from new_rows n join file_search.chunk c on c.chunk_id=n.chunk_id),
  v as materialized (select d.object_id, d.version_id from (select distinct p.object_id, p.version_id from p offset 0) d
   where d.version_id=file_search.latest_version(d.object_id))
  insert into file_search.work_change(object_id, kind, waiting)
  select p.object_id, k, count(*)::integer from p join v on v.object_id=p.object_id and v.version_id=p.version_id
  group by p.object_id;
 else
  perform file_search.work_recount_graph(array(select distinct o.object_id from old_rows o));
 end if;
 return null;
end $$;
revoke all on function file_search.mention_work() from public, anon, authenticated;
drop trigger if exists entity_mention_insert on file_search.entity_source;
drop trigger if exists entity_mention_delete on file_search.entity_source;
drop trigger if exists relation_mention_insert on file_search.relation_source;
drop trigger if exists relation_mention_delete on file_search.relation_source;
create trigger entity_mention_insert after insert on file_search.entity_source
 referencing new table as new_rows for each statement execute function file_search.mention_work();
create trigger entity_mention_delete after delete on file_search.entity_source
 referencing old table as old_rows for each statement execute function file_search.mention_work();
create trigger relation_mention_insert after insert on file_search.relation_source
 referencing new table as new_rows for each statement execute function file_search.mention_work();
create trigger relation_mention_delete after delete on file_search.relation_source
 referencing old table as old_rows for each statement execute function file_search.mention_work();

-- For each bucket named, its files' text read, their parts, and the graph's entity and relation mentions in those
-- parts, for fabrik's fabrik_database_summary. A file is a stored object not archived, and its text is its latest
-- version's state: read, no text, a kind file search does not read, failed, waiting, or never queued, as a copy of a
-- connected system is not. Parts and mentions are counted from work_tally and the changes not yet folded in, file by
-- file, never from the parts and mentions themselves. Each bucket's count stops at 100,000 files, with at_least true
-- when it stopped there. A count is a number alone, never a file's name. Upgrade 0027-graph-tally.
create or replace function file_search.scope_counts(p_buckets text[]) returns jsonb
language plpgsql stable set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare cap constant integer:=100000; b text; r record; out jsonb:='{}'::jsonb;
begin
 foreach b in array coalesce(p_buckets,'{}') loop
  with o as materialized (select x.id from storage.objects x where x.bucket_id=b and x.archived_at is null limit cap+1),
  v as (select o.id, l.state from o left join lateral (select f.state from file_search.file_version f
   where f.object_id=o.id and f.state not in ('retired','purged') order by f.queued_at desc limit 1) l on true),
  t as (select x.kind, sum(x.n) as n from (
    select w.kind, w.waiting as n from o join file_search.work_tally w on w.object_id=o.id
    where w.kind in ('chunks','entity_mentions','relation_mentions')
    union all
    select c.kind, c.waiting from o join file_search.work_change c on c.object_id=o.id
    where c.kind in ('chunks','entity_mentions','relation_mentions') and c.waiting<>0) x
   group by x.kind)
  select (select count(*) from o) as files,
   count(*) filter (where v.state='extracted') as read, count(*) filter (where v.state='no_text') as no_text,
   count(*) filter (where v.state='unsupported') as unsupported, count(*) filter (where v.state='failed') as failed,
   count(*) filter (where v.state='waiting') as waiting, count(*) filter (where v.state is null) as not_queued,
   coalesce((select t.n from t where t.kind='chunks'),0) as parts,
   coalesce((select t.n from t where t.kind='entity_mentions'),0) as entity_mentions,
   coalesce((select t.n from t where t.kind='relation_mentions'),0) as relation_mentions
  into r from v;
  out:=out||jsonb_build_object(b,jsonb_build_object(
   'text',jsonb_build_object('read',r.read,'no_text',r.no_text,'unsupported',r.unsupported,'failed',r.failed,
    'waiting',r.waiting,'not_queued',r.not_queued),
   'parts',greatest(r.parts,0),'entity_mentions',greatest(r.entity_mentions,0),'relation_mentions',greatest(r.relation_mentions,0),
   'at_least',r.files>cap));
 end loop;
 return out;
end $$;
revoke all on function file_search.scope_counts(text[]) from public, anon, authenticated;

-- Each file's parts and mentions, counted from its latest version, as upgrade 0027-graph-tally counts them.
select file_search.work_recount_graph(array(select distinct v.object_id from file_search.file_version v
 where v.object_id is not null and v.state not in ('retired','purged')));

-- The upgrades this build already contains, so a new project has none pending.
-- ===================================================================
-- Search through indexes, from upgrade 0022-search-by-index.
-- ===================================================================
-- Each part's and each entity's vector, in half precision, in an hnsw index, from which a search takes the nearest.
-- Half precision halves the index, so a project's index builds in memory.
create index if not exists chunk_meaning on file_search.chunk
 using hnsw ((embedding::extensions.halfvec(384)) extensions.halfvec_cosine_ops) where embedding is not null;
create index if not exists entity_meaning on file_search.entity
 using hnsw ((embedding::extensions.halfvec(384)) extensions.halfvec_cosine_ops) where embedding is not null;
-- The parts waiting for a vector or whose vector failed, by version, which a search counts for the files searched.
create index if not exists chunk_search_waiting on file_search.chunk(version_id, state)
 where state in ('waiting','failed') and not superseded and not withheld;
-- The parts whose read for the graph failed, which a search counts and lists.
create index if not exists chunk_extraction_failed on file_search.chunk_extraction_attempt(chunk_id) where state='failed';
-- The functions below set pgvector's own settings, which Postgres refuses to a role other than a superuser until
-- pgvector is loaded in the session: reading a vector loads it.
select '[1]'::extensions.vector;

-- The versions named that the signed-in person may read: a version whose file is in a scope's bucket only when they may
-- read that scope, which is storage's rule for a scope's files, a version in any other bucket only when they uploaded
-- its file, and a record's version when readable_records gives its record. No version passes because the caller named
-- it. The search's own reads below run as file search's owner, through the indexes, because a table's row rule is
-- checked before any test that could give a row away, as a question's words could, and once for each part or entity an
-- index walk passes: on a large graph that check alone ran past half a minute. Each of them keeps only the versions
-- this gives.
-- Their bodies name fabrik's schemas, which a build of file search alone does not have, so they are checked when they run.
set check_function_bodies=off;
create or replace function file_search.readable_versions(p_versions uuid[]) returns setof uuid
language sql stable security definer set search_path=pg_catalog as $$
 select v.version_id from file_search.file_version v join storage.objects o on o.id=v.object_id
 where v.version_id=any(p_versions)
  and (o.bucket_id in (select fabrik_storage.usable_buckets('read'))
   or (o.owner_id=auth.uid()::text and not exists (select 1 from fabrik.scope s where s.code=o.bucket_id)))
 union all
 select v.version_id from file_search.file_version v
 where v.version_id=any(p_versions) and v.record_id in (select file_search.readable_records())
$$;
revoke all on function file_search.readable_versions(uuid[]) from public, anon, authenticated;

-- The parts of the versions named whose words match a question, each with its rank by those words. When the versions
-- hold at most 5,000 parts, counted from the index of their versions, it tests those parts alone; otherwise it reads
-- chunk_words, each match checked in a hash. It gives a part's id and rank alone, never its text. A common word
-- matches a part in five, and the planner would then read every part rather than the pages that hold a match, so it
-- may not.
create or replace function file_search.word_matches(p_query tsquery, p_versions uuid[])
returns table(chunk_id uuid, version_id uuid, score real)
language plpgsql stable security definer set search_path=pg_catalog set enable_seqscan=off as $$
declare allowed uuid[]; n integer;
begin
 allowed:=array(select file_search.readable_versions(p_versions));
 if cardinality(allowed)=0 then return; end if;
 select count(*) into n from (select 1 from file_search.chunk c where c.version_id=any(allowed) limit 5001) x;
 if n<=5000 then
  return query select c.chunk_id, c.version_id, ts_rank_cd(c.words, p_query) from file_search.chunk c
   where c.version_id=any(allowed) and c.words @@ p_query and not c.superseded and not c.withheld;
 else
  return query select c.chunk_id, c.version_id, ts_rank_cd(c.words, p_query) from file_search.chunk c
   where c.words @@ p_query and not c.superseded and not c.withheld
    and (c.version_id in (select unnest(allowed))) is true;
 end if;
end $$;
revoke all on function file_search.word_matches(tsquery,uuid[]) from public, anon;
grant execute on function file_search.word_matches(tsquery,uuid[]) to authenticated;

-- The parts of the versions named nearest a question's vector, each with its distance by its own vector. When the
-- versions hold at most 5,000 parts, counted from the index of their versions, it reads those parts alone; otherwise it walks
-- chunk_meaning, passing over the parts of other files, each checked in a hash, and stops after 20,000.
create or replace function file_search.nearest_parts(p_vector extensions.vector, p_versions uuid[], p_limit integer)
returns table(chunk_id uuid, distance double precision)
rows 50 language plpgsql stable security definer set search_path=pg_catalog
 set hnsw.ef_search=100 set hnsw.iterative_scan=relaxed_order set hnsw.max_scan_tuples=20000 as $$
declare allowed uuid[]; n integer;
begin
 if p_vector is null then return; end if;
 allowed:=array(select file_search.readable_versions(p_versions));
 if cardinality(allowed)=0 then return; end if;
 select count(*) into n from (select 1 from file_search.chunk c where c.version_id=any(allowed) limit 5001) x;
 if n<=5000 then
  return query select c.chunk_id, c.embedding operator(extensions.<=>) p_vector from file_search.chunk c
   where c.version_id=any(allowed) and c.embedding is not null and not c.superseded and not c.withheld
   order by c.embedding operator(extensions.<=>) p_vector, c.chunk_id limit p_limit;
 else
  return query select c.chunk_id, c.embedding operator(extensions.<=>) p_vector from file_search.chunk c
   where c.embedding is not null and not c.superseded and not c.withheld
    and (c.version_id in (select unnest(allowed))) is true
   order by (c.embedding::extensions.halfvec(384)) operator(extensions.<=>) (p_vector::extensions.halfvec(384)) limit p_limit;
 end if;
end $$;
revoke all on function file_search.nearest_parts(extensions.vector,uuid[],integer) from public, anon;
grant execute on function file_search.nearest_parts(extensions.vector,uuid[],integer) to authenticated;

-- The entities nearest a question's vector that a part of the versions named names, each with its distance. When the
-- versions hold at most 5,000 parts, it reads the entities those parts name alone; otherwise it walks entity_meaning,
-- checking each entity's sources by their files first, so the parts of other files are not read, and stops after
-- 5,000 entities, since a graph may name few things in the files searched.
create or replace function file_search.nearest_entities(p_vector extensions.vector, p_versions uuid[], p_limit integer)
returns table(entity_id uuid, distance double precision)
rows 10 language plpgsql stable security definer set search_path=pg_catalog
 set hnsw.ef_search=100 set hnsw.iterative_scan=relaxed_order set hnsw.max_scan_tuples=5000 as $$
declare allowed uuid[]; objects uuid[]; n integer;
begin
 if p_vector is null then return; end if;
 allowed:=array(select file_search.readable_versions(p_versions));
 if cardinality(allowed)=0 then return; end if;
 select count(*) into n from (select 1 from file_search.chunk c where c.version_id=any(allowed) limit 5001) x;
 if n<=5000 then
  return query select e.entity_id, e.embedding operator(extensions.<=>) p_vector from file_search.entity e
   where e.embedding is not null and e.entity_id in (select s.entity_id from file_search.chunk c
    join file_search.entity_source s on s.chunk_id=c.chunk_id
    where c.version_id=any(allowed) and not c.superseded and not c.withheld)
   order by e.embedding operator(extensions.<=>) p_vector, e.entity_id limit p_limit;
 else
  objects:=array(select v.object_id from file_search.file_version v where v.version_id=any(allowed));
  return query select e.entity_id, e.embedding operator(extensions.<=>) p_vector from file_search.entity e
   where e.embedding is not null
    and (exists (select 1 from file_search.entity_source s join file_search.chunk c on c.chunk_id=s.chunk_id
     where s.entity_id=e.entity_id and (s.object_id in (select unnest(objects))) is true and not c.superseded and not c.withheld
      and (c.version_id in (select unnest(allowed))) is true offset 0)) is true
   order by (e.embedding::extensions.halfvec(384)) operator(extensions.<=>) (p_vector::extensions.halfvec(384)) limit p_limit;
 end if;
end $$;
revoke all on function file_search.nearest_entities(extensions.vector,uuid[],integer) from public, anon;
grant execute on function file_search.nearest_entities(extensions.vector,uuid[],integer) to authenticated;

-- How many entities waiting for a vector a part of the versions named names, up to p_cap, and whether the count
-- stopped short: at p_cap, or after 10,000 waiting entities, by entity_waiting.
create or replace function file_search.waiting_entities(p_versions uuid[], p_cap integer)
returns table(found integer, stopped boolean)
rows 1 language sql stable security definer set search_path=pg_catalog as $$
 with allowed as materialized (select v.version_id, v.object_id from file_search.file_version v
  where v.version_id in (select file_search.readable_versions(p_versions))),
 looked as (select e.entity_id from file_search.entity e where e.state='waiting' and exists (select 1 from allowed)
  order by e.last_attempt_at limit 10000),
 -- Each entity's parts are read through entity_source's key, one entity at a time in the order looked, up to the first
 -- the person may open. The function is planned without knowing p_cap, and an exists was planned as one read of every
 -- part of the versions named, which on a firm's bucket of 3,000 files ran past a minute. Upgrade
 -- 0024-waiting-entities-by-entity.
 hit as (select 1 from looked e cross join lateral (select 1 from file_search.entity_source s join file_search.chunk c on c.chunk_id=s.chunk_id
   where s.entity_id=e.entity_id and (s.object_id in (select a.object_id from allowed a)) is true and not c.superseded and not c.withheld
    and (c.version_id in (select a.version_id from allowed a)) is true limit 1) x
  limit p_cap)
 select (select count(*) from hit)::integer, (select count(*) from hit)>=p_cap or (select count(*) from looked)>=10000
$$;
revoke all on function file_search.waiting_entities(uuid[],integer) from public, anon;
grant execute on function file_search.waiting_entities(uuid[],integer) to authenticated;
reset check_function_bodies;

-- ===================================================================
-- Connections read on the computer of the person signed in, from upgrade 0026-connections-on-the-device. A part's
-- connections are read first on the computer of a person signed in, with Claude Code under their own Claude sign-in,
-- as each vector is made there first. The graph reader passes over a part a computer holds, and a part whose file's
-- text was taken less than worker_wait() ago.
-- ===================================================================
alter table file_search.chunk add column if not exists graph_claimed_by uuid;
alter table file_search.chunk add column if not exists graph_claimed_at timestamptz;
-- The worker's view of the parts waiting for a vector gives every column of a part, the claim's too.
create or replace view file_search.claimable_chunk with (security_invoker=true) as
 select w.* from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
 where w.state='waiting' and not w.superseded and not w.withheld and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait());
revoke all on file_search.claimable_chunk from public, anon, authenticated;
-- The parts waiting to be read for connections, by file and place, with who holds each.
create index if not exists chunk_graph_claim on file_search.chunk(object_id, ordinal) include (graph_claimed_at, graph_claimed_by)
 where not graph_read and not superseded and not withheld;

-- The chunks of the named buckets waiting to be read for connections, of each file's latest extracted content: none
-- saved, none failed, none held by an open batch, none a computer claimed in the last 10 minutes, and none of a file
-- whose text was taken less than worker_wait() ago, which waits for a computer first. Their keys alone: a claim reads
-- the text of the chunks it takes. Upgrade 0026-connections-on-the-device.
create or replace function file_search.graph_waiting(p_buckets text[]) returns table(chunk_id uuid, bucket_id text, name text, ordinal integer)
language sql stable set search_path=pg_catalog as $$
 with held as (select unnest(b.chunks) as chunk_id from file_search.graph_batch b where b.closed_at is null),
 latest as (
  select distinct on (f.object_id) f.version_id, f.object_id, f.state, f.finished_at
  from file_search.file_version f where f.state not in ('retired','purged')
  order by f.object_id, f.queued_at desc)
 select c.chunk_id, o.bucket_id, o.name, c.ordinal
 from latest l join storage.objects o on o.id=l.object_id and o.bucket_id=any(p_buckets)
 join file_search.chunk c on c.version_id=l.version_id and not c.graph_read and not c.superseded and not c.withheld
 where l.state='extracted' and coalesce(l.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait()
  and (c.graph_claimed_at is null or c.graph_claimed_at<clock_timestamp()-interval '10 minutes')
  and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)
  and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=c.chunk_id and t.state='failed')
  and not exists (select 1 from held h where h.chunk_id=c.chunk_id)
$$;

-- Claims up to p_limit, at most 10, of the parts waiting to be read for connections in the buckets p_buckets names, and
-- with p_object of that file alone, in file and place order, for 10 minutes, and gives each with its file, place and
-- text. A part is claimed while its version is its file's latest, extracted, and it is not superseded, withheld, read,
-- failed, held by the graph reader's open batch or claimed by anyone in the last 10 minutes, the claimant too, so two
-- calls of one computer never claim one part. It looks at the first 1,000 such parts through
-- chunk_graph_claim, and reads a bounded number of pages however much waits. Upgrade 0026-connections-on-the-device.
create or replace function file_search.claim_graph_for_device(p_claimant uuid, p_buckets text[], p_object uuid default null, p_limit integer default 10)
returns table(chunk_id uuid, object_id uuid, name text, place text, ordinal integer, body text)
language plpgsql volatile set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare n integer:=greatest(0, least(coalesce(p_limit, 10), 10)); look constant integer:=1000;
 since timestamptz:=clock_timestamp()-interval '10 minutes'; files uuid[]; held uuid[];
begin
 if p_claimant is null then raise exception 'A claim names who claims it' using errcode='22023'; end if;
 if n=0 or coalesce(cardinality(p_buckets), 0)=0 then return; end if;
 files:=array(select o.id from storage.objects o where o.bucket_id=any(p_buckets) and (p_object is null or o.id=p_object));
 if cardinality(files)=0 then return; end if;
 held:=array(select file_search.graph_held_chunks());
 return query
 with looked as (
  select w.chunk_id from file_search.chunk w
  where w.object_id=any(files) and not w.graph_read and not w.superseded and not w.withheld
   and (w.graph_claimed_at is null or w.graph_claimed_at<since)
  order by w.object_id, w.ordinal limit look),
 picked as materialized (
  select w.chunk_id from file_search.chunk w join looked l on l.chunk_id=w.chunk_id
  where not w.graph_read and not w.superseded and not w.withheld and (w.graph_claimed_at is null or w.graph_claimed_at<since)
   and not w.chunk_id=any(held) and file_search.work_version_ok(w.version_id)
   and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=w.chunk_id and t.state='failed')
  order by w.object_id, w.ordinal limit n for update of w skip locked),
 claimed as (
  update file_search.chunk c set graph_claimed_by=p_claimant, graph_claimed_at=clock_timestamp()
  from picked p where c.chunk_id=p.chunk_id
  returning c.chunk_id, c.object_id, c.place, c.ordinal, c.body)
 select c.chunk_id, c.object_id, o.name, c.place, c.ordinal, c.body
 from claimed c join storage.objects o on o.id=c.object_id order by c.object_id, c.ordinal;
end $$;

-- How many parts of the buckets wait to be read for connections that the claimant may claim now or holds: none claimed
-- by anyone else in the last 10 minutes. Counted from chunk_graph_claim alone, stopping at 10,000, with at_least then
-- true, so an older version's parts not yet read are counted too. Upgrade 0026-connections-on-the-device.
create or replace function file_search.graph_waiting_for_device(p_claimant uuid, p_buckets text[]) returns jsonb
language plpgsql stable set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare cap constant integer:=10000; since timestamptz:=clock_timestamp()-interval '10 minutes'; files uuid[]; n bigint;
begin
 files:=array(select o.id from storage.objects o where o.bucket_id=any(coalesce(p_buckets, '{}')));
 select count(*) into n from (select 1 from file_search.chunk w
  where w.object_id=any(files) and not w.graph_read and not w.superseded and not w.withheld
   and (w.graph_claimed_at is null or w.graph_claimed_at<since or w.graph_claimed_by=p_claimant) limit cap+1) x;
 return jsonb_build_object('parts', least(n, cap), 'at_least', n>cap);
end $$;

-- Hands back the claimant's claim of each part p_chunks names that is not yet read, with no attempt counted, as a
-- computer that stops before it reads them does. Gives how many it handed back. Upgrade 0026-connections-on-the-device.
create or replace function file_search.release_graph_claims(p_claimant uuid, p_chunks uuid[]) returns integer
language sql volatile set search_path=pg_catalog as $$
 with r as (update file_search.chunk c set graph_claimed_by=null, graph_claimed_at=null
  where c.chunk_id=any(coalesce(p_chunks, '{}')) and c.graph_claimed_by=p_claimant and not c.graph_read returning 1)
 select count(*)::integer from r
$$;
revoke all on function file_search.claim_graph_for_device(uuid,text[],uuid,integer), file_search.graph_waiting_for_device(uuid,text[]),
 file_search.release_graph_claims(uuid,uuid[]) from public, anon, authenticated;

-- Deletes the text of each version a newer one replaced, once the newer one is read. p_version_id is the version just
-- read: extracted, no_text or unsupported. Every earlier version of its file or record, by queued_at, that is not
-- purged loses its chunks and sections. Its sentences, graph sources and extraction rows go with the chunks, through
-- their on delete cascade. The entities and relations that lost their last source are deleted, found from the sources
-- the delete took.
--
-- Each earlier version stays as the record that it was indexed, retired with the reason. A version read in any other
-- state, or after its file's content changed again, deletes nothing: only the file's current content replaces the
-- others. A deleted file's text stays until purged, since no newer version of it is read. A copy of a connected system, a Parquet file under sources/,
-- keeps every version's text. settle_rows reads a row's earlier copies when a later copy is deleted.
--
-- It locks the earlier versions before it deletes, so a content that comes back meanwhile waits for it, and is restored
-- after it. Restored as read, its text gone, that version is on replaced_backlog, and drop_replaced sets it waiting to be
-- read again.
--
-- record_file_text calls it, and so does drop_replaced_backlog for the versions replaced before upgrade
-- 0028-drop-replaced. Returns how many chunks it deleted.
create or replace function file_search.drop_replaced(p_version_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare f file_search.file_version; older uuid[]; ents uuid[]; rels uuid[]; n integer;
begin
 select * into f from file_search.file_version where version_id=p_version_id;
 if f.version_id is null or f.state not in ('extracted','no_text','unsupported') then return 0; end if;
 if f.object_id is not null and starts_with(f.name, 'sources/') and lower(f.name) like '%.parquet' then return 0; end if;
 if f.object_id is not null and not exists(select 1 from storage.objects o
  where o.id=f.object_id and coalesce(o.metadata->>'eTag', o.updated_at::text)=f.content_tag) then return 0; end if;
 -- A version restored as read while another run deleted its text holds none: it waits to be read again.
 if f.state='extracted' and not exists(select 1 from file_search.chunk c where c.version_id=f.version_id) then
  delete from file_search.section where version_id=f.version_id;
  update file_search.file_version set state='waiting', attempts=0, last_attempt_at=null, error=null, finished_at=null
  where version_id=f.version_id and state='extracted';
  return 0;
 end if;
 if f.object_id is not null then
  older:=array(select v.version_id from file_search.file_version v
   where v.object_id=f.object_id and v.queued_at<f.queued_at and v.state<>'purged' order by v.version_id for update);
 else
  older:=array(select v.version_id from file_search.file_version v
   where v.record_id=f.record_id and v.queued_at<f.queued_at and v.state<>'purged' order by v.version_id for update);
 end if;
 if cardinality(older)=0 then return 0; end if;
 ents:=array(select distinct s.entity_id from file_search.chunk c join file_search.entity_source s on s.chunk_id=c.chunk_id
  where c.version_id=any(older));
 rels:=array(select distinct s.relation_id from file_search.chunk c join file_search.relation_source s on s.chunk_id=c.chunk_id
  where c.version_id=any(older));
 delete from file_search.chunk where version_id=any(older);
 get diagnostics n=row_count;
 delete from file_search.relation r where r.relation_id=any(rels)
  and not exists(select 1 from file_search.relation_source s where s.relation_id=r.relation_id);
 delete from file_search.entity e where e.entity_id=any(ents)
  and not exists(select 1 from file_search.entity_source s where s.entity_id=e.entity_id);
 delete from file_search.section where version_id=any(older);
 update file_search.file_version set state='retired', finished_at=clock_timestamp(), body=null,
  error=case when f.object_id is not null then 'A newer content replaced it' else 'A newer version of the record replaced it' end
 where version_id=any(older) and state<>'retired' and queued_at<f.queued_at;
 return n;
end $$;

-- The versions whose earlier versions still held text when upgrade 0028-drop-replaced was applied: the latest read
-- version of each such file and record. A new build's list is empty.
create table if not exists file_search.replaced_backlog (
 version_id uuid primary key references file_search.file_version(version_id) on delete cascade
);
revoke all on file_search.replaced_backlog from public, anon, authenticated;

-- Deletes the replaced text behind up to p_limit versions of replaced_backlog, in version_id order, and takes each from
-- the list. It skips a row another run holds. dispatch runs it each minute with 50, so one run's work stays bounded
-- however long the list is. Returns how many chunks it deleted.
create or replace function file_search.drop_replaced_backlog(p_limit integer) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare b uuid; n integer:=0;
begin
 for b in select r.version_id from file_search.replaced_backlog r order by r.version_id limit greatest(p_limit, 0)
  for update skip locked loop
  n:=n+file_search.drop_replaced(b);
  delete from file_search.replaced_backlog where version_id=b;
 end loop;
 return n;
end $$;
revoke all on function file_search.drop_replaced(uuid), file_search.drop_replaced_backlog(integer) from public, anon, authenticated;

insert into file_search.schema_upgrade(id) values ('0001-baseline'), ('0002-sentence-claim'), ('0003-graph-reader'), ('0004-claim-once'), ('0005-worker-budget'), ('0006-claim-source'), ('0007-any-word'), ('0008-retired-chunks'), ('0009-add-extraction'), ('0010-add-keeps-saves'), ('0011-embed-on-the-device'), ('0012-records-wait-for-no-one'), ('0013-chunks-by-structure'), ('0014-chat-days'), ('0015-chunks-follow-worker'), ('0016-skip-copies'), ('0017-intake'), ('0018-text-on-the-device'), ('0019-sweep-indexes'), ('0020-work-tally'), ('0021-claims-by-index'), ('0022-search-by-index'), ('0023-search-as-owner'), ('0024-waiting-entities-by-entity'), ('0025-writes-in-batches'), ('0026-connections-on-the-device'), ('0027-graph-tally'), ('0028-drop-replaced'), ('0029-current-content-first'), ('0030-restore-during-a-read') on conflict (id) do nothing;
