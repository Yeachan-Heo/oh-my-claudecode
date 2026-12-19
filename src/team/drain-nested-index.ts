import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

// commit --only/--all/--include closes its index descriptors before preparing refs. Prove the
// direct Git parent's command and default index selection instead of treating
// any index.lock found in the common directory as ours.
export const nestedIndexCapture = `
  if { [ "$(cat /proc/$PPID/comm 2>/dev/null)" = git ] &&
       index_mode=$(awk 'BEGIN { RS="\\0" }
         NR == 1 { next }
         !command {
           if (value) { value=0; next }
           if ($0 ~ /^(-C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix)$/) { value=1; next }
           if ($0 ~ /^-/) next
           command=$0; next
         }
         argument { argument=0; next }
         paths { path=1; next }
         $0 == "--" { paths=1; next }
         $0 == "--only" { only=1; next }
         $0 == "--all" { all=1; next }
         $0 == "--include" { include=1; next }
         /^-[^-]/ {
           # A value option consumes the rest of the cluster or the next argv.
           for (i=2; i<=length($0); i++) {
             flag=substr($0,i,1)
             if (flag ~ /[mFCct]/) { argument=(i==length($0)); break }
             # Optional values consume only the remainder of this token.
             if (flag ~ /[Su]/) break
             if (flag == "o") only=1
             else if (flag == "a") all=1
             else if (flag == "i") include=1
             else if (flag !~ /[qvnse]/) invalid=1
           }
           next
         }
         /^--(message|file|reuse-message|reedit-message|author|date|template|cleanup|trailer|fixup|squash)(=|$)/ {
           argument=(index($0,"=")==0); next
         }
         /^--(no-)?(quiet|verbose|verify|allow-empty|allow-empty-message|signoff|amend|edit|reset-author|post-rewrite|status)$/ { next }
         /^--(no-)?(gpg-sign|untracked-files)(=|$)/ { next }
         $0 ~ /^-/ { invalid=1; next }
         { path=1 }
         END {
           if (path && !include && !all) only=1
           if (command != "commit" || only + all + include != 1 || invalid) exit 1
           print only ? "only" : "shared"
         }
       ' /proc/$PPID/cmdline); } ||
     { [ "$(uname -s 2>/dev/null)" = Darwin ] &&
       [ "$(ps -p $PPID -o comm= 2>/dev/null | sed 's#.*/##')" = git ] &&
       index_mode=$(ps -ww -p $PPID -o args= 2>/dev/null | awk 'BEGIN { RS="[ \\t\\n]+" }
         NR == 1 { next }
         !command {
           if (value) { value=0; next }
           if ($0 ~ /^(-C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix)$/) { value=1; next }
           if ($0 ~ /^-/) next
           command=$0; next
         }
         argument { argument=0; next }
         paths { path=1; next }
         $0 == "--" { paths=1; next }
         $0 == "--only" { only=1; next }
         $0 == "--all" { all=1; next }
         $0 == "--include" { include=1; next }
         /^-[^-]/ {
           for (i=2; i<=length($0); i++) {
             flag=substr($0,i,1)
             if (flag ~ /[mFCct]/) { argument=(i==length($0)); break }
             if (flag ~ /[Su]/) break
             if (flag == "o") only=1
             else if (flag == "a") all=1
             else if (flag == "i") include=1
             else if (flag !~ /[qvnse]/) invalid=1
           }
           next
         }
         /^--(message|file|reuse-message|reedit-message|author|date|template|cleanup|trailer|fixup|squash)(=|$)/ {
           argument=(index($0,"=")==0); next
         }
         /^--(no-)?(quiet|verbose|verify|allow-empty|allow-empty-message|signoff|amend|edit|reset-author|post-rewrite|status)$/ { next }
         /^--(no-)?(gpg-sign|untracked-files)(=|$)/ { next }
         $0 ~ /^-/ { invalid=1; next }
         { path=1 }
         END {
           if (path && !include && !all) only=1
           if (command != "commit" || only + all + include != 1 || invalid) exit 1
           print only ? "only" : "shared"
         }
       '); } &&
     [ -f "$writer_dir/index.lock" ] && [ ! -L "$writer_dir/index.lock" ] &&
     { [ "$index_mode" = shared ] ||
       { [ -f "$writer_dir/next-index-$PPID.lock" ] && [ ! -L "$writer_dir/next-index-$PPID.lock" ]; }; }; then
    [ "$writer_dir/index.lock" -ef "$scratch/nested-index.lock" ] ||
      ln -f "$writer_dir/index.lock" "$scratch/nested-index.lock" || exit 1
    if [ "$index_mode" = only ]; then
      [ "$writer_dir/next-index-$PPID.lock" -ef "$scratch/nested-next-index-$PPID.lock" ] ||
      ln -f "$writer_dir/next-index-$PPID.lock" "$scratch/nested-next-index-$PPID.lock" || exit 1
    fi
  fi
`;

export function releaseNestedIndex(scratch: string, common: string): void {
  for (const name of readdirSync(scratch)) {
    if (name !== 'nested-index.lock' && !/^nested-next-index-[1-9]\d*\.lock$/.test(name)) continue;
    const pin = lstatSync(join(scratch, name), { bigint: true, throwIfNoEntry: false });
    const target = join(common, name.slice('nested-'.length));
    const lock = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (pin?.isFile() && lock?.isFile() && pin.ino !== 0n && pin.ino === lock.ino && pin.dev === lock.dev) {
      unlinkSync(target);
    }
  }
}
