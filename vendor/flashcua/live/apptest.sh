#!/bin/bash
# The app itself, as installed (panel off the screen, play pressed at once), with spoken words, on its own test window only:
#   apptest.sh <sound file on the Mac, or words to be spoken> <seconds> [desk|stage] [--nodock]
cd "$(dirname "$0")"; source ../tools/env.sh; M="${MAC:-${LIVE_TEST_MAC:?Set MAC to your ut host}}"; S=$2; W=${3:-stage}
[ -n "${1##/*}" ] && { ut exec @$M "say -o /tmp/app_test.wav --data-format=LEI16@24000 $(printf %q "$1")"; set -- /tmp/app_test.wav "${@:2}"; }
timeout $((S + 60)) ut exec @$M "cd ~/live/mac; mkdir -p /tmp/shots; rm -f /tmp/shots/*; L=\$PWD/Live.app/Contents/MacOS/Live; (\$L $W ${4:-} --seconds $((S + 6)) > /tmp/stage_app.txt &) ; sleep 1.5; P=\$(grep -o '\"pid\":[0-9]*' /tmp/stage_app.txt | cut -d: -f2); \$L app --window \$P --hear $1 --shots /tmp/shots --seconds $S | uniq -f1; touch /tmp/desk.stop; sleep 5; ls -t ~/Library/Logs/DiagnosticReports | grep -c '^Live' | sed 's/^/crash reports so far: /'; grep -v pid /tmp/stage_app.txt | cut -c1-120"
