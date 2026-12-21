#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
out=${1:?Pass an absolute output directory}
[[ $out == /* ]]
mkdir -p "$out"
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
bt="$ANDROID_HOME/build-tools/36.0.0"
platform="$ANDROID_HOME/platforms/android-36/android.jar"
export PATH="$JAVA_HOME/bin:$bt:$PATH"
libs=()
while read -r digest path; do
  file="$out/${path##*/}.jar"
  if [[ ! -f $file ]]; then
    curl -fsSL "https://repo.maven.apache.org/maven2/$path.jar" -o "$file"
  fi
  echo "$digest  $file" | shasum -a 256 -c -
  libs+=("$file")
done < dependencies.txt
mkdir "$build"/{classes,dex}
cp -R assets "$build/web"
web=../../rs/zmx-picker
cp "$web"/assets/{app.js,reader.js,settings.js,transcript.js,style.css,settings.css} "$build/web/"
cp res/font/cozette_vector.ttf "$build/web/font.ttf"
if [[ ! -f $out/markdown.tgz ]]; then
  curl -fsSL https://registry.npmjs.org/markdown-it/-/markdown-it-14.1.1.tgz -o "$out/markdown.tgz"
fi
echo "26ae94d662cc6ccfde9a36660e281fed0e363470ff7e532127a313d7a4437f15  $out/markdown.tgz" | shasum -a 256 -c -
tar -xOf "$out/markdown.tgz" package/dist/markdown-it.min.js > "$build/web/markdown.js"
tar -xOf "$out/markdown.tgz" package/LICENSE > "$build/web/markdown-LICENSE.txt"
python3 bundle.py "$web" "$build/web"
bash runtime.sh "$out/runtime" "$build"
aapt2 compile --dir res -o "$build/res.zip"
aapt2 link -I "$platform" --manifest AndroidManifest.xml -A "$build/web" --java "$build" -o "$build/app.apk" "$build/res.zip"
javac -encoding UTF-8 -source 8 -target 8 -bootclasspath "$platform" -cp "$out/sshlib-2.2.53.jar:$bt/core-lambda-stubs.jar" -d "$build/classes" src/sh/rrvsh/pimobile/*.java "$build"/sh/rrvsh/pimobile/R.java
jar cf "$build/app.jar" -C "$build/classes" .
d8 --min-api 29 --lib "$platform" --output "$build/dex" "$build/app.jar" "${libs[@]}"
(cd "$build/dex"; zip -q -0 ../app.apk classes*.dex)
(cd "$build"; zip -q -9 app.apk lib/arm64-v8a/*.so assets/pi.zip)
zipalign -f -P 16 4 "$build/app.apk" "$build/aligned.apk"
# Separate test identity. Never use the Life Events signing key.
key="$HOME/.android/pi-perseus-test.jks"
if [[ ! -e $key ]]; then
  mkdir -p "$HOME/.android"
  (umask 077; keytool -genkeypair -keystore "$key" -storepass android -keypass android -alias test -dname 'CN=Perseus Pi Local Test' -keyalg RSA -keysize 3072 -validity 3650)
fi
apk="$out/Pi-Perseus-test.apk"
apksigner sign --ks "$key" --ks-pass pass:android --out "$apk" "$build/aligned.apk"
apksigner verify --verbose "$apk"
zipalign -c -P 16 4 "$apk"
aapt2 dump badging "$apk" | grep -E '^(package:|launchable-activity:|uses-permission:|sdkVersion:|targetSdkVersion:)'
shasum -a 256 "$apk"
