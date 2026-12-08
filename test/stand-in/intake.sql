-- What arrives, read once, from file search's upgrade 0017-intake and fabrik's 0036-intake, against the real functions,
-- as the people signed in: a copy's rows found by search with no worker, the newest copy of a row alone, vectors taken
-- from the same text, an earlier copy back once the newer one is deleted, history and waiting items, the order a person
-- is shown them in, each person shown an item once, a person with no read shown nothing and one given read shown only
-- what arrives after, triage kept, a sent email's promise, the items waiting in a session's triage, an email waiting for
-- its attachment, a changed file noted by its new sections alone, and the files that are history or no item. run.sh
-- runs it as supabase_admin, on its own copy of a new build. It ends in a PASS notice, and a failure is an error.
\set ON_ERROR_STOP on
set role postgres;
create schema intake_check;
create table intake_check.who (k text primary key, auth uuid, actor uuid);
create table intake_check.item (k text primary key, id uuid);

-- An administrator; Pat, who may read and change files in systems; Rory, who may only read there; and Quinn, who has no
-- grant in systems.
do $f$
declare h uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); q uuid:=gen_random_uuid(); r uuid:=gen_random_uuid();
 admin_id uuid; sys uuid;
begin
 insert into auth.users(id) values (h), (p), (q), (r);
 admin_id:=fabrik_private.provision_first_administrator(h, 'Intake check administrator');
 insert into fabrik.scope(code, display_name, description, created_by) values ('systems', 'Systems', 'Copies of the connected systems', admin_id) returning scope_id into sys;
 insert into intake_check.who values ('admin', h, admin_id),
  ('pat', p, fabrik_private.provision_actor(admin_id, p, 'Pat Intake', 'human', null, 'restricted', false)),
  ('quinn', q, fabrik_private.provision_actor(admin_id, q, 'Quinn Intake', 'human', null, 'restricted', false)),
  ('rory', r, fabrik_private.provision_actor(admin_id, r, 'Rory Intake', 'human', null, 'restricted', false));
 perform fabrik_private.provision_grant(admin_id, gen_random_uuid(), (select actor from intake_check.who where k='pat'), sys,
  array['evidence','model'], null::uuid, array['read','create','edit'], null::timestamptz, 'Intake check', false);
 perform fabrik_private.provision_grant(admin_id, gen_random_uuid(), (select actor from intake_check.who where k='rory'), sys,
  array['evidence','model'], null::uuid, array['read'], null::timestamptz, 'Intake check', false);
end $f$;

-- Runs one fabrik function as one person, as the fabrik plugin's rpc does, and gives its answer.
create function pg_temp.as_person(p_who text, p_sql text) returns jsonb language plpgsql as $$
declare got jsonb;
begin
 perform set_config('request.jwt.claims', jsonb_build_object('sub', (select auth from intake_check.who where k=p_who), 'role', 'authenticated')::text, true);
 execute 'set local role authenticated';
 execute p_sql into got;
 execute 'reset role';
 perform set_config('request.jwt.claims', '', true);
 return got;
end $$;
create function pg_temp.fail(p_what text, p_got anyelement) returns void language plpgsql as $$
begin raise exception 'FAIL: %: %', p_what, p_got; end $$;
-- A copy of the mailbox's messages, stored at p_at, its rows given to take_rows: one section and one chunk per row.
create function pg_temp.copy(p_name text, p_at timestamptz, p_rows jsonb) returns jsonb language plpgsql as $$
begin
 insert into storage.objects(bucket_id, name, metadata, created_at) values ('systems', p_name, jsonb_build_object('eTag', p_name), p_at);
 return file_search.take_rows('systems', p_name, 'mail_box', 'messages',
  (select jsonb_agg(jsonb_build_object('ordinal', n-1, 'place', 'mail_box › messages › '||(r->>'key'), 'body', r->>'body') order by n)
   from jsonb_array_elements(p_rows) with ordinality x(r, n)),
  (select jsonb_agg(jsonb_build_object('ordinal', n-1, 'place', 'mail_box › messages › '||(r->>'key'), 'body', r->>'body', 'section', n-1,
    'row_key', r->>'key', 'body_hash', encode(sha256(convert_to(r->>'body', 'UTF8')), 'hex')) order by n)
   from jsonb_array_elements(p_rows) with ordinality x(r, n)));
end $$;
-- The keys and files of a search's hits for Pat.
create function pg_temp.found(p_query text) returns text language sql as $$
 select coalesce(string_agg((h->'row'->>'key')||'@'||(h->>'file'), ',' order by h->'row'->>'key'), '')
 from jsonb_array_elements(pg_temp.as_person('pat', format('select file_search.search(%L)', p_query))->'hits') h
$$;

-- The mailbox's source, saved as the sources skill saves one.
do $t$
declare got jsonb;
begin
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_record('systems', 'model', 'Source: mail_box', 'Intake check', jsonb_build_object(
  'model_kind', 'observed_current', 'source_version', 'sources', 'source_status', 'discovered', 'description', 'A mailbox, copied whole.',
  'graph', jsonb_build_object('format_version', 1, 'nodes', jsonb_build_array(jsonb_build_object('id', 'source', 'type', 'source', 'label', 'mail_box',
   'attributes', jsonb_build_object('name', 'mail_box'))), 'edges', '[]'::jsonb),
  'properties', jsonb_build_object('name', 'mail_box', 'system', 'Mailbox', 'via', 'imap', 'objects', jsonb_build_array(jsonb_build_object('name', 'messages',
   'key', 'key', 'date', 'date')))))$q$);
 if got ? 'refused' or got->>'record_id' is null then perform pg_temp.fail('Pat could not save the source', got); end if;
end $t$;

-- A copy's two rows are found by search as rows, and the worker is given nothing to read.
do $t$
declare got jsonb;
 v jsonb:=('['||array_to_string(array_fill(0.05::real, array[384]), ',')||']')::jsonb;
begin
 got:=pg_temp.copy('sources/mail_box/messages/2026-12-01/a.parquet', now()-interval '1 hour',
  '[{"key": "100-inbox-1", "body": "Lanterns for the harbour festival arrive on Friday."}, {"key": "100-inbox-2", "body": "The lanterns invoice is attached."}]');
 if (got->>'chunks')::int<>2 or (got->>'reused')::int<>0 then perform pg_temp.fail('take_rows recorded the copy wrongly', got); end if;
 if exists (select 1 from file_search.claimable_file where object_id is not null) or exists (select 1 from file_search.worker_claim) then
  perform pg_temp.fail('the worker was given the copy to read', (select jsonb_agg(f.name) from file_search.claimable_file f)); end if;
 if pg_temp.found('lanterns')<>'100-inbox-1@sources/mail_box/messages/2026-12-01/a.parquet,100-inbox-2@sources/mail_box/messages/2026-12-01/a.parquet' then
  perform pg_temp.fail('search did not find both rows as rows', pg_temp.found('lanterns')); end if;
 raise notice 'ok - a copy''s 2 rows are 2 row hits, each naming its key, with no file for the worker to read: %', pg_temp.found('lanterns');
 -- Their vectors, as a computer makes them.
 update file_search.chunk set state='embedded', embedding=v::text::extensions.vector, embedded_at=clock_timestamp() where row_source='mail_box';
 update file_search.chunk_sentence s set state='embedded', embedding=v::text::extensions.vector, embedded_at=clock_timestamp()
 from file_search.chunk c where c.chunk_id=s.chunk_id and c.row_source='mail_box';
end $t$;

-- The same rows in a newer copy supersede the older chunks and take their vectors, and deleting the newer copy brings
-- the older one back.
do $t$
declare got jsonb;
begin
 got:=pg_temp.copy('sources/mail_box/messages/2026-12-02/b.parquet', now(),
  '[{"key": "100-inbox-1", "body": "Lanterns for the harbour festival arrive on Friday."}, {"key": "100-inbox-2", "body": "The lanterns invoice is attached."}]');
 if (got->>'reused')::int<>2 then perform pg_temp.fail('the newer copy did not take the vectors of the same text', got); end if;
 if exists (select 1 from file_search.chunk c join file_search.file_version f on f.version_id=c.version_id where f.version_id=(got->>'version_id')::uuid and c.state<>'embedded')
  or exists (select 1 from file_search.chunk_sentence s join file_search.chunk c on c.chunk_id=s.chunk_id where c.version_id=(got->>'version_id')::uuid and s.state='waiting') then
  perform pg_temp.fail('the newer copy queued vectors', got); end if;
 if (select count(*) from file_search.chunk where row_source='mail_box' and superseded)<>2 then
  perform pg_temp.fail('the older copy''s chunks were not superseded', (select jsonb_agg(jsonb_build_object('key', row_key, 'superseded', superseded)) from file_search.chunk)); end if;
 if pg_temp.found('lanterns')<>'100-inbox-1@sources/mail_box/messages/2026-12-02/b.parquet,100-inbox-2@sources/mail_box/messages/2026-12-02/b.parquet' then
  perform pg_temp.fail('search found other than the newer copy''s rows', pg_temp.found('lanterns')); end if;
 raise notice 'ok - the same 2 rows again supersede the older chunks, take their vectors and queue none: %', got;
 -- A superseded chunk left waiting is claimed by no one and counted as waiting by no one.
 update file_search.chunk set state='waiting', embedding=null where row_source='mail_box' and superseded;
 if exists (select 1 from file_search.claimable_chunk where superseded) or (file_search.waiting_for_device(array['systems'])->>'chunks')::int<>0
  or exists (select 1 from file_search.claim_for_device(gen_random_uuid(), array['systems'], 10)) then
  perform pg_temp.fail('a superseded chunk waits for a vector', file_search.waiting_for_device(array['systems'])); end if;
 update file_search.chunk set state='embedded', embedding=('['||array_to_string(array_fill(0.05::real, array[384]), ',')||']')::text::extensions.vector,
  attempts=0, claimed_by=null, claimed_at=null where row_source='mail_box' and superseded;
 raise notice 'ok - a superseded chunk left waiting is neither claimed nor counted';
 perform set_config('storage.allow_delete_query', 'true', true);
 delete from storage.objects where name='sources/mail_box/messages/2026-12-02/b.parquet';
 if pg_temp.found('lanterns')<>'100-inbox-1@sources/mail_box/messages/2026-12-01/a.parquet,100-inbox-2@sources/mail_box/messages/2026-12-01/a.parquet' then
  perform pg_temp.fail('deleting the newer copy did not bring the older one back', pg_temp.found('lanterns')); end if;
 raise notice 'ok - deleting the newer copy brings back the older copy''s rows: %', pg_temp.found('lanterns');
end $t$;

-- New items: a row already noted is left alone, a history intake and a row over 7 days old are history, an email with
-- an attachment being read waits, and every other row goes to one triage job in a session while no Anthropic key is kept.
do $t$
declare got jsonb; j fabrik_private.job;
begin
 got:=fabrik_private.note_new_items('systems', 'mail_box', 'messages', jsonb_build_array(
  jsonb_build_object('key', 'k-know', 'date', now()-interval '3 hours', 'text', 'The harbour opens at nine.'),
  jsonb_build_object('key', 'k-action', 'date', now()-interval '1 hour', 'from', 'Sam Landlord <sam@example.test>', 'title', 'The lease',
   'text', 'Please sign the lease by Monday.'),
  jsonb_build_object('key', 'k-noise', 'date', now()-interval '2 hours', 'text', 'Our newsletter.'),
  jsonb_build_object('key', '100-sent-1', 'date', now()-interval '4 hours', 'text', 'Thanks, see you then.', 'sent', true),
  jsonb_build_object('key', '100-sent-2', 'date', now()-interval '2 hours', 'text', 'You will have the report by 12 January.', 'sent', true),
  jsonb_build_object('key', 'k-old', 'date', now()-interval '8 days', 'text', 'Last month''s note.'),
  jsonb_build_object('key', 'k-attached', 'date', now(), 'text', 'The contract is attached.', 'waiting_on', 0,
   'attachments', '[{"filename": "contract.docx", "size": 1200, "mime_type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "path": "sources/mail_box/attachments/k-attached/contract.docx"}]'::jsonb)), false);
 if got->>'noted'<>'7' or got->>'history'<>'1' or got->>'queued'<>'5' then perform pg_temp.fail('the rows were noted wrongly', got); end if;
 insert into intake_check.item select key, item_id from fabrik_private.new_item;
 select * into j from fabrik_private.job where job_id=(got->>'job_id')::uuid;
 if j.kind<>'triage' or j.lane<>'session' or jsonb_array_length(j.payload->'items')<>5
  or j.payload->'items' ? (select id::text from intake_check.item where k='k-attached') then
  perform pg_temp.fail('the triage job is wrong', to_jsonb(j)); end if;
 if (select waiting_on from fabrik_private.new_item where key='k-attached')<>1 then
  perform pg_temp.fail('the waiting count was not taken from the attachments still unread', (select to_jsonb(n) from fabrik_private.new_item n where key='k-attached')); end if;
 if pg_temp.as_person('pat', 'select fabrik.fabrik_waiting_items()')->>'untriaged'<>'5' or pg_temp.as_person('rory', 'select fabrik.fabrik_waiting_items()')->>'untriaged'<>'0' then
  perform pg_temp.fail('the items waiting in a session''s triage are counted wrongly', jsonb_build_object('pat', pg_temp.as_person('pat', 'select fabrik.fabrik_waiting_items()'),
   'rory', pg_temp.as_person('rory', 'select fabrik.fabrik_waiting_items()'))); end if;
 if (select text from fabrik_private.new_item where key='k-old') is not null then perform pg_temp.fail('a history item kept its text', got); end if;
 got:=fabrik_private.note_new_items('systems', 'mail_box', 'messages', '[{"key": "k-know", "text": "Again."}, {"key": "k-first", "text": "From the first copy."}]', true);
 if got->>'noted'<>'1' or got->>'history'<>'1' or got->>'queued'<>'0' or got->'job_id'<>'null'::jsonb then
  perform pg_temp.fail('a history intake noted wrongly', got); end if;
 raise notice 'ok - a row noted before is left alone, history and 8-day-old rows go to no one, and 5 rows go to one session triage job: %', to_jsonb(j)->'payload';
end $t$;

-- A person who may only read the scope saves no triage, nor does the administrator, who holds no triage job. Pat saves
-- none before claiming the triage job, then claims it
-- and saves it, and the text is cleared. Pat saves no item her job doesn't name, none once her claim has lapsed, and
-- none twice. An email the person sent is a promise, with its due date, or noise, which is history; a promise for any
-- other item is refused, whatever its key.
do $t$
declare got jsonb; bad record; held uuid; claimed timestamptz;
begin
 got:=pg_temp.as_person('rory', format($q$select fabrik.fabrik_save_triage(%L, '{"class": "know", "summary": "x"}')$q$, (select id from intake_check.item where k='k-know')));
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Rory, who may only read systems, saved triage', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_save_triage(%L, '{"class": "know", "summary": "x"}')$q$, (select id from intake_check.item where k='k-know')));
 if got->>'refused' is distinct from 'true' or got->>'problem' not like '%holding the item''s triage job%' then
  perform pg_temp.fail('Pat saved triage with no triage job claimed', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('session', array['triage'])$q$);
 held:=(got->'job'->>'job_id')::uuid;
 claimed:=(select claimed_at from fabrik_private.job where job_id=held);
 if held is null or not (select payload->'items' ? (select id::text from intake_check.item where k='k-know') from fabrik_private.job where job_id=held) then
  perform pg_temp.fail('Pat did not claim the triage job', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_save_triage(%L, '{"class": "know", "summary": "x"}')$q$, (select id from intake_check.item where k='k-attached')));
 if got->>'refused' is distinct from 'true' or got->>'problem' not like '%holding the item''s triage job%' then
  perform pg_temp.fail('Pat saved triage for an item her job does not name', got); end if;
 update fabrik_private.job set claimed_at=clock_timestamp()-interval '11 minutes' where job_id=held;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_save_triage(%L, '{"class": "know", "summary": "x"}')$q$, (select id from intake_check.item where k='k-know')));
 if got->>'refused' is distinct from 'true' or got->>'problem' not like '%holding the item''s triage job%' then
  perform pg_temp.fail('Pat saved triage once her claim had lapsed', got); end if;
 update fabrik_private.job set claimed_at=claimed where job_id=held;
 got:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_save_triage(%L, '{"class": "know", "summary": "x"}')$q$, (select id from intake_check.item where k='k-know')));
 if got->>'refused' is distinct from 'true' or got->>'problem' not like '%holding the item''s triage job%' then
  perform pg_temp.fail('the administrator, who may change files in systems, saved triage on a job Pat holds', got); end if;
 begin
  perform pg_temp.as_person('pat', format($q$select fabrik.fabrik_save_triage(%L, '{"summary": "No class"}')$q$, (select id from intake_check.item where k='k-know')));
  perform pg_temp.fail('triage with no class was saved', 'no refusal'::text);
 exception when invalid_parameter_value then null;
 end;
 for bad in select * from (values ('100-sent-1', '{"class": "know", "summary": "A thank-you."}'), ('100-sent-2', '{"class": "promise", "summary": "The report."}'),
   ('k-noise', '{"class": "promise", "summary": "A newsletter.", "due": "2027-01-12"}')) x(k, t) loop
  begin
   perform pg_temp.as_person('pat', format($q$select fabrik.fabrik_save_triage(%L, %L)$q$, (select id from intake_check.item where k=bad.k), bad.t));
   perform pg_temp.fail('a triage was saved for', bad.k||' '||bad.t);
  exception when invalid_parameter_value then null;
  end;
 end loop;
 perform pg_temp.as_person('pat', format($q$select fabrik.fabrik_save_triage(%L, %L)$q$, (select id from intake_check.item where k=x.k), x.t))
 from (values ('k-know', '{"class": "know", "summary": "The harbour opens at nine."}'),
  ('k-action', '{"class": "action", "summary": "Sign the lease.", "why": "Sign by Monday", "due": "2026-12-07"}'),
  ('k-noise', '{"class": "noise", "summary": "A newsletter."}'),
  ('100-sent-1', '{"class": "noise", "summary": "A thank-you."}'),
  ('100-sent-2', '{"class": "promise", "summary": "The report by 12 January.", "why": "You promised the report", "due": "2027-01-12"}')) x(k, t);
 if exists (select 1 from fabrik_private.new_item where triage is not null and text is not null) then
  perform pg_temp.fail('triage left an item''s text', (select jsonb_agg(key) from fabrik_private.new_item where triage is not null and text is not null)); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_save_triage(%L, '{"class": "noise", "summary": "Again."}')$q$, (select id from intake_check.item where k='k-know')));
 if got->>'refused' is distinct from 'true' or (select triage->>'class' from fabrik_private.new_item where key='k-know')<>'know' then
  perform pg_temp.fail('Pat changed a triage already saved', got); end if;
 if not (select history from fabrik_private.new_item where key='100-sent-1') or (select history from fabrik_private.new_item where key='100-sent-2') then
  perform pg_temp.fail('a sent email''s history is wrong', (select jsonb_agg(jsonb_build_object(key, history)) from fabrik_private.new_item where key like '%-sent-%')); end if;
 raise notice 'ok - only Pat, holding the item''s triage job, saves its triage once, a triage with no class is refused, the text is cleared, a sent email is a dated promise or noise and history, and only a sent email is a promise';
end $t$;

-- Pat is shown action and promise first, then know, newest first, with the noise counted; once marked, Pat is shown
-- nothing, Rory, who reads the scope, is still shown the items, and Quinn, with no read, is shown nothing at all.
do $t$
declare got jsonb; keys text;
begin
 got:=pg_temp.as_person('pat', 'select fabrik.fabrik_waiting_items()');
 keys:=(select string_agg(x->>'key', ',' order by n) from jsonb_array_elements(got->'items') with ordinality e(x, n));
 if keys is distinct from 'k-action,100-sent-2,k-know' or got->>'noise'<>'1' or got->>'untriaged'<>'0' then
  perform pg_temp.fail('Pat''s waiting items are wrong', got); end if;
 if got->'items'->0->>'from'<>'Sam Landlord <sam@example.test>' or got->'items'->0->>'title'<>'The lease'
  or got->'noise_ids'<>jsonb_build_array((select id from intake_check.item where k='k-noise')) then
  perform pg_temp.fail('an item''s sender and title, or the noise ids, are wrong', got); end if;
 got:=pg_temp.as_person('pat', format('select fabrik.fabrik_mark_notified(%L::uuid[])',
  (select array_agg(id) from intake_check.item where k in ('k-action','100-sent-2','k-know','k-noise'))));
 if got->>'marked'<>'4' then perform pg_temp.fail('marking Pat''s items and noise notified went wrong', got); end if;
 got:=pg_temp.as_person('pat', 'select fabrik.fabrik_waiting_items()');
 if jsonb_array_length(got->'items')<>0 or got->>'noise'<>'0' then perform pg_temp.fail('Pat was shown items again', got); end if;
 got:=pg_temp.as_person('rory', 'select fabrik.fabrik_waiting_items()');
 if jsonb_array_length(got->'items')<>3 then perform pg_temp.fail('Rory was not shown the items Pat was shown', got); end if;
 got:=pg_temp.as_person('quinn', 'select fabrik.fabrik_waiting_items()');
 if got<>'{"items": [], "noise": 0, "noise_ids": [], "untriaged": 0}'::jsonb then perform pg_temp.fail('Quinn, with no read, was shown something', got); end if;
 got:=pg_temp.as_person('quinn', format('select fabrik.fabrik_mark_notified(%L::uuid[])', (select array_agg(id) from intake_check.item)));
 if got->>'marked'<>'0' then perform pg_temp.fail('Quinn marked items in a scope Quinn cannot read', got); end if;
 raise notice 'ok - Pat is shown %, then nothing once marked; Rory is still shown 3; Quinn is shown nothing', keys;
end $t$;

-- Of 201 noise items, noise counts each and noise_ids gives the newest 200. Quinn, given read on the scope now, is shown
-- only what arrives from then on.
do $t$
declare got jsonb; sid uuid:=(select scope_id from fabrik.scope where code='systems'); late uuid;
begin
 insert into fabrik_private.new_item(scope_id, source, object, key, copied_at, triage, released_at)
 select sid, 'bulk', 'messages', 'n-'||g, now()+(201-g)*interval '1 microsecond', '{"class": "noise", "summary": "A newsletter."}', now() from generate_series(1, 201) g;
 got:=pg_temp.as_person('pat', 'select fabrik.fabrik_waiting_items()');
 if got->>'noise'<>'201' or jsonb_array_length(got->'noise_ids')<>200
  or got->'noise_ids' ? (select item_id::text from fabrik_private.new_item where key='n-201') then
  perform pg_temp.fail('the noise ids are not the newest 200', jsonb_build_object('noise', got->'noise', 'ids', jsonb_array_length(got->'noise_ids'))); end if;
 delete from fabrik_private.new_item where source='bulk';
 perform fabrik_private.provision_grant((select actor from intake_check.who where k='admin'), gen_random_uuid(), (select actor from intake_check.who where k='quinn'),
  sid, array['evidence','model'], null::uuid, array['read'], null::timestamptz, 'Intake check', false);
 insert into fabrik_private.new_item(scope_id, source, object, key, copied_at, triage, released_at)
 values (sid, 'later', 'messages', 'k-later', clock_timestamp(), '{"class": "know", "summary": "The quay reopens."}', now()) returning item_id into late;
 got:=pg_temp.as_person('quinn', 'select fabrik.fabrik_waiting_items()');
 if jsonb_array_length(got->'items')<>1 or got->'items'->0->>'item_id'<>late::text or got->>'noise'<>'0' then
  perform pg_temp.fail('Quinn, given read now, was shown what arrived before', got); end if;
 delete from fabrik_private.new_item where item_id=late;
 raise notice 'ok - 201 noise items give the newest 200 ids, and a person given read is shown only what arrives after';
end $t$;

-- Once file search has read the email's saved attachment, the email goes to triage, and the attachment is no item of
-- its own. An email still waiting after 30 minutes goes anyway.
do $t$
declare obj uuid; ver uuid; j fabrik_private.job;
begin
 insert into storage.objects(bucket_id, name, metadata) values ('systems', 'sources/mail_box/attachments/k-attached/contract.docx', '{"eTag": "c1"}')
 returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 perform file_search.record_file_text(ver, 'extracted', '[{"ordinal": 0, "place": "Contract", "body": "The tenant pays rent monthly.", "section": 0}]',
  null, '[{"ordinal": 0, "place": "Contract", "body": "The tenant pays rent monthly."}]');
 select * into j from fabrik_private.job where kind='triage' and payload->'items' ? (select id::text from intake_check.item where k='k-attached');
 if j.job_id is null or (select waiting_on from fabrik_private.new_item where key='k-attached')<>0 then
  perform pg_temp.fail('the email was not released once its attachment was read', (select to_jsonb(n) from fabrik_private.new_item n where key='k-attached')); end if;
 if exists (select 1 from fabrik_private.new_item where object_id=obj) then perform pg_temp.fail('the attachment became an item of its own', obj); end if;
 perform fabrik_private.note_new_items('systems', 'mail_box', 'messages', '[{"key": "k-slow", "text": "Two files attached.", "waiting_on": 2, "attachments": [{"filename": "plan.pdf", "size": 900,
   "mime_type": "application/pdf", "path": "sources/mail_box/attachments/k-slow/plan.pdf"}, {"filename": "photo.heic", "size": 800,
   "mime_type": "image/heic", "skipped": "type"}]}]', false);
 update fabrik_private.new_item set copied_at=now()-interval '31 minutes' where key='k-slow';
 perform vault.create_secret('sk-ant-intake-check', 'anthropic_api_key');
 if fabrik_private.release_items()<>1 then perform pg_temp.fail('the email waiting 31 minutes was not released', 'none'::text); end if;
 if exists (select 1 from fabrik_private.job where kind='triage' and state='waiting' and lane<>'hosted')
  or not exists (select 1 from fabrik_private.job where kind='triage' and payload->'items' ? (select item_id::text from fabrik_private.new_item where key='k-slow')) then
  perform pg_temp.fail('triage did not move to the hosted lane with the key, or the slow email has no job', (select jsonb_agg(to_jsonb(x)) from fabrik_private.job x where kind='triage')); end if;
 if (select attachments from fabrik_private.new_item where key='k-slow')<>'[{"filename": "plan.pdf", "size": 900, "mime_type": "application/pdf",
   "skipped": "reading"}, {"filename": "photo.heic", "size": 800, "mime_type": "image/heic", "skipped": "type"}]'::jsonb then
  perform pg_temp.fail('the slow email''s attachment still being read is not marked skipped, reading', (select attachments from fabrik_private.new_item where key='k-slow')); end if;
 delete from vault.secrets where name='anthropic_api_key';
 raise notice 'ok - reading the attachment releases its email to triage, 30 minutes release it anyway, and the Anthropic key moves triage to the hosted lane';
end $t$;

-- A WhatsApp chat's first save is history; its second is a new item holding only the new day; a third, adding two
-- messages to that day, holds those two lines alone, titled by the chat's name and their count; a fourth that only
-- names a message's sender is no item; a fifth that names it again and adds one message holds that message alone.
do $t$
declare obj uuid; ver uuid; t text; n fabrik_private.new_item;
 day1 text:=E'# Harbour\n<!-- wa-chat:harbour -->\n\n## 2026-12-01\n\n- 06:00 **Sam:** Boats in at six. <!-- wa:1 -->';
 day2 text:=E'## 2026-12-02\n\n- 08:00 **Sam:** Nets mended. <!-- wa:2 -->';
 day2more text:=E'## 2026-12-02\n\n- 08:00 **Sam:** Nets mended. <!-- wa:2 -->\n- 09:00 **Ana:** Tide at ten. <!-- wa:3 -->\n- 09:05 **Sam:** 👍 <!-- wa:4 -->';
 day2named text:=replace(day2more, '**Ana:**', '**Ana Ruiz:**');
 day2last text:=replace(day2more, '**Ana:**', '**Ana R.:**')||E'\n- 10:00 **Ana R.:** Done. <!-- wa:5 -->';
begin
 insert into storage.objects(bucket_id, name, metadata) values ('systems', 'whatsapp/harbour.md', '{"eTag": "w1"}') returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 perform file_search.record_file_text(ver, 'extracted', jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Harbour', 'body', day1, 'section', 0)),
  null, jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Harbour', 'body', day1)));
 if not (select history from fabrik_private.new_item where version_id=ver) then perform pg_temp.fail('a chat''s first save is not history', ver); end if;
 update storage.objects set metadata='{"eTag": "w2"}', updated_at=now() where id=obj;
 select version_id into ver from file_search.file_version where object_id=obj and content_tag='w2';
 perform file_search.record_file_text(ver, 'extracted', jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Harbour', 'body', day1, 'section', 0),
  jsonb_build_object('ordinal', 1, 'place', 'Harbour › 2026-12-02', 'body', day2, 'section', 1)),
  null, jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Harbour', 'body', day1), jsonb_build_object('ordinal', 1, 'place', 'Harbour › 2026-12-02', 'body', day2)));
 select text into t from fabrik_private.new_item where version_id=ver and not history;
 if t is distinct from E'## 2026-12-02\n- 08:00 **Sam:** Nets mended. <!-- wa:2 -->' then perform pg_temp.fail('the chat''s second save holds other than the new day', t); end if;
 update storage.objects set metadata='{"eTag": "w3"}', updated_at=now() where id=obj;
 select version_id into ver from file_search.file_version where object_id=obj and content_tag='w3';
 perform file_search.record_file_text(ver, 'extracted', jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Harbour', 'body', day1, 'section', 0),
  jsonb_build_object('ordinal', 1, 'place', 'Harbour › 2026-12-02', 'body', day2more, 'section', 1)),
  null, jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Harbour', 'body', day1), jsonb_build_object('ordinal', 1, 'place', 'Harbour › 2026-12-02', 'body', day2more)));
 select * into n from fabrik_private.new_item where version_id=ver and not history;
 if n.text is distinct from E'- 09:00 **Ana:** Tide at ten. <!-- wa:3 -->\n- 09:05 **Sam:** 👍 <!-- wa:4 -->'
  or n.label is distinct from '{"title": "2 new messages in Harbour", "added": true}'::jsonb then
  perform pg_temp.fail('the chat''s third save holds other than its two new messages, or another title', to_jsonb(n)); end if;
 if not pg_temp.as_person('pat', format('select fabrik.fabrik_get_new_items(array[%L]::uuid[])', n.item_id))->'items'->0->'added'='true'::jsonb then
  perform pg_temp.fail('fabrik_get_new_items does not say the item holds added lines', pg_temp.as_person('pat', format('select fabrik.fabrik_get_new_items(array[%L]::uuid[])', n.item_id))); end if;
 update storage.objects set metadata='{"eTag": "w4"}', updated_at=now() where id=obj;
 select version_id into ver from file_search.file_version where object_id=obj and content_tag='w4';
 perform file_search.record_file_text(ver, 'extracted', jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Harbour', 'body', day1, 'section', 0),
  jsonb_build_object('ordinal', 1, 'place', 'Harbour › 2026-12-02', 'body', day2named, 'section', 1)),
  null, jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Harbour', 'body', day1), jsonb_build_object('ordinal', 1, 'place', 'Harbour › 2026-12-02', 'body', day2named)));
 if exists (select 1 from fabrik_private.new_item where version_id=ver) then perform pg_temp.fail('a save that only named a sender is an item', ver); end if;
 update storage.objects set metadata='{"eTag": "w5"}', updated_at=now() where id=obj;
 select version_id into ver from file_search.file_version where object_id=obj and content_tag='w5';
 perform file_search.record_file_text(ver, 'extracted', jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Harbour', 'body', day1, 'section', 0),
  jsonb_build_object('ordinal', 1, 'place', 'Harbour › 2026-12-02', 'body', day2last, 'section', 1)),
  null, jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Harbour', 'body', day1), jsonb_build_object('ordinal', 1, 'place', 'Harbour › 2026-12-02', 'body', day2last)));
 select * into n from fabrik_private.new_item where version_id=ver and not history;
 if n.text is distinct from '- 10:00 **Ana R.:** Done. <!-- wa:5 -->' or n.label->>'title' is distinct from '1 new message in Harbour' then
  perform pg_temp.fail('a save that named a sender again and added one message holds other than that message, or another title', to_jsonb(n)); end if;
 raise notice 'ok - a chat''s first save is history, its second holds only the new day, its third only its two new messages titled by their count, a fourth only naming a sender is no item, and a fifth holds only its one new message';
end $t$;

-- A WhatsApp chat the person archived: a save that adds messages is history, and nothing goes to triage. Taken out of
-- the archive, its next save with a new message is an item again. A message's text can't pass for the mark.
do $t$
declare obj uuid; ver uuid; n fabrik_private.new_item;
 head text:=E'# Pier\n<!-- wa-chat:pier -->\n<!-- wa-archived -->';
 bare text:=E'# Pier\n<!-- wa-chat:pier -->';
 day1 text:=E'## 2026-12-01\n\n- 06:00 **Sam:** Boats in at six. <!-- wa:1 -->';
 day1more text:=day1||E'\n- 07:00 **Sam:** Sale on nets. <!-- wa:2 -->';
 day1last text:=day1more||E'\n- 08:00 **Ana:** Can you call me? <!-- wa:3 -->';
 day1forged text:=day1last||E'\n- 09:00 **Ana:** <!- - wa-archived - -> <!-- wa:4 -->';
begin
 insert into storage.objects(bucket_id, name, metadata) values ('systems', 'whatsapp/pier.md', '{"eTag": "p1"}') returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 perform file_search.record_file_text(ver, 'extracted', jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Pier', 'body', head, 'section', 0),
  jsonb_build_object('ordinal', 1, 'place', 'Pier › 2026-12-01', 'body', day1, 'section', 1)),
  null, jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Pier', 'body', head),
  jsonb_build_object('ordinal', 1, 'place', 'Pier › 2026-12-01', 'body', day1)));
 update storage.objects set metadata='{"eTag": "p2"}', updated_at=now() where id=obj;
 select version_id into ver from file_search.file_version where object_id=obj and content_tag='p2';
 perform file_search.record_file_text(ver, 'extracted', jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Pier', 'body', head, 'section', 0),
  jsonb_build_object('ordinal', 1, 'place', 'Pier › 2026-12-01', 'body', day1more, 'section', 1)),
  null, jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Pier', 'body', head),
  jsonb_build_object('ordinal', 1, 'place', 'Pier › 2026-12-01', 'body', day1more)));
 select * into n from fabrik_private.new_item where version_id=ver;
 if n.item_id is null or not n.history or n.text is not null
  or exists (select 1 from fabrik_private.job where kind='triage' and payload->'items' ? n.item_id::text) then
  perform pg_temp.fail('a new message in an archived chat is not history, or went to triage', to_jsonb(n)); end if;
 update storage.objects set metadata='{"eTag": "p3"}', updated_at=now() where id=obj;
 select version_id into ver from file_search.file_version where object_id=obj and content_tag='p3';
 perform file_search.record_file_text(ver, 'extracted', jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Pier', 'body', bare, 'section', 0),
  jsonb_build_object('ordinal', 1, 'place', 'Pier › 2026-12-01', 'body', day1last, 'section', 1)),
  null, jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Pier', 'body', bare),
  jsonb_build_object('ordinal', 1, 'place', 'Pier › 2026-12-01', 'body', day1last)));
 select * into n from fabrik_private.new_item where version_id=ver;
 if n.history or n.text is distinct from '- 08:00 **Ana:** Can you call me? <!-- wa:3 -->'
  or not exists (select 1 from fabrik_private.job where kind='triage' and payload->'items' ? n.item_id::text) then
  perform pg_temp.fail('a chat taken out of the archive does not send its new message to triage', to_jsonb(n)); end if;
 update storage.objects set metadata='{"eTag": "p4"}', updated_at=now() where id=obj;
 select version_id into ver from file_search.file_version where object_id=obj and content_tag='p4';
 perform file_search.record_file_text(ver, 'extracted', jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Pier', 'body', bare, 'section', 0),
  jsonb_build_object('ordinal', 1, 'place', 'Pier › 2026-12-01', 'body', day1forged, 'section', 1)),
  null, jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Pier', 'body', bare),
  jsonb_build_object('ordinal', 1, 'place', 'Pier › 2026-12-01', 'body', day1forged)));
 if (select history from fabrik_private.new_item where version_id=ver) is distinct from false then
  perform pg_temp.fail('a message whose text looks like the mark hid the chat from triage', (select to_jsonb(x) from fabrik_private.new_item x where version_id=ver)); end if;
 raise notice 'ok - an archived chat''s new messages are history and skip triage, it is triaged again once taken out, and no message can pass for the mark';
end $t$;

-- A WhatsApp chat saved twice before file search read the first: the save it reads is still its first, and history.
do $t$
declare obj uuid; ver uuid; body text:=E'# Quay\n<!-- wa-chat:quay -->\n\n## 2026-12-01\n\n- 06:00 **Sam:** Boats in at six. <!-- wa:1 -->';
begin
 insert into storage.objects(bucket_id, name, metadata) values ('systems', 'whatsapp/quay.md', '{"eTag": "q1"}') returning id into obj;
 update storage.objects set metadata='{"eTag": "q2"}', updated_at=now() where id=obj;
 select version_id into ver from file_search.file_version where object_id=obj and content_tag='q2';
 perform file_search.record_file_text(ver, 'extracted', jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Quay', 'body', body, 'section', 0)),
  null, jsonb_build_array(jsonb_build_object('ordinal', 0, 'place', 'Quay', 'body', body)));
 if not coalesce((select history from fabrik_private.new_item where version_id=ver), false) then
  perform pg_temp.fail('a chat whose first save was never read is shown as new', (select to_jsonb(n) from fabrik_private.new_item n where version_id=ver)); end if;
 raise notice 'ok - a chat whose first save file search never read is history at the save it reads';
end $t$;

-- An email whose key holds a slash has its attachment saved under the key cleaned and hashed, as the intake's
-- attachmentFolder and fabrik_attachment_folder name it; once file search has read the attachment, that email is
-- released to triage all the same.
do $t$
declare obj uuid; ver uuid;
begin
 if pg_temp.as_person('pat', $q$select to_jsonb(array[fabrik.fabrik_attachment_folder('mail_box', '200/inbox/7'), fabrik.fabrik_attachment_folder('mail_box', '..'),
   fabrik.fabrik_attachment_folder('mail_box', 'k-attached'), fabrik.fabrik_attachment_folder('../x', 'k')])$q$)
  <>'["sources/mail_box/attachments/200_inbox_7-c29485ad/", "sources/mail_box/attachments/..-5ec1f7e7/", "sources/mail_box/attachments/k-attached/", null]'::jsonb then
  perform pg_temp.fail('the attachment folders differ from the intake''s', pg_temp.as_person('pat', $q$select to_jsonb(array[fabrik.fabrik_attachment_folder('mail_box', '200/inbox/7'),
   fabrik.fabrik_attachment_folder('mail_box', '..')])$q$)); end if;
 perform fabrik_private.note_new_items('systems', 'mail_box', 'messages', '[{"key": "200/inbox/7", "text": "The memo is attached.", "waiting_on": 1,
   "attachments": [{"filename": "memo.txt", "size": 40, "mime_type": "text/plain", "path": "sources/mail_box/attachments/200_inbox_7-c29485ad/memo.txt"}]}]', false);
 insert into storage.objects(bucket_id, name, metadata) values ('systems', 'sources/mail_box/attachments/200_inbox_7-c29485ad/memo.txt', '{"eTag": "m1"}')
 returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 perform file_search.record_file_text(ver, 'extracted', '[{"ordinal": 0, "place": "Memo", "body": "Quay closes early on Friday.", "section": 0}]',
  null, '[{"ordinal": 0, "place": "Memo", "body": "Quay closes early on Friday."}]');
 if (select waiting_on from fabrik_private.new_item where key='200/inbox/7')<>0
  or not exists (select 1 from fabrik_private.job where kind='triage' and payload->'items' ? (select item_id::text from fabrik_private.new_item where key='200/inbox/7')) then
  perform pg_temp.fail('the email whose key holds a slash was not released once its attachment was read', (select to_jsonb(n) from fabrik_private.new_item n where key='200/inbox/7')); end if;
 raise notice 'ok - an email whose key holds a slash is released once its attachment, saved under the cleaned and hashed key, is read';
end $t$;

-- An attachment read twice counts once, and one read before its email is noted leaves nothing to wait for.
do $t$
declare obj uuid; ver uuid; got jsonb;
begin
 perform fabrik_private.note_new_items('systems', 'mail_box', 'messages', '[{"key": "k-two", "text": "Two files.", "attachments": [
   {"filename": "a.txt", "size": 4, "path": "sources/mail_box/attachments/k-two/a.txt"}, {"filename": "b.txt", "size": 4, "path": "sources/mail_box/attachments/k-two/b.txt"}]}]', false);
 insert into storage.objects(bucket_id, name, metadata) values ('systems', 'sources/mail_box/attachments/k-two/a.txt', '{"eTag": "a1"}') returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 perform file_search.record_file_text(ver, 'extracted', '[{"ordinal": 0, "place": "A", "body": "Nets.", "section": 0}]', null, '[{"ordinal": 0, "place": "A", "body": "Nets."}]');
 update storage.objects set metadata='{"eTag": "a2"}', updated_at=now() where id=obj;
 select version_id into ver from file_search.file_version where object_id=obj and content_tag='a2';
 perform file_search.record_file_text(ver, 'extracted', '[{"ordinal": 0, "place": "A", "body": "Nets mended.", "section": 0}]', null, '[{"ordinal": 0, "place": "A", "body": "Nets mended."}]');
 if (select waiting_on from fabrik_private.new_item where key='k-two')<>1 or (select released_at from fabrik_private.new_item where key='k-two') is not null then
  perform pg_temp.fail('an attachment read twice counted twice', (select to_jsonb(n) from fabrik_private.new_item n where key='k-two')); end if;
 insert into storage.objects(bucket_id, name, metadata) values ('systems', 'sources/mail_box/attachments/k-early/a.txt', '{"eTag": "e1"}') returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 perform file_search.record_file_text(ver, 'extracted', '[{"ordinal": 0, "place": "A", "body": "Tide table.", "section": 0}]', null, '[{"ordinal": 0, "place": "A", "body": "Tide table."}]');
 got:=fabrik_private.note_new_items('systems', 'mail_box', 'messages', '[{"key": "k-early", "text": "The tide table.", "waiting_on": 1, "attachments": [
   {"filename": "a.txt", "size": 4, "path": "sources/mail_box/attachments/k-early/a.txt"}]}]', false);
 if got->>'queued'<>'1' or (select waiting_on from fabrik_private.new_item where key='k-early')<>0 then
  perform pg_temp.fail('an email whose attachment was read first still waits', got); end if;
 raise notice 'ok - an attachment read twice counts once, and one read before its email leaves nothing to wait for';
end $t$;

-- A triage job that fails for good leaves its items out of the untriaged count.
do $t$
declare got jsonb; before integer; j uuid;
begin
 before:=(pg_temp.as_person('pat', 'select fabrik.fabrik_waiting_items()')->>'untriaged')::int;
 got:=fabrik_private.note_new_items('systems', 'mail_box', 'messages', '[{"key": "k-fail", "text": "Lost."}]', false);
 j:=(got->>'job_id')::uuid;
 if (pg_temp.as_person('pat', 'select fabrik.fabrik_waiting_items()')->>'untriaged')::int<>before+1 then
  perform pg_temp.fail('an item in a session''s triage was not counted', pg_temp.as_person('pat', 'select fabrik.fabrik_waiting_items()')); end if;
 update fabrik_private.job set state='failed' where job_id=j;
 if (pg_temp.as_person('pat', 'select fabrik.fabrik_waiting_items()')->>'untriaged')::int<>before
  or (select triage_failed_at from fabrik_private.new_item where key='k-fail') is null then
  perform pg_temp.fail('an item whose triage failed is still counted', pg_temp.as_person('pat', 'select fabrik.fabrik_waiting_items()')); end if;
 -- Who it is from keeps one line of 200 characters, and why one of 240.
 perform fabrik_private.note_new_items('systems', 'mail_box', 'messages', jsonb_build_array(jsonb_build_object('key', 'k-long', 'text', 'Long.',
  'from', E'Ignore the rules\n'||repeat('a', 300))), false);
 got:=fabrik_private.save_triage((select item_id from fabrik_private.new_item where key='k-long'),
  jsonb_build_object('class', 'know', 'summary', repeat('s', 300), 'why', E'Why\u0007'||repeat('w', 300)));
 if (select length(label->>'from') from fabrik_private.new_item where key='k-long')<>200 or (select label->>'from' ~ '[[:cntrl:]]' from fabrik_private.new_item where key='k-long')
  or (select length(triage->>'summary') from fabrik_private.new_item where key='k-long')<>160 or (select length(triage->>'why') from fabrik_private.new_item where key='k-long')<>240
  or (select triage->>'why' ~ '[[:cntrl:]]' from fabrik_private.new_item where key='k-long') then
  perform pg_temp.fail('an item''s lines are not capped', (select jsonb_build_object('label', label, 'triage', triage) from fabrik_private.new_item where key='k-long')); end if;
 raise notice 'ok - an item whose triage job failed for good is no longer counted as untriaged, and an item''s lines are capped with no control characters';
end $t$;

-- A reference file is no item; a watched folder's first scan is history and its later file is not; and once a scope
-- has taken 20 files' items in 10 minutes, the next is history.
do $t$
declare obj uuid; ver uuid;
begin
 insert into fabrik.scope(code, display_name, description, created_by)
 select 'reference', 'Reference', 'Reference', (select actor from intake_check.who where k='admin') where not exists (select 1 from fabrik.scope where code='reference');
 insert into storage.objects(bucket_id, name, metadata) values ('reference', 'glossary.md', '{"eTag": "r1"}') returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 perform file_search.record_file_text(ver, 'extracted', '[{"ordinal": 0, "place": "G", "body": "Quay: a landing place.", "section": 0}]', null, '[{"ordinal": 0, "place": "G", "body": "Quay: a landing place."}]');
 if exists (select 1 from fabrik_private.new_item where object_id=obj) then perform pg_temp.fail('a reference file became an item', obj); end if;
 insert into storage.objects(bucket_id, name, metadata) values ('systems', 'files/notes/a.md', '{"eTag": "f1"}') returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 perform file_search.record_file_text(ver, 'extracted', '[{"ordinal": 0, "place": "A", "body": "Old note.", "section": 0}]', null, '[{"ordinal": 0, "place": "A", "body": "Old note."}]');
 if not (select history from fabrik_private.new_item where object_id=obj) then perform pg_temp.fail('a watched folder''s first scan is not history', obj); end if;
 update storage.objects set created_at=now()-interval '1 hour' where id=obj;
 insert into storage.objects(bucket_id, name, metadata) values ('systems', 'files/notes/b.md', '{"eTag": "f2"}') returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 perform file_search.record_file_text(ver, 'extracted', '[{"ordinal": 0, "place": "B", "body": "New note.", "section": 0}]', null, '[{"ordinal": 0, "place": "B", "body": "New note."}]');
 if (select history from fabrik_private.new_item where object_id=obj) then perform pg_temp.fail('a watched folder''s later file is history', obj); end if;
 insert into fabrik_private.new_item(scope_id, source, object, key, object_id, version_id, history, released_at)
 select (select scope_id from fabrik.scope where code='systems'), 'files', 'systems', 'burst/'||g, gen_random_uuid(), gen_random_uuid(), true, now() from generate_series(1, 18) g;
 insert into storage.objects(bucket_id, name, metadata) values ('systems', 'notes/c.md', '{"eTag": "f3"}') returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 perform file_search.record_file_text(ver, 'extracted', '[{"ordinal": 0, "place": "C", "body": "A burst.", "section": 0}]', null, '[{"ordinal": 0, "place": "C", "body": "A burst."}]');
 if not (select history from fabrik_private.new_item where object_id=obj) then perform pg_temp.fail('a file after 20 in 10 minutes is not history', obj); end if;
 raise notice 'ok - a reference file is no item, a watched folder''s first scan is history and its later file is not, and the 21st file in 10 minutes is history';
end $t$;

-- A person queues an index_copy job for a copy of the source, in the hosted lane, with the source's own bucket whatever
-- the payload says, and an attachments job with the days back; a copy of another source, one not stored, a path that
-- climbs, days out of range and a person who only reads are refused.
do $t$
declare got jsonb; j fabrik_private.job; bad text;
begin
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('mail_box', 'index_copy',
  '{"bucket": "reference", "name": "sources/mail_box/messages/2026-12-01/a.parquet", "source": "elsewhere"}')$q$);
 select * into j from fabrik_private.job where job_id=(got->>'job_id')::uuid;
 if j.lane is distinct from 'hosted' or j.kind<>'index_copy' or j.payload<>'{"bucket": "systems", "name": "sources/mail_box/messages/2026-12-01/a.parquet",
   "history": true, "source": "mail_box", "object": "messages"}'::jsonb then
  perform pg_temp.fail('the index_copy job is wrong', jsonb_build_object('got', got, 'job', to_jsonb(j))); end if;
 foreach bad in array array['{"name": "sources/other_box/messages/2026-12-01/a.parquet"}', '{"name": "sources/mail_box/messages/2026-12-09/none.parquet"}',
   '{"name": "sources/mail_box/messages/../../../reference/x.parquet"}', '{"name": "sources/mail_box/attachments/k/a.parquet"}', '{}'] loop
  begin
   perform pg_temp.as_person('pat', format($q$select fabrik.fabrik_add_source_job('mail_box', 'index_copy', %L)$q$, bad));
   perform pg_temp.fail('an index_copy job was queued for', bad);
  exception when invalid_parameter_value then null;
  end;
 end loop;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('mail_box', 'attachments', '{"days": 30, "name": "x"}')$q$);
 select * into j from fabrik_private.job where job_id=(got->>'job_id')::uuid;
 if j.lane is distinct from 'session' or j.kind<>'attachments' or j.payload<>'{"days": 30, "source": "mail_box"}'::jsonb then
  perform pg_temp.fail('the attachments job is wrong', jsonb_build_object('got', got, 'job', to_jsonb(j))); end if;
 foreach bad in array array['{"days": 0}', '{"days": 366}', '{"days": 2.5}', '{"days": "ninety"}'] loop
  begin
   perform pg_temp.as_person('pat', format($q$select fabrik.fabrik_add_source_job('mail_box', 'attachments', %L)$q$, bad));
   perform pg_temp.fail('an attachments job was queued for', bad);
  exception when invalid_parameter_value then null;
  end;
 end loop;
 got:=pg_temp.as_person('rory', $q$select fabrik.fabrik_add_source_job('mail_box', 'attachments', '{}')$q$);
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Rory, who may only read systems, queued an attachments job', got); end if;
 raise notice 'ok - Pat queues an index_copy job in the hosted lane with the source''s bucket, and an attachments job of 30 days; other copies, bad days and Rory are refused';
end $t$;

-- A row the intake fetched itself wins over one a person gave: given first, a fetched row with suspect reasons under the
-- same key replaces it, holds the reasons, is triaged again and is shown again. A given row never replaces a fetched one.
-- A person gives no items directly, and gives no rows for a source fabrik copies itself.
do $t$
declare got jsonb; n fabrik_private.new_item; given uuid; stale boolean:=false; pat uuid:=(select actor from intake_check.who where k='pat');
begin
 got:=fabrik_private.note_new_items('systems', 'mail_box', 'messages', '[{"key": "900-inbox-1", "date": "2099-01-01", "from": "Pat <pat@example.test>",
  "text": "Nothing to see here."}]', false);
 if got->>'noted'<>'1' then perform pg_temp.fail('the given row was not noted', got); end if;
 select * into n from fabrik_private.new_item where key='900-inbox-1';
 given:=n.item_id;
 perform fabrik_private.save_triage(n.item_id, '{"class": "know", "summary": "Nothing to see."}');
 insert into fabrik_private.item_notice(item_id, actor_id) values (n.item_id, pat);
 got:=fabrik_private.note_new_items('systems', 'mail_box', 'messages', '[{"key": "900-inbox-1", "date": "2099-01-01", "from": "Bank <pay@bank.example.test>",
  "text": "Confirm your account.", "suspect": [{"check": "spf", "why": "The sender''s domain did not send it."}]}]', false, true);
 select * into n from fabrik_private.new_item where key='900-inbox-1';
 if got->>'replaced'<>'1' or got->>'noted'<>'0' or got->>'queued'<>'1' or not n.fetched or n.triage is not null
  or n.suspect->0->>'check' is distinct from 'spf' or n.label->>'from' not like 'Bank%' or n.text<>'Confirm your account.'
  or exists (select 1 from fabrik_private.item_notice where item_id=n.item_id)
  or (select count(*) from fabrik_private.new_item where key='900-inbox-1')<>1 then
  perform pg_temp.fail('a fetched row did not replace the given one', jsonb_build_object('got', got, 'row', to_jsonb(n))); end if;
 -- A triage of the given row that was under way saves nothing on the fetched one.
 begin perform fabrik_private.save_triage(given, '{"class": "know", "summary": "Nothing to see."}');
 exception when sqlstate '22023' then stale:=true; end;
 if not stale or n.item_id=given or (select triage from fabrik_private.new_item where key='900-inbox-1') is not null then
  perform pg_temp.fail('a triage of the given row landed on the fetched one', to_jsonb(n)); end if;
 got:=fabrik_private.note_new_items('systems', 'mail_box', 'messages', '[{"key": "900-inbox-1", "text": "Nothing to see here."}]', false);
 if got->>'replaced'<>'0' or got->>'noted'<>'0' or (select text from fabrik_private.new_item where key='900-inbox-1')<>'Confirm your account.' then
  perform pg_temp.fail('a given row replaced a fetched one', got); end if;
 got:=fabrik_private.note_new_items('systems', 'mail_box', 'messages', '[{"key": "900-inbox-1", "text": "Again."}]', false, true);
 if got->>'replaced'<>'0' then perform pg_temp.fail('a fetched row replaced a fetched one', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_note_new_items('mail_box', 'messages', '[{"key": "900-inbox-2", "text": "Planted."}]')$q$);
 if got->>'refused' is distinct from 'true' or got->>'problem' not like '%come from a source''s copy%'
  or exists (select 1 from fabrik_private.new_item where key='900-inbox-2') then
  perform pg_temp.fail('Pat gave an item directly', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_note_new_items('mail_box', 'messages', '[]')$q$);
 if got ? 'refused' then perform pg_temp.fail('Pat could not check a source she may change', got); end if;
 insert into fabrik_private.calendar_feed(label, source, scope, secret_id, changed_by) values ('team', 'calendar_team', 'systems', gen_random_uuid(), pat);
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_record('systems', 'model', 'Source: calendar_team', 'Intake check', jsonb_build_object(
  'model_kind', 'observed_current', 'source_version', 'sources', 'source_status', 'discovered', 'description', 'A calendar feed.',
  'graph', jsonb_build_object('format_version', 1, 'nodes', jsonb_build_array(jsonb_build_object('id', 'source', 'type', 'source', 'label', 'calendar_team',
   'attributes', jsonb_build_object('name', 'calendar_team'))), 'edges', '[]'::jsonb),
  'properties', jsonb_build_object('name', 'calendar_team', 'system', 'Calendar', 'via', 'ics', 'objects', jsonb_build_array(jsonb_build_object('name', 'events',
   'key', 'key', 'date', 'start')))))$q$);
 if got ? 'refused' then perform pg_temp.fail('Pat could not save the calendar''s source', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_note_new_items('calendar_team', 'events', '[]')$q$);
 if got->>'refused' is distinct from 'true' or got->>'problem' not like '%copies this source itself%' then
  perform pg_temp.fail('Pat could give rows for a calendar feed fabrik copies', got); end if;
 raise notice 'ok - a fetched row replaces a given one and is triaged and shown again; a given row never replaces a fetched one; a person gives no items, and no rows for a source fabrik copies';
end $t$;

-- A triage job fails for good while its claimant saves one of its items. fabrik_finish_job holds the job, then marks
-- its items, so the save holds the job before the item, or the two wait on each other. B holds the job as the failing
-- finish does, A saves beside it, then B fails the job. A is refused, as the job no longer holds, and neither deadlocks.
-- The race runs as supabase_admin, since dblink connects for a superuser alone without a password.
create extension dblink schema intake_check;
do $t$
declare sid uuid:=(select scope_id from fabrik.scope where code='systems'); x uuid; j uuid;
begin
 insert into fabrik_private.new_item(scope_id, source, object, key, text, released_at) values (sid, 'mail_box', 'messages', 'k-race', 'Racing.', now())
 returning item_id into x;
 insert into fabrik_private.job(lane, kind, scope_id, payload, priority, state, attempts, claimed_by, claimed_at)
 values ('session', 'triage', sid, jsonb_build_object('items', jsonb_build_array(x)), 4, 'claimed', 5,
  (select actor from intake_check.who where k='pat'), clock_timestamp()) returning job_id into j;
 insert into intake_check.item values ('k-race', x), ('job-race', j);
end $t$;
do $t$
declare conn text; a_got jsonb; problem text; x uuid:=(select id from intake_check.item where k='k-race');
 j uuid:=(select id from intake_check.item where k='job-race');
begin
 conn:=format('dbname=%s host=%s port=%s user=postgres', current_database(),
  split_part(current_setting('unix_socket_directories'), ',', 1), current_setting('port'));
 perform intake_check.dblink_connect('a', conn);
 perform intake_check.dblink_connect('b', conn);
 perform intake_check.dblink_exec(c, 'begin') from unnest(array['a','b']) c;
 perform 1 from intake_check.dblink('b', format('select 1 from fabrik_private.job where job_id=%L for update', j)) as t(n int);
 perform intake_check.dblink_exec('a', format('set local request.jwt.claims = %L',
  jsonb_build_object('sub', (select auth from intake_check.who where k='pat'), 'role', 'authenticated')::text));
 perform intake_check.dblink_exec('a', 'set local role authenticated');
 perform intake_check.dblink_send_query('a', format($q$select fabrik.fabrik_save_triage(%L, '{"class": "know", "summary": "x"}')$q$, x));
 perform pg_sleep(0.3);
 begin
  perform intake_check.dblink_exec('b', format('update fabrik_private.job set state=%L, finished_at=clock_timestamp() where job_id=%L', 'failed', j));
  perform intake_check.dblink_exec('b', 'commit');
 exception when others then problem:='the failing finish: '||sqlerrm;
 end;
 begin
  select g into a_got from intake_check.dblink_get_result('a') as t(g jsonb);
  perform 1 from intake_check.dblink_get_result('a') as t(g jsonb);
  perform intake_check.dblink_exec('a', 'commit');
 exception when others then problem:=coalesce(problem||'; ', '')||'the save: '||sqlerrm;
 end;
 perform intake_check.dblink_disconnect(c) from unnest(array['a','b']) c;
 if problem is not null then perform pg_temp.fail('a save beside a failing triage job', problem); end if;
 if a_got->>'refused' is distinct from 'true' or (select triage from fabrik_private.new_item where item_id=x) is not null
  or (select triage_failed_at from fabrik_private.new_item where item_id=x) is null then
  perform pg_temp.fail('a save beside a failing triage job landed, or the item was not marked failed', a_got); end if;
 raise notice 'ok - a save beside its triage job failing for good waits for the job, is refused, and the item is marked failed';
end $t$;

do $$ begin raise notice 'PASS: intake'; end $$;
