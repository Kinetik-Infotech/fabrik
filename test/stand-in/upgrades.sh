#!/bin/sh
set -u
export LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8
PG=${PG_BIN:-/usr/local/opt/postgresql@17/bin}
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)

signature_sql() {
  cat <<SQL
select 'schema '||n.nspname||' owner='||pg_get_userbyid(n.nspowner)
 ||' acl='||coalesce((select string_agg(case when a.grantee=0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end||':'||a.privilege_type,',' order by 1) from aclexplode(n.nspacl) a),'default')
 ||' comment='||coalesce(obj_description(n.oid,'pg_namespace'),'')
from pg_namespace n where n.nspname in ($1)
union all
select 'fn '||n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||') owner='||pg_get_userbyid(p.proowner)
 ||' src='||md5(p.prosrc)||' cfg='||coalesce(array_to_string(p.proconfig,','),'')||' secdef='||p.prosecdef||' vol='||p.provolatile::text
 ||' acl='||coalesce((select string_agg(case when a.grantee=0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end||':'||a.privilege_type,',' order by 1) from aclexplode(p.proacl) a),'default')
 ||' comment='||coalesce(obj_description(p.oid,'pg_proc'),'')
from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ($1)
union all
select 'rel '||n.nspname||'.'||c.relname||' kind='||c.relkind::text||' owner='||pg_get_userbyid(c.relowner)||' rls='||c.relrowsecurity
 ||' acl='||coalesce((select string_agg(case when a.grantee=0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end||':'||a.privilege_type,',' order by 1) from aclexplode(c.relacl) a),'default')
 ||' comment='||coalesce(obj_description(c.oid,'pg_class'),'')
from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ($1) and c.relkind in ('r','v','S','m')
union all
select 'col '||table_schema||'.'||table_name||'.'||column_name||' '||data_type||' null='||is_nullable||' def='||coalesce(column_default,'')
from information_schema.columns where table_schema in ($1)
union all
select 'con '||c.conrelid::regclass||'.'||c.conname||' '||pg_get_constraintdef(c.oid)
from pg_constraint c join pg_namespace n on n.oid=c.connamespace where n.nspname in ($1)
union all
select 'idx '||schemaname||'.'||indexname||' '||indexdef from pg_indexes where schemaname in ($1)
union all
select 'pol '||schemaname||'.'||tablename||'.'||policyname||' '||cmd||' '||array_to_string(roles,',')||' q='||coalesce(qual,'')||' c='||coalesce(with_check,'')
from pg_policies where schemaname in ($1) or schemaname='storage'
union all
select 'trg '||t.tgrelid::regclass||'.'||t.tgname||' '||t.tgfoid::regprocedure from pg_trigger t where not t.tgisinternal
union all
select 'ledger '||id from $2
order by 1
SQL
}

free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
start() {
  if [ -n "${SLOT:-}" ]; then
    DIR=$OUT/slot-$SLOT; PORT=$(cat "$DIR/port")
    "$PG/createdb" -h "$DIR" -p "$PORT" -U supabase_admin -T fabrik_base fabrik || exit 1
    "$PG/psql" -h "$DIR" -p "$PORT" -d fabrik -U supabase_admin -q -c "grant create on database fabrik to postgres" || exit 1
    return
  fi
  DIR=$(mktemp -d "$OUT/cluster.XXXXXX")
  cp -cR "$OUT/template" "$DIR/data" 2>/dev/null || cp -R "$OUT/template" "$DIR/data" || exit 1
  for try in 1 2 3; do
    PORT=$(free_port)
    "$PG/pg_ctl" -D "$DIR/data" -o "-p $PORT -k $DIR -h 127.0.0.1" -l "$DIR/log" -w start >/dev/null && break
    [ "$try" -lt 3 ] || { echo "FAIL a cluster would not start:"; tail -5 "$DIR/log"; exit 1; }
  done
}
stop() {
  if [ -n "${SLOT:-}" ]; then
    "$PG/dropdb" -h "$DIR" -p "$PORT" -U supabase_admin --force fabrik >/dev/null 2>&1
    # shellcheck disable=SC2016
    "$PG/psql" -h "$DIR" -p "$PORT" -d fabrik_base -U supabase_admin -q -v ON_ERROR_STOP=1 -c "do \$d\$ declare r text; begin
      for r in select rolname from pg_roles where rolname <> all(string_to_array('$(cat "$OUT/roles")', ' ')) loop
        execute format('drop role %I', r); end loop; end \$d\$;" >/dev/null \
      || { echo "FAIL the roles a check made could not be dropped"; exit 1; }
    return
  fi
  "$PG/pg_ctl" -D "$DIR/data" stop -m immediate >/dev/null 2>&1; rm -rf "$DIR"
}
run() {
  "$PG/psql" -h "$DIR" -p "$PORT" -d fabrik -U postgres -q -v ON_ERROR_STOP=1 -1 -f "$1" >"$DIR/out" 2>&1 \
    || { echo "FAIL $2"; grep -v NOTICE "$DIR/out"; stop; exit 1; }
}
run_all() {
  message=$1; shift
  for f in "$@"; do printf 'discard all;\nbegin;\n\\i %s\ncommit;\n' "$f"; done \
    | "$PG/psql" -h "$DIR" -p "$PORT" -d fabrik -U postgres -q -v ON_ERROR_STOP=1 >"$DIR/out" 2>&1 \
    || { echo "FAIL $message"; grep -v NOTICE "$DIR/out"; stop; exit 1; }
}
signature() { signature_sql "$1" "$2" | "$PG/psql" -h "$DIR" -p "$PORT" -d fabrik -U postgres -tA -f - > "$3"; }
number() { basename "$1" | cut -c1-4; }

OUT=$(mktemp -d "${TMPDIR:-/tmp}/upgrades.XXXXXX")
stop_clusters() {
  find "$OUT" -name postmaster.pid 2>/dev/null | while read -r pid; do "$PG/pg_ctl" -D "$(dirname "$pid")" stop -m immediate >/dev/null 2>&1; done
}
trap 'stop_clusters; wait; stop_clusters; rm -rf "$OUT"' EXIT
trap 'exit 130' INT TERM HUP

"$PG/initdb" -D "$OUT/template" -U supabase_admin -A trust --lc-messages=C >/dev/null || exit 1
DIR=$OUT/template-run; mkdir -p "$DIR"; PORT=$(free_port)
"$PG/pg_ctl" -D "$OUT/template" -o "-p $PORT -k $DIR -h 127.0.0.1" -l "$DIR/log" -w start >/dev/null || { tail -5 "$DIR/log"; exit 1; }
"$PG/createdb" -h "$DIR" -p "$PORT" -U supabase_admin fabrik || exit 1
"$PG/psql" -h "$DIR" -p "$PORT" -d fabrik -U supabase_admin -q -v ON_ERROR_STOP=1 -f "$HERE/supabase.sql" >/dev/null || exit 1
"$PG/psql" -h "$DIR" -p "$PORT" -d fabrik -U supabase_admin -tA -c "select string_agg(rolname, ' ') from pg_roles" >"$OUT/roles" || exit 1
"$PG/pg_ctl" -D "$OUT/template" -m fast stop >/dev/null || exit 1

mkfifo "$OUT/slots" && exec 4<>"$OUT/slots" || exit 1
slot=0
while [ "$slot" -lt "${UPGRADE_JOBS:-4}" ]; do
  start; mv "$DIR" "$OUT/slot-$slot"; echo "$PORT" >"$OUT/slot-$slot/port"
  "$PG/pg_ctl" -D "$OUT/slot-$slot/data" -m fast stop >/dev/null || exit 1
  "$PG/pg_ctl" -D "$OUT/slot-$slot/data" -o "-p $PORT -k $OUT/slot-$slot -h 127.0.0.1" -l "$OUT/slot-$slot/log" -w start >/dev/null \
    || { tail -5 "$OUT/slot-$slot/log"; exit 1; }
  "$PG/psql" -h "$OUT/slot-$slot" -p "$PORT" -d postgres -U supabase_admin -q -c "alter database fabrik rename to fabrik_base" || exit 1
  echo "$slot" >&4; slot=$((slot+1))
done
JOBS=""
job() {
  name=$1; shift
  read -r free <&4
  ( SLOT=$free; export SLOT; ( "$@" ) >"$OUT/$name.out" 2>&1
    echo $? >"$OUT/$name.status.new"; mv "$OUT/$name.status.new" "$OUT/$name.status" ) &
  echo "$!" >"$OUT/$name.pid"; JOBS="$JOBS $name"
}
jobs_done() {
  failed=""
  for name in $JOBS; do
    until [ -f "$OUT/$name.status" ]; do
      if ! kill -0 "$(cat "$OUT/$name.pid")" 2>/dev/null; then [ -f "$OUT/$name.status" ] || echo 1 >"$OUT/$name.status"; break; fi
      wait "$(cat "$OUT/$name.pid")" 2>/dev/null || sleep 1
    done
    [ "$(cat "$OUT/$name.status")" = 0 ] || failed="$failed $name"
    cat "$OUT/$name.out"
  done
  JOBS=""
  [ -z "$failed" ] || exit 1
}

check() {
  label=$1; folder=$ROOT/$2; build=$3; schemas=$4; ledger=$5
  files=$(ls "$folder"/[0-9][0-9][0-9][0-9]-*.sql 2>/dev/null)
  key=$(echo "$label" | tr ' ' -)
  start
  run "$ROOT/$build" "the current $(basename "$build") does not build"
  signature "$schemas" "$ledger" "$OUT/new-$key"
  stop
  if [ -z "$files" ]; then echo "ok - $label has no upgrades yet, and a new build builds"; return; fi
  for file in $files; do
    grep -qx "ledger $(basename "$file" .sql)" "$OUT/new-$key" || { echo "FAIL a new build does not list $(basename "$file" .sql) in its ledger"; exit 1; }
  done
  echo "ok - a new build lists every $label upgrade in its ledger"
  for file in $files; do
    job "$key-$(basename "$file" .sql)" one_upgrade "$label" "$file" "$build" "$schemas" "$ledger" "$files"
  done
}

one_upgrade() {
  label=$1; file=$2; build=$3; schemas=$4; ledger=$5; files=$6; key=$(echo "$label" | tr ' ' -)
  trap 'echo "$SLOT" >&4' EXIT
  W=$(mktemp -d "$OUT/work.XXXXXX")
  (
    id=$(basename "$file" .sql)
    base=$(sed -n 's/^-- base: //p' "$file" | head -1)
    [ -n "$base" ] || { echo "FAIL $id names no base"; exit 1; }
    if [ "$base" = new ]; then
      cp "$ROOT/$build" "$W/base.sql" || exit 1
    else
      stored=$(sh "$HERE/upgrade-base.sh" "$key" "$id" "$base") || { echo "$stored"; exit 1; }
      cp "$stored" "$W/base.sql" || exit 1
    fi
    start
    run "$W/base.sql" "$id's base does not build"
    later=""
    for f in $files; do [ "$(number "$f")" -lt "$(number "$file")" ] || later="$later $f"; done
    for pass in first second; do
      # shellcheck disable=SC2086
      run_all "$id and the upgrades after it did not apply the $pass time over $id's base, at the file psql names:" $later
    done
    signature "$schemas" "$ledger" "$W/upgraded"
    stop
    if ! diff "$OUT/new-$key" "$W/upgraded" > "$W/diff"; then
      echo "FAIL a project upgraded from $id's base differs from a new build:"; cat "$W/diff"; exit 1
    fi
    if [ "$base" = new ]; then echo "ok - $id, applied twice over a new build, matches a new build"
    else echo "ok - $id, applied twice over its base, matches a new build"; fi
  )
}

FABRIK=setup
check fabrik $FABRIK/upgrades $FABRIK/setup.sql \
  "'fabrik','fabrik_private','fabrik_storage','fabrik_task'" fabrik_private.schema_upgrade
check "file search" $FABRIK/file-search-upgrades $FABRIK/file-search.sql \
  "'file_search'" file_search.schema_upgrade

agent_check() {
  trap 'echo "$SLOT" >&4' EXIT
  W=$(mktemp -d "$OUT/work.XXXXXX")
  stored=$(sh "$HERE/upgrade-base.sh" agent 0014-public-agents 682e03d) || { echo "$stored"; exit 1; }
  cp "$stored" "$W/base.sql" || exit 1
  start
  run "$W/base.sql" "0014's base does not build"
  echo "update fabrik_private.public_agent_setting set model = 'claude-sonnet-5-5', daily_cap_tokens = 7000;
    insert into fabrik_private.public_agent_usage(day, tokens) values ('2026-11-19', 1234);
    insert into storage.objects(bucket_id, name) values ('public-agent', 'KNOWLEDGE.md');" > "$W/used.sql"
  run "$W/used.sql" "the base's public agent settings could not be set"
  run "$ROOT/setup/upgrades/0014-public-agents.sql" "0014 did not apply over a used chat box"
  run "$ROOT/setup/upgrades/0014-public-agents.sql" "0014 did not apply twice over a used chat box"
  got=$("$PG/psql" -h "$DIR" -p "$PORT" -d fabrik -U postgres -tA -c "select string_agg(a.slug||' '||a.name||' '||a.model||' '||a.daily_cap_tokens||' '||u.slug||' '||u.tokens, ';')
    from fabrik_private.public_agent a join fabrik_private.public_agent_usage u on u.slug = a.slug")
  stop
  [ "$got" = "chat Chat claude-sonnet-5-5 7000 chat 1234" ] \
    || { echo "FAIL 0014 over a used chat box gives the agents and tokens: $got"; exit 1; }
  echo "ok - 0014 over a used chat box makes the agent chat, with the settings' model and cap and the day's tokens"
  start
  run "$W/base.sql" "0014's base does not build"
  run "$ROOT/setup/upgrades/0014-public-agents.sql" "0014 did not apply over an unused chat box"
  got=$("$PG/psql" -h "$DIR" -p "$PORT" -d fabrik -U postgres -tA -c "select count(*) from fabrik_private.public_agent")
  stop
  [ "$got" = 0 ] || { echo "FAIL 0014 over a chat box never used makes $got agents"; exit 1; }
  echo "ok - 0014 over a chat box never used makes no agent"
}
job agent-0014 agent_check
jobs_done
