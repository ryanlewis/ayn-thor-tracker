#!/usr/bin/env bash
# Push this checkout's commit to main. If somebody merged since the checkout, put
# it on top of theirs and try again. A conflict is for a person to look at.
for try in 1 2 3; do
  git push && exit 0
  git pull --quiet --rebase || exit 1
done
exit 1
