#!/bin/bash
# Exercises lib/common.sh without tart: names, run dirs, phase ledger, report.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../common.sh"

fails=0
check() { if eval "$2"; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails+1)); fi; }

check "golden name"            '[ "$(vm_golden_name 26)" = "mattstack-golden-26" ]'
check "image for 14"           '[ "$(vm_image_for 14)" = "ghcr.io/cirruslabs/macos-sonoma-vanilla:latest" ]'
check "image for 15"           '[ "$(vm_image_for 15)" = "ghcr.io/cirruslabs/macos-sequoia-vanilla:latest" ]'
check "image for 26"           '[ "$(vm_image_for 26)" = "ghcr.io/cirruslabs/macos-tahoe-vanilla:latest" ]'
check "image for 99 dies"      '! (vm_image_for 99 2>/dev/null)'
check "golden name xcuitest flavour"   '[ "$(vm_golden_name 26 xcuitest)" = "mattstack-golden-26-xcode" ]'
check "image for xcuitest flavour"     '[ "$(vm_image_for 26 xcuitest)" = "ghcr.io/cirruslabs/macos-tahoe-xcode:latest" ]'
check "unknown flavour dies (name)"    '! (vm_golden_name 26 bogus 2>/dev/null)'
check "unknown flavour dies (image)"   '! (vm_image_for 26 bogus 2>/dev/null)'

export VM_ARTIFACTS="$(mktemp -d)"
vm_run_init unit
check "run dir created"        '[ -d "$VM_RUN_DIR/screenshots" ] && [ -d "$VM_RUN_DIR/logs" ] && [ -d "$VM_RUN_DIR/in" ]'
check "run.json written"       'grep -q "\"label\": *\"unit\"" "$VM_RUN_DIR/run.json"'

vm_phase_begin alpha; vm_phase_end alpha pass
vm_phase_begin beta;  vm_phase_end beta skip "no dmg given" "screenshots/x.png"
vm_phase_begin gamma; vm_phase_end gamma fail "boom"
check "three ledger lines"     '[ "$(wc -l < "$VM_RUN_DIR/phases.jsonl")" -eq 3 ]'
check "skip carries reason"    'grep -q "\"phase\":\"beta\",\"status\":\"skip\",\"reason\":\"no dmg given\"" "$VM_RUN_DIR/phases.jsonl"'
check "skip carries shot"      'grep -q "\"screenshots\":\[\"screenshots/x.png\"\]" "$VM_RUN_DIR/phases.jsonl"'
check "failed count is 1"      '[ "$(vm_phases_failed)" -eq 1 ]'
vm_render_report
check "report lists skip"      'grep -q "beta.*skip.*no dmg given" "$VM_RUN_DIR/report.md"'
check "report says 1 failed"   'grep -q "1 failed" "$VM_RUN_DIR/report.md"'

# reason with an embedded quote must round-trip through the JSON-escaping
# writer and the report's unescaping reader without truncating the row.
vm_phase_begin delta; vm_phase_end delta fail 'said "no" once'
check "ledger escapes embedded quote" 'grep -qF "\"phase\":\"delta\",\"status\":\"fail\",\"reason\":\"said \\\"no\\\" once\"" "$VM_RUN_DIR/phases.jsonl"'
vm_render_report
check "report unescapes quoted reason" 'grep -q "delta.*fail.*said \"no\" once" "$VM_RUN_DIR/report.md"'
check "report has no raw json passthrough" '! grep -q "{\"phase\":\"delta\"" "$VM_RUN_DIR/report.md"'

# vm_ssh_try must fail non-fatally (return, not vm_die's exit) so vm_wait_ssh
# can retry through the boot window instead of killing the caller.
check "vm_ssh_try fails without killing script"  '! vm_ssh_try tester no-such-vm-xyz true 2>/dev/null'
check "vm_wait_ssh times out without dying"      '! vm_wait_ssh tester no-such-vm-xyz 2'

# verify-golden.sh's t()/a() helpers must accumulate failures via vm_ssh_try
# and keep running the remaining checks — vm_ssh (which vm_die's on failure)
# would silently abort the whole verifier after the first red check.
check "t()-style helper counts failures without exiting"  '
  out=$(
    vm_ssh_try() { return 1; }
    fails=0
    ok()  { :; }
    bad() { fails=$((fails+1)); }
    t()   { if vm_ssh_try tester dummy-vm "$2" >/dev/null 2>&1; then ok "$1"; else bad "$1"; fi; }
    t "check one" "true"
    t "check two" "true"
    printf "%s" "$fails"
  )
  [ "$out" = "2" ]
'

# The benign prompt names malicious software in order to say none was found,
# so it is the case a careless refusal pattern gets wrong... and getting it
# wrong fails every correct run, which is what this classifier replaced.
BENIGN='“Flock” is an app downloaded from the Internet. Are you sure you want to open it? / Safari downloaded this file today at 12:13 AM. Apple checked it for malicious software and none was detected. / Cancel / Open'
UNVERIFIED='"Flock" cannot be opened because the developer cannot be verified. / macOS cannot verify that this app is free from malware.'
# The wording a guest actually shows moved between releases, and the list was
# first written from memory of the old one: macOS 15/26 phrase a refusal as
# "Apple could not verify ... is free of malware", which matched nothing.
TAHOE='Apple could not verify "GatekeeperControl" is free of malware that may harm your Mac or compromise your privacy. / Done / Move to Trash'
# Copied verbatim out of a run's dialogs.log, curly punctuation and all. An
# ASCII paraphrase of this string passed while the real dialog went
# unclassified, which is the whole reason these fixtures are now transcribed
# rather than retyped.
DAMAGED='CoreServicesUIAgent ||  || “GatekeeperControl” is damaged and can’t be opened. You should move it to the Trash. / Safari downloaded this file today at 2:41 PM.'
CANTOPEN='CoreServicesUIAgent ||  || The application “GatekeeperControl” can’t be opened. / '
check "benign prompt is a prompt"     '[ "$(vm_dialog_verdict "$BENIGN")" = prompt ]'
check "unverified developer blocks"   '[ "$(vm_dialog_verdict "$UNVERIFIED")" = block ]'
check "macOS 15/26 malware wording blocks" '[ "$(vm_dialog_verdict "$TAHOE")" = block ]'
check "damaged bundle blocks (curly apostrophe)" '[ "$(vm_dialog_verdict "$DAMAGED")" = block ]'
check "cant-be-opened blocks (curly apostrophe)"  '[ "$(vm_dialog_verdict "$CANTOPEN")" = block ]'
check "ascii apostrophe still blocks" '[ "$(vm_dialog_verdict "it can'"'"'t be opened")" = block ]'
# The benign prompt names malicious software in order to say none was found,
# so a refusal pattern reaching for the word "malware" must not catch it.
check "benign prompt survives the malware patterns" '[ "$(vm_dialog_verdict "$BENIGN")" != block ]'
check "damage warning blocks"         '[ "$(vm_dialog_verdict "x will damage your computer x")" = block ]'
check "unidentified developer blocks" '[ "$(vm_dialog_verdict "from an unidentified developer")" = block ]'
check "an ordinary window is none"    '[ "$(vm_dialog_verdict "Finder || Downloads || Name / Date Modified")" = none ]'
check "an empty screen is none"       '[ "$(vm_dialog_verdict "")" = none ]'
# A probe that could not reach the guest must never read as a clean screen.
check "unreachable probe is not a pass" '[ "$(vm_dialog_verdict PROBE_UNREACHABLE)" != prompt ]'

# A guest ssh that loses its peer must end on its own, and a phase must end at
# its wall-clock limit: the v2.16.0 walkthrough otherwise sat in screens 1.5h.
gone() { local n=0; while pgrep -f "$1" >/dev/null 2>&1; do [ "$n" -ge 30 ] && return 1; sleep 0.1; n=$((n+1)); done; }
STUB="$(mktemp -d)"
printf '#!/bin/bash\necho 10.0.0.9\n' > "$STUB/tart"
cat > "$STUB/ssh" <<EOF
#!/bin/bash
printf '%s\n' "\$@" > "$STUB/ssh.args"
for a; do last="\$a"; done
[ "\$last" = hang ] && exec sleep 30
exit 0
EOF
chmod +x "$STUB/tart" "$STUB/ssh"
opts="$(printf '%s\n' "${VM_SSH_OPTS[@]}")"
check "ssh opts send keepalives"                  'printf "%s\n" "$opts" | grep -qx "ServerAliveInterval=10" && printf "%s\n" "$opts" | grep -qx "ServerAliveCountMax=3"'
check "vm_ssh_try hands ssh the keepalives"       '( PATH="$STUB:$PATH"; vm_ssh_try tester vm1 true ) && grep -qx "ServerAliveInterval=10" "$STUB/ssh.args"'
check "vm_bounded returns the command's status"   'rc=0; vm_bounded 5 sh -c "exit 3" || rc=$?; [ "$rc" -eq 3 ]'
check "vm_bounded keeps stdin"                    '[ "$(printf hi | vm_bounded 5 cat)" = hi ]'
check "vm_bounded ends an overrun with 124"       's=$(date +%s); rc=0; vm_bounded 1 sleep 30 || rc=$?; [ "$rc" -eq 124 ] && [ $(( $(date +%s) - s )) -le 4 ]'
check "vm_bounded kills the overrun's children"   '{ vm_bounded 1 sh -c "sleep 2718 & wait" || true; } && gone "sleep 2718"'
check "vm_bounded leaves no watchdog behind"      '
  bash -c "source \"$HERE/../common.sh\"; vm_bounded 4242 true; sleep 2 # wd-probe" & c=$!
  sleep 1; n=$(pgrep -f "wd-probe" | wc -l | tr -d " "); wait "$c"; [ "$n" -eq 1 ]'
check "vm_bounded on a spent budget runs nothing" 'rc=0; vm_bounded 0 touch "$VM_RUN_DIR/ran" || rc=$?; [ "$rc" -eq 124 ] && [ ! -e "$VM_RUN_DIR/ran" ]'
check "vm_bounded times out inside \$(...)"      '[ "$(rc=0; vm_bounded 1 sleep 30 || rc=$?; echo "$rc")" = 124 ]'
# A caller killed outright (SIGKILL, or a script with no signal traps) leaves
# its command to launchd; the watchdog must not kill a pid that may since have
# been recycled.
check "a dead caller's watchdog leaves the orphan alone" '
  bash -c "source \"$HERE/../common.sh\"; vm_bounded 2 sleep 3333" & c=$!
  sleep 0.5; kill -KILL "$c"; wait "$c" 2>/dev/null; sleep 3.5
  alive=0; pgrep -fx "sleep 3333" >/dev/null && alive=1
  pkill -fx "sleep 3333"; [ "$alive" = 1 ] && gone "vm_bounded 2 sleep 3333"'

VM_PHASE_LIMIT_BUDGETED=1
vm_phase_begin budgeted
check "the open phase's limit bounds a guest ssh" 'rc=0; ( PATH="$STUB:$PATH"; vm_ssh_try tester vm1 hang ) || rc=$?; [ "$rc" -eq 124 ]'
printf 'one\ntwo\tcols\r\nthree\nfour\nfive\nsix\n' > "$VM_RUN_DIR/logs/drive.log"
reason="$(vm_fail_reason 124 "$VM_RUN_DIR/logs/drive.log" "copy failed")"
check "timeout reason names phase, elapsed, limit" 'printf "%s" "$reason" | grep -qE "^budgeted timed out after [0-9]+s \(limit 1s\)"'
check "timeout reason carries the log's tail"     'printf "%s" "$reason" | grep -qF "; last lines of logs/drive.log: two cols | three | four | five | six"'
check "dropped-session reason names ssh + phase"  'vm_fail_reason 255 /nonexistent "copy failed" | grep -qE "^ssh to the guest failed or dropped after [0-9]+s in budgeted \(exit 255\)$"'
check "other failures keep the caller's reason"   '[ "$(vm_fail_reason 1 "$VM_RUN_DIR/logs/drive.log" "copy failed")" = "copy failed" ]'
vm_phase_end budgeted fail "$reason"
check "a cut phase's ledger line is valid JSON"   'tail -1 "$VM_RUN_DIR/phases.jsonl" | jq -e ".phase == \"budgeted\"" >/dev/null'
VM_PHASE_LIMIT_ROOMY=100
vm_phase_begin roomy
check "a 124 well inside the limit is not a timeout" '[ "$(vm_fail_reason 124 "$VM_RUN_DIR/logs/drive.log" "script exited 124")" = "script exited 124" ]'
vm_phase_end roomy fail "script exited 124"
check "a closed phase leaves guest commands unbounded" 'rc=0; vm_guest_cmd sleep 2 || rc=$?; [ "$rc" -eq 0 ]'

vm_phase_begin orphaned
vm_phase_abandon "interrupted by SIGTERM"
check "an abandoned phase is ledgered as failed"  'grep -qE "\"phase\":\"orphaned\",\"status\":\"fail\",\"reason\":\"interrupted by SIGTERM after [0-9]+s\"" "$VM_RUN_DIR/phases.jsonl"'
check "abandoning with no open phase writes nothing" 'n=$(wc -l < "$VM_RUN_DIR/phases.jsonl"); vm_phase_abandon x; [ "$(wc -l < "$VM_RUN_DIR/phases.jsonl")" -eq "$n" ]'

vm_phase_begin piped; vm_phase_end piped fail "a | b"
vm_render_report
check "report escapes a pipe inside a reason"     'grep -qF "| piped | fail | " "$VM_RUN_DIR/report.md" && grep -qF "a \| b" "$VM_RUN_DIR/report.md"'
rm -rf "$STUB"

# vm_guest_run: the guest command's output and exit code travel through the
# share, so a dropped ssh channel (255) waits on the code file instead of
# failing a phase whose script is still running in the guest.
GUEST_RUN="$VM_RUN_DIR"
VM_PHASE_LIMIT_GUESTRUN=5
vm_phase_begin guestrun
vm_ssh_try() { bash -c "$3"; }
rc=0; vm_guest_run tester vm drivetest "echo driven; exit 3" || rc=$?
check "guest run returns the guest script's exit code" '[ "$rc" -eq 3 ]'
check "guest run writes the script's output to the share" 'grep -qx driven "$VM_RUN_DIR/logs/drivetest.log"'
vm_ssh_try() { ( sleep 1; bash -c "$3" ) & return 255; }
rc=0; vm_guest_run tester vm dropped "exit 4" || rc=$?
check "a dropped ssh waits for the script's own code" '[ "$rc" -eq 4 ]'
vm_ssh_try() { return 255; }
rc=0; vm_guest_run tester vm lost "exit 0" || rc=$?
check "a drop with no code by the deadline stays a drop" '[ "$rc" -eq 255 ]'
vm_ssh_try() { return 1; }
rc=0; vm_guest_run tester vm unreachable "exit 0" || rc=$?
check "ssh failing outright keeps its own code" '[ "$rc" -eq 1 ]'
vm_phase_end guestrun pass
unset -f vm_ssh_try

# The rehearsal artifact ships a zip beside the dmg; minting from it never
# attaches the dmg a concurrent run is reading.
ZT=$(mktemp -d)
mkdir -p "$ZT/src/mattstack.app/Contents/MacOS"
printf '#!/bin/sh\necho rt v9.9.9\n' > "$ZT/src/mattstack.app/Contents/MacOS/rt"; chmod +x "$ZT/src/mattstack.app/Contents/MacOS/rt"
(cd "$ZT/src" && ditto -c -k --keepParent mattstack.app "$ZT/mattstack-9.9.9.zip")
rt_path=$(vm_rt_from_zip "$ZT/mattstack-9.9.9.zip" "$ZT/out")
check "rt comes out of the zip runnable"     '[ "$("$rt_path")" = "rt v9.9.9" ]'
check "a zip with no app fails"              '! (vm_rt_from_zip "$ZT/missing.zip" "$ZT/out2" 2>/dev/null)'
rm -rf "$ZT"

# A run that starts from a build shipped under another name installs that
# build's bundle, so the guests address it by its own name.
BT=$(mktemp -d)
mkdir -p "$BT/none/other.app/Contents"
/usr/libexec/PlistBuddy -c "Add :CFBundleName string Other" "$BT/none/other.app/Contents/Info.plist" >/dev/null
check "a folder with no bundle under any name finds none"     '! vm_app_in "$BT/none" >/dev/null'
check "the bundle's display name is its CFBundleName"         '[ "$(vm_app_display "$BT/none/other.app")" = Other ]'
check "brand.env names the installed bundle when it differs"  'vm_brand_env other.app Other | grep -qx "BRAND_APP=other.app" && vm_brand_env other.app Other | grep -qx "BRAND_DISPLAY=Other"'
check "brand.env names the current brand by default"          'vm_brand_env | grep -qx "BRAND_APP=$BRAND_APP"'

# Under a brand with a next name, the bundle shipped under that name is found too.
SAVED_ALL_NAMES=$BRAND_ALL_NAMES
BRAND_ALL_NAMES="other $BRAND_ALL_NAMES"
mkdir -p "$BT/next/other.app/Contents/MacOS"
/usr/libexec/PlistBuddy -c "Add :CFBundleName string Other" "$BT/next/other.app/Contents/Info.plist" >/dev/null
check "the bundle in a folder under the next name is found"   '[ "$(vm_app_in "$BT/next")" = other.app ]'
mkdir -p "$BT/both/other.app/Contents" "$BT/both/$BRAND_NAME.app/Contents"
touch "$BT/both/other.app/Contents/Info.plist" "$BT/both/$BRAND_NAME.app/Contents/Info.plist"
check "the next name wins when both bundles are there"        '[ "$(vm_app_in "$BT/both")" = other.app ]'
printf '#!/bin/sh\necho rt next\n' > "$BT/next/other.app/Contents/MacOS/rt"; chmod +x "$BT/next/other.app/Contents/MacOS/rt"
(cd "$BT/next" && ditto -c -k --keepParent other.app "$BT/other-9.9.9.zip")
check "rt comes out of a zip whose bundle has the next name"  '[ "$("$(vm_rt_from_zip "$BT/other-9.9.9.zip" "$BT/out")")" = "rt next" ]'
BRAND_ALL_NAMES=$SAVED_ALL_NAMES
check "the live brand alone does not find the next name"      '! vm_app_in "$BT/next" >/dev/null'
rm -rf "$BT"

rm -rf "$VM_ARTIFACTS"
[ "$fails" -eq 0 ] && echo "common.test.sh: all ok" || { echo "common.test.sh: $fails failed"; exit 1; }
