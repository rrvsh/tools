#!/usr/bin/env sh
set -eu
unset CDPATH
cd "$(dirname "$0")"

# From the app root, `import server` finds a namespace directory, not server.py.
(cd server && no_proxy=127.0.0.1 python -B -m unittest discover -s tests -v)

for dir in . tests; do
    if [ -f "$dir/test_publisher.py" ]; then
        python -B -m unittest discover -s "$dir" -p test_publisher.py -v
    fi
done

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
javac -d "$out" android/app/src/main/java/sh/rrvsh/lifeevents/EventReceipt.java \
    android/tests/EventReceiptTest.java
java -cp "$out" sh.rrvsh.lifeevents.EventReceiptTest
echo 'Android event receipt checks passed.'
