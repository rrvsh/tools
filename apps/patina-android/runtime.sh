#!/usr/bin/env bash
set -euo pipefail
cache=$1
build=$2
mkdir -p "$cache" "$build/lib/arm64-v8a" "$build/assets"
toolchain=${ANDROID_NDK_HOME:?}/toolchains/llvm/prebuilt/darwin-x86_64
archive=nodejs-mobile-android-24.20.0-0.zip
if [[ ! -e $cache/$archive ]]; then
  curl -fsSL "https://github.com/digidem/nodejs-mobile/releases/download/v24.20.0-0/$archive" -o "$cache/$archive"
fi
echo "f5ffbaf4f2679fa9180b0758c637c2f8fc8828300f95129badf213a028fb37bb  $cache/$archive" | shasum -a 256 -c -
lib="$build/lib/arm64-v8a"
unzip -p "$cache/$archive" bin/arm64-v8a/libnode.so > "$lib/libnode.so"
cp "$toolchain/sysroot/usr/lib/aarch64-linux-android/libc++_shared.so" "$lib/"
# Android permits direct execution from the read-only native library directory, not writable app data.
"$toolchain/bin/aarch64-linux-android29-clang++" -fPIE -pie -Wl,-z,max-page-size=16384 -Wl,-rpath,'$ORIGIN' \
  runner.cc -L"$lib" -lnode -o "$lib/libpi.so"
digest=$(shasum -a 256 package-lock.json | cut -d' ' -f1)
if [[ ! -e $cache/$digest.zip ]]; then
  cp package*.json "$build/"
  (cd "$build"; npm ci --ignore-scripts --omit=optional --no-audit --no-fund
   zip -qr "$cache/$digest.tmp.zip" node_modules -x '*.map' '*.d.ts' '*/.bin/*')
  mv "$cache/$digest.tmp.zip" "$cache/$digest.zip"
fi
cp "$cache/$digest.zip" "$build/assets/pi.zip"
zip -q "$build/assets/pi.zip" login.mjs
