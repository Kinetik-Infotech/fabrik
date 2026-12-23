select file_search.index_bucket(code) from fabrik.scope;
update file_search.indexed_bucket set ranked_apart=(bucket_id='reference'), searched_by_default=not starts_with(bucket_id, 'sessions_')
where bucket_id in (select code from fabrik.scope);

create function fabrik_storage.index_scope_bucket() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 perform file_search.index_bucket(new.code);
 update file_search.indexed_bucket set ranked_apart=(new.code='reference'), searched_by_default=not starts_with(new.code, 'sessions_')
 where bucket_id=new.code;
 return new;
end $$;
revoke all on function fabrik_storage.index_scope_bucket() from public, anon, authenticated;
create trigger scope_file_search after insert on fabrik.scope
 for each row execute function fabrik_storage.index_scope_bucket();

create or replace function file_search.readable_records() returns setof uuid
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 if not exists(select 1 from fabrik.actor x join fabrik.actor h on h.actor_id=x.accountable_human_id
  where x.auth_user_id=fabrik_private.request_auth_uid() and x.enabled and h.enabled and h.actor_kind='human') then
  return;
 end if;
 return query select r.record_id from fabrik.record r
  where r.deleted_at is null and r.record_id in (select fabrik_private.readable_records());
end $$;

create function fabrik_storage.index_record_version() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 perform file_search.queue_record(new.record_id, new.version_id, new.version_number,
  (select s.code from fabrik.record r join fabrik.scope s on s.scope_id=r.scope_id where r.record_id=new.record_id), new.title, new.payload);
 return new;
end $$;
create function fabrik_storage.index_record_change() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if new.deleted_at is not null and old.deleted_at is null then
  perform file_search.purge_record(new.record_id);
 elsif new.scope_id is distinct from old.scope_id then
  perform file_search.move_record(new.record_id, (select code from fabrik.scope where scope_id=new.scope_id));
 end if;
 return new;
end $$;
revoke all on function fabrik_storage.index_record_version(), fabrik_storage.index_record_change() from public, anon, authenticated;
create trigger record_version_file_search after insert on fabrik.record_version
 for each row execute function fabrik_storage.index_record_version();
create trigger record_file_search after update of scope_id, deleted_at on fabrik.record
 for each row execute function fabrik_storage.index_record_change();

select file_search.queue_record(v.record_id, v.version_id, v.version_number, s.code, v.title, v.payload)
from (select distinct on (x.record_id) x.* from fabrik.record_version x order by x.record_id, x.version_number desc) v
join fabrik.record r on r.record_id=v.record_id and r.deleted_at is null
join fabrik.scope s on s.scope_id=r.scope_id;

create or replace trigger file_text_jobs after update of state on file_search.file_version
 for each row when (new.state='extracted' and old.state is distinct from 'extracted') execute function fabrik_private.file_text_jobs();

create or replace trigger file_read_jobs after insert or update of state on file_search.file_version
 for each row when (new.state='waiting') execute function fabrik_private.file_read_jobs();

create or replace trigger file_new_items after update of state on file_search.file_version
 for each row when (old.state='waiting' and new.state in ('extracted','no_text','unsupported','failed')) execute function fabrik_private.file_new_items();
