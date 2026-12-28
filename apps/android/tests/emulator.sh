#!/usr/bin/env bash
# Start a virtual phone on a GitHub computer with Linux, and wait until it is ready.
#   tests/emulator.sh <version of Android's tools, such as 36>
set -euo pipefail
image="system-images;android-$1;google_apis;x86_64"
tools="$ANDROID_HOME/cmdline-tools/latest/bin"
# The two programs look for it in different places by themselves.
export ANDROID_AVD_HOME="$HOME/.android/avd"
mkdir -p "$ANDROID_AVD_HOME"

# Everybody on this computer may use its virtual machines. Without them the phone would be far too slow.
echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm.rules > /dev/null
sudo udevadm control --reload-rules
sudo udevadm trigger --name-match=kvm

# The preinstalled command-line tools on ubuntu-24.04 can parse android-37.0
# as android-0. That AVD repeatedly loses SurfaceFlinger and the package service.
# https://github.com/actions/runner-images/issues/14484
gpu=swiftshader_indirect
if (( ${1%%.*} >= 37 )); then
  export JAVA_HOME="${JAVA_HOME_21_X64:-$JAVA_HOME}"
  archive="$RUNNER_TEMP/cmdline-tools-22.zip"
  curl -fsSL --proto '=https' --retry 3 -o "$archive" https://dl.google.com/android/repository/commandlinetools-linux-15859902_latest.zip
  echo "4e4c464f145a7512b57d088ac6c278c03c9eea610886b35a5e0804e74eedf583  $archive" | sha256sum --check -
  unzip -q "$archive" -d "$RUNNER_TEMP/nyx-sdk"
  mv -T "$RUNNER_TEMP/nyx-sdk/cmdline-tools" "$ANDROID_HOME/cmdline-tools/22.0"
  tools="$ANDROID_HOME/cmdline-tools/22.0/bin"
  gpu=swiftshader
fi

# Only what the licenses that this computer comes with already cover. It answers no question.
fetch() { "$tools/sdkmanager" --install emulator platform-tools "$image" < /dev/null > /tmp/sdk.log; }
fetch || { sleep 20; fetch; } || { tail -n 20 /tmp/sdk.log; exit 1; }
echo no | "$tools/avdmanager" create avd --force --name nyx --package "$image" --device pixel_6 > /dev/null
if (( ${1%%.*} >= 37 )); then
  target=$(sed -n 's/^target=//p' "$ANDROID_AVD_HOME/nyx.ini")
  echo "AVD target: $target"
  [[ $target == "android-$1" || $target == "android-${1%%.*}" ]] || exit 1
fi
# Size the fresh phone before first boot. API 37 otherwise leaves too little space in /data for PackageInstaller.
config="$ANDROID_AVD_HOME/nyx.avd/config.ini"
sed -i '/^disk[.]dataPartition[.]size[[:space:]]*=/d' "$config"
echo 'disk.dataPartition.size=6G' >> "$config"
df -h "$ANDROID_AVD_HOME"
nohup "$ANDROID_HOME/emulator/emulator" -avd nyx -partition-size 6144 -no-window -no-snapshot -no-boot-anim -no-metrics -gpu "$gpu" -memory 3072 -cores 4 > /tmp/emulator.log 2>&1 &
timeout 60 "$ANDROID_HOME/platform-tools/adb" wait-for-device || { tail -n 30 /tmp/emulator.log; exit 1; }
for _ in $(seq 180); do
  [ "$("$ANDROID_HOME/platform-tools/adb" shell getprop sys.boot_completed 2> /dev/null | tr -d '\r')" = 1 ] && ready=1 && break
  sleep 1
done
[ "${ready:-}" = 1 ] || { echo 'The virtual phone did not start.'; tail -n 30 /tmp/emulator.log; exit 1; }
api=$("$ANDROID_HOME/platform-tools/adb" shell getprop ro.build.version.sdk | tr -d '\r')
[[ "$api" == "${1%%.*}" ]] || { echo "Expected Android SDK $1 but booted SDK $api"; exit 1; }
"$ANDROID_HOME/platform-tools/adb" shell 'df -h /data; settings put global hide_error_dialogs 1; input keyevent 82; svc power stayon true'
