#!/usr/bin/env bash
set -euo pipefail

if ! command -v gradle >/dev/null 2>&1; then
  echo "Gradle 8.13 is not installed. Install Gradle 8.13 or use the GitHub Actions workflow." >&2
  exit 2
fi
if ! command -v java >/dev/null 2>&1; then
  echo "JDK 17 is required but Java was not found." >&2
  exit 2
fi
if [[ -z "${ANDROID_HOME:-}" && -z "${ANDROID_SDK_ROOT:-}" ]]; then
  echo "Android SDK is not configured. Set ANDROID_HOME or ANDROID_SDK_ROOT." >&2
  exit 2
fi

gradle --no-daemon clean :app:assembleDebug --stacktrace --console=plain
APK="app/build/outputs/apk/debug/app-debug.apk"
test -s "$APK"
echo "BUILD SUCCESS: $APK"
