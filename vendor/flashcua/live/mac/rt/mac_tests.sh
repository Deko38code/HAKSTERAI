#!/bin/bash
# Reading and clicking at both picture sizes, alternating (the same conditions for both): mac_tests.sh
cd ~/live/rt
for k in 1 2 3 4; do
  for size in 1280x736 1920x1088; do
    echo "READ size=$size line=$k t=$(python3 -c 'import time;print(int(time.time()*1000))')"
    ./page_test.sh read.html "what does the line that starts with $k) say? tell me its words" $size 25
  done
done
for n in 7 23 38 51; do
  for size in 1280x736 1920x1088; do
    echo "CLICK size=$size button=$n t=$(python3 -c 'import time;print(int(time.time()*1000))')"
    ./page_test.sh click.html "click the button with the number $n, once" $size 20
  done
done
