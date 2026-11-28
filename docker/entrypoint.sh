#!/bin/sh
# Chromium's Singleton* files point at the container that wrote them. A recreated container has a new hostname, so
# Chromium refuses the profile it finds in the bind mount. No browser runs in a fresh container: the locks are stale.
data="${PI_POCKET_DIR:-/data}"
rm -f \
    "$data/browser/profile/SingletonCookie" \
    "$data/browser/profile/SingletonLock" \
    "$data/browser/profile/SingletonSocket"

# The app runs from /app, where updates from the app stay. The image's copy goes there when /app is new, or when the
# image is newer than it (docker/app-volume.ts). It runs from the image, never from the folder it may replace.
node /opt/pi-pocket/docker/app-volume.ts /opt/pi-pocket /app || exit 1

exec node /app/bin/pi-pocket.js "$@"
