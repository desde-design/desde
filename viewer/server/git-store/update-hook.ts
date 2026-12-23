/**
 * The rules every push has to pass, as git's `update` hook.
 *
 * They are here and not in git's settings, because `receive.denyNonFastForwards`
 * and `receive.denyDeletes` only cover `refs/heads/`. Measured 2026-12-21.
 */
export const UPDATE_HOOK = `#!/bin/sh
zero=0000000000000000000000000000000000000000
if [ -z "$DESDE_WRITE_REF" ] || [ "$1" != "$DESDE_WRITE_REF" ]; then
  echo "You can only sync your own working version." >&2
  exit 1
fi
if [ "$3" = "$zero" ]; then
  echo "A working version can't be deleted by a push." >&2
  exit 1
fi
[ "$2" = "$zero" ] && exit 0
git merge-base --is-ancestor "$2" "$3" && exit 0
echo "The working version has newer changes. Sync again." >&2
exit 1
`
