#!/usr/bin/env bash
# check-improve-worktree.sh - guard for `git reset --hard` inside a self-improve worktree.
#
# Usage: check-improve-worktree.sh <repo_path> <worktree_name>
#   worktree_name is "<owner>_improve"; the checked path is <repo_path>/worktrees/<worktree_name>.
#
# Exit 0: the path is a real linked worktree of <repo_path> on an improve/* branch. Reset allowed.
# Exit 1: refused, reason on stderr. The caller must run no git command in that directory.
# Exit 2: usage error.
#
# Bash 3.2 compatible.

set -u
LC_ALL=C

refuse() {
  echo "REFUSE: $*" >&2
  exit 1
}

# Prints the canonical git common dir seen from directory $1.
git_common_dir() {
  (cd -P -- "$1" && d=$(git rev-parse --git-common-dir) && cd -P -- "$d" && pwd -P)
}

if [ $# -ne 2 ]; then
  echo "usage: $0 <repo_path> <worktree_name>" >&2
  exit 2
fi

name=$2
case $name in
  ''|*[!A-Za-z0-9_-]*) refuse "worktree name must match [A-Za-z0-9_-]+: '$name'" ;;
esac

repo=$(cd -P -- "$1" 2>/dev/null && pwd -P) || refuse "repo path is not a directory: $1"

wt_dir="$repo/worktrees"
if [ -L "$wt_dir" ]; then refuse "worktrees directory is a symlink: $wt_dir"; fi
if [ ! -d "$wt_dir" ]; then refuse "no worktrees directory: $wt_dir"; fi

wt_path="$wt_dir/$name"
if [ -L "$wt_path" ]; then refuse "worktree path is a symlink: $wt_path"; fi
if [ ! -d "$wt_path" ]; then refuse "worktree path is not a directory: $wt_path"; fi

real=$(cd -P -- "$wt_path" && pwd -P) || refuse "cannot resolve: $wt_path"
if [ "$real" != "$repo/worktrees/$name" ]; then
  refuse "real path $real is outside $repo/worktrees"
fi

# Must be a registered entry other than the main worktree (the first porcelain block).
wt_list=$(git -C "$repo" worktree list --porcelain) || refuse "git worktree list failed in $repo"
registered=0
block=0
while IFS= read -r line; do
  case $line in
    worktree\ *)
      block=$((block + 1))
      if [ "$block" -gt 1 ]; then
        p=${line#worktree }
        if [ -d "$p" ] && [ "$(cd -P -- "$p" && pwd -P)" = "$real" ]; then
          registered=1
        fi
      fi
      ;;
  esac
done <<< "$wt_list"
if [ "$registered" -ne 1 ]; then
  refuse "$real is not a registered linked worktree of $repo"
fi

# Without its own .git file a worktree resolves to the enclosing repository, so the toplevel must be the worktree itself.
top=$(git -C "$real" rev-parse --show-toplevel 2>/dev/null) || refuse "cannot read the toplevel of $real"
top=$(cd -P -- "$top" 2>/dev/null && pwd -P) || refuse "cannot resolve the toplevel of $real"
if [ "$top" != "$real" ]; then
  refuse "toplevel of $real is $top: the worktree has no .git of its own"
fi

repo_common=$(git_common_dir "$repo") || refuse "cannot read git common dir of $repo"
wt_common=$(git_common_dir "$real") || refuse "cannot read git common dir of $real"
if [ "$wt_common" != "$repo_common" ]; then
  refuse "git common dir of $real ($wt_common) differs from $repo_common"
fi

ref=$(git -C "$real" symbolic-ref -q HEAD) || refuse "worktree HEAD is detached or unreadable: $real"
case $ref in
  refs/heads/improve/?*) ;;
  *) refuse "worktree branch is not an improve/* branch: $ref" ;;
esac

echo "OK: $real is a linked worktree of $repo on ${ref#refs/heads/}"
exit 0
