#!/bin/bash
# Every session of the DeepSeek server (deepseek/.run) that ends becomes a page (viewer.py) in site/live, in the index, and on the Mac: ~/live/sessions/<time>.html
cd "$(dirname "$0")/../live" || exit 1
source ../tools/env.sh
M="${MAC:-${LIVE_TEST_MAC:?Set MAC to your ut host}}"
 R=../deepseek/.run; mkdir -p "$R" ../site/live; [ -f $R/.views_since ] || touch -d "${SINCE:-1 hour ago}" $R/.views_since
H=$(timeout 15 ut exec "@$M" 'mkdir -p ~/live/sessions && echo $HOME' 2>/dev/null | tail -1)
while true; do
  for f in $(find $R -maxdepth 1 -name 'session_*.json' -newer $R/.views_since | sort); do
    n=$(basename $f .json); python3 viewer.py $f ../site/live/$n.html > /dev/null && python3 live_index.py > /dev/null \
      && timeout 120 ut cp ../site/live/$n.html "$M:$H/live/sessions/$n.html" > /dev/null && timeout 60 ut cp ../site/live/index.html "$M:$H/live/sessions/index.html" > /dev/null && echo "$(date +%T) $H/live/sessions/$n.html"
    touch -r $f $R/.views_since
  done
  sleep 3
done
