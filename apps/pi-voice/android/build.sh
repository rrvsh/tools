#!/usr/bin/env bash
# No Gradle or downloads. Pass an existing keystore path; apksigner prompts on stdin.
set -euo pipefail
if [[ ${1:-} != --compile-only ]]; then
    keystore=$(realpath -- "${1:?Pass the existing signing keystore path or --compile-only}")
    [[ -f $keystore ]] || exit 1
fi
cd -- "$(dirname -- "$0")"
umask 077

for sdk in "${ANDROID_HOME:-}" /nix/store/*-androidsdk/libexec/android-sdk; do
    tools="$sdk/build-tools/36.0.0"
    platform="$sdk/platforms/android-36/android.jar"
    if [[ -x $tools/aapt2 && -f $platform ]]; then break; fi
done
for jdk in "${JAVA_HOME:-}" /nix/store/*-openjdk-17*/lib/openjdk; do
    if [[ -n $jdk && -x $jdk/bin/javac ]]; then break; fi
done
[[ -x $tools/aapt2 && -f $platform && -x $jdk/bin/javac ]] || {
    echo 'Need Android SDK 36, build tools 36.0.0 and JDK 17.' >&2; exit 1;
}
export JAVA_HOME="$jdk" PATH="$jdk/bin:$PATH"
export HOME="$PWD/build" TMPDIR="$PWD/build/tmp" ANDROID_USER_HOME="$PWD/build/.android"
export JAVA_TOOL_OPTIONS="-XX:-UsePerfData -Duser.home=$HOME -Djava.io.tmpdir=$TMPDIR"
mkdir -p "$TMPDIR" "$ANDROID_USER_HOME"
rm -rf build/classes build/dex
mkdir build/classes build/dex
javac --release 8 -classpath "$platform" -d build/classes MainActivity.java VoiceCall.java CallService.java UpdateInstaller.java UpdateApkProvider.java UpdateDownload.java
"$tools/d8" --min-api 28 --lib "$platform" --output build/dex build/classes/sh/rrv/trainvoice/*.class
"$tools/aapt2" link -I "$platform" --manifest AndroidManifest.xml -o build/unsigned.apk

python3 - <<'PY'
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

with ZipFile('build/unsigned.apk', 'a', compression=ZIP_DEFLATED) as apk:
    apk.write('build/dex/classes.dex', 'classes.dex')
    for name in ('index.html', 'voice.css', 'voice.js'):
        apk.write(Path('web') / name, f'assets/web/{name}')
PY

"$tools/zipalign" -f 4 build/unsigned.apk build/aligned.apk
if [[ ${1:-} == --compile-only ]]; then
    "$tools/zipalign" -c 4 build/aligned.apk
    mv build/aligned.apk build/unsigned.apk
    echo "$PWD/build/unsigned.apk"
    exit 0
fi
apk=build/train-voice-debug.apk
"$tools/apksigner" sign --ks "$keystore" \
    --v4-signing-enabled false --out "$apk" build/aligned.apk
"$tools/apksigner" verify --verbose "$apk"
"$tools/zipalign" -c 4 "$apk"
rm build/{unsigned,aligned}.apk
echo "$PWD/$apk"
