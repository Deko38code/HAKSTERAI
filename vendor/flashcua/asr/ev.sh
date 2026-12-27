#!/usr/bin/env bash
# asr/ev.sh <checkpoint[@mix]> <name>   audiobook and everyday test sets, 8 phases, the usual ways to show the text
cd "$(dirname "$0")"; V="${ASR_PYTHON:-python3}"; C=("${@:3}"); [ ${#C[@]} = 0 ] && C=('0:1;;.15' '60:1;0:1;.15')
./run.sh emit.py --n 120 --bias 0 --sets test_clean,test_other,ami,earnings22,voxpopuli,common_voice,spgispeech --model $1 --name $2 2>&1 | grep "rc=[1-9]\|Error"
echo "== $1"; timeout 400 $V front.py $2 "${C[@]}" 2>&1 | cut -c1-190
