#!/bin/sh
set -u
export LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8
PG=${PG_BIN:-/usr/local/opt/postgresql@17/bin}
DENO=${DENO:-$(command -v deno || echo "$HOME/.deno/bin/deno")}
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
SETUP=$HERE/../../setup
SEARCH=$SETUP
DRAWING=${DRAWING:-$HERE/../../plugins/fabrik/pages}
PRINT=${PRINT:-$HERE/../../plugins/fabrik/skills/print}

NO_BUILD="versions copies upgrades setup-flow"
OWN_DATABASE="upgrades setup-flow"
ALONE="permission-times"
FIRST="fabrik-apps jobs search-backlog file-search"
STEPS="versions copies claim-once claim-backlog connections-device database-summary constitution objectives replaced-backlog jobs search-backlog sources intake triage stored-checks saves-side-by-side work-requests permission-times own-records-times drawings file-search write-batches upgrades setup-flow maxy-import backup fabrik-apps relay routines mail send-later keep-current public-agent slack alerts calendar booking booking-emails chess chess-lessons chess-ahead chess-coach poker project-health"
if [ "${1:-}" = --list ]; then printf '%s\n' $STEPS; exit 0; fi
if [ "${1:-}" = --changed ]; then
  [ $# -eq 1 ] || { echo "FAIL --changed takes no step names."; exit 2; }
  picked=$(python3 "$HERE/steps.py" changed "$ROOT" $STEPS) || { echo "$picked"; exit 1; }
  if [ -z "$picked" ]; then echo "ok - no step covers the files changed against origin/main, so none runs"; exit 0; fi
  echo "== the steps that cover the files changed against origin/main: $(echo $picked)"
  set -- $picked
fi
for name in "$@"; do
  case " $STEPS " in *" $name "*) ;; *) echo "FAIL $name is not a step. sh run.sh --list names them."; exit 2 ;; esac
done
if [ $# -gt 0 ]; then NAMED=" $* "; else NAMED=" $STEPS "; fi
[ -x "$DENO" ] || { echo "Deno is not installed"; exit 1; }
JOBS=${STAND_IN_JOBS:-$(( $(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4) / 2 ))}
case "$JOBS" in ''|*[!0-9]*) echo "FAIL STAND_IN_JOBS is $JOBS, not a number of steps."; exit 2 ;; esac
[ "$JOBS" -ge 2 ] || [ -n "${STAND_IN_JOBS:-}" ] || JOBS=2
[ "$JOBS" -ge 1 ] || { echo "FAIL STAND_IN_JOBS is 0, so no step could run."; exit 2; }
named_steps() { echo $#; }
[ "$JOBS" -le "$(named_steps $NAMED)" ] || JOBS=$(named_steps $NAMED)

WORK=$(mktemp -d /tmp/stand-in.XXXXXX)
SOCK=$WORK
OUT=$WORK/parts
mkdir -p "$OUT"
export TMPDIR="$WORK/tmp" TMP="$WORK/tmp" TEMP="$WORK/tmp"
mkdir -p "$TMPDIR"
mkfifo "$WORK/slots" && exec 3<>"$WORK/slots" || exit 1
i=0; while [ "$i" -lt "$JOBS" ]; do echo >&3; i=$((i+1)); done
echo "== steps side by side: at most $JOBS"
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'; }
PORT=${PORT:-$(free_port)}
export SETUP_FLOW_PORT=${SETUP_FLOW_PORT:-$(free_port)}
stop_clusters() {
  find "$WORK" -name postmaster.pid 2>/dev/null | while read -r pid; do "$PG/pg_ctl" -D "$(dirname "$pid")" stop -m immediate >/dev/null 2>&1; done
}
trap 'stop_clusters; wait; stop_clusters; rm -rf "$WORK"' EXIT
trap 'exit 130' INT TERM HUP
DB=fabrik
psql() { "$PG/psql" -h "$SOCK" -p "$PORT" -d "$DB" -v ON_ERROR_STOP=1 "$@"; }

ORDER=""
start() {
  case "$NAMED" in *" $1 "*) ;; *) return ;; esac
  read -r _ <&3
  case " $NO_BUILD " in *" $1 "*) ;; *)
    "$PG/createdb" -h "$SOCK" -p "$PORT" -U supabase_admin -T fabrik "$(echo "$1" | tr - _)" || exit 1
    "$PG/psql" -h "$SOCK" -p "$PORT" -d fabrik -U supabase_admin -q -c "grant create on database $(echo "$1" | tr - _) to postgres;" || exit 1 ;;
  esac
  ( WORK=$WORK/$1; DB=$(echo "$1" | tr - _); mkdir -p "$WORK"; began=$(date +%s); ( "step_$(echo "$1" | tr - _)" ); status=$?
    echo "$1 $(( $(date +%s) - began ))s" >"$OUT/$1.time"; echo "-- $1: $(( $(date +%s) - began )) s"
    echo "$status" >"$OUT/$1.status.new" && mv "$OUT/$1.status.new" "$OUT/$1.status"; echo >&3; exit $status ) >"$OUT/$1.out" 2>&1 &
  echo "$!" >"$OUT/$1.pid"; ORDER="$ORDER $1"
}
ordered() {
  printf '%s\n' $FIRST
  for name in $STEPS; do case " $FIRST " in *" $name "*) ;; *) echo "$name" ;; esac; done
}
forget() { [ -z "${STAND_IN_FORGET_JOBS:-}" ] || disown -a; }
ended() {
  until [ -f "$OUT/$1.status" ]; do
    if ! kill -0 "$(cat "$OUT/$1.pid")" 2>/dev/null; then [ -f "$OUT/$1.status" ] || echo 1 >"$OUT/$1.status"; break; fi
    wait "$(cat "$OUT/$1.pid")" 2>/dev/null || sleep 1
  done
}
finish() {
  for name in $ORDER; do ended "$name"; done
  for name in $ALONE; do
    case "$NAMED" in *" $name "*) ;; *) continue ;; esac
    start "$name"; forget; ended "$name"
  done
  failed=""
  PRINTED=""
  for name in $STEPS; do case " $ORDER " in *" $name "*) PRINTED="$PRINTED $name" ;; esac; done
  for name in $PRINTED; do
    cat "$OUT/$name.out"
    [ "$(cat "$OUT/$name.status")" -eq 0 ] || failed="$failed $name"
  done
  echo "== each step's time, the build's first"
  cat "$OUT/build.time" 2>/dev/null
  for name in $PRINTED; do cat "$OUT/$name.time" 2>/dev/null; done
  if [ -n "$failed" ]; then echo "FAIL steps:$failed"; exit 1; fi
  echo "PASS: every step passed:$PRINTED"
}

build() {
  echo "== $(basename "$1")"
  if ! psql -U postgres -q -1 -f "$1" >"$WORK/out" 2>&1; then grep -v NOTICE "$WORK/out"; exit 1; fi
}
stored() {
  build "$1"
  echo "== $2"
  psql -U postgres -c '\timing on' -c "set local statement_timeout = '120s'; select $2;" >"$WORK/out" 2>&1
  grep -E "ERROR|FAIL|PASS|^Time" "$WORK/out" | tail -3
  grep -q "ERROR:  $3" "$WORK/out" || exit 1
  psql -U postgres -c "set role authenticated; select $2;" >"$WORK/out" 2>&1
  grep -q "permission denied" "$WORK/out" || { echo "FAIL authenticated may run $2"; cat "$WORK/out"; exit 1; }
}

checks() {
  file=$1; name=$2; dir=$(cd "$(dirname "$file")" && pwd); record=$dir/$(basename "$file" .sql).sha256
  version=$(head -1 "$file" | sed -n "s/^-- $name //p")
  [ -n "$version" ] && grep -q "is '$name $version';" "$file" \
    || { echo "FAIL $(basename "$file"): its first line and its comment do not carry the same mark"; exit 1; }
  hash=$(sed '1d' "$file" | grep -v "is '$name $version';\$" | shasum -a 256 | cut -d' ' -f1)
  [ "$(cat "$record" 2>/dev/null)" = "$version $hash" ] \
    || { echo "FAIL $(basename "$file"): $(basename "$record") should hold \"$version $hash\""; exit 1; }
  path=${record#"$ROOT"/}
  if ! git -C "$ROOT" remote get-url origin >/dev/null 2>&1; then
    echo "ok - $(basename "$file") $version, new: this repository has no origin to compare with"; return
  fi
  if ! git -C "$ROOT" cat-file -e "origin/main:$path" 2>/dev/null; then
    echo "ok - $(basename "$file") $version, $path is new to origin/main"; return
  fi
  main=$(git -C "$ROOT" show "origin/main:$path")
  main_version=${main% *}; main_hash=${main#* }
  commit=$(git -C "$ROOT" rev-parse --short origin/main)
  if [ "$hash" != "$main_hash" ] && [ "$version" = "$main_version" ]; then
    echo "FAIL $(basename "$file"): the checks changed, so raise their version (compared with origin/main at $commit)"; exit 1
  fi
  if [ "$hash" = "$main_hash" ] && [ "$version" != "$main_version" ]; then
    echo "FAIL $(basename "$file"): the version rose with no change to the checks (compared with origin/main at $commit)"; exit 1
  fi
  echo "ok - $(basename "$file") $version, checked against origin/main at $commit"
}

hold() {
  until="exists(select 1 from pg_stat_activity where application_name='$DB-done')"
  [ "${1:-}" = blocked ] && until="$until or exists(select 1 from pg_stat_activity a where pg_backend_pid()=any(pg_blocking_pids(a.pid)))"
  echo "reset role; select set_config('application_name','$DB-hold',false); do \$h\$ declare t timestamptz:=clock_timestamp(); begin
   while not ($until) loop if clock_timestamp()-t>interval '20 s' then raise exception 'FAIL the hold was never released'; end if; perform pg_sleep(0.02); perform pg_stat_clear_snapshot(); end loop; end \$h\$;"
}
await() {
  "$PG/psql" -h "$SOCK" -p "$PORT" -d "$DB" -U supabase_admin -q -v ON_ERROR_STOP=1 -c "set application_name='$1'" -c "do \$w\$ declare t timestamptz:=clock_timestamp(); begin
   while $2 exists(select 1 from pg_stat_activity where application_name='$DB-hold') loop
    if clock_timestamp()-t>interval '20 s' then raise exception 'FAIL a session side by side never came'; end if; perform pg_sleep(0.02); perform pg_stat_clear_snapshot(); end loop; end \$w\$;" || exit 1
}
held() { await "$DB-wait" not; }
release() { await "$DB-done" ""; }


step_versions() {
  echo "== versions"
  checks "$SETUP/tests.sql" fabrik_tests
  checks "$SEARCH/file-search-tests.sql" "file_search checks"
  for sums in "$SETUP"/functions/_shared/vendor/*/SHA256SUMS; do
    dir=$(dirname "$sums"); name=$(basename "$dir"); path=${sums#"$ROOT"/}
    ( cd "$dir" && shasum -a 256 -c --quiet SHA256SUMS ) || { echo "FAIL vendor/$name does not match its SHA256SUMS"; exit 1; }
    for was in "$path" "setup/functions/file-search-worker/vendor/$name/SHA256SUMS"; do
      if git -C "$ROOT" cat-file -e "origin/main:$was" 2>/dev/null \
        && [ "$(git -C "$ROOT" show "origin/main:$was")" != "$(cat "$sums")" ]; then
        echo "FAIL vendor/$name's SHA256SUMS differs from origin/main's $was; a new version of a library goes in a new folder"; exit 1
      fi
    done
    echo "ok - vendor/$name matches its SHA256SUMS, as on origin/main"
  done
  shared=$SETUP/functions/_shared
  for file in xlsx.mjs types/index.d.ts; do
    grep -q "\"./vendor/sheetjs-0.20.3/$file\"" "$shared/extract.ts" \
      || { echo "FAIL extract.ts does not import $file from its vendor folder"; exit 1; }
    grep -q "\"vendor/sheetjs-0.20.3/$file\"" "$SETUP/build.mjs" \
      || { echo "FAIL build.mjs does not deploy vendor/sheetjs-0.20.3/$file with the shared extractor"; exit 1; }
  done
  if grep -n "https://" "$shared/extract.ts" | grep -v "npm:"; then echo "FAIL extract.ts imports from a web address"; exit 1; fi
  echo "ok - extract.ts imports sheetjs-0.20.3 from its vendor folder, and build.mjs deploys both files with it"
  node "$HERE/release.mjs" "$ROOT" || exit 1
  python3 "$HERE/steps.py" check "$ROOT" $STEPS || exit 1
}


step_claim_once() {
  echo "== claim-once.sql"
  psql -U supabase_admin -q -v budget_upgrade="$ROOT/setup/file-search-upgrades/0005-worker-budget.sql" -v retired_upgrade="$ROOT/setup/file-search-upgrades/0008-retired-chunks.sql" \
    -v device_upgrade="$ROOT/setup/file-search-upgrades/0011-embed-on-the-device.sql" \
    -v records_upgrade="$ROOT/setup/file-search-upgrades/0012-records-wait-for-no-one.sql" \
    -v reread_upgrade="$ROOT/setup/file-search-upgrades/0013-chunks-by-structure.sql" -v days_upgrade="$ROOT/setup/file-search-upgrades/0014-chat-days.sql" -v follow_upgrade="$ROOT/setup/file-search-upgrades/0015-chunks-follow-worker.sql" -v skip_upgrade="$ROOT/setup/file-search-upgrades/0016-skip-copies.sql" -f "$HERE/claim-once.sql" >"$WORK/out" 2>&1
  status=$?
  grep -oE "(ok - |PASS: |FAIL: ).*" "$WORK/out"
  [ "$status" -eq 0 ] && grep -q "PASS: claim-once" "$WORK/out" || { cat "$WORK/out"; exit 1; }
  python3 - "$WORK/out" <<'PY' || exit 1
import json, re, sys
text = open(sys.argv[1]).read()
plans = []
for m in re.finditer(r"LOG:  duration: [0-9.]+ ms  plan:\n(\{.*?\n\})", text, re.S):
    plan = json.loads(m.group(1))
    if "with picked as materialized" in plan.get("Query Text", "") and "worker_claim" in plan["Query Text"]:
        plans.append(plan)
if not plans:
    print("FAIL - auto_explain logged no plan of claim_chunks(1)"); sys.exit(1)
plan = plans[-1]["Plan"]
nodes = []
def walk(n):
    nodes.append(n)
    for c in n.get("Plans", []): walk(c)
walk(plan)
kinds = [n["Node Type"] for n in nodes]
indexes = [n.get("Index Name") for n in nodes if n.get("Index Name")]
buffers = plan.get("Shared Hit Blocks", 0) + plan.get("Shared Read Blocks", 0)
ok = "chunk_claim" in indexes and "Sort" not in kinds and buffers < 100
print(f"{'ok' if ok else 'FAIL'} - claim_chunks(1) over 2,000 waiting parts walks chunk_claim, with no Sort node, in {buffers} buffers: {' > '.join(kinds)}; indexes {', '.join(indexes)}")
sys.exit(0 if ok else 1)
PY
}

step_claim_backlog() {
  echo "== claim-backlog.sql"
  psql -U supabase_admin -q -f "$HERE/claim-backlog.sql" >"$WORK/out" 2>&1
  status=$?
  sed -n 's/^.*NOTICE:  //p' "$WORK/out"
  [ "$status" -eq 0 ] && grep -q "NOTICE:  PASS: claim backlog" "$WORK/out" || { grep -v "NOTICE:  ok" "$WORK/out"; exit 1; }
}

step_connections_device() {
  echo "== connections-device.sql"
  psql -U supabase_admin -q -v jobs_upgrade="$ROOT/setup/upgrades/0064-jobs-back-to-computers.sql" -f "$HERE/connections-device.sql" >"$WORK/out" 2>&1
  status=$?
  sed -n 's/^.*NOTICE:  //p' "$WORK/out"
  [ "$status" -eq 0 ] && grep -q "NOTICE:  PASS: connections on the device" "$WORK/out" || { grep -v "NOTICE:  ok" "$WORK/out"; exit 1; }
}

step_database_summary() {
  echo "== database-summary.sql"
  psql -U supabase_admin -q -f "$HERE/database-summary.sql" >"$WORK/out" 2>&1
  status=$?
  sed -n 's/^.*NOTICE:  //p' "$WORK/out"
  [ "$status" -eq 0 ] && grep -q "NOTICE:  PASS: database summary" "$WORK/out" || { grep -v "NOTICE:  ok" "$WORK/out"; exit 1; }
}

step_objectives() {
  echo "== objectives.sql"
  psql -U supabase_admin -q -v upgrade="$ROOT/setup/upgrades/0077-objectives.sql" -v origin="$ROOT/setup/upgrades/0078-objective-task-origin.sql" -f "$HERE/objectives.sql" >"$WORK/out" 2>&1
  status=$?
  sed -n 's/^.*NOTICE:  //p' "$WORK/out"
  [ "$status" -eq 0 ] && grep -q "NOTICE:  PASS: objectives" "$WORK/out" || { grep -v "NOTICE:  ok" "$WORK/out"; exit 1; }
  echo "== objectives side by side"
  admin() { psql -U supabase_admin -q -v ON_ERROR_STOP=1 "$@"; }
  as="select set_config('request.jwt.claims',jsonb_build_object('sub',(select auth from objectives_check.who where k='cat'),'role','authenticated')::text,false); set role authenticated;"
  top=$(admin -At -c "select v from objectives_check.kept where k='top'")
  admin -c "$as" -c "begin; select fabrik.fabrik_hold_objective('$top'); select pg_sleep(3); commit;" >"$WORK/first" 2>&1 &
  sleep 1
  admin -c "$as" -c "select fabrik.fabrik_hold_objective('$top')" >"$WORK/out" 2>&1
  wait
  grep -q '"run"' "$WORK/first" && grep -q "Another session, signed in as Cat Staff" "$WORK/out" \
    || { echo "FAIL two conversations took one objective at once"; cat "$WORK/first" "$WORK/out"; exit 1; }
  echo "ok - of two conversations that take one objective at once, the first holds it and the second is told so"
}

step_constitution() {
  echo "== constitution.sql"
  psql -U supabase_admin -q -v upgrade="$ROOT/setup/upgrades/0074-constitution.sql" -v register="$ROOT/setup/upgrades/0075-constitution-register.sql" -v principles="$ROOT/setup/upgrades/0081-constitution-principles.sql" -f "$HERE/constitution.sql" >"$WORK/out" 2>&1
  status=$?
  sed -n 's/^.*NOTICE:  //p' "$WORK/out"
  [ "$status" -eq 0 ] && grep -q "NOTICE:  PASS: constitution" "$WORK/out" || { grep -v "NOTICE:  ok" "$WORK/out"; exit 1; }
  admin() { psql -U supabase_admin -q -v ON_ERROR_STOP=1 "$@"; }
  actor() { admin -At -c "select actor from constitution_check.who where k='$1'"; }
  owner() { admin -At -c "select o.actor_id::text||' '||x.enabled::text from fabrik_private.owner o join fabrik.actor x using (actor_id)"; }
  as() { echo "select set_config('request.jwt.claims',jsonb_build_object('sub',(select auth from constitution_check.who where k='$1'),'role','authenticated')::text,false); set role authenticated;"; }
  ada=$(actor ada); ben=$(actor ben)
  echo "== constitutions side by side"
  held() { admin -At -c "select v.title||' '||(select count(*) from fabrik_private.constitution) from fabrik.record_version v where v.record_id=fabrik_private.constitution_record() order by v.change_no desc limit 1"; }
  save() { echo "select fabrik.fabrik_add_record('General','decision','Constitution: $1','Constitution check','$fields'::jsonb);"; }
  fields=$(admin -At -c "select v from constitution_check.kept where k='fields'")
  admin -c "$(as ben)" -c "begin; $(save First) select pg_sleep(3); commit;" >"$WORK/first" 2>&1 &
  sleep 1
  admin -c "$(as ben)" -c "$(save Second)" >"$WORK/out" 2>&1
  wait
  grep -q "This project already has a constitution" "$WORK/out" && [ "$(held)" = "Constitution: First 1" ] \
    || { echo "FAIL the owner saved two first constitutions at once, and the second was not refused"; cat "$WORK/first" "$WORK/out"; held; exit 1; }
  echo "ok - of two first constitutions saved at once, the first is kept and the second is refused"
  admin -f "$ROOT/setup/upgrades/0075-constitution-register.sql" >"$WORK/out" 2>&1 && [ "$(held)" = "Constitution: First 1" ] \
    || { echo "FAIL the upgrade, applied again, did not keep the constitution the owner saved"; cat "$WORK/out"; held; exit 1; }
  echo "ok - the upgrade applied again keeps the constitution the owner saved"
  echo "== owners side by side"
  admin -c "delete from fabrik_private.owner" || exit 1
  admin -c "$(as ben)" -c "begin; select fabrik.fabrik_name_owner('$ada'); select pg_sleep(3); commit;" >"$WORK/first" 2>&1 &
  sleep 1
  admin -c "$(as ada)" -c "select fabrik.fabrik_name_owner('$ben');" >"$WORK/out" 2>&1
  wait
  grep -q "fabrik already has an owner here, Ada Owner" "$WORK/out" && [ "$(owner)" = "$ada true" ] \
    || { echo "FAIL two administrators named an owner at once, and the second was not refused"; cat "$WORK/first" "$WORK/out"; owner; exit 1; }
  echo "ok - of two namings at once, the first is kept and the second is refused"
  admin -c "$(as ada)" -c "begin; select fabrik.fabrik_transfer_ownership('$ben'); select pg_sleep(3); commit;" >"$WORK/first" 2>&1 &
  sleep 1
  admin -c "set role postgres" -c "select fabrik_private.provision_actor_enabled('$ada','$ben',false);" >"$WORK/out" 2>&1
  wait
  grep -q "This person owns fabrik here" "$WORK/out" && [ "$(owner)" = "$ben true" ] \
    || { echo "FAIL a person was disabled while ownership passed to them"; cat "$WORK/first" "$WORK/out"; owner; exit 1; }
  echo "ok - a person is not disabled while ownership passes to them"
  admin -c "set role postgres" -c "begin; select fabrik_private.provision_actor_enabled('$ben','$ada',false); select pg_sleep(3); commit;" >"$WORK/first" 2>&1 &
  sleep 1
  admin -c "$(as ben)" -c "select fabrik.fabrik_transfer_ownership('$ada');" >"$WORK/out" 2>&1
  wait
  grep -q "The owner is an enabled person who is an administrator" "$WORK/out" && [ "$(owner)" = "$ben true" ] \
    || { echo "FAIL ownership passed to a person while they were disabled"; cat "$WORK/first" "$WORK/out"; owner; exit 1; }
  echo "ok - ownership does not pass to a person while they are disabled"
}

step_replaced_backlog() {
  echo "== replaced-backlog.sql"
  psql -U supabase_admin -q -v upgrade="$ROOT/setup/file-search-upgrades/0028-drop-replaced.sql" \
    -v repair="$ROOT/setup/file-search-upgrades/0029-current-content-first.sql" -f "$HERE/replaced-backlog.sql" >"$WORK/out" 2>&1
  status=$?
  sed -n 's/^.*NOTICE:  //p' "$WORK/out"
  [ "$status" -eq 0 ] && grep -q "NOTICE:  PASS: replaced backlog" "$WORK/out" || { grep -v "NOTICE:  ok" "$WORK/out"; exit 1; }
  echo "== a content restored during a read"
  rq() { psql -U supabase_admin -q -At "$@"; }
  rq -f "$ROOT/setup/file-search-upgrades/0030-restore-during-a-read.sql" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  version="(select version_id from file_search.file_version where bucket_id='replaced_c' and content_tag="
  text_of() { echo "select file_search.record_file_text(${version}'$1'), 'extracted', '[{\"ordinal\":0,\"place\":null,\"body\":\"$2\",\"section\":0}]', null, '[{\"ordinal\":0,\"place\":null,\"body\":\"$2\"}]');"; }
  states="select string_agg(v.content_tag||' '||v.state||' '||(select count(*) from file_search.chunk c where c.version_id=v.version_id), ', ' order by v.content_tag) from file_search.file_version v where v.bucket_id='replaced_c'"
  rq -c "insert into storage.buckets(id, name, public) values ('replaced_c', 'replaced_c', false); select file_search.index_bucket('replaced_c');
   insert into storage.objects(id, bucket_id, name, metadata) values (gen_random_uuid(), 'replaced_c', 'notes.md', '{\"eTag\":\"e1\"}');" -c "$(text_of e1 'First notes.')" \
   -c "update storage.objects set metadata='{\"eTag\":\"e2\"}' where bucket_id='replaced_c';" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  psql -U supabase_admin -At -c "begin;" -c "$(text_of e2 'Second notes.')" -c "$(hold blocked)" -c "commit;" >"$WORK/first" 2>&1 &
  first=$!
  held
  rq -c "update storage.objects set metadata='{\"eTag\":\"e1\"}' where bucket_id='replaced_c';" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  wait "$first"
  grep -q "COMMIT" "$WORK/first" || { echo "FAIL the second content's read was not kept"; cat "$WORK/first"; exit 1; }
  got=$(rq -c "select file_search.latest_version(o.id)=${version}'e1') and exists(select 1 from file_search.replaced_backlog where version_id=${version}'e1'))
   from storage.objects o where o.bucket_id='replaced_c';" -c "delete from file_search.replaced_backlog where version_id<>${version}'e1'); select file_search.drop_replaced_backlog(50);" \
   -c "$states;" 2>&1)
  [ "$got" = "t
0
e1 waiting 0, e2 extracted 1" ] || { echo "FAIL a first content back during the second's read is not listed, then waiting, with the second's text kept: $got"; exit 1; }
  got=$(rq -c "$(text_of e1 'First notes.')" -c "$states;" 2>&1 | tail -1)
  [ "$got" = "e1 extracted 1, e2 retired 0" ] || { echo "FAIL the first content's read again did not delete the second's text: $got"; exit 1; }
  echo "ok - a first content back during the second's read waits to be read again, and the second keeps its text until it is"
  echo "== a content restored before a read"
  version="(select version_id from file_search.file_version where bucket_id='replaced_d' and content_tag="
  text_of() { echo "select file_search.record_file_text(${version}'$1'), 'extracted', '[{\"ordinal\":0,\"place\":null,\"body\":\"$2\",\"section\":0}]', null, '[{\"ordinal\":0,\"place\":null,\"body\":\"$2\"}]');"; }
  states="select string_agg(v.content_tag||' '||v.state||' '||(select count(*) from file_search.chunk c where c.version_id=v.version_id), ', ' order by v.content_tag) from file_search.file_version v where v.bucket_id='replaced_d'"
  rq -c "insert into storage.buckets(id, name, public) values ('replaced_d', 'replaced_d', false); select file_search.index_bucket('replaced_d');
   insert into storage.objects(id, bucket_id, name, metadata) values (gen_random_uuid(), 'replaced_d', 'notes.md', '{\"eTag\":\"d1\"}');" -c "$(text_of d1 'First notes.')" \
   -c "update storage.objects set metadata='{\"eTag\":\"d2\"}' where bucket_id='replaced_d';" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  psql -U supabase_admin -At -c "begin;" -c "update storage.objects set metadata='{\"eTag\":\"d1\"}' where bucket_id='replaced_d';" \
   -c "$(hold blocked)" -c "commit;" >"$WORK/first" 2>&1 &
  first=$!
  held
  rq -c "$(text_of d2 'Second notes.')" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  wait "$first"
  grep -q "COMMIT" "$WORK/first" || { echo "FAIL the first content's return was not kept"; cat "$WORK/first"; exit 1; }
  got=$(rq -c "$states;" -c "select file_search.drop_replaced_backlog(50);" -c "$states;" 2>&1)
  [ "$got" = "d1 extracted 1, d2 extracted 1
1
d1 extracted 1, d2 retired 0" ] || { echo "FAIL a first content back before the second's read lost its text, or kept the second's: $got"; exit 1; }
  echo "ok - a first content back before the second's read keeps its text, and the schedule deletes the second's"
  rq -f "$ROOT/setup/file-search-upgrades/0031-save-names-in-order.sql" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  echo "== shared-links.sql"
  rq() { psql -U postgres -q -At "$@"; }
  psql -U supabase_admin -q -f "$HERE/shared-links.sql" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  beside() {
    rq -c "select links.make('$2');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
    psql -U postgres -At -c "begin;" -c "select links.save('kept', '$2');" -c "$(hold blocked)" -c "$5;" >"$WORK/first" 2>&1 &
    held
    rq -c "set statement_timeout='30s';" -c "$3" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
    release
    wait
    grep -qi "^$5$" "$WORK/first" || { echo "FAIL $1: the save beside it did not end"; cat "$WORK/first"; exit 1; }
    got=$(rq -c "select links.left_of('$2');" 2>&1)
    if [ "$got" = "$4" ]; then echo "ok - $1: $got"; else echo "FAIL $1: $got, not $4"; lost=yes; fi
  }
  lost=
  read_again="select links.read_again();"
  save_again="select links.save_again();"
  all="kept 2 entities 1 relations, graph 2 entities 1 relations"
  alone="kept 2 entities 0 relations, graph 2 entities 0 relations"
  none="kept 0 entities 0 relations, graph 0 entities 0 relations"
  unnamed="kept 0 entities 0 relations, graph 2 entities 1 relations"
  beside "a file's links saved while drop_replaced deletes another file's older text" both "$read_again" "$all" commit
  beside "a file's entities alone saved while drop_replaced deletes another file's older text" entities "$read_again" "$alone" commit
  beside "a file's links saved while delete_unsupported follows another file's extraction" both "$save_again" "$all" commit
  beside "a file's entities alone saved while delete_unsupported follows another file's extraction" entities "$save_again" "$alone" commit
  beside "a file's links undone while drop_replaced deletes another file's older text" both "$read_again" "$unnamed" rollback
  rq -c "select file_search.delete_unsupported();" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  got=$(rq -c "select links.left_of('both');" 2>&1)
  if [ "$got" = "$none" ]; then echo "ok - what an undone save left is deleted by the next delete_unsupported: $got"; else echo "FAIL what an undone save left is deleted by the next delete_unsupported: $got, not $none"; lost=yes; fi
  beside "a file's links undone while delete_unsupported follows another file's extraction" both "$save_again" "$unnamed" rollback
  rq -c "select file_search.delete_unsupported();" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  got=$(rq -c "select links.left_of('both');" 2>&1)
  if [ "$got" = "$none" ]; then echo "ok - what an undone save kept from delete_unsupported is deleted by the next: $got"; else echo "FAIL what an undone save kept from delete_unsupported is deleted by the next: $got, not $none"; lost=yes; fi
  ended_well() { [ "$2" -eq 0 ] || { echo "FAIL $1"; cat "$3"; lost=yes; }; }
  left() { got=$(rq -c "select links.left_of('both');" 2>&1); if [ "$got" = "$2" ]; then echo "ok - $1: $got"; else echo "FAIL $1: $got, not $2"; lost=yes; fi; }
  locked() {
    rq -c "do \$w\$ declare t timestamptz:=clock_timestamp(); begin
     while (select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock')<$1 loop
      if clock_timestamp()-t>interval '20 s' then raise exception 'FAIL % sessions never waited', $1; end if; perform pg_sleep(0.02); perform pg_stat_clear_snapshot(); end loop; end \$w\$;" || exit 1
  }

  what="a file's links saved once another file's deletion of their relation has begun"
  rq -c "select links.make('both');" -c "select links.save('other', 'entities');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  rq -c "begin;" -c "$read_again" -c "$(hold blocked)" -c "commit;" >"$WORK/first" 2>&1 & first=$!
  held
  rq -c "set statement_timeout='30s';" -c "select links.save('kept', 'both');" >"$WORK/out" 2>&1
  ended_well "$what: the save ended in an error" $? "$WORK/out"
  wait "$first"; ended_well "$what: the deletion ended in an error" $? "$WORK/first"
  left "$what" "$all"

  two_saves() {
    rq -c "select links.make('entities');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
    early=$(rq -c "select links.name_at(0);"); late=$(rq -c "select links.name_at(1);")
  }

  what="two files' links saved in one transaction, the second's relation while a deletion of both runs"
  rq -c "select links.make('both');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  rq -c "begin;" -c "select links.save('other', 'entities');" -c "$(hold blocked)" -c "select links.save('kept', 'both');" -c "commit;" >"$WORK/first" 2>&1 & first=$!
  held
  rq -c "set statement_timeout='30s';" -c "$read_again" >"$WORK/out" 2>&1
  ended_well "$what: the deletion ended in an error" $? "$WORK/out"
  release
  wait "$first"; ended_well "$what: the save ended in an error" $? "$WORK/first"
  left "$what" "$all"

  what="two files' entities saved in one transaction, the second's the one a deletion takes first"
  two_saves
  rq -c "begin;" -c "select links.save_named('other', '$late');" -c "$(hold blocked)" -c "select links.save_named('kept', '$early');" -c "commit;" >"$WORK/first" 2>&1 & first=$!
  held
  rq -c "set statement_timeout='30s';" -c "$read_again" >"$WORK/out" 2>&1
  ended_well "$what: the deletion ended in an error" $? "$WORK/out"
  release
  wait "$first"; ended_well "$what: the save ended in an error" $? "$WORK/first"
  left "$what" "kept 1 entities 0 relations, graph 2 entities 0 relations"

  what="a file's entity saved while a deletion that passes over another file's save deletes it"
  two_saves
  rq -c "begin;" -c "select links.save_named('other', '$late');" -c "$(hold)" -c "commit;" >"$WORK/first" 2>&1 & first=$!
  held
  rq -c "set statement_timeout='30s';" -c "begin;" -c "$save_again" -c "set application_name='$DB-deleted';" \
    -c "do \$w\$ declare t timestamptz:=clock_timestamp(); begin
     while not exists(select 1 from pg_stat_activity a where pg_backend_pid()=any(pg_blocking_pids(a.pid))) loop
      if clock_timestamp()-t>interval '20 s' then raise exception 'FAIL the save never waited for the deletion'; end if; perform pg_sleep(0.02); perform pg_stat_clear_snapshot(); end loop; end \$w\$;" \
    -c "commit;" >"$WORK/second" 2>&1 & second=$!
  until [ "$(rq -c "select count(*) from pg_stat_activity where application_name='$DB-deleted';")" -gt 0 ] || ! kill -0 "$second" 2>/dev/null; do sleep 0.05; done
  rq -c "set statement_timeout='30s';" -c "select links.save_named('kept', '$early');" >"$WORK/out" 2>&1
  ended_well "$what: the save ended in an error" $? "$WORK/out"
  wait "$second"; ended_well "$what: the deletion ended in an error" $? "$WORK/second"
  release
  wait "$first"; ended_well "$what: the other file's save ended in an error" $? "$WORK/first"
  left "$what" "kept 1 entities 0 relations, graph 2 entities 0 relations"

  read_well() { got=$(rq -c "select links.reads();" 2>&1); if [ "$got" = "$2" ]; then echo "ok - $1: $got"; else echo "FAIL $1: $got, not $2"; lost=yes; fi; }
  paused() {
    rq -c "begin;" -c "select 1 from file_search.chunk where chunk_id in (select links.chunk_of(n) from unnest(array[$1]) n) for update;" -c "$(hold)" -c "commit;" >"$WORK/pause" 2>&1 & pause=$!
    held
  }
  waits_or_ends() {
    until [ -f "$1" ] || [ "$(rq -c "select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock';")" -ge "$2" ]; do sleep 0.05; done
  }

  what="a graph reader's batch closed while a purge deletes another file's text"
  two_saves
  paused "'kept'"
  rq -c "set statement_timeout='30s';" -c "select links.close_batch(links.read_of('other', '$late'), links.read_of('kept', '$early'));" >"$WORK/first" 2>&1 & first=$!
  locked 1
  rm -f "$WORK/ended"
  { rq -c "set statement_timeout='30s';" -c "select links.purge();" >"$WORK/second" 2>&1; status=$?; : >"$WORK/ended"; exit $status; } & second=$!
  waits_or_ends "$WORK/ended" 2
  release
  wait "$pause"
  wait "$first"; ended_well "$what: the batch ended in an error" $? "$WORK/first"
  wait "$second"; ended_well "$what: the purge ended in an error" $? "$WORK/second"
  read_well "$what" "2 parts read, 0 failed reads, graph 2 entities 0 relations"

  crossed() {
    rq -c "select links.claim('near', 'far');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
    paused "'kept','far'"
    rq -c "set statement_timeout='30s';" -c "select links.close_batch($2, $3);" >"$WORK/first" 2>&1 & first=$!
    locked 1
    rq -c "set statement_timeout='30s';" -c "select links.record($4, $5);" >"$WORK/second" 2>&1 & second=$!
    locked 2
    release
    wait "$pause"
    wait "$first"; ended_well "$1: the graph reader's batch ended in an error" $? "$WORK/first"
    wait "$second"; ended_well "$1: the computer's batch ended in an error" $? "$WORK/second"
    read_well "$1" "$6"
  }
  rq -c "select links.make('entities');" -c "select links.purge();" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  crossed "a graph reader's batch and a computer's that add the same two names in a different order" \
    "links.read_of('other', 'Alder Kiln')" "links.read_of('kept', 'Beech Glaze')" "links.read_of('near', 'Beech Glaze')" "links.read_of('far', 'Alder Kiln')" \
    "4 parts read, 0 failed reads, graph 2 entities 0 relations"
  rq -c "select links.make('entities');" -c "select links.purge();" -c "select links.make('entities');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  rq -c "select links.save_named('replaced', 'Cedar Tools');" >/dev/null 2>&1
  crossed "a graph reader's batch and a computer's that add the same two relations in a different order" \
    "links.read_of('other', 'Oakfield Pottery', 'Rowan Clay')" "links.read_of('kept', 'Rowan Clay', 'Cedar Tools')" \
    "links.read_of('near', 'Cedar Tools', 'Rowan Clay')" "links.read_of('far', 'Rowan Clay', 'Oakfield Pottery')" \
    "4 parts read, 0 failed reads, graph 3 entities 2 relations"

  deadlocks="select deadlocks from pg_stat_database where datname=current_database();"
  parts_beside() {
    rq -c "select links.two('$2', '${5:-embedded}');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
    parts=$(rq -c "select links.parts('$2');")
    before=$(rq -c "$deadlocks")
    rq -c "begin;" -c "select 1 from file_search.chunk where chunk_id=('$parts'::uuid[])[2] for update;" -c "$(hold)" -c "commit;" >"$WORK/pause" 2>&1 & pause=$!
    held
    rq -c "set statement_timeout='30s';" -c "set enable_indexscan=off;" -c "$3" >"$WORK/second" 2>&1 & second=$!
    locked 1
    rq -c "set statement_timeout='30s';" -c "select links.$4(variadic links.reads_of('$parts'));" >"$WORK/first" 2>&1 & first=$!
    locked 2
    release
    wait "$pause"
    wait "$first"; ended_well "$1: the batch ended in an error" $? "$WORK/first"
    wait "$second"; ended_well "$1: the deletion ended in an error" $? "$WORK/second"
    rq -c "do \$w\$ begin while exists(select 1 from pg_stat_activity where datname=current_database() and backend_type='client backend' and pid<>pg_backend_pid()) loop
     perform pg_sleep(0.02); perform pg_stat_clear_snapshot(); end loop; end \$w\$;"
    after=$(rq -c "$deadlocks")
    [ "$after" = "$before" ] || { echo "FAIL $1: deadlock detected"; lost=yes; }
    read_well "$1" "0 parts read, 0 failed reads, graph ${6:-0} entities 0 relations"
  }
  parts_beside "a file's two parts saved while its newer content is read" rising "select links.read_two_again();" close_batch
  parts_beside "a file's two parts saved while the file is purged" rising "select links.purge_two();" close_batch
  parts_beside "a file's two parts saved while an older chunker's file is queued again" rising "select file_search.requeue_stale(file_search.current_chunker());" close_batch
  parts_beside "a file's two parts, waiting for their vectors, saved while its newer content lands" rising "update storage.objects set metadata='{\"eTag\":\"e2\"}' where bucket_id='links' and name='two.md';" close_batch waiting 1
  parts_beside "a graph reader's batch in another order than a purge's" falling "select links.purge_two();" close_batch
  parts_beside "a computer's batch in another order than a purge's" falling "select links.purge_two();" record

  what="a file deleted while an older chunker's file is queued again"
  rq -c "select links.two('rising', 'waiting');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  rq -c "begin;" -c "select 1 from file_search.chunk where chunk_id=(links.parts('rising'))[2] for update;" -c "$(hold)" -c "commit;" >"$WORK/pause" 2>&1 & pause=$!
  held
  rq -c "set statement_timeout='30s';" -c "select file_search.requeue_stale(file_search.current_chunker());" >"$WORK/first" 2>&1 & first=$!
  locked 1
  rq -c "set statement_timeout='30s';" -c "select links.remove_two();" >"$WORK/second" 2>&1 & second=$!
  locked 2
  release
  wait "$pause"
  wait "$first"; ended_well "$what: the queueing ended in an error" $? "$WORK/first"
  wait "$second"; ended_well "$what: the file's deletion ended in an error" $? "$WORK/second"
  got=$(rq -c "select string_agg(v.state, ', ') from file_search.file_version v where v.bucket_id='links' and v.name='two.md' and v.state<>'purged';" 2>&1)
  if [ "$got" = retired ]; then echo "ok - $what: $got"; else echo "FAIL $what: $got, not retired"; lost=yes; fi

  deleted_beside() {
    held
    rq -c "set statement_timeout='30s';" -c "select links.delete_beside($2);" >"$WORK/out" 2>&1 & third=$!
    until [ "$(rq -c "select count(*) from pg_stat_activity where datname=current_database() and application_name='links-deleting';")" -gt 0 ] || ! kill -0 "$third" 2>/dev/null; do sleep 0.05; done
    rq -c "set statement_timeout='30s';" -c "select links.close_batch($3);" >"$WORK/first" 2>&1 & first=$!
    wait "$third"; ended_well "$1: the deletion ended in an error" $? "$WORK/out"
    locked 1
    rq -c "set statement_timeout='30s';" -c "select links.record($4);" >"$WORK/second" 2>&1 & second=$!
    locked 2
    release
    wait "$pause"; ended_well "$1: the session the batch waited for ended in an error" $? "$WORK/pause"
    wait "$first"; ended_well "$1: the graph reader's batch ended in an error" $? "$WORK/first"
    wait "$second"; ended_well "$1: the computer's batch ended in an error" $? "$WORK/second"
    read_well "$1" "$5"
  }
  rq -c "select links.make('entities');" -c "select links.claim('far');" \
    -c "insert into file_search.entity(name, name_key, entity_type, type_key) values ('Cedar Tools', 'cedar tools', 'company', 'company');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  rq -c "begin;" -c "select file_search.save_extraction(links.chunk_of('near'), r->'entities', r->'relations', gen_random_uuid(), 'Made-up reader') from links.read_of('near', 'Rowan Clay', 'Cedar Tools') r;" \
    -c "$(hold)" -c "commit;" >"$WORK/pause" 2>&1 & pause=$!
  deleted_beside "an entity deleted once a batch has found it, beside a computer's batch that adds the same two names" "'Oakfield Pottery', null" \
    "links.read_of('other', 'Rowan Clay', 'Cedar Tools', 'Walnut Glaze'), links.read_of('kept', 'Oakfield Pottery')" \
    "links.read_of('far', 'Oakfield Pottery', 'Walnut Glaze')" "4 parts read, 0 failed reads, graph 4 entities 3 relations"
  rq -c "select links.three();" -c "select links.claim('far');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  rq -c "begin;" -c "select 1 from file_search.relation where relation_id='00000000-0000-4000-8000-000000000002' for update;" -c "$(hold)" -c "commit;" >"$WORK/pause" 2>&1 & pause=$!
  deleted_beside "a relation deleted once a batch has found it, beside a computer's batch that adds the same two relations" "null, '00000000-0000-4000-8000-000000000001'" \
    "links.read_of('other', 'Oakfield Pottery', 'Rowan Clay', 'Cedar Tools'), links.read_of('kept', 'Oakfield Pottery', 'Cedar Tools')" \
    "links.read_of('far', 'Rowan Clay', 'Oakfield Pottery', 'Cedar Tools')" "3 parts read, 0 failed reads, graph 3 entities 3 relations"

  what="an extraction replaced while a batch adds its new name and names an entity it replaces"
  rq -c "select links.make('entities');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  rq -c "begin;" -c "select links.save_named('other', 'Alder Kiln');" -c "$(hold blocked)" -c "select links.save_named('near', 'Oakfield Pottery');" -c "commit;" >"$WORK/first" 2>&1 & first=$!
  held
  rq -c "set statement_timeout='30s';" -c "select file_search.save_extraction(links.chunk_of('replaced'), links.read_of('replaced', 'Alder Kiln')->'entities', '[]', gen_random_uuid(), 'Made-up reader', true);" >"$WORK/second" 2>&1
  ended_well "$what: the replacement ended in an error" $? "$WORK/second"
  release
  wait "$first"; ended_well "$what: the batch ended in an error" $? "$WORK/first"
  read_well "$what" "2 parts read, 0 failed reads, graph 2 entities 0 relations"

  what="an entity deleted while another deletion holds its relation"
  rq -c "select links.make('both');" -c "delete from file_search.entity_source;" -c "delete from file_search.relation_source;" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  rq -c "begin;" -c "select 1 from file_search.relation for update;" -c "$(hold)" -c "commit;" >"$WORK/first" 2>&1 & first=$!
  held
  rq -c "set statement_timeout='5s';" -c "select file_search.delete_unsupported();" >"$WORK/out" 2>&1
  ended_well "$what: the deletion waited" $? "$WORK/out"
  release
  wait "$first"
  left "$what" "$unnamed"
  rq -c "select file_search.delete_unsupported();" >"$WORK/out" 2>&1
  left "both deleted once the other deletion ends" "$none"

  names_first() {
    rq -c "select links.make('entities');" -c "select links.purge();" -c "select links.claim('near', 'far');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
    rq -c "begin;" -c "insert into file_search.entity(name, name_key, entity_type, type_key) values ('Aaron Tiles', 'aaron tiles', 'company', 'company');" \
      -c "$(hold)" -c "rollback;" >"$WORK/pause" 2>&1 & pause=$!
    held
    rq -c "set statement_timeout='30s';" -c "select links.$2;" >"$WORK/first" 2>&1 & first=$!
    locked 1
    rm -f "$WORK/ended"
    { rq -c "set statement_timeout='30s';" -c "select links.$3;" >"$WORK/second" 2>&1; status=$?; : >"$WORK/ended"; exit $status; } & second=$!
    waits_or_ends "$WORK/ended" 2
    release
    wait "$pause"
    wait "$first"; ended_well "$1: the first batch ended in an error" $? "$WORK/first"
    wait "$second"; ended_well "$1: the second batch ended in an error" $? "$WORK/second"
    read_well "$1" "4 parts read, 0 failed reads, graph 3 entities 1 relations"
  }
  for value in false null; do
    names_first "a computer's reads that each give release as $value, beside a graph reader's batch that adds the same two names" \
      "record(links.read_of('near', 'Zinnia Glass')||'{\"release\":$value}', links.read_of('far', 'Aaron Tiles', 'Alder Kiln')||'{\"release\":$value}')" \
      "close_batch(links.read_of('kept', 'Alder Kiln'), links.read_of('other', 'Zinnia Glass'))"
  done
  names_first "a graph reader's batch that writes its parts' ids another way, beside a computer's that adds the same two names" \
    "close_batch(links.spelt(links.read_of('other', 'Zinnia Glass')), links.spelt(links.read_of('kept', 'Aaron Tiles', 'Alder Kiln')))" \
    "record(links.read_of('near', 'Alder Kiln'), links.read_of('far', 'Zinnia Glass'))"

  what="a part the person claims in another session once their batch has begun"
  rq -c "select links.make('entities');" -c "select links.purge();" -c "select links.claim('far');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  rq -c "begin;" -c "select links.claim('near');" -c "select links.save_named('other', 'Aaron Tiles');" -c "$(hold)" -c "commit;" >"$WORK/pause" 2>&1 & pause=$!
  held
  rq -c "set statement_timeout='30s';" -c "select links.record(links.read_of('near', 'Alder Kiln'), links.read_of('far', 'Aaron Tiles', 'Zinnia Glass'));" >"$WORK/first" 2>&1 & first=$!
  locked 1
  release
  wait "$pause"; ended_well "$what: the claim ended in an error" $? "$WORK/pause"
  wait "$first"; ended_well "$what: the batch ended in an error" $? "$WORK/first"
  read_well "$what is passed over" "2 parts read, 0 failed reads, graph 2 entities 1 relations"

  what="a batch whose second read is refused"
  rq -c "select links.make('entities');" -c "select links.purge();" -c "select links.close_batch(links.read_of('other', 'Alder Kiln'),
   links.read_of('kept', 'Beech Glaze', 'Cedar Tools')#-'{entities,0,description}');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  refused() {
    got=$(rq -c "select links.reads();" 2>&1)
    if [ "${got%%: *}" = "1 parts read, 1 failed reads, graph 1 entities 0 relations" ]; then echo "ok - $1 leaves none of its names: $got"
    else echo "FAIL $1 leaves none of its names: $got"; lost=yes; fi
  }
  refused "$what"
  what="a computer's batch whose second read is refused"
  rq -c "select links.make('entities');" -c "select links.purge();" -c "select links.claim('near', 'far');" -c "select links.record(links.read_of('near', 'Alder Kiln'),
   links.read_of('far', 'Beech Glaze', 'Cedar Tools')#-'{entities,0,description}');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  refused "$what"

  note_deleted() {
    rq -c "begin;" -c "select 1 from file_search.file_version where record_id=(select record_id from links.note) and state='waiting' for update;" -c "$(hold blocked)" \
      -c "select links.read_note();" -c "commit;" >"$WORK/first" 2>&1 & first=$!
    held
    rq -c "set statement_timeout='30s';" -c "select links.delete_note();" >"$WORK/second" 2>&1
    ended_well "$1: the deletion ended in an error" $? "$WORK/second"
    wait "$first"; ended_well "$1: the read ended in an error" $? "$WORK/first"
    got=$(rq -c "select links.note_left();" 2>&1)
    if [ "$got" = "purged, 0 parts, 0 sections" ]; then echo "ok - $1 leaves none of its text: $got"; else echo "FAIL $1 leaves none of its text: $got"; lost=yes; fi
  }
  rq -c "select links.save_note('First text');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  note_deleted "a record deleted while its first text is read"
  rq -c "select links.save_note('First text');" -c "select links.read_note();" -c "select links.change_note('Second text');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  note_deleted "a record deleted while its newer text is read"

  what="a name a person adds to a part while a deletion takes it"
  rq -c "select links.make('entities');" -c "select links.purge();" -c "select links.close_batch(links.read_of('kept', 'Alder Kiln'));" \
    -c "insert into file_search.entity(name, name_key, entity_type, type_key) values ('Beech Glaze', 'beech glaze', 'company', 'company');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  rq -c "begin;" -c "select 1 from file_search.entity where name='Beech Glaze' for update;" -c "$(hold blocked)" -c "select file_search.delete_unsupported();" -c "commit;" >"$WORK/first" 2>&1 & first=$!
  held
  rq -c "set statement_timeout='30s';" -c "select links.add_to('kept', links.read_of('kept', 'Beech Glaze')->'entities', '[]');" >"$WORK/second" 2>&1
  ended_well "$what: the addition ended in an error" $? "$WORK/second"
  wait "$first"; ended_well "$what: the deletion ended in an error" $? "$WORK/first"
  left "$what" "kept 2 entities 0 relations, graph 2 entities 0 relations"

  what="the same relations a person and a graph reader's batch add in a different order"
  rq -c "select links.make('entities');" -c "select links.purge();" \
    -c "select links.close_batch(links.read_of('kept', 'Alder Kiln', 'Beech Glaze', 'Cedar Tools', 'Walnut Glaze')||'{\"relations\": []}');" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
  rq -c "begin;" -c "select links.join_pair(links.pair(2));" -c "$(hold)" -c "rollback;" >"$WORK/pause" 2>&1 & pause=$!
  held
  rq -c "set statement_timeout='30s';" -c "select links.add_to('kept', '[]', links.joined(links.pair(3), links.pair(2), links.pair(1)));" >"$WORK/first" 2>&1 & first=$!
  locked 1
  rq -c "set statement_timeout='30s';" -c "select links.close_batch(links.read_of('near', 'Alder Kiln', 'Beech Glaze', 'Cedar Tools', 'Walnut Glaze')||jsonb_build_object('relations', links.joined(links.pair(1), links.pair(3))));" >"$WORK/second" 2>&1 & second=$!
  locked 2
  release
  wait "$pause"
  wait "$first"; ended_well "$what: the addition ended in an error" $? "$WORK/first"
  wait "$second"; ended_well "$what: the batch ended in an error" $? "$WORK/second"
  left "$what" "kept 4 entities 3 relations, graph 4 entities 3 relations"
  [ -z "$lost" ] || exit 1
}

step_jobs() {
  echo "== jobs.sql"
  psql -U supabase_admin -q -f "$HERE/jobs.sql" >"$WORK/out" 2>&1
  status=$?
  sed -n 's/^.*NOTICE:  //p' "$WORK/out"
  [ "$status" -eq 0 ] && grep -q "NOTICE:  PASS: jobs" "$WORK/out" || { grep -v "NOTICE:  ok" "$WORK/out"; exit 1; }
  echo "== work-tally-race.sql"
  race() { psql -U supabase_admin -v part="$1" -f "$HERE/work-tally-race.sql" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }; }
  race setup
  psql -U supabase_admin -q -c "begin; update file_search.chunk set graph_read=false
    where object_id='0a17a11e-0000-4000-8000-000000000001' and ordinal<3; $(hold) commit;" >"$WORK/side" 2>&1 &
  side=$!
  held
  race version
  release
  wait "$side" || { cat "$WORK/side"; exit 1; }
  race check
  sed -n 's/^.*NOTICE:  //p' "$WORK/out"
}

step_search_backlog() {
  echo "== search-backlog.sql"
  psql -U supabase_admin -q -f "$HERE/search-backlog.sql" >"$WORK/out" 2>&1
  status=$?
  sed -n 's/^.*NOTICE:  //p' "$WORK/out"
  [ "$status" -eq 0 ] && grep -q "NOTICE:  PASS: search backlog" "$WORK/out" || { grep -v "NOTICE:  ok" "$WORK/out"; exit 1; }
}

step_copies() {
  echo "== copies"
  "$DENO" run --quiet --no-lock --allow-net --allow-env --allow-read --allow-write --allow-sys --allow-ffi --allow-run --allow-import \
    "$HERE/copies.ts" || exit 1
}

step_sources() {
  echo "== sources.sql"
  psql -U supabase_admin -q -f "$HERE/sources.sql" >"$WORK/out" 2>&1
  status=$?
  sed -n 's/^.*NOTICE:  //p' "$WORK/out"
  [ "$status" -eq 0 ] && grep -q "NOTICE:  PASS: sources" "$WORK/out" || { grep -v "NOTICE:  ok" "$WORK/out"; exit 1; }
  echo "== source-pull"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock --allow-net --allow-env --allow-read --allow-import \
    "$HERE/source-pull.ts" || exit 1
}

step_intake() {
  echo "== intake.sql"
  psql -U supabase_admin -q -f "$HERE/intake.sql" >"$WORK/out" 2>&1
  status=$?
  sed -n 's/^.*NOTICE:  //p' "$WORK/out"
  [ "$status" -eq 0 ] && grep -q "NOTICE:  PASS: intake" "$WORK/out" || { grep -v "NOTICE:  ok" "$WORK/out"; exit 1; }
}

step_triage() {
  echo "== triage"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock --allow-net --allow-env --allow-read --allow-sys --allow-import \
    "$HERE/triage.ts" || exit 1
}

step_stored_checks() {
  stored "$SEARCH/file-search-tests.sql" "file_search.run_checks()" "PASS: file search checks passed"
  stored "$SETUP/tests.sql" "fabrik_tests.run(1)" "PASS: part 1 of"
  parts=$(psql -U postgres -tA -c "select fabrik_tests.parts()->>'parts';") || exit 1
  part=2
  while [ "$part" -le "$parts" ]; do
    echo "== fabrik_tests.run($part)"
    psql -U postgres -c '\timing on' -c "set local statement_timeout = '45s'; select fabrik_tests.run($part);" >"$WORK/out" 2>&1
    grep -E "ERROR|^Time" "$WORK/out" | tail -2
    grep -q "ERROR:  PASS: part $part of $parts passed" "$WORK/out" || exit 1
    part=$((part+1))
  done
  psql -U postgres -v ON_ERROR_STOP=1 -q >"$WORK/out" 2>&1 <<'SQL' || { echo "FAIL the refusal codes check"; cat "$WORK/out"; exit 1; }
begin;
create function fabrik_private.spelt_01() returns void language plpgsql as $f$ begin raise exception 'x' using errcode='40001'; end $f$;
create function fabrik_private.spelt_02() returns void language plpgsql as $f$ begin raise exception 'x' using ERRCODE = '40P01'; end $f$;
create function fabrik_private.spelt_03() returns void language plpgsql as $f$ begin raise exception 'x' using errcode:='40001'; end $f$;
create function fabrik_private.spelt_04() returns void language plpgsql as $f$ begin raise exception 'x' using errcode := 'serialization_failure'; end $f$;
create function fabrik_private.spelt_05() returns void language plpgsql as $f$ begin raise exception sqlstate '40001' using message='x'; end $f$;
create function fabrik_private.spelt_06() returns void language plpgsql as $f$ begin raise sqlstate '40003'; end $f$;
create function fabrik_private.spelt_07() returns void language plpgsql as $f$ begin raise serialization_failure; end $f$;
create function fabrik_private.spelt_08() returns void language plpgsql as $f$ begin raise exception deadlock_detected using message='x'; end $f$;
create function fabrik_private.spelt_09() returns void language plpgsql as $f$ begin raise exception 'x' using errcode=E'40001'; end $f$;
create function fabrik_private.spelt_10() returns void language plpgsql as $f$ begin raise exception 'x' using errcode=$c$40002$c$; end $f$;
create function file_search.spelt_11() returns void language plpgsql as $f$ begin raise exception 'x' using message='y', errcode
 =
 'transaction_rollback'; end $f$;
create function fabrik_private.kept_01() returns void language plpgsql as $f$ begin perform 1; exception when serialization_failure then null; when sqlstate '40P01' then null; end $f$;
create function fabrik_private.kept_02() returns void language plpgsql as $f$ begin raise exception 'x' using errcode='PT409'; end $f$;
create function fabrik_private.kept_03() returns void language plpgsql as $f$ begin raise exception 'sqlstate 40001' using errcode='23514'; end $f$;
do $d$
declare said text:=''; n int;
begin
 begin perform fabrik_tests.suite_46_refusal_codes(); exception when others then said:=sqlerrm; end;
 for n in 1..11 loop
  if said !~ ('\.spelt_'||to_char(n,'FM00')||'\(') then raise exception 'FAIL suite 46 passes over spelling %: %',n,said; end if;
 end loop;
 if said ~ 'kept_' then raise exception 'FAIL suite 46 names a function that raises no class 40 code: %',said; end if;
end $d$;
rollback;
SQL
  psql -U postgres -v ON_ERROR_STOP=1 -q -c "select fabrik_tests.suite_46_refusal_codes();" >"$WORK/out" 2>&1 \
    || { echo "FAIL suite 46 fails on the build"; cat "$WORK/out"; exit 1; }
  echo "ok - suite 46 names a function that raises a class 40 code in each of 11 spellings, and none that only catches one"
  psql -U postgres -c "select pg_advisory_lock(19483,31001), pg_sleep(3);" >/dev/null 2>&1 &
  sleep 1
  psql -U postgres -c "select fabrik_tests.run(1);" >"$WORK/out" 2>&1
  grep -q "is in progress" "$WORK/out" || { echo "FAIL a run did not refuse beside another run"; cat "$WORK/out"; exit 1; }
  wait
  echo "ok - a run refuses at once while another run of the checks is under way"
}

step_saves_side_by_side() {
echo "== saves side by side"
side() { "$PG/psql" -h "$SOCK" -p "$PORT" -d "$DB" -v ON_ERROR_STOP=1 -v VERBOSITY=verbose "$@"; }
side -U supabase_admin -q -c "create schema side authorization postgres;" || exit 1
side -U postgres -q -f "$HERE/side-by-side.sql" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
agent="select set_config('request.jwt.claims',(select v::text from side.fixture where k='claims'),false); set role authenticated;"
side -U postgres -c "select pg_advisory_lock(19483,31001), pg_sleep(4);" >/dev/null 2>&1 &
sleep 1
side -U postgres -c "$agent" -c "set statement_timeout='2s';" -c "select side.save('Beside the old lock')->>'version_number';" >"$WORK/out" 2>&1
wait
grep -qx " 2" "$WORK/out" || { echo "FAIL a save waited for the old write lock"; cat "$WORK/out"; exit 1; }
echo "ok - a save goes through while another session holds the lock every write once took"
side -U postgres -c "$agent" -c "begin; select side.save('Held open'); select pg_sleep(4); rollback;" >/dev/null 2>&1 &
sleep 1
side -U postgres -c "set lock_timeout='1s'; select 1 from fabrik.record where record_id=(select (v->>'record_id')::uuid from side.fixture where k='request') for update;" >"$WORK/out" 2>&1
wait
grep -q "55P03" "$WORK/out" || { echo "FAIL a save under way does not hold its record"; cat "$WORK/out"; exit 1; }
echo "ok - a save under way holds its record, so a deletion or a move waits for it"
side -U postgres -c "$agent" -c "begin; select side.save('First of two'); select pg_sleep(3); commit;" >"$WORK/first" 2>&1 &
sleep 1
side -U postgres -c "$agent" -c "select side.save('Second of two');" >"$WORK/out" 2>&1
wait
grep -q "ERROR:  PT409: This record was changed by another save. Read it again, then save again." "$WORK/out" \
  || { echo "FAIL the second of two saves at once was not refused"; cat "$WORK/out"; exit 1; }
grep -q "COMMIT" "$WORK/first" || { echo "FAIL the first of two saves at once was not kept"; cat "$WORK/first"; exit 1; }
echo "ok - of two saves of one record at once, the first is kept and the second is refused with PT409"
waiton() { side -U postgres -q -c "do \$w\$ declare t timestamptz:=clock_timestamp(); begin while not ($1) loop
  if clock_timestamp()-t>interval '20 s' then raise exception 'FAIL $2'; end if; perform pg_sleep(0.02); perform pg_stat_clear_snapshot(); end loop; end \$w\$;"; }
waited_save() {
  PGAPPNAME=stand-in-hold side -U postgres -v ON_ERROR_STOP=1 -c "select pg_advisory_lock(19483,$1);" \
    -c "do \$w\$ begin while not exists(select 1 from side.go where k='$1') loop perform pg_sleep(0.02); end loop; end \$w\$;" >"$WORK/hold" 2>&1 &
  hold=$!
  waiton "exists(select 1 from pg_locks where locktype='advisory' and classid=19483 and objid=$1 and granted)" "the hold never took lock $1" || exit 1
  side -U postgres -c "$agent" -c "select $3;" >"$WORK/out" 2>&1 &
  waiting=$!
  waiton "exists(select 1 from pg_stat_activity a, pg_stat_activity h where h.application_name='stand-in-hold' and h.pid=any(pg_blocking_pids(a.pid)))" "the save never waited for lock $1" || exit 1
  side -U postgres -c "$agent" -c "select side.save('Kept while the other waits','$2')->>'version_number';" >"$WORK/first" 2>&1
  side -U postgres -q -c "insert into side.go values('$1');"
  wait $waiting
  wait $hold || { echo "FAIL the hold on lock $1 failed"; cat "$WORK/hold"; exit 1; }
  grep -qx " 2" "$WORK/first" || { echo "FAIL the save beside a save waiting for lock $1 was not kept"; cat "$WORK/first"; exit 1; }
  grep -q "ERROR:  PT409: This record was changed by another save. Read it again, then save again." "$WORK/out" \
    || { echo "FAIL a save that waited for lock $1 after its version check was kept over the save before it"; cat "$WORK/out"; exit 1; }
}
waited_save 31002 plan1 "side.save_parent('plan1','plan2')"
waited_save 31003 plan2 "side.save('Later finish','plan2','{\"forecast_finish_at\":\"2026-10-19T17:00:00Z\"}')"
echo "ok - a save that has checked its version and waits, for the parent lock or the finish lock, is refused with PT409 once another save of the record is kept"
side -U postgres -c "$agent" -c "begin; select side.save_parent('plan1','plan2'); select pg_sleep(3); commit;" >"$WORK/first" 2>&1 &
sleep 1
side -U postgres -c "$agent" -c "select side.save_parent('plan2','plan1');" >"$WORK/out" 2>&1
wait
grep -q "COMMIT" "$WORK/first" || { echo "FAIL the first of two parent links at once was not kept"; cat "$WORK/first"; exit 1; }
grep -q "ERROR:  23514: Circular activity relationship" "$WORK/out" \
  || { echo "FAIL two saves at once closed a loop of parents"; cat "$WORK/out"; exit 1; }
echo "ok - of two saves at once that make two plans each other's parent, the first is kept and the second is refused as a loop"
admin="select set_config('request.jwt.claims',(select v::text from side.fixture where k='admin'),false); set role authenticated;"
beside() {
  side -U postgres -c "$3" -c "begin;" -c "select $2;" -c "reset role; select set_config('application_name','$1',false);" \
    -c "do \$w\$ begin while not exists(select 1 from side.go where k='$1') loop perform pg_sleep(0.02); end loop; end \$w\$;" -c "commit;" >"$WORK/first" 2>&1 &
  first=$!
  waiton "exists(select 1 from pg_stat_activity where application_name='$1')" "the session $1 never held" || exit 1
  side -U postgres -c "$5" -c "select $4;" >"$WORK/out" 2>&1 &
  second=$!
  waiton "exists(select 1 from pg_stat_activity a, pg_stat_activity h where h.application_name='$1' and h.pid=any(pg_blocking_pids(a.pid)))" \
    "the session beside $1 never waited for it" || exit 1
  side -U postgres -q -c "insert into side.go values('$1');"
  wait $second; wait $first
  grep -q "COMMIT" "$WORK/first" || { echo "FAIL the session $1 was not kept"; cat "$WORK/first"; exit 1; }
}
beside side-retiring "side.retire(true)" "$admin" "side.link_carried('Carried beside a deletion')" "$agent"
grep -q 'ERROR:  23514: The link relation "carried_by" was deleted, so no new link may use it' "$WORK/out" \
  || { echo "FAIL a link saved beside its relation's deletion was not refused"; cat "$WORK/out"; exit 1; }
side -U postgres -q -c "$admin" -c "select side.retire(false);" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
beside side-linking "side.link_carried('Carried before a deletion')" "$agent" "side.retire(true)" "$admin"
grep -q 'ERROR:  23514: The relation "carried_by" is in use: one record links with it in its latest version.' "$WORK/out" \
  || { echo "FAIL a deletion beside a link with its relation was not refused"; cat "$WORK/out"; exit 1; }
echo "ok - a link saved beside its relation's deletion waits, then is refused, and a deletion beside a link waits, then counts it"
side -U postgres -c "$agent" -c "begin isolation level repeatable read; select fabrik.fabrik_save_version((select v from side.fixture where k='request'),(select (v#>>'{}')::uuid from side.fixture where k='grant')); commit;" >"$WORK/out" 2>&1
grep -q "ERROR:  25001: fabrik writes require READ COMMITTED" "$WORK/out" || { echo "FAIL a write under REPEATABLE READ was not refused"; cat "$WORK/out"; exit 1; }
echo "ok - a write under REPEATABLE READ is refused with 25001"
}

step_work_requests() {
echo "== work-requests.sql"
psql -U postgres -f "$HERE/work-requests.sql" >"$WORK/out" 2>&1
grep -E "ERROR|FAIL|PASS" "$WORK/out" | tail -1
grep -q "ERROR:  PASS: work requests" "$WORK/out" || exit 1
echo "== relation-types.sql"
psql -U postgres -f "$HERE/relation-types.sql" >"$WORK/out" 2>&1
grep -E "ERROR|FAIL|PASS" "$WORK/out" | tail -1
grep -q "ERROR:  PASS: relation types" "$WORK/out" || { cat "$WORK/out"; exit 1; }
echo "== permission-checks.sql"
psql -U supabase_admin -q -c "grant set on parameter track_functions to postgres;" || exit 1
psql -U postgres -f "$HERE/permission-checks.sql" >"$WORK/out" 2>&1
grep -E "ERROR|FAIL|PASS" "$WORK/out" | tail -1
grep -q "ERROR:  PASS: permission checks" "$WORK/out" || exit 1
echo "== grant-lookup.sql"
psql -U postgres -f "$HERE/grant-lookup.sql" >"$WORK/out" 2>&1
grep -E "ERROR|FAIL|PASS" "$WORK/out" | tail -1
grep -q "ERROR:  PASS: grant lookup" "$WORK/out" || exit 1
}

step_permission_times() {
echo "== permission-times.sql"
psql -U postgres -f "$HERE/permission-times.sql" >"$WORK/out" 2>&1
grep -E "ERROR|FAIL|PASS" "$WORK/out" | tail -1
grep -q "ERROR:  PASS: permission times" "$WORK/out" || exit 1
}

step_own_records_times() {
echo "== own-records-times.sql"
psql -U postgres -v olddefs="$HERE/own-records-old.sql" -v upgrade="$SETUP/upgrades/0020-own-records-set.sql" \
  -f "$HERE/own-records-times.sql" >"$WORK/out" 2>&1
grep -E "ERROR|FAIL|PASS" "$WORK/out" | tail -1
grep -q "ERROR:  PASS: own records times" "$WORK/out" || exit 1
}

step_drawings() {
echo "== state machine page"
MACHINE=$DRAWING/graph
BOARD=$DRAWING/board/board_page.py
GRAPH=$DRAWING/graph/plan_graph.py
DRAW=yes
for f in "$MACHINE/page_to_model.py" "$MACHINE/model_to_page.py" "$BOARD" "$GRAPH"; do [ -f "$f" ] || DRAW=; done
if [ -z "$DRAW" ]; then
  echo "not run - the graph and board skills' scripts are not at $DRAWING, so no page or board is drawn; set DRAWING to the folder that holds them"
else
python3 "$MACHINE/page_to_model.py" "$HERE/state-machine-page.html" "$WORK/payload.json" >/dev/null || exit 1
psql -U postgres -q -v payload="$(cat "$WORK/payload.json")" -v result_file="$WORK/record.json" -f "$HERE/state-machine.sql" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
python3 "$MACHINE/model_to_page.py" "$WORK/record.json" "$WORK/page.html" >/dev/null || exit 1
python3 - "$HERE/state-machine-page.html" "$WORK/page.html" <<'PY' || exit 1
import re, sys
blocks = lambda path: [re.search(r'id="%s">(.*?)</script>' % i, open(path).read(), re.S).group(1) for i in ("graph-data", "state-machine-data")]
if blocks(sys.argv[1]) != blocks(sys.argv[2]):
    sys.exit("FAIL the page drawn from fabrik's record differs from the page")
print("ok - a page saved in fabrik and read back with fabrik_get_record draws with both data blocks unchanged")
PY
fi
echo "== progress board"
psql -U postgres -q -v result_file="$WORK/progress.json" -f "$HERE/progress-board.sql" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
if [ -n "$DRAW" ]; then
python3 "$BOARD" "$WORK/progress.json" "$WORK/board.html" --purpose "The stand-in plan's owner sees, on one page, which of its activities are late." >/dev/null || exit 1
python3 - "$WORK/board.html" <<'PY' || exit 1
import json, re, sys
data = json.loads(re.search(r'id="board-data">(.*?)</script>', open(sys.argv[1]).read(), re.S).group(1))
title = {a["id"]: a["title"] for a in data["activities"]}
rows = [[title[r["activity"]], [title[c] for c in r["cards"]]] for r in data["rows"]]
if data["purpose"] != "The stand-in plan's owner sees, on one page, which of its activities are late.":
    sys.exit(f"FAIL the board has the wrong purpose statement: {data['purpose']}")
if data["plan"]["title"] != "First release" or rows != [["Sprint 1", ["Check customer addresses", "Load the SKU list"]], ["Sprint 2", ["Sprint 2"]]]:
    sys.exit(f"FAIL the board drawn from fabrik's progress has the wrong rows: {rows}")
owner = {a["title"]: a["owner"] for a in data["activities"]}
assignee = {a["title"]: a["assignee"] for a in data["activities"]}
admin = "Progress board check administrator"
if data["plan"]["owner"] != admin or any(o != admin for o in owner.values()):
    sys.exit(f"FAIL the board names the wrong owners: {data['plan']['owner']}, {owner}")
if assignee["Check customer addresses"] != admin or assignee["Load the SKU list"] is not None:
    sys.exit(f"FAIL the board names the wrong assignees: {assignee}")
print("ok - a plan's progress, read with fabrik_get_progress, draws as a board under its purpose statement, with a row for each part of the plan: a child plan's row holds the activities under it, and a child task's row holds its own card")
print("ok - the board names each activity's owner, as fabrik wrote it, and the person a task is assigned to")
PY
python3 - "$WORK/board.html" "$WORK/board.outline.md" <<'PY' || exit 1
import json, re, sys
html, outline = (open(f, encoding="utf-8").read() for f in sys.argv[1:])
data = json.loads(re.search(r'id="board-data">(.*?)</script>', html, re.S).group(1))
line = next((l for l in outline.splitlines() if l.startswith("Parts: ")), None)
title = {a["id"]: a["title"] for a in data["activities"]}
if line != "Parts: (no index) Sprint 1, (no index) Sprint 2, All. Opens on (no index) Sprint 1." or title.get(data.get("open_row")) != "Sprint 1" or 'id="part-list" popover role="listbox"' not in html or 'role="tablist"' in html:
    sys.exit(f"FAIL the board drawn from fabrik's progress has the wrong parts: {line}, opens on {title.get(data.get('open_row'))}")
print(f"ok - the board drawn from fabrik_get_progress has a menu of each part and All: \"{line}\"")
PY
fi
echo "== model board"
psql -U postgres -q -v payload="$(cat "$HERE/model-board.json")" -v result_file="$WORK/team.json" -f "$HERE/model-board.sql" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
if [ -n "$DRAW" ]; then
python3 "$DRAWING/board/model_board.py" "$WORK/team.json" "$WORK/team.group.html" --layout group --by side >"$WORK/out" || exit 1
python3 "$DRAWING/board/model_board.py" "$WORK/team.json" "$WORK/team.level.html" --layout level --by "reports to" >>"$WORK/out" || exit 1
python3 - "$WORK/team.group.outline.md" "$WORK/team.level.outline.md" <<'PY' || exit 1
import sys
group, level = (open(f, encoding="utf-8").read() for f in sys.argv[1:])
for line in ("- Row 1: Sales · 3 cards", "- Row 2: Lettings · 3 cards · columns: High Street office",
             "- Lee Lettings · Lettings Lead · row Lettings · under High Street office", "- Weekend viewings · (no role) · row Sales · gap", "Findings: none"):
    if line not in group:
        sys.exit(f"FAIL the model board by side lacks: {line}\n{group}")
for line in ("- Beside the chart · 2 cards", "- Row 1: Level 1 · 1 card", "- Nat Negotiator · Negotiator · row Level 2 · under Mia Manager",
             "- Pat Property · Property Manager · row Level 3 · under Lee Lettings", "- High Street office · (no role) · row Beside the chart · place", "Findings: none"):
    if line not in level:
        sys.exit(f"FAIL the model board by reports to lacks: {line}\n{level}")
print("ok - a model read with fabrik_get_record draws as a board grouped by side, its site heading the Lettings column: \"- Row 2: Lettings · 3 cards · columns: High Street office\"")
print("ok - the same model draws by level of reports to, each card under its boss and the site and the gap beside the chart: \"- Pat Property · Property Manager · row Level 3 · under Lee Lettings\"")
PY
fi
python3 - "$WORK/progress.json" <<'PY' || exit 1
import json, sys
items = {i["title"]: i for i in json.load(open(sys.argv[1]))["items"]}
got = [(e["title"], e["standing"], e["deleted"]) for e in items["Load the SKU list"]["evidence"]]
if got != [("The SKU list, loaded", "observed", False)] or items["Check customer addresses"]["evidence"] != []:
    sys.exit(f"FAIL fabrik_get_progress gives the wrong evidence: {got}, {items['Check customer addresses']['evidence']}")
print("ok - fabrik_get_progress gives each activity the evidence its version links to as supports, and [] for none")
PY
echo "== plan model"
psql -U postgres -q -v result_file="$WORK/plan.json" -f "$HERE/plan-model.sql" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
if [ -n "$DRAW" ]; then
python3 "$BOARD" "$WORK/plan.json" "$WORK/plan.board.html" --purpose "The order system's owner sees each sprint in order." >"$WORK/out" || exit 1
python3 "$GRAPH" "$WORK/plan.json" "$WORK/plan.graph.html" >>"$WORK/out" || exit 1
python3 - "$WORK/plan.board.outline.md" "$WORK/plan.graph.outline.md" "$WORK/out" <<'PY' || exit 1
import re, sys
board, graph, out = (open(f).read() for f in sys.argv[1:])
rows = re.findall(r"^## Row: (.*)$", board, re.M)
groups = re.findall(r"^## Group: (.*)$", graph, re.M)
cards = re.findall(r"^- (2\.\S+) ", board.split("## Row: 2 Sprint 2")[1].split("## Row:")[0], re.M)
nodes = re.findall(r"^- (\S+) .* · (\w+)$", graph.split("## Group: Sprint 2")[1].split("## Group:")[0], re.M)
if rows != ["1 Sprint 1", "2 Sprint 2", "10 Sprint 10"] or groups != ["Order system", "Sprint 1", "Sprint 2", "Sprint 10"]:
    sys.exit(f"FAIL the plan's rows or groups are out of index order: {rows}, {groups}")
if cards != ["2.2", "2.2-B1", "2.2a"] or nodes != [("2", "Plan"), ("2.2", "Task"), ("2.2-B1", "Blocker"), ("2.2a", "Deliverable")]:
    sys.exit(f"FAIL Sprint 2's activities are wrong: {cards}, {nodes}")
if "· Blocked 1 · Deliverables 0 of 1 done\n" not in board or "Findings: none" not in board or "Findings: none" not in graph or out.count("0 findings") != 2:
    sys.exit(f"FAIL the outlines show the wrong badges or findings:\n{board}\n{out}")
print("ok - a plan saved with an index on each activity draws as a board and a graph from one plan model: sprints in index order, task 2.2 with its blocker and its deliverable as their own items, and no findings")
PY
fi
echo "== print pages"
python3 "$MACHINE/page_to_model.py" "$HERE/state-machine-page.html" "$WORK/routine.json" >/dev/null || exit 1
psql -U postgres -q -v payload="$(cat "$WORK/routine.json")" -v glossary_file="$WORK/glossary.json" -v dictionary_file="$WORK/dictionary.json" \
  -v record_file="$WORK/routine.record.json" -f "$HERE/print-pages.sql" >"$WORK/out" 2>&1 || { cat "$WORK/out"; exit 1; }
if [ -n "$DRAW" ]; then
python3 "$PRINT/reference_page.py" "$WORK/glossary.json" "$WORK/glossary.html" >/dev/null || exit 1
python3 "$PRINT/reference_page.py" "$WORK/dictionary.json" "$WORK/dictionary.html" >/dev/null || exit 1
python3 "$PRINT/sop_page.py" "$WORK/routine.record.json" "$WORK/glossary.json" "$WORK/sop.html" --picture routine.png >/dev/null || exit 1
python3 - "$WORK" <<'PY' || exit 1
import json, re, sys
w = sys.argv[1]
read = lambda name: open(f"{w}/{name}", encoding="utf-8").read()
glossary = read("glossary.outline.md")
for line in ("## Classes\n\n- property: A home the business markets for sale or to let.\n- vendor: A person selling a property through the business. Other names: seller.",
             "- owns (vendor to property): A vendor owns the property they sell.", "- memorandum of sale: The note that confirms an agreed sale to both sides. Other names: MoS."):
    if line not in glossary:
        sys.exit(f"FAIL the glossary page lacks: {line}\n{glossary}")
dictionary = read("dictionary.outline.md")
if "Class: property. A property the business has been instructed to sell." not in dictionary or "- asking_price · numeric · required: The price the vendor asks. From listings system: price." not in dictionary:
    sys.exit(f"FAIL the data dictionary page is wrong:\n{dictionary}")
if "@page { size: A4;" not in read("glossary.html"):
    sys.exit("FAIL the glossary page is not set for A4")
print("ok - the glossary, with its classes and relationship, and the data dictionary are written as A4 pages from what fabrik_get_reference returns")
sop = read("sop.outline.md")
if "Model version 1, proposed_target." not in sop or "- 1.3 Send booking confirmation · Step · who: fabrik · tool: Agency diary · checks: none" not in sop \
        or "## Terms\n\n- agency diary\n- owns\n- property\n- vendor\n" not in sop or "Picture: routine.png" not in sop or "Findings: none" not in sop:
    sys.exit(f"FAIL the SOP drawn from fabrik_get_record is wrong:\n{sop}")
print("ok - an SOP is written from the routine's model version as fabrik_get_record returns it, with each state, the drawn state machine and the glossary terms it uses")
PY
fi
echo "== finish order and links through state"
psql -U postgres -q -f "$HERE/finish-order.sql" >"$WORK/out" 2>&1 \
  || { grep -v "^$" "$WORK/out"; exit 1; }
sed -n 's/^.*NOTICE:  //p' "$WORK/out"
}

step_file_search() {
  echo "== file search functions"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-write --allow-run --allow-sys --allow-import "$HERE/file-search-functions.ts" || exit 1
  echo "== graph-reader"
  "$DENO" run --quiet --no-lock --allow-read "$ROOT/scripts/graph-reader-prompt.ts" --check || exit 1
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/graph-reader.ts" || exit 1
  echo "== reference hits"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/reference-hits.ts" || exit 1
}

step_write_batches() {
  echo "== write-batches"
  psql -U supabase_admin -q -c "alter database $DB set track_functions = 'all'" || exit 1
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/write-batches.ts" || exit 1
}

step_maxy_import() {
  echo "== find-by-source.sql"
  psql -U postgres -f "$HERE/find-by-source.sql" >"$WORK/out" 2>&1
  grep -E "ERROR|FAIL|PASS" "$WORK/out" | tail -1
  grep -q "ERROR:  PASS: find by source" "$WORK/out" || { cat "$WORK/out"; exit 1; }
  echo "== fabrik import maxy"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-write --allow-run --allow-sys --allow-import "$HERE/maxy-import.ts" || exit 1
}

step_backup() {
  echo "== fabrik backup"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-write --allow-run --allow-sys --allow-import "$HERE/backup.ts" || exit 1
}

step_upgrades() {
  echo "== upgrades"
  sh "$HERE/upgrades.sh" || exit 1
}

step_setup_flow() {
  echo "== setup flow"
  sh "$HERE/setup-flow.sh" || exit 1
}

step_fabrik_apps() {
  echo "== fabrik-apps"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" STAND_IN_TMP="$WORK" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import --allow-write="$WORK" --allow-run=node "$HERE/fabrik-apps.ts" || exit 1
}

step_relay() {
  echo "== relay"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" STAND_IN_TMP="$WORK" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import --allow-write="$WORK" --allow-run=node "$HERE/relay.ts" || exit 1
}

step_routines() {
  echo "== routines"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/routines.ts" || exit 1
}

make_certs() {
  certs=$WORK/certs; mkdir -p "$certs"
  for ca in ca stranger-ca; do
    openssl req -x509 -newkey rsa:2048 -nodes -keyout "$certs/$ca.key" -out "$certs/$ca.pem" -days 1 -subj "/CN=stand-in $ca" \
      -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" >/dev/null 2>&1 || { echo "FAIL openssl made no $ca"; exit 1; }
  done
  printf 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' >"$certs/ext.cnf"
  for pair in ":ca" "stranger-:stranger-ca"; do
    p=${pair%%:*}; ca=${pair#*:}
    openssl req -newkey rsa:2048 -nodes -keyout "$certs/${p}key.pem" -out "$certs/${p}req.csr" -subj "/CN=localhost" >/dev/null 2>&1 \
      && openssl x509 -req -in "$certs/${p}req.csr" -CA "$certs/$ca.pem" -CAkey "$certs/$ca.key" -CAcreateserial \
        -out "$certs/${p}cert.pem" -days 1 -extfile "$certs/ext.cnf" >/dev/null 2>&1 || { echo "FAIL openssl made no ${p}cert"; exit 1; }
  done
}

step_mail() {
  echo "== mail"
  make_certs
  DENO_CERT="$certs/ca.pem" STAND_IN_CERTS="$certs" STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-write --allow-run --allow-sys --allow-import "$HERE/mail.ts" || exit 1
}

step_send_later() {
  echo "== send-later"
  make_certs
  DENO_CERT="$certs/ca.pem" STAND_IN_CERTS="$certs" STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-write --allow-sys --allow-import "$HERE/send-later.ts" || exit 1
}

step_keep_current() {
  echo "== keep-current"
  make_certs
  DENO_CERT="$certs/ca.pem" STAND_IN_CERTS="$certs" STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-write --allow-sys --allow-import "$HERE/keep-current.ts" || exit 1
}

step_public_agent() {
  echo "== public-agent"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-write --allow-run --allow-sys --allow-import "$HERE/public-agent.ts" || exit 1
}

step_slack() {
  echo "== slack"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/slack.ts" || exit 1
}

step_alerts() {
  echo "== alerts"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/alerts.ts" || exit 1
}

step_calendar() {
  echo "== calendar"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/calendar.ts" || exit 1
}

step_booking() {
  echo "== booking"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/booking.ts" || exit 1
}

step_booking_emails() {
  echo "== booking-emails"
  make_certs
  DENO_CERT="$certs/ca.pem" STAND_IN_CERTS="$certs" STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-write --allow-sys --allow-import "$HERE/booking-emails.ts" || exit 1
}

step_chess() {
  echo "== chess"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/chess.ts" || exit 1
}

step_chess_lessons() {
  echo "== chess lessons"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/chess-lessons.ts" || exit 1
}

step_chess_ahead() {
  echo "== chess ahead"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/chess-ahead.ts" || exit 1
}

step_chess_coach() {
  echo "== chess coach"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/chess-coach.ts" || exit 1
}

step_poker() {
  echo "== poker"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/poker.ts" || exit 1
}

step_project_health() {
  echo "== project health"
  STAND_IN_DB="postgres://postgres@127.0.0.1:$PORT/$DB" STAND_IN_ADMIN_DB="postgres://supabase_admin@127.0.0.1:$PORT/$DB" "$DENO" run --quiet --no-lock \
    --allow-net --allow-env --allow-read --allow-sys --allow-import "$HERE/project-health.ts" || exit 1
}

BUILD=""
for name in $NAMED; do case " $NO_BUILD " in *" $name "*) ;; *) BUILD=yes ;; esac; done
if [ -z "$BUILD" ]; then
  for name in $STEPS; do start "$name"; done
  forget
  finish
  exit 0
fi

for name in $NO_BUILD; do start "$name"; done
began=$(date +%s)
"$PG/initdb" -D "$WORK/data" -U supabase_admin -A trust --lc-messages=C >/dev/null || exit 1
"$PG/pg_ctl" -D "$WORK/data" -o "-p $PORT -k $WORK -h 127.0.0.1 -c shared_preload_libraries=pg_stat_statements" -l "$WORK/log" -w start >/dev/null || exit 1
"$PG/createdb" -h "$SOCK" -p "$PORT" -U supabase_admin fabrik || exit 1
psql -U supabase_admin -q -f "$HERE/supabase.sql" || exit 1
build "$SETUP/setup.sql"
build "$SEARCH/file-search.sql"
build "$SETUP/file-search-scopes.sql"
psql -U postgres -At -c "select (select count(*) from fabrik.glossary_term)+(select count(*) from fabrik.dictionary_table)
 +(select count(*) from fabrik.dictionary_column)+(select count(*) from fabrik.dictionary_source)" >"$WORK/out" 2>&1
grep -qx 0 "$WORK/out" || { echo "FAIL a new build's reference tables are not empty"; cat "$WORK/out"; exit 1; }
echo "ok - a new build's glossary and data dictionary tables are empty"
psql -U postgres -q -c analyze || exit 1
echo "build $(( $(date +%s) - began ))s" >"$OUT/build.time"

for name in $(ordered); do case " $NO_BUILD $ALONE " in *" $name "*) ;; *) start "$name" ;; esac; done
forget
finish
