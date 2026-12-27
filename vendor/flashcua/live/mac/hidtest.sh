#!/bin/bash
# The real mouse and keyboard, on our own test window in front, once nobody has touched the Mac for a minute (waits up to $1 minutes).
cd "$(dirname "$0")"; for i in $(seq 1 $(($1 * 12))); do I=$(../idle | cut -d' ' -f1); U=$(../idle | cut -d' ' -f2); [ "$I" -ge 60 ] && [ "$U" = unlocked ] && break; sleep 5; done
[ "$I" -ge 60 ] || { echo "never idle"; exit 3; }
L=.build/release/Live
$L stage --front --seconds 5 > /tmp/stage_hid.txt & sleep 1.5; P=$(grep -o '"pid":[0-9]*' /tmp/stage_hid.txt | cut -d: -f2)
$L hands --window $P '«click!562,255>type!"Ada Lovelace">click!562,384>type!"London — né">key!Tab>type!"x@y.z">key!cmd,a>type!"ada@example.com">click!410,663»'; wait; echo '--- the window saw:'; grep -v pid /tmp/stage_hid.txt | cut -c1-120; echo finished
