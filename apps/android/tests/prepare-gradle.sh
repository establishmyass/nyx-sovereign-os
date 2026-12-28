#!/usr/bin/env bash
set -euo pipefail
cd "$RUNNER_TEMP"
curl --fail --location --proto '=https' --proto-redir '=https' --retry 3 --output gradle.zip https://services.gradle.org/distributions/gradle-9.9.4-bin.zip
echo 'b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b  gradle.zip' | sha256sum --check -
unzip -q gradle.zip
echo "$RUNNER_TEMP/gradle-9.9.4/bin" >> "$GITHUB_PATH"
cd - > /dev/null
"$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" "platforms;android-37.0" "build-tools;37.0.0"
