#!/bin/sh
# YouTube Operations Manager - macOS, development only: an opt-in RAM disk for `npm test`'s temporary files (test-suite audit
# 2026-11-29, E1; owner TG 5152). The suite is fsync-heavy SQLite work (WAL, VACUUM, snapshot copies); on a RAM disk it
# wears neither the internal SSD (owner TG 4903) nor competes with render I/O on the T9.
#
#   scripts/macos/test-ramdisk.sh up [size-MB]   create and mount it at /Volumes/YTM-test-ram (APFS, Spotlight off)
#   scripts/macos/test-ramdisk.sh status         is it mounted, which device, how full
#   scripts/macos/test-ramdisk.sh down           unmount it and give the memory back (refused while a test run uses it)
#
# While it is mounted (a real mount, writable, at least 256 MB free), `npm test` puts its run folder there
# (scripts/test-temp-root.mjs, testRunBaseDir): `YTM_TEST_TMP` still wins, then this RAM disk, then the T9, then the system
# temp folder. The folder is chosen ONCE when a run starts: if the RAM disk fills up during the run, tests fail with ENOSPC
# (loudly: the runner samples the free space every second and warns at the end when the lowest value fell under 64 MB) --
# nothing moves elsewhere mid-run.
#
# Size: the default (DEFAULT_MB below, 1024 MB) is the measured peak of one full run's temporary folder plus a margin:
# 2026-11-29, 7918 tests at --test-concurrency=2, peak 229 MB of run folder on the T9 (du every 10 s) and 307 MB used on the
# RAM disk (df), so about 3x headroom. The memory is taken only as files are written, up to that size, and is given back by
# `down`. Never leave it mounted when it is not in use. No sudo needed.
# Measured the same day, one full suite each, back to back (`_slotrun.py ytm-fulltest 1 1 -- nice -n 10 taskpolicy -b npm test
# -- --test-concurrency=2`, load average 3-4): T9 1437 s (7916 pass, 2 fail: the HFS+ mtime flake in
# analytics-data-sync/sync.test.ts), RAM disk 1256 s (7918 pass) -- about 13% faster, and no test writes to either SSD.
# Exit code: 0 = done (or status: mounted), 1 = refused or failed (status: not mounted).

NAME="YTM-test-ram"
MOUNT="/Volumes/$NAME"
DEFAULT_MB=1024

# The RAM device (/dev/diskN) behind the mount, or nothing. Only a device that `hdiutil info` lists as a ram:// image counts.
ram_device() {
  [ -d "$MOUNT" ] || return 0
  store="$(diskutil info "$MOUNT" 2>/dev/null | awk -F': *' '/APFS Physical Store/ { print $2; exit }')"
  [ -n "$store" ] || return 0
  dev="/dev/$(printf '%s' "$store" | sed -E 's/s[0-9]+$//')"
  hdiutil info | awk -v dev="$dev" '
    /^image-path/ { ram = ($0 ~ /ram:\/\//) }
    /^\/dev\// { if (ram && $1 == dev) { print dev; exit } }
  '
}

is_mounted() {
  mount | grep -q " on $MOUNT ("
}

# A live test run's folder inside the mount (ytm-test-run-<pid>-<ms> whose process still runs).
live_runs() {
  for dir in "$MOUNT"/ytm-test-run-*; do
    [ -d "$dir" ] || continue
    pid="$(basename "$dir" | sed -E 's/^ytm-test-run-([0-9]+)-[0-9]+$/\1/')"
    if kill -0 "$pid" 2>/dev/null; then echo "$dir"; fi
  done
}

case "$1" in
  up)
    MB="${2:-$DEFAULT_MB}"
    case "$MB" in ''|*[!0-9]*) echo "[ERROR] size must be a number of MB, got '$MB'"; exit 1 ;; esac
    if [ "$MB" -lt 256 ]; then echo "[ERROR] $MB MB is too small (at least 256)"; exit 1; fi
    if is_mounted; then
      echo "[ERROR] $MOUNT is already mounted -- see '$0 status' (or '$0 down' first)"
      exit 1
    fi
    if [ -e "$MOUNT" ]; then
      # Not mounted, yet the path exists: a folder left behind (e.g. after a crash). An EMPTY one is removed; anything else is
      # left alone for the user to look at.
      if [ -d "$MOUNT" ] && [ -z "$(ls -A "$MOUNT" 2>/dev/null)" ] && rmdir "$MOUNT" 2>/dev/null; then
        echo "Removed the empty leftover folder $MOUNT (it was not mounted)."
      elif [ -d "$MOUNT" ] && [ -z "$(ls -A "$MOUNT" 2>/dev/null)" ]; then
        echo "[ERROR] $MOUNT is an empty leftover folder (not mounted) that this account cannot remove; remove it with:"
        echo "  sudo rmdir \"$MOUNT\""
        exit 1
      else
        echo "[ERROR] $MOUNT exists but is not mounted and is not an empty folder; look at it and remove it, then run '$0 up' again"
        exit 1
      fi
    fi
    SECTORS=$((MB * 2048))
    DEV="$(hdiutil attach -nomount "ram://$SECTORS" | tr -d '[:space:]')"
    case "$DEV" in
      /dev/disk[0-9]*) ;;
      *) echo "[ERROR] hdiutil attach gave '$DEV', not a device"; exit 1 ;;
    esac
    if ! diskutil erasevolume APFS "$NAME" "$DEV" >/dev/null; then
      echo "[ERROR] could not format $DEV; detaching it"
      hdiutil detach "$DEV" >/dev/null 2>&1
      exit 1
    fi
    if ! is_mounted || [ "$(ram_device)" != "$DEV" ]; then
      echo "[ERROR] $DEV did not mount at exactly $MOUNT; detaching it"
      hdiutil detach "$DEV" >/dev/null 2>&1
      exit 1
    fi
    mdutil -i off "$MOUNT" >/dev/null 2>&1
    touch "$MOUNT/.metadata_never_index"
    echo "RAM disk up: $MOUNT ($MB MB, $DEV). npm test now puts its temporary files there; run '$0 down' when done."
    ;;
  down)
    if ! is_mounted; then echo "No RAM disk mounted at $MOUNT."; exit 0; fi
    DEV="$(ram_device)"
    if [ -z "$DEV" ]; then
      echo "[ERROR] $MOUNT is mounted but is not a ram:// disk -- refusing to detach it"
      exit 1
    fi
    RUNS="$(live_runs)"
    if [ -n "$RUNS" ]; then
      echo "[ERROR] a test run is still using the RAM disk:"
      echo "$RUNS"
      exit 1
    fi
    if ! hdiutil detach "$DEV" >/dev/null; then
      echo "[ERROR] could not detach $DEV (something still has files open on $MOUNT?)"
      exit 1
    fi
    echo "RAM disk down: $MOUNT unmounted, $DEV detached, memory given back."
    ;;
  status)
    if ! is_mounted; then echo "No RAM disk mounted at $MOUNT."; exit 1; fi
    DEV="$(ram_device)"
    if [ -z "$DEV" ]; then echo "$MOUNT is mounted but is not a ram:// disk (npm test still uses it if writable)."; else echo "RAM disk $MOUNT on $DEV:"; fi
    df -m "$MOUNT" | awk 'NR == 2 { printf "  size %s MB, used %s MB, free %s MB (%s)\n", $2, $3, $4, $5 }'
    RUNS="$(live_runs)"
    [ -n "$RUNS" ] && echo "  in use by: $RUNS"
    exit 0
    ;;
  *)
    echo "usage: $0 up [size-MB] | status | down"
    exit 1
    ;;
esac
