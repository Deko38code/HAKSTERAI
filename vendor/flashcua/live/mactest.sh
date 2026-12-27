#!/bin/bash
# One session on the Mac against its own test window only:  mactest.sh <name> <seconds> <live run arguments...>
cd "$(dirname "$0")"; source ../tools/env.sh; M="${MAC:-${LIVE_TEST_MAC:?Set MAC to your ut host}}"; N=$1; S=$2; shift 2; SI=${S%.*}; K=$(cat .run/key); E=$(cat .run/endpoint); Q=$(printf '%q ' "$@")
timeout $((SI + 45)) ut exec @$M "cd ~/live/mac; export LIVE_KEY=$K; L=.build/release/Live; (\$L stage $STAGE --seconds $((SI + 6)) > /tmp/stage_$N.txt &) ; sleep 1.5; P=\$(grep -o '\"pid\":[0-9]*' /tmp/stage_$N.txt | cut -d: -f2); \$L run --relay $E --window \$P --seconds $S --log /tmp/run_$N.json $Q; sleep 4; echo '--- the window saw:'; cut -c1-120 /tmp/stage_$N.txt"
ut cp $M:/tmp/run_$N.json .run/mac_$N.json > /dev/null
