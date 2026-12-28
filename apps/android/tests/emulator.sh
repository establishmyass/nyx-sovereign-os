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

# Only what the licenses that this computer comes with already cover. It answers no question.
fetch() { "$tools/sdkmanager" --install emulator platform-tools "$image" < /dev/null > /tmp/sdk.log; }
fetch || { sleep 20; fetch; } || { tail -n 20 /tmp/sdk.log; exit 1; }
echo no | "$tools/avdmanager" create avd --force --name nyx --package "$image" --device pixel_6 > /dev/null
# Size the fresh phone before first boot. API 37 otherwise leaves too little space in /data for PackageInstaller.
config="$ANDROID_AVD_HOME/nyx.avd/config.ini"
sed -i '/^disk[.]dataPartition[.]size[[:space:]]*=/d' "$config"
echo 'disk.dataPartition.size=6G' >> "$config"
df -h "$ANDROID_AVD_HOME"
nohup "$ANDROID_HOME/emulator/emulator" -avd nyx -partition-size 6144 -no-window -no-snapshot -no-boot-anim -no-metrics -gpu swiftshader_indirect -memory 3072 -cores 4 > /tmp/emulator.log 2>&1 &
timeout 60 "$ANDROID_HOME/platform-tools/adb" wait-for-device || { tail -n 30 /tmp/emulator.log; exit 1; }
for _ in $(seq 180); do
  [ "$("$ANDROID_HOME/platform-tools/adb" shell getprop sys.boot_completed 2> /dev/null | tr -d '\r')" = 1 ] && ready=1 && break
  sleep 1
done
[ "${ready:-}" = 1 ] || { echo 'The virtual phone did not start.'; tail -n 30 /tmp/emulator.log; exit 1; }
api=$("$ANDROID_HOME/platform-tools/adb" shell getprop ro.build.version.sdk | tr -d '\r')
[[ "$api" == "${1%%.*}" ]] || { echo "Expected Android SDK $1 but booted SDK $api"; exit 1; }
"$ANDROID_HOME/platform-tools/adb" shell 'df -h /data; settings put global hide_error_dialogs 1; input keyevent 82; svc power stayon true'
