#!/bin/bash
# What the window server and the GPU do with the capture off and on (nothing leaves the Mac):  load.sh [fps...]
cd "$(dirname "$0")"; L=.build/release/Live
m() { top -l 4 -s 2 -n 60 -stats command,cpu 2>/dev/null | awk '/^Processes/{n++} n>1 && /^WindowServer/{w+=$NF; k++} n>1 && /^replayd/{r+=$NF} n>1 && /^Live/{l+=$NF} n>1 && /^kernel_task/{t+=$NF} END{printf "window server %.0f%%  capture service %.0f%%  Live %.0f%%  kernel %.0f%%", w/k, r/k, l/k, t/k}'; G=$(ioreg -r -d 1 -c IOAccelerator 2>/dev/null | grep -o '"Device Utilization %"=[0-9]*' | head -1 | cut -d= -f2); echo "  GPU ${G}%"; }
echo "off:        $(m)"; for f in "$@"; do $L look --fps $f --ticks 120 > /dev/null & P=$!; sleep 2; echo "at $f fps:  $(m)"; kill $P; wait $P 2>/dev/null; sleep 1; done; echo "off again:  $(m)"
