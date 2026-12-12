# A repository with one commit on main, so the branch report has something to say.
set -e
cd proj
git init -q -b main .
git add -A
git commit -q -m "first commit"
