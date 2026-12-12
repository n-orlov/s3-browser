#!/bin/sh
# Runs a command, streams its output as usual and, when it fails, leaves reports/failure.txt: the first line
# `failed: <label>`, then the last 60 lines of its output with the ANSI colour codes stripped. The first failure of a
# workspace wins (a later failing step does not overwrite it); a success leaves no file. The exit code is the command's.
# POSIX sh only: the phone agents have no bash and no pipefail, so the code travels through a temp file.
# Usage: sh ci/capture.sh LABEL COMMAND [ARGS...]
label=$1
shift
log=$(mktemp) || exit 1
rc=$(mktemp) || exit 1
{ "$@"; echo $? > "$rc"; } 2>&1 | tee "$log"
code=$(cat "$rc")
code=${code:-1}
if [ "$code" != 0 ] && [ ! -e reports/failure.txt ]; then
  esc=$(printf '\033')
  mkdir -p reports
  {
    echo "failed: $label"
    tail -n 60 "$log" | sed "s/${esc}\\[[0-9;?]*[A-Za-z]//g"
  } > reports/failure.txt
fi
rm -f "$log" "$rc"
exit "$code"
