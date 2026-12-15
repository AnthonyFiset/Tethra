#!/usr/bin/env bash
# The local gate, and the one definition of every check that CI runs.
#
#   scripts/ci-check.sh                  the full gate: every step, in order
#   scripts/ci-check.sh --step <name>    that step only; repeat it for several
#   scripts/ci-check.sh --list           the steps, in the order of the full gate
#
# Run the full gate before pushing main or cutting a version tag; the pre-push
# hook (scripts/install-git-hooks.sh) does it for you.
#
# Exit code: 0 every selected step passed; 1 a step failed, and the steps
# after it did not run; 2 usage error, nothing ran.
#
# CI (.github/workflows/ci.yml) runs these steps and has no check of its own:
# its lint-test job has one `--step` line per step, and its macOS job runs
# again the steps that reach code only macOS compiles and those that need
# WebKit or the Mac's sshd. To add a check, write its function here, give it a
# line in STEPS and a line in lint-test.
# apps/ui/tests/unit/ci-check.test.ts fails while the two lists differ.
#
# The checks that need a Docker daemon are not here: scripts/qa-terminal.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# One line per step: its name, then what it checks. The order is the order of
# the full gate. The step named "some-name" is the function step_some_name.
STEPS=(
  "fmt               Rust code is formatted"
  "clippy            clippy over the whole workspace, warnings are errors"
  "bindings          the TypeScript bindings in git are the ones the Rust types generate"
  "ipc-confinement   only apps/ui/src/lib/ipc.ts imports @tauri-apps"
  "frontend-build    the frontend type-checks and builds"
  "tailwind          the built stylesheet has its utility classes"
  "css-no-tests      the built stylesheet has no class that only a test names"
  "release-guard     the built frontend has nothing of the test harness"
  "ui-test           frontend unit tests"
  "glyph-font        the terminal's glyph font is the one its script writes"
  "replay-hygiene    recorded terminal sessions hold nothing private and carry the scrub's stamp"
  "test-tethra       tests of the desktop app crate"
  "test-core         tests of the portable core that need no server"
  "mark-parity       the events stored with each recording are what the production parser reads"
  "test-platform     tests of the platform adapters: local terminals, key files"
  "test-sync-server  tests of the sync server"
  "test-updates     tests of the update service"
  "test-metal        tests of the native terminal engine"
  "dev-profile       the build of the app that only tests run compiles and keeps to itself"
  "test-shells       the shell hooks in real zsh and bash, on their own and in tmux"
  "rig-qa            terminal tabs over ssh and tmux, against the Mac's own sshd"
  "core-no-tauri     core does not depend on the Tauri stack"
  "replay-ui         recorded sessions replayed into the UI in WebKit and Chrome"
)

step_fmt() {
  # The one cargo line without --locked: cargo fmt has no such option and
  # reads no lockfile.
  cargo fmt --all -- --check
}

step_clippy() {
  cargo clippy --workspace --all-targets --locked -- -D warnings
}

# `cargo test` with these arguments, for a step that picks its tests by name.
# Cargo is content when no test has the name; this is not.
run_named_tests() {
  local report status=0
  report="$(cargo test "$@")" || status=$?
  echo "$report"
  [[ $status -eq 0 ]] || return "$status"
  if ! grep -qE '[1-9][0-9]* passed' <<<"$report"; then
    echo "FAIL: no test ran: none has a name that matches in: cargo test $*"
    return 1
  fi
}

step_bindings() {
  local generated=apps/ui/src/lib/generated stale
  run_named_tests -p tethra --locked export_bindings
  # git status, not git diff: a binding that was generated and never
  # committed differs from nothing, and the frontend build after this step
  # would find it on this disk and on no other.
  stale="$(git status --porcelain --untracked-files=all -- "$generated")"
  if [[ -n "$stale" ]]; then
    echo "FAIL: ${generated} in git is not what the Rust types generate. Commit:"
    echo "$stale"
    git --no-pager diff -- "$generated"
    return 1
  fi
}

step_ipc_confinement() {
  local kind kinds=() found searched=0 elsewhere
  # Every kind of module file: tsc compiles .mts and .cts as it compiles .ts,
  # and Vite bundles the JavaScript kinds as well.
  for kind in ts tsx mts cts js jsx mjs cjs; do
    kinds+=("--include=*.${kind}")
  done
  # A search that could not look must not pass for one that found nothing.
  # The folder is asked for first, because BSD grep, given --include, is
  # silent about a folder that is not there and ends as if no line matched.
  if [[ ! -d apps/ui/src ]]; then
    echo "FAIL: there is no apps/ui/src to search"
    return 1
  fi
  # grep ends with 1 when no line matched, and with 2 when there was a file
  # or a folder it could not read, whatever it found in the others.
  found="$(grep -RIn "${kinds[@]}" '@tauri-apps/' apps/ui/src)" || searched=$?
  if [[ $searched -gt 1 ]]; then
    echo "FAIL: could not read all of apps/ui/src, so an import of @tauri-apps may have gone unseen"
    return 1
  fi
  # Every file but the one, ipc.mock.ts included: the mock is the IPC of the
  # places that have no Tauri. The one file is exempt by its whole path, so
  # that a neighbour named ipc.tsx is not.
  elsewhere="$(grep -v '^apps/ui/src/lib/ipc\.ts:' <<<"$found" || true)"
  if [[ -n "$elsewhere" ]]; then
    echo "FAIL: @tauri-apps may be imported only in apps/ui/src/lib/ipc.ts"
    echo "$elsewhere"
    return 1
  fi
}

step_frontend_build() {
  local node_version
  node_version="$(node -v)"
  echo "node ${node_version}"
  if [[ ! -d apps/ui/node_modules ]]; then
    npm ci --prefix apps/ui
  fi
  npm run build --prefix apps/ui
}

# Sets `sheets` to the stylesheets that frontend-build wrote; fails when there
# are none to read.
find_sheets() {
  # Without a match the pattern stays as it is written, and names no file.
  sheets=(apps/ui/dist/assets/*.css)
  if [[ ! -e "${sheets[0]}" ]]; then
    echo "FAIL: no stylesheet in apps/ui/dist/assets: run the frontend-build step first"
    return 1
  fi
}

step_tailwind() {
  local sheets class
  find_sheets
  # A missing @tailwindcss/oxide binary, or a stale compiled vite.config.js
  # shadowing vite.config.ts, both yield a stylesheet with zero utility
  # classes and no build error. Fail loudly instead.
  if ! grep -qE '\.(flex|bg-surface)[{,]' "${sheets[@]}"; then
    echo "FAIL: built CSS has no Tailwind utilities; check the Tailwind plugin"
    return 1
  fi
  # A width with a name that the theme does not have yields no rule, and no
  # error either: the sidebar was as wide as the longest title in it.
  while IFS= read -r class; do
    if ! grep -qE "\.${class}[{,]" "${sheets[@]}"; then
      echo "FAIL: a component has the class ${class}, and the built CSS has no rule for it; see the theme in apps/ui/src/styles.css"
      return 1
    fi
  done < <(grep -rhoE "[\"' \`]w-[a-z][a-z-]*" apps/ui/src --include='*.tsx' --exclude-dir=__tests__ | tr -d "\"' \`" | sort -u)
}

step_css_no_tests() {
  # Tailwind ships every class name it reads. styles.css keeps it out of the
  # two folders below, and a test in each names this class, which nothing in
  # the app uses: in the stylesheet, its colour says that a test was read.
  local class='bg-[#c0ffee]' colour=c0ffee folder sheets searched=0
  find_sheets
  for folder in apps/ui/src/__tests__ apps/ui/tests/unit; do
    if ! grep -rqF "$class" "$folder"; then
      echo "FAIL: no test in ${folder} names ${class}, so this step would pass whatever Tailwind reads there"
      return 1
    fi
  done
  # grep ends with 1 when no line matched, and with 2 when it could not read.
  grep -q "$colour" "${sheets[@]}" || searched=$?
  if [[ $searched -eq 0 ]]; then
    echo "FAIL: a class that only a test names is in the built stylesheet: see \"@source not\" in apps/ui/src/styles.css"
    return 1
  elif [[ $searched -gt 1 ]]; then
    echo "FAIL: could not read the stylesheets in apps/ui/dist/assets"
    return 1
  fi
}

step_release_guard() {
  # The frontend only. The app itself is searched where it is built, in
  # .github/workflows/release.yml.
  node scripts/check-release.mjs
}

step_ui_test() {
  npm --prefix apps/ui test
}

step_glyph_font() {
  local status=0
  python3 scripts/gen-blocks-font.py --check || status=$?
  # 3: the Python package fonttools is not installed. CI installs it, so a CI
  # run without it is broken. Another machine may do without, and is told that
  # nothing was compared.
  if [[ $status -eq 3 && -z "${CI:-}" ]]; then
    echo "note: the glyph font was NOT compared with the script that writes it."
    echo "      CI compares them in its lint-test job."
    return 0
  fi
  return "$status"
}

step_replay_hygiene() {
  # The repository is public: every committed recording and fixture is
  # decoded and read for home paths, host names, addresses and secrets, and a
  # recording that did not come through the scrub is refused.
  node scripts/replay.mjs check
}

step_test_tethra() {
  # Some of these open local tabs in real zsh and bash. Without the variable a
  # machine that lacks one of the two skips them, and passes.
  TETHRA_REQUIRE_SHELLS=1 cargo test -p tethra --locked
}

step_test_core() {
  # With the feature that the app turns on: without it the tests behind it
  # would run nowhere. And with the variable: the tests of a shell that signs
  # what it says need zsh, bash and tmux.
  TETHRA_REQUIRE_SHELLS=1 cargo test -p core --lib --bins --features sync-http --locked
  # Without --ignored: the tests of this target that need a real sshd are
  # part of scripts/qa-terminal.sh.
  cargo test -p core --test ssh_integration --locked
}

step_mark_parity() {
  # One half of a pair. This half: the events stored in each recording are
  # the ones the app's parser reads from its bytes. The other half is in
  # ui-test: the mock backend reads the same events. So the UI that the
  # replays drive gets the events the app would send it.
  cargo run -q -p core --example scenario_events --locked -- --check apps/ui/tests/replay/scenarios
}

step_test_platform() {
  cargo test -p platform-desktop --locked
}

step_test_sync_server() {
  cargo test -p tethra-sync-server --locked
}

step_test_updates() {
  cargo test -p tethra-update-service --locked
}

step_test_metal() {
  cargo test -p terminal-metal --locked
  if [[ "$(uname -s)" != Darwin ]]; then
    # Said out loud, so that a green step is not read for more than it is.
    echo "note: this host is not macOS, so the renderer, the glyph atlas and the"
    echo "      AppKit view of the native terminal engine were not compiled and their"
    echo "      tests did not run. CI builds and tests them in its macos-terminal job."
  fi
}

step_dev_profile() {
  if [[ "$(uname -s)" != Darwin ]]; then
    echo "note: this host is not macOS, so the build of the app that scripts/dev-app.mjs"
    echo "      starts was not compiled. CI does it in its macos-terminal job."
    return 0
  fi
  cargo clippy -p tethra -p terminal-metal --features tethra/dev-profile --all-targets --locked -- -D warnings
  run_named_tests -p tethra --features dev-profile --locked dev_profile
  run_named_tests -p terminal-metal --features dev-harness --lib --locked dev_harness
  # The search of a release has to find in this build what it looks for there.
  cargo build -p tethra --bin tethra --features dev-profile --locked
  node scripts/check-release.mjs --harness "${CARGO_TARGET_DIR:-target}/debug"
}

step_test_shells() {
  # No other step runs the hooks in a shell. Without the variable a machine
  # that lacks zsh, bash or tmux skips the tests that need it, and passes.
  TETHRA_REQUIRE_SHELLS=1 cargo test -p core --test shell_local --locked
}

step_rig_qa() {
  if [[ "$(uname -s)" != Darwin ]]; then
    echo "note: this host is not macOS, so no terminal tab was opened over ssh here:"
    echo "      the hosts for it are made with the sshd of macOS (scripts/host-rig.sh)."
    echo "      CI does it in its macos-terminal job."
    return 0
  fi
  scripts/qa-rig.sh
}

step_core_no_tauri() {
  local tree
  # Read the tree before judging it: a cargo that fails prints no tree, and
  # no tree must not pass for a tree without Tauri.
  tree="$(cargo tree -p core --edges normal --prefix none --locked)"
  if grep -qE '^(tauri|wry|tao)($| )' <<<"$tree"; then
    echo "FAIL: core depends on the Tauri stack"
    cargo tree -p core --edges normal --locked | grep -E 'tauri|wry|tao' || true
    return 1
  fi
}

step_replay_ui() {
  if [[ "$(uname -s)" != Darwin ]]; then
    echo "note: this host is not macOS, so the recorded sessions were not replayed into"
    echo "      the UI here: WebKit exists on macOS only, and the Chrome engine has not"
    echo "      been run on Linux yet. CI replays them in its macos-terminal job."
    return 0
  fi
  # WebKit must run. Chrome runs when it is installed; when it is not, the
  # run prints SKIPPED for it.
  node scripts/replay.mjs run --require webkit
}

# ---------------------------------------------------------------- arguments

step_names=()
step_abouts=()
for entry in "${STEPS[@]}"; do
  about="${entry#* }"
  step_names+=("${entry%% *}")
  step_abouts+=("${about#"${about%%[! ]*}"}")
done

# Sets `about` to what the named step checks; fails when there is no such step.
find_step() {
  local i
  for ((i = 0; i < ${#step_names[@]}; i++)); do
    if [[ "${step_names[i]}" == "$1" ]]; then
      about="${step_abouts[i]}"
      return 0
    fi
  done
  return 1
}

# One line per step, each after the prefix given as the first argument.
list_steps() {
  local i
  for ((i = 0; i < ${#step_names[@]}; i++)); do
    printf '%s%-18s%s\n' "${1:-}" "${step_names[i]}" "${step_abouts[i]}"
  done
}

usage() {
  cat <<'USAGE'
usage: scripts/ci-check.sh [--step <name>]... | --list

  (no argument)    run the full gate: every step, in order
  --step <name>    run that step only; repeat it to run several, in the order given
  --list           print the steps, in the order of the full gate

steps:
USAGE
  list_steps "  "
}

usage_error() {
  {
    echo "ci-check: $1"
    echo
    usage
  } >&2
  exit 2
}

selected=()
list_only=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --step)
      [[ $# -ge 2 ]] || usage_error "--step needs a step name"
      selected+=("$2")
      shift 2
      ;;
    --step=*)
      selected+=("${1#--step=}")
      shift
      ;;
    --list)
      list_only=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage_error "unknown argument \"$1\""
      ;;
  esac
done

if [[ $list_only -eq 1 ]]; then
  [[ ${#selected[@]} -eq 0 ]] || usage_error "--list cannot be combined with --step"
  list_steps
  exit 0
fi

full_gate=0
if [[ ${#selected[@]} -eq 0 ]]; then
  full_gate=1
  selected=("${step_names[@]}")
fi
for name in "${selected[@]}"; do
  find_step "$name" || usage_error "unknown step \"$name\""
done

# ------------------------------------------------------------------ running

cd "$ROOT"

export RUSTFLAGS="${RUSTFLAGS:--Dwarnings}"
export CARGO_TERM_COLOR=always

# Prefer Node 22+ when available (matches CI).
if [[ -z "${CI_CHECK_NODE:-}" ]]; then
  for candidate in \
    "${HOME:-}/.nvm/versions/node/v22.20.0/bin" \
    "${HOME:-}/.nvm/versions/node/v22"*/bin \
    /opt/homebrew/opt/node@22/bin; do
    if [[ -x "${candidate}/node" ]]; then
      export PATH="${candidate}:$PATH"
      break
    fi
  done
fi

# Sets `took` to a number of seconds, written for a person.
format_duration() {
  if [[ $1 -ge 60 ]]; then
    took="$(($1 / 60))m $(($1 % 60))s"
  else
    took="$1s"
  fi
}

gate_started=$SECONDS
summary=""
failed=""
for name in "${selected[@]}"; do
  if [[ -n "$failed" ]]; then
    printf -v line '  %-6s%s\n' "-" "$name"
    summary+="$line"
    continue
  fi
  find_step "$name"
  echo "==> ${name}: ${about}"
  step_started=$SECONDS
  # The step runs in a subshell that exits on its first failing command. The
  # subshell must stay a plain command: inside `if`, `&&`, `||` or `!` bash
  # switches that off for everything the step calls, and a step whose first
  # command failed would pass on the strength of its last one.
  set +e
  (
    set -e
    "step_${name//-/_}"
  )
  status=$?
  set -e
  format_duration $((SECONDS - step_started))
  if [[ $status -eq 0 ]]; then
    printf -v line '  %-6s%-18s%s\n' "ok" "$name" "$took"
  else
    printf -v line '  %-6s%-18s%s\n' "FAIL" "$name" "$took"
    failed="$name"
  fi
  summary+="$line"
done

if [[ ${#selected[@]} -gt 1 ]]; then
  printf '\n%s' "$summary"
fi
if [[ -n "$failed" ]]; then
  echo "FAIL: ${failed} (run it alone: scripts/ci-check.sh --step ${failed})"
  exit 1
fi
format_duration $((SECONDS - gate_started))
if [[ $full_gate -eq 1 ]]; then
  echo "OK: local CI checks passed (${#selected[@]} steps, ${took})"
else
  echo "OK: ${selected[*]} passed (${took})"
fi
