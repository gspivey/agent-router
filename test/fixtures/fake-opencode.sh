#!/bin/sh
# Fake stand-in for the opencode gate command (test fixture only).
#
# Spec: .kiro/specs/continuous-mode-papercuts-w4/design.md C1 (continuous-mode-papercuts-w4, item 162).
#
# It is run as the gate command, so its arguments are
#   opencode run --format json --model <M> [--session <S>] -- <PROMPT>
# and it ignores all of them except --session. Behaviour is chosen by
# FAKE_OPENCODE_MODE (default: normal). No network, no real opencode.
#
# Environment:
#   FAKE_OPENCODE_MODE            one of the modes below
#   FAKE_OPENCODE_DELAY_SECONDS   sleep length for delay; total garbage time for garbage (default 1)
#   FAKE_OPENCODE_PIDFILE         if set, write this process's pid ($$) here before any output
#   FAKE_OPENCODE_CHILD_PIDFILE   if set, write the background child's pid here (hold-group, trap-group)

MODE="${FAKE_OPENCODE_MODE:-normal}"
DELAY="${FAKE_OPENCODE_DELAY_SECONDS:-1}"

if [ -n "${FAKE_OPENCODE_PIDFILE:-}" ]; then
  printf '%s\n' "$$" > "$FAKE_OPENCODE_PIDFILE"
fi

# Find the value of --session, stopping at "--" so a prompt is never read as an option.
SESSION=""
while [ $# -gt 0 ]; do
  case "$1" in
    --) break ;;
    --session) SESSION="${2:-}"; shift ;;
  esac
  shift
done

emit_normal() {
  printf '%s\n' '{"type":"step_start","sessionID":"ses_fake1"}'
  printf '%s\n' '{"type":"text","sessionID":"ses_fake1","part":{"text":"hello"}}'
  printf '%s\n' '{"type":"tool_use","sessionID":"ses_fake1","part":{"tool":"bash","state":{"status":"completed"}}}'
  printf '%s\n' '{"type":"step_finish","sessionID":"ses_fake1","part":{"reason":"stop"}}'
}

case "$MODE" in
  normal)
    emit_normal
    exit 0
    ;;
  delay)
    sleep "$DELAY"
    emit_normal
    exit 0
    ;;
  fail)
    printf '%s\n' '{"type":"step_start"}'
    exit 3
    ;;
  fail-after-session)
    printf '%s\n' '{"type":"step_start","sessionID":"ses_fake1"}'
    exit 3
    ;;
  echo-session)
    ID="${SESSION:-ses_fake1}"
    printf '{"type":"text","sessionID":"%s","part":{"text":"%s"}}\n' "$ID" "$ID"
    exit 0
    ;;
  hold-group)
    sleep 60 &
    if [ -n "${FAKE_OPENCODE_CHILD_PIDFILE:-}" ]; then
      printf '%s\n' "$!" > "$FAKE_OPENCODE_CHILD_PIDFILE"
    fi
    printf '%s\n' '{"type":"step_start","sessionID":"ses_fake1"}'
    wait
    exit 0
    ;;
  trap-group)
    # The subshell ignores SIGTERM, then runs a shell that writes its own pid
    # (which the exec below keeps for sleep) and execs sleep. The pid file is
    # written only after SIGTERM is ignored, so a test that signals as soon as
    # the file exists cannot race the trap.
    ( trap '' TERM
      exec sh -c 'if [ -n "${FAKE_OPENCODE_CHILD_PIDFILE:-}" ]; then printf "%s\n" "$$" > "$FAKE_OPENCODE_CHILD_PIDFILE"; fi; exec sleep 60' ) &
    printf '%s\n' '{"type":"step_start","sessionID":"ses_fake1"}'
    wait
    exit 0
    ;;
  pwd)
    printf '{"type":"text","sessionID":"ses_fake1","part":{"text":"%s"}}\n' "$(pwd)"
    exit 0
    ;;
  garbage)
    # One bad line every 20 ms for DELAY seconds, at least one line.
    COUNT=$(awk -v d="$DELAY" 'BEGIN { n = int(d / 0.02); if (n < 1) n = 1; print n }')
    i=0
    while [ "$i" -lt "$COUNT" ]; do
      printf '%s\n' 'not json'
      sleep 0.02
      i=$((i + 1))
    done
    emit_normal
    exit 0
    ;;
  *)
    printf 'fake-opencode: unknown FAKE_OPENCODE_MODE: %s\n' "$MODE" >&2
    exit 2
    ;;
esac
