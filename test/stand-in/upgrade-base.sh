#!/bin/sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
MAP=$HERE/bases.map
hash() { shasum -a 256 "$1" | cut -d' ' -f1; }
if [ "${1:-}" = --store ]; then
  [ $# -eq 5 ] || { echo "usage: sh test/stand-in/upgrade-base.sh --store <key> <id> <commit> <build file>"; exit 2; }
  mkdir -p "$HERE/bases"
  git -C "$ROOT" show "$4:$5" >"$HERE/bases/new.sql" || { rm -f "$HERE/bases/new.sql"; echo "FAIL $4 holds no $5"; exit 1; }
  sum=$(hash "$HERE/bases/new.sql"); mv "$HERE/bases/new.sql" "$HERE/bases/$sum.sql"
  awk -v k="$2" -v i="$3" '!($1 == k && $2 == i)' "$MAP" >"$MAP.new" 2>/dev/null; echo "$2 $3 $4 $sum" >>"$MAP.new"; mv "$MAP.new" "$MAP"
  echo "$HERE/bases/$sum.sql"; exit 0
fi
[ $# -eq 3 ] || { echo "usage: sh test/stand-in/upgrade-base.sh <key> <id> <commit>"; exit 2; }
line=$(awk -v k="$1" -v i="$2" '$1 == k && $2 == i' "$MAP")
[ -n "$line" ] || { echo "FAIL $2's base is not stored: sh test/stand-in/upgrade-base.sh --store $1 $2 $3 <build file>"; exit 1; }
set -- "$1" "$2" "$3" $line
[ "$6" = "$3" ] || { echo "FAIL $2's header names base $3, and bases.map's line names $6"; exit 1; }
file=$HERE/bases/$7.sql
[ -f "$file" ] || { echo "FAIL $2's stored base $7.sql is missing"; exit 1; }
[ "$(hash "$file")" = "$7" ] || { echo "FAIL $2's stored base $7.sql does not hold the content its name says"; exit 1; }
echo "$file"
