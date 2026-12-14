# A repository with one commit on main, for the branch part of the prompt.
set -e
cd proj
git init -q -b main .
git add -A
git commit -q -m "first commit"
