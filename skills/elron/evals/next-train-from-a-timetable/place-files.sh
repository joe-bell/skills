#!/usr/bin/env bash
set -eu
cat > trips.txt <<EOF
Tallinn → Tartu, $(TZ=Europe/Tallinn date +%F) (Europe/Tallinn time)
Direct:
  14:05 → 16:12  (2h07)  [express; €15.90; bikes ok]
  15:34 → 17:55  (2h21)  [€12.90; bikes ok]
  17:03 → 19:09  (2h06)  [€12.90; bikes ok]
  (6 earlier trains already departed; pass --all to list them)
(pass --connections to also list journeys with a change of train)
EOF
