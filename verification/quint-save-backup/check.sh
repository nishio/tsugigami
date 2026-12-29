#!/usr/bin/env bash
# 保存とバックアップの Quint モデル（save.qnt）を検査する。構成ごとに決まった seed で乱択し、
# 崩れた性質の組を下の表の期待と比べる。違えば 1 で終わる。直しを 1 つ外した変異（mut で始まる）で
# 反例が出なくなったときも 1 で終わる。
#
#   ./check.sh                 全部
#   ./check.sh mutAtomic       init の名前で選ぶ
#
# Quint は 0.35.0 に固定する。起動の仕方は環境変数 QUINT で変えられる
# （既定: npx -y @informalsystems/quint@0.35.0）。package.json には足していない。
set -uo pipefail
cd "$(dirname "$0")"
read -r -a Q <<< "${QUINT:-npx -y @informalsystems/quint@0.35.0}"
PROPS="K1:keptSomewhere K1v:latestKept K2:screenIsTrue K3:sentIsSent K4:headNotReverted K5:importNotOlder 送信:pushedOnce 読込:neverImported"
# init|step|本数|期待（崩れる性質。「送信」「読込」は崩れるのが正しい到達の確認）
RUNS='
initBefore|stepOne|10000|K1v K2 K3 送信
initBefore|stepTwoDevices|10000|K1 K1v K2 K3 K4 送信 読込
initBefore|step|10000|K1 K1v K2 K3 K4 K5 送信 読込
initAfter|stepOne|20000|送信
initAfter|stepTwoDevices|20000|送信 読込
initAfter|step|10000|K1v K3 K4 送信 読込
mutAtomic|stepOne|10000|K3 送信
mutOverlay|stepOne|10000|K1v K2 送信
mutFromStore|step|10000|K1 K1v K3 送信 読込
mutByContent|stepOne|10000|K3 送信
mutNoStale|stepTwoDevices|10000|K4 送信 読込
mutInTx|stepTwoDevices|10000|K5 送信 読込
mutSnap|stepTwoDevices|10000|K3 送信 読込
mutKeepCopy|stepTwoDevices|10000|K1 K1v 送信 読込
'
one() {
  local init=$1 step=$2 n=$3 want=$4 args=() p out got="" counts="" c v k
  for p in $PROPS; do args+=("not(${p#*:})"); done
  out=$("${Q[@]}" run save.qnt --backend=rust --n-threads=1 --seed=0x2026 --init="$init" --step="$step" \
        --max-samples="$n" --max-steps=60 --verbosity=2 --witnesses "${args[@]}" 2>&1)
  for p in $PROPS; do
    k=${p%%:*}; v=${p#*:}
    c=$(printf '%s\n' "$out" | sed -n "s/^not($v) was observed in \([0-9]*\) trace.*/\1/p")
    [ -z "$c" ] && { echo "NG $init $step: 出力を読めなかった"; printf '%s\n' "$out" | tail -5; return 1; }
    [ "$c" -gt 0 ] && { got="$got $k"; counts="$counts $k=$c"; }
  done
  got=${got# }
  if [ "$got" = "$want" ]; then echo "ok $init $step ($n 本):$counts"
  else echo "NG $init $step ($n 本):$counts （期待: $want）"; return 1; fi
}
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT; i=0
while IFS='|' read -r init step n want; do
  [ -z "$init" ] && continue
  if [ $# -gt 0 ]; then case " $* " in *" $init "*) ;; *) continue ;; esac; fi
  i=$((i + 1)); while [ "$(jobs -rp | wc -l)" -ge "${JOBS:-4}" ]; do sleep 0.2; done
  { one "$init" "$step" "$n" "$want" || touch "$tmp/bad"; } > "$tmp/$(printf %02d $i)" &
done <<< "$RUNS"
wait; cat "$tmp"/[0-9]*
[ "$i" -gt 0 ] && [ ! -e "$tmp/bad" ]
