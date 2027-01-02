#!/usr/bin/env bash
# Oh-My-ClaudeCode Uninstaller
# Completely removes all OMC-installed files and configurations

set -e

BLUE='\033[0;34m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

echo -e "${BLUE}Oh-My-ClaudeCode Uninstaller${NC}"
echo ""

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$SCRIPT_DIR/lib/config-dir.sh"

# A bare $CLAUDE_CONFIG_DIR in a hook command names the selected root only when this environment sets it.
config_dir_env_set=false
if [[ -n "${CLAUDE_CONFIG_DIR//[[:space:]]/}" ]]; then config_dir_env_set=true; fi

# Claude Code config directory (defaults to ~/.claude)
CLAUDE_CONFIG_DIR="$(resolve_claude_config_dir)"
# Match the installer's lexical normalization without following directory links.
CLAUDE_CONFIG_DIR="$(sh "$SCRIPT_DIR/find-node.sh" -p 'require("node:path").normalize(process.argv[1])' -- "$CLAUDE_CONFIG_DIR")"
# The hook bootstrap exits successfully even when it cannot find Node.
if [[ -z "$CLAUDE_CONFIG_DIR" ]]; then
  echo "Unable to normalize the configuration directory. Uninstallation cancelled." >&2
  exit 1
fi
if [[ "$CLAUDE_CONFIG_DIR" != / ]]; then
  CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR%/}"
fi

echo "This will remove ALL OMC components from:"
echo "  $CLAUDE_CONFIG_DIR"
echo ""
echo "Components to be removed:"
echo "  - Agents identical to bundled definitions (modified and legacy files kept)"
echo "  - Unmodified bundled files in marked skill directories"
echo "  - Hooks (keyword-detector, session-start, persistent-mode, etc.) and hooks/lib"
echo "  - HUD statusline (hud/)"
echo "  - Version and state files"
echo "  - OMC hook entries and statusLine in settings.json"
echo "  - OMC block in CLAUDE.md (your other text is kept)"
echo "  - Commands and hooks left by older releases"
echo ""
if [ -t 0 ]; then
    read -p "Continue? (y/N) " -n 1 -r
    echo
else
    # Try reading from terminal if script is piped
    if [ -c /dev/tty ]; then
        echo -n "Continue? (y/N) " >&2
        read -n 1 -r < /dev/tty
        echo
    else
        echo "Non-interactive mode detected or terminal not available. Uninstallation cancelled."
        exit 1
    fi
fi

if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    echo "Cancelled."
    exit 0
fi

# Whether a file is a regular, unlinked copy that is byte-identical to its bundled copy.
is_bundled_copy() {
  local installed="$1" bundled="$2"
  [[ -f "$bundled" && -f "$installed" && ! -L "$installed" && ! "$bundled" -ef "$installed" ]] &&
      cmp -s "$bundled" "$installed"
}

# Remove a file only when it is byte-identical to its bundled copy. Install skips existing
# files and some names (agents, hooks, HUD) are generic, so a matching name alone does not prove ownership.
remove_if_bundled() {
  local installed="$1" bundled="$2"
  if is_bundled_copy "$installed" "$bundled"; then
    rm -f "$installed"
  fi
}

# The installer writes hooks/lib/openclaw-wake.mjs as a generated bridge (it points at the package copy), not a byte copy.
# Recognize only that marker; any other file with this name belongs to the user.
is_openclaw_wake_bridge() {
  local file="$1"
  [[ -f "$file" && ! -L "$file" ]] || return 1
  grep -Fq 'OMC openclaw-wake bridge' "$file"
}

# The installer writes hooks/lib/state-lock.mjs as a generated bridge (its paths vary per install), not a byte copy.
# Recognize that generated structure; any other file with this name belongs to the user.
is_state_lock_bridge() {
  local file="$1"
  [[ -f "$file" && ! -L "$file" ]] || return 1
  grep -Fq 'OMC state-lock bridge' "$file" &&
    grep -Fqx 'const canonical = await import(pathToFileURL(HELPER_PATH).href);' "$file" &&
    grep -Fqx 'export const isEmergencyOwnerLive = canonical.isEmergencyOwnerLive;' "$file"
}

# The installer writes hud/omc-hud.mjs and hud/omc-hud-cache.sh from package templates that carry these headers.
# Any other file under those names is the user's own (the HUD may have been skipped), so it is kept with a statusLine that runs it.
is_omc_hud_file() {
  local file="$1" header="$2"
  [[ -f "$file" && ! -L "$file" ]] && grep -Fq "$header" "$file"
}

echo -e "${BLUE}Removing agents...${NC}"
if [[ ! -L "$CLAUDE_CONFIG_DIR/agents" ]]; then
  for bundled in "$SCRIPT_DIR"/../agents/*.md; do
    remove_if_bundled "$CLAUDE_CONFIG_DIR/agents/${bundled##*/}" "$bundled"
  done
fi

# Commands that older releases shipped. Their bundled files are gone, so a file goes only when its bytes equal a version
# committed in git history (sha256): under commands/, or as COMMAND_DEFINITIONS written by the installer. The digests
# cover the revisions git log finds for the names in this table, except templates with interpolation, which cannot be
# hashed from source. An edited copy of any name in this table stays.
file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

retired_command_digests() {
  case "$1" in
    ultrawork) echo "f13b3e748c4c21a947ee579116cd534f96d7d9b679632c79d7a601ff1602bbab c20fc0ee8a34da652934149f3a96cfd9c53a9536581a8f967a69cd7b6d9cc98a 015fe0ae46ece29bcc19c42453f511fdef9cb0ad45985acd9767d5be23fb1052 172045b9eb1bbaea067a43393828fbdce9b383f4e3dc7ffcb86eaf1b8ecb999d 19fa2ef12af8065868227f92790321d8c2611e3f074342fbfaf1b32346217a63 599d96619a046031ebcf9fc736e05a9f7f4bfd0cdf354931194f20fc028a47bd 6e976e97dfcbada3a83b6332f0ecd8c35a68a03ec437d0f1a629c6b7f6515ffa 779571a4d2949f1ab92eac552008ca0fb43b21d75911c226abd2651aaa8627ba d30692fafe9ac2d296eced9edb6338d690bb14626d8f03a007340a25e35d4089 d731ed0be92d38b9e3730283e969a8e35094b0d40cce648b61ac68967c2d6f08 e4ca1c45a4817ec07d47b40942891e18aaf1910cca2a991b754f5d05d66ad564 e67c538a324f846b3d52ceeb4d5a56b13cb415814d835fdf448aa7400b7ec0f6 e99f9765ddb298bef2caddad44726ec72423a98c30b4ff43a50a14ce656d512c eb741cc5df34b391b851dc0aea833a062e780452133c5cd21cefe2e779f3ebea f5089b64aab41ee3529fc9ed0a4e9317e7aeb4cb46d29dd30650f704aeb2d667" ;;
    deepsearch) echo "c85e8fa2391365acbf5f2260eb34b82ba739c20c3472bd7576eb0b9126297a8d 2a0f0d30e72afbc51d800a00ec3c773b2c8cee68dce06a374b0aeb16ec8cffd9 3d31f148e71ea23e30d594bda3fbc785a3433365d6807da3245fc605628ec5a4 7868589721c97d859da396bd222634f9a683fdbf144df0828d58d030a178d94a a6458f98374c7dc0e42e91311a3e2cfeab5a319db432ea1a1f8b8e6b85e2f01c" ;;
    analyze) echo "af9d88f9fd8eda84b175e0261e9f49bb137f7d4911b08c0e93f591f611ad50fc 879917c1ab2ebcf85910ce9dcc3cda615a7622855c35c179706251289e87ed9f 9d7d1fc9de82fcfdc3d026ec2f4f8f0648dd14ac2e843a5efd14d43395720456 d46d8a9d1a4fb66a8a06c5edd59fbf666cfd301db93f6e3a6c02bcf287ceedef d6fce09972e2a9aa5c7a6528ee2e392fcc5813e4cd875dc26ebb5670108fa6c3" ;;
    sisyphus) echo "09022010629e5fd7650e11c2b131019afcd3f6df01df8114cc68c523f195c389 5913ea42772aa9afeef062eb44309288e1738de884f61575faaecb2b00c88d8d 50b0095d1070af022c34cd08b2737603c7e7af7df324415e212f4a19d15194f9 57254bc190999f9b669d393119148f221734312b013aa21fba19e19d54866244 940dc0ecfd9c41c9d3e91851013d404e2e94ce0e1343bd8599a90d782cf9c307 a6457a35643c324b52308304c668a328bbb7663b405ed9762f8492e7c0bc8e4a ea92619fe81fdb8fcfedabde6f6a03b76e03c0f77cf3c5297b907d4afe29d890 f4a529f1719b10f5497077906a4486910ce2a05231a0f3949d1c4432d31d61a3" ;;
    sisyphus-default) echo "96d89160e3c7486c8a3348b0380c3376d60ab583d907e02d986d2d33171b0b26 0a3830cf149aa6897ea4f0cda5198430df6b75310dfcce47c95f2ea658787e0c 2449cc411e6ad61d5b70c49c6037e182786fca5172ba4a8abeaa0be8cac4c577 29494788112b041a2a85adb307f09b17fd514442b88bc26d1d97bd58cf8196fe 2fc5ac2bb6067f98d8f4b73ddc56bad5c3488c22e3e021bab2b1174acdf36b42 3352c39d8962420f4bd20efaf082df963158b810353c4c57dce06757437b6e51 3dd453171e92382fc7b056383207011557b3af869ee8975f8a8e417cd0a5f2da 40feb1ef7e0798bf5d5a747ab2beef44457479afa64aab487c0002aa54c8ef4e 8fa1c833fdc8124337605ca72028e59eb752edac072946ab5471392663b9dd0f af90adf5277e7e093a345a4fe708457d0a386f9c54af9a017ef83fee35ab7d6d be4d532aa9a82824ad82e60a9edb28aaed407e338b4911626cff266e66c774bf c3903c8bf810b3c0ef4b8d5e25fbef37e02a6d3da4ecf30b7e9903dbd8789940" ;;
    plan) echo "6e9cd044e3b65c719eb26aa06d0db995ef3bb5af72ddd7e146fbb0259efd3b2d 28c1a7387bca0311a7a1ee8a698d939773609df92b4d5273fe2f8ca8f0837163 b8dff0173aac2f94247c2c7b8563f1d2042df84c232a16d0c51ad7b78fa33e39 c8716063ea43e50693661c07ac250bc9c67b0d6c6f23096e71120630caaf6d40 ee5db1f33c6878a3b4d764446d48084db4ccb6d05c387eb4b4aad50b86dfc3d1" ;;
    review) echo "abe5c8b4929d7d1e379bec367ded07c8cd8b2de957f09e8918212b3fa9267431 01ccc0bdd5909ecef8fcf4cff07eafd11d33d31bf4a7880d4073cd6840ad760a 0fc083fac44e224ea7bb41a3e3ad52247fa7bffb5705fa52a96214b444f8d997 4d7fad2797f167098a6c95b8b0e902609227e0fd88b37e07ee2574df546dcf1b 631d1093b5e58a4971a9f91a3074971cc11c9c1886d4c53ae62673adb0499b12 d8e5b148ef46e667e4260de29b423e1d0cf3cfc5e617759fff9da407804e339e" ;;
    prometheus) echo "4fe00300fadb51a8fcb564d1b19367d95d9e0ae11ffc0ff44753958b76bbf7de 1b1183134df1927d40cd913f71f52f30d446581a2db1289cad105e3e93f02284" ;;
    ralph-loop) echo "de0c82baf3d5e53aed5bc107d1fcfff0dc3610bb66fd7701c38657728b6cdbd7 dda6607e94b6ad47e1b8fb613a48b65ed71615ea0533e482144174728adee14f 361d7dc50bdb568a95ba21734817c672ae6a650b76d54aa9921c4197ae3e91af 3d2ae83cf27e31519d6f0edef086e41007ca80f82459f936c232d1c79eb3147d 51735f52513429d3c16a683f81ec1169d9c7d8464b3dddc12e4c4b8fe019fad0 d0d22ee9b95156a90e0eaa3330470a1f5afd524336dd731b867842b54912faa5" ;;
    cancel-ralph) echo "8361e8d2ed02f293c3be9ba7cd9f74a74b5422016b9d91669859b43285ff347d 36051f9e0169c7527941e87c1edc766bb656a153b70267630c22a9d0655fb662 4d4b6116c0ac581d3fec057995ea8c27542acc973d70643090ab0aa1ab47ffc5 9884945876821145e6dec35b8c7354b342bbf6d3fb03fedfd3f881c0f8aefc72 e592c1067b5a3ea4f6e602acc5e2ca5359fb7fafcf330f82453db3bb308710b1 f7a9c5f4e785832a893d314dfe3896713d25feac8195013552715546a0ad3a0f" ;;
    update) echo "12af7d56faf993a86e06540eb041d890278face08e49ddf1134ae8bafda4f2b5 c2d3d285e80f927851126a92b606ee8edc2267b8c78a3a324355fdfaab3f2e23" ;;
    planner) echo "25b891c269b93bdcafc8cd4c2eb817de17dd6d54cb54a08f611f3d945c2a882b e21f520b938ad96b6ffff82e93fba53b7d7efc4566e9db6f1d4061d6d3febba8" ;;
    orchestrator) echo "3aea97913c7893ac564a2e93b7a97cec9524d0cd5f0ee2ed699d89b61567191a 02198073d0f7358a592f2e81ef9a70f44e88436552847b651a1e2ab74a7653e0 1bf8e877d514929686394ddfb2b849ebe8b9fb94a12e74a8777380cfe5c27aeb 579ccf0ea207522757e6742d83e6e6dcd95ab84e36ac4936aa560a2e22f53628 8a1fb05049ae52739718887af1aae8af0b3b9b0c2373afc3b3863574cf02eee1 a6553e4702bd49e7ea810f33650b846d5821a0670f65522a17cc715ab85c22bd e3a5bc8ad818bb5be380e20bd9e2ce6801866f40336d658edeb12eb012e253dd fb14f9d3d4bd484262a598e7437b82f6c500256e242b2bd6b78e923ae72576f3" ;;
    cancel-ultraqa) echo "017f24967345d54064aaa09cc819e0b727850e1dd2b5d881da3e0b80edc54ffe 0ba890bcd9f6212189b501cb274d2962f4235dc7183df2b20ace6e1abc7cedc5 27f60b5f0d0c2bc3d738eda92047a0705d71845bd97cad0e3ea652a8d5ffa31e 4425534253ad08a603521d5bc23eb9b810914252d9d865c17ce7ddacaf543a3d" ;;
    note) echo "0f0cc8e2548e710b2cc15d0ceb66587de91c350129d823fb3bb4c5ba7cbcadcb 34517d28e7a169dd26b5c1d742fc879d5bc685f3a94550b5a2beb7979f77e5bf 47b3f5c10bf076d948fc1864dfeeb5ab8802860084873d632cd6a2a6e1146f11 689fbb98f147a1e47e65f00246b90529036b09de0bc5c5039fe15d32c23e79cc 99586bd897b771e0de55ccdddfab145c2707d33eadc0c30a5c1f718c051cc8df" ;;
    ralph-init) echo "5de9f9b820dbe55ea60e7c4f8c1170c4ba1f1f65c80414d8496619ed507ce66f 9653155cadad400a22817abb3c8fa31e4043a174f76db3f2c83770f04702612d 9c51272bf8f7c781ffbc07cd6bd2764e88e3ec5dc8649ee890a9a0ea41dafc13 aac467a88d1e1907d3ee335f58f03dcdcba70ccfdf99ecf3064ee5d75c182c46 c0cd8a1334c0805500b9f0f320575c85ffb2ab3e63fdefb05c274783287a7fb9" ;;
    sisyphus-default-global) echo "686884c8b1769b54e569239e2ff9a998af7850e0776218e3c15eb3398be51dc9 d10ba4f6b24165024fab3fc3196d78daf3b4f024814ee22f57aa33c81a707fd5" ;;
    ultraqa) echo "0830594ef013680fd9230e7f723611df55ef45206fc0726e27925aff301968c2 2d17da9266b926276d872b319fe3306422d5ec2400eaafd406d7ca95ad4ad305 2ec518884be6d8b4bccc207cf3e337a2e4249d29d38cd754851c434e8963909b 3f7d1f1d1d73033afcb8d0fd6cfd537cc404dda7c22cbb5ec545051c1fb3dcf2 5f01913d640c61c041a434a3f544caa4b47aa410fc1cbf1ae695640b215eedf2 69ac73340f6139ac7dce710dc8c1ca317842ff06bd24df16c08f30d0ac313cd3 733d30d4093d25fa2024a5fb880227e805664f8b552bf67a663cbb3f37683f30 c07a7b710aea4b305110e212616edf605678e24840d450d42ec312bf39cc7cc6 c29bd8c3f50f3ae6c1b43a8459f92060af10cddeabd78ced50f97943d42e09c3" ;;
    ultrawork-ralph) echo "3f114b4588e87dd61b9f1f350f44aca716ad1df807f6a96b8a740862f6453c55 751b36b20ecc66ce4cdcae6995ea6f25c0e3ab7e61afd33cd2946c35b3e0c194 87320245fe6fcd0eaedd428000a6a94a8cdd555ba75814e3216ed8b1a3766ea0" ;;
  esac
}

remove_if_retired_command() {
  local installed="$1" name="$2" digest
  [[ -f "$installed" && ! -L "$installed" ]] || return 0
  digest="$(file_sha256 "$installed")"
  case " $(retired_command_digests "$name") " in
    *" $digest "*) rm -f "$installed" ;;
  esac
}

# Remove commands (older releases only; current installs write none)
echo -e "${BLUE}Removing commands...${NC}"
# Older OMC command files name the plugin; a user's own file with the same name does not. Used where no digest exists.
is_omc_command() {
  local file="$1"
  [[ -f "$file" && ! -L "$file" ]] && grep -Fq 'oh-my-claudecode' "$file"
}
# A linked commands directory may be shared with another config; never delete through it.
if [[ ! -L "$CLAUDE_CONFIG_DIR/commands" ]]; then
  for name in ultrawork deepsearch analyze sisyphus sisyphus-default plan review prometheus orchestrator ralph-loop cancel-ralph update planner cancel-ultraqa note ralph-init sisyphus-default-global ultraqa ultrawork-ralph; do
    remove_if_retired_command "$CLAUDE_CONFIG_DIR/commands/$name.md" "$name"
  done
  # coordinator.md and omc.md have no digests to compare with; an OMC copy of either names the plugin.
  for name in coordinator omc; do
    command_file="$CLAUDE_CONFIG_DIR/commands/$name.md"
    if is_omc_command "$command_file"; then rm -f "$command_file"; fi
  done
  kept_commands=()
  for name in coordinator omc ultrawork deepsearch analyze sisyphus sisyphus-default plan review prometheus orchestrator ralph-loop cancel-ralph update planner cancel-ultraqa note ralph-init sisyphus-default-global ultraqa ultrawork-ralph; do
    command_file="$CLAUDE_CONFIG_DIR/commands/$name.md"
    if [[ -e "$command_file" || -L "$command_file" ]]; then kept_commands+=("$name.md"); fi
  done
  if [[ ${#kept_commands[@]} -gt 0 ]]; then
    echo "Kept ${kept_commands[*]} in $CLAUDE_CONFIG_DIR/commands: not recognized as OMC commands."
  fi
fi

# Installation merges into existing directories. Walk only bundled entries, never user links.
remove_skill_copies() {
  local installed="$1" bundled="$2" entry target
  [[ -d "$installed" && ! -L "$installed" ]] || return 0
  for entry in "$bundled"/* "$bundled"/.[!.]* "$bundled"/..?*; do
    [[ -e "$entry" && ! -L "$entry" ]] || continue
    target="$installed/${entry##*/}"
    if [[ -d "$entry" ]]; then
      remove_skill_copies "$target" "$entry"
    else
      remove_if_bundled "$target" "$entry"
    fi
  done
  rmdir "$installed" 2>/dev/null || true
}

echo -e "${BLUE}Removing skills...${NC}"
for bundled in "$SCRIPT_DIR"/../skills/*; do
  skill="$CLAUDE_CONFIG_DIR/skills/${bundled##*/}"
  marker="$skill/.omc-managed"
  [[ -f "$bundled/SKILL.md" && -f "$marker" && ! -L "$marker" ]] || continue
  [[ ! -L "$CLAUDE_CONFIG_DIR/skills" && ! -L "$skill" ]] || continue
  rm -f "$marker"
  # A retained entrypoint can still depend on every bundled file.
  remove_if_bundled "$skill/SKILL.md" "$bundled/SKILL.md"
  [[ ! -e "$skill/SKILL.md" && ! -L "$skill/SKILL.md" ]] || continue
  remove_skill_copies "$skill" "$bundled"
done

# Hook registrations are pruned by name in the settings filter below. An identical known entrypoint is deleted only
# after that filter, and only when no surviving registration still runs it (see "Removing hooks").
known_hooks='keyword-detector session-start session-end pre-tool-use post-tool-use post-tool-use-failure persistent-mode code-simplifier stop-continuation workflow-drift-guard skill-state-expansion'
# The shipped payload a known hook is compared with. workflow-drift-guard.mjs ships from scripts/, the others from templates/hooks/.
bundled_hook_source() {
  if [[ "$1" == workflow-drift-guard ]]; then
    printf '%s\n' "$SCRIPT_DIR/workflow-drift-guard.mjs"
  else
    printf '%s\n' "$SCRIPT_DIR/../templates/hooks/$1.mjs"
  fi
}
hook_names_re='(keyword-detector|silent-auto-update|stop-continuation)[.]sh'
if [[ -L "$CLAUDE_CONFIG_DIR/hooks" ]]; then
  # Nothing under a shared hooks directory belongs to this uninstall.
  hook_names_re='(?!)'
else
  for hook in $known_hooks; do
    installed_hook="$CLAUDE_CONFIG_DIR/hooks/$hook.mjs"
    # Prune removed entrypoints and identical copies. Modified or linked entrypoints keep their registrations.
    if [[ ! -e "$installed_hook" && ! -L "$installed_hook" ]] ||
        is_bundled_copy "$installed_hook" "$(bundled_hook_source "$hook")"; then
      hook_names_re+="|$hook[.]mjs"
    fi
  done
fi

# Remove version, state, and config files
echo -e "${BLUE}Removing state and config files...${NC}"
rm -f "$CLAUDE_CONFIG_DIR/.omc-version.json"
rm -f "$CLAUDE_CONFIG_DIR/.omc-silent-update.json"
rm -f "$CLAUDE_CONFIG_DIR/.omc-update.log"
# Must match STANDALONE_PACKAGE_ROOT_FILE in src/installer/index.ts: the package root record beside the copied skill helpers.
rm -f "$CLAUDE_CONFIG_DIR/scripts/lib/omc-package-root.json"

# HUD entrypoints the user owns, as a regex alternation for the settings filter ("(?!)" matches none).
user_hud_names='(?!)'
note_user_hud_entry() {
  local name="$1" header="$2" file="$CLAUDE_CONFIG_DIR/hud/$1"
  [[ -e "$file" || -L "$file" ]] || return 0
  is_omc_hud_file "$file" "$header" || user_hud_names+="|${name//./[.]}"
}
# Linked HUD directories are not cleaned, but their entries are still judged by content before the status line is pruned.
note_user_hud_entry omc-hud.mjs 'OMC HUD - Statusline Script'
note_user_hud_entry omc-hud-cache.sh 'OMC HUD cached statusLine launcher'

# Settings and CLAUDE.md edits run in node (found by find-node.sh), so jq is not needed. Modes of omc_uninstall_js:
#   filter <settings> <roots-re> <hook-names-re> <user-hud-re>  print settings.json without OMC hooks and the OMC statusLine
#   mentions <settings> <text>  exit 0 when a string in settings.json contains text, 1 when none does, 2 when unreadable
#   status <settings> <text>    print "unused" when the statusLine command does not contain text
#   claude-md <file>            remove the OMC:START..OMC:END block after backing up; exit 3 on unpaired markers
#   companion <file>            the same for CLAUDE-omc.md; the file is deleted when only the OMC block was in it
#   import <file>              remove the exact OMC:IMPORT block (three lines) from CLAUDE.md after backing up
#   backup <file>               copy the file to a backup name that does not exist yet and print that name
omc_uninstall_js() {
  cat <<'JS'
const fs = require('node:fs');
const [mode, file, first, second, third] = process.argv.slice(1);

// The command of a hook entry or of a statusLine (string or object); anything else has no command.
const commandOf = (entry) => {
  if (typeof entry === 'string') return entry;
  return entry && typeof entry.command === 'string' ? entry.command : '';
};
const strings = (value) => {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  return value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
};
// A byte order mark is not JSON; Claude Code writes settings.json with one on some systems.
const readSettings = () => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
// Copies the file to a backup name that no file has yet: <file>.bak, then <file>.bak-<date>, then <file>.bak-<date>-<n>.
const backupOf = (target) => {
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '');
  for (let n = 0; ; n += 1) {
    const candidate = n === 0 ? `${target}.bak` : `${target}.bak-${stamp}${n === 1 ? '' : `-${n}`}`;
    try {
      fs.copyFileSync(target, candidate, fs.constants.COPYFILE_EXCL);
      return candidate;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
};

const BOM = '\uFEFF';
const OMC_START = '<!-- OMC:START -->';
const OMC_END = '<!-- OMC:END -->';
const OMC_IMPORT = ['<!-- OMC:IMPORT:START -->', '@CLAUDE-omc.md', '<!-- OMC:IMPORT:END -->'];
// Lines of the markdown file without its byte order mark, which writeMarkdown puts back.
const readMarkdown = () => {
  const text = fs.readFileSync(file, 'utf8');
  const bom = text.startsWith(BOM);
  return { bom, lines: (bom ? text.slice(1) : text).split('\n') };
};
const writeMarkdown = (doc) => fs.writeFileSync(file, (doc.bom ? BOM : '') + doc.lines.join('\n'));
// Removes the single OMC:START..OMC:END block. Returns 'none', 'removed', or 'unpaired'.
const stripOmcBlock = (doc) => {
  const bare = doc.lines.map((line) => line.replace(/\r$/, ''));
  const starts = bare.flatMap((line, index) => (line === OMC_START ? [index] : []));
  const ends = bare.flatMap((line, index) => (line === OMC_END ? [index] : []));
  if (starts.length === 0 && ends.length === 0) return 'none';
  if (starts.length !== 1 || ends.length !== 1 || ends[0] < starts[0]) return 'unpaired';
  doc.lines = doc.lines.filter((_, index) => index < starts[0] || index > ends[0]);
  return 'removed';
};
if (mode === 'filter') {
  const roots = first;
  const names = second;
  const userHuds = third;
  const installed = (command, path) =>
    new RegExp(`(^|[\\s"'])(${roots})/${path}($|[\\s"'<>|&;()])`).test(command);
  const base = `["']?(${roots})/hooks/`;
  const bootstrap = `(sh|bash)\\s+${base}find-node[.]sh["']?`;
  const omcHook = new RegExp(`^\\s*(?:(?:node|bash|sh|${bootstrap})\\s+)?${base}(${names})($|[\\s"'<>|&;()])`);

  const settings = readSettings();
  if (settings.hooks) {
    for (const [event, groups] of Object.entries(settings.hooks)) {
      if (!Array.isArray(groups)) continue;
      settings.hooks[event] = groups
        .map((group) => {
          if (group && group.hooks) group.hooks = group.hooks.filter((hook) => !omcHook.test(commandOf(hook)));
          return group;
        })
        .filter((group) => group == null || group.hooks == null || group.hooks.length > 0);
    }
    for (const event of Object.keys(settings.hooks)) {
      if (Array.isArray(settings.hooks[event]) && settings.hooks[event].length === 0) delete settings.hooks[event];
    }
    if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  }

  // Drop the statusLine that runs the HUD script this uninstall deletes, but keep one that runs a HUD file the user owns.
  const status = commandOf(settings.statusLine);
  if (installed(status, 'hud/omc-hud([.]mjs|-cache[.]sh)') && !installed(status, `hud/(${userHuds})`)) {
    delete settings.statusLine;
  }
  process.stdout.write(`${JSON.stringify(settings, null, 2)}\n`);
} else if (mode === 'mentions') {
  let settings;
  try {
    settings = readSettings();
  } catch {
    process.exitCode = 2;
  }
  if (settings !== undefined) process.exitCode = strings(settings).some((text) => text.includes(first)) ? 0 : 1;
} else if (mode === 'status') {
  try {
    if (!commandOf(readSettings().statusLine).includes(first)) process.stdout.write('unused\n');
  } catch {
    // An unreadable file keeps the status command in use.
  }
} else if (mode === 'claude-md' || mode === 'companion') {
  const doc = readMarkdown();
  const result = stripOmcBlock(doc);
  if (result === 'none') {
    process.stdout.write(`${file}: no OMC block\n`);
  } else if (result === 'unpaired') {
    process.stdout.write(`${file}: the OMC markers are unpaired or repeated, so the file was not changed\n`);
    process.exitCode = 3;
  } else {
    const backup = backupOf(file);
    if (mode === 'companion' && doc.lines.join('').trim() === '') {
      fs.rmSync(file);
      process.stdout.write(`${file}: held only the OMC block, so it was removed; backup: ${backup}\n`);
    } else {
      writeMarkdown(doc);
      process.stdout.write(`${file}: removed the OMC block; backup: ${backup}\n`);
    }
  }
} else if (mode === 'import') {
  const doc = readMarkdown();
  const lineAt = (index) => doc.lines[index]?.replace(/\r$/, '');
  const found = doc.lines.flatMap((_, index) => (OMC_IMPORT.every((line, offset) => lineAt(index + offset) === line) ? [index] : []));
  if (found.length === 0) {
    process.stdout.write(`${file}: no OMC import\n`);
  } else {
    const backup = backupOf(file);
    doc.lines = doc.lines.filter((_, index) => !found.some((start) => index >= start && index < start + OMC_IMPORT.length));
    writeMarkdown(doc);
    process.stdout.write(`${file}: removed the OMC import; backup: ${backup}\n`);
  }
} else if (mode === 'backup') {
  process.stdout.write(`${backupOf(file)}\n`);
} else {
  process.exitCode = 2;
}
JS
}
omc_node() {
  sh "$SCRIPT_DIR/find-node.sh" -e "$(omc_uninstall_js)" -- "$@"
}

SETTINGS_FILE="$CLAUDE_CONFIG_DIR/settings.json"
SETTINGS_BACKUP=''
if [ -f "$SETTINGS_FILE" ]; then
    echo -e "${BLUE}Removing hook configurations from settings.json...${NC}"

    # Back up settings.json before any edit. The backup name is never an existing file; without a backup nothing is edited.
    if ! SETTINGS_BACKUP=$(omc_node backup "$SETTINGS_FILE"); then
      SETTINGS_BACKUP=''
      echo -e "${YELLOW}⚠ Could not back up settings.json, so it was left unchanged${NC}"
    fi

    # Remove OMC-specific hooks from settings.json
    # This removes hooks that reference omc hook scripts
    TEMP_SETTINGS=$(mktemp)

    # Config dir spellings the installer writes into settings.json: the literal default
    # ("~/.claude" for older installs) or the absolute CLAUDE_CONFIG_DIR path. Regex-escaped.
    escape_regex() { printf '%s' "$1" | sed -e 's#[][\\.*^$+?(){}|/]#\\&#g'; }
    config_roots_re='\$\{CLAUDE_CONFIG_DIR:-\$HOME/\.claude\}'
    # The jq matcher adds the path separator itself, so a root of "/" must contribute an empty prefix, not "//".
    config_roots_re="$config_roots_re|$(escape_regex "${CLAUDE_CONFIG_DIR%/}")"
    # quoteCommandPath escapes embedded double quotes before storing commands.
    if [[ "$CLAUDE_CONFIG_DIR" == *'"'* ]]; then
      quoted_root="${CLAUDE_CONFIG_DIR//\"/\\\"}"
      config_roots_re+="|$(escape_regex "$quoted_root")"
    fi
    # HOME may carry a trailing slash or dot segments, so compare against its normalized default root.
    default_claude_dir="$(sh "$SCRIPT_DIR/find-node.sh" -p 'require("node:path").normalize(process.argv[1])' -- "${HOME}/.claude")"
    if [[ "$CLAUDE_CONFIG_DIR" == "$default_claude_dir" ]]; then
      config_roots_re+='|~/\.claude|\$HOME/\.claude|\$\{HOME\}/\.claude'
    fi
    if [[ "$config_dir_env_set" == true ]]; then
      config_roots_re+='|\$CLAUDE_CONFIG_DIR|\$\{CLAUDE_CONFIG_DIR\}'
    fi

    # node drops the OMC hook registrations and the OMC statusLine; the regexes come from the bash lists above.
    if [[ -n "$SETTINGS_BACKUP" ]] && omc_node filter "$SETTINGS_FILE" "$config_roots_re" "$hook_names_re" "$user_hud_names" > "$TEMP_SETTINGS" 2>/dev/null &&
        [ -s "$TEMP_SETTINGS" ]; then
        if [[ -L "$SETTINGS_FILE" ]]; then
            # A symlink is written through, so the file it points to is updated and the link stays.
            cat "$TEMP_SETTINGS" > "$SETTINGS_FILE"
            rm -f "$TEMP_SETTINGS"
        else
            mv "$TEMP_SETTINGS" "$SETTINGS_FILE"
        fi
        echo -e "${GREEN}✓ Removed OMC hooks from settings.json${NC}"
        echo -e "${YELLOW}  Backup saved to: $SETTINGS_BACKUP${NC}"
    else
        rm -f "$TEMP_SETTINGS"
        echo -e "${YELLOW}⚠ Could not modify settings.json automatically${NC}"
        echo "  Please manually remove OMC hooks from the 'hooks' section"
    fi
fi

# Hook entrypoints and helpers are removed after the settings filter, so they are judged by the registrations that survive.
# True when a settings.json string that survives the filter contains the path. Unknown counts as present, so the file stays.
settings_mentions() {
  [[ -f "$SETTINGS_FILE" ]] || return 1
  # Without node the surviving registrations cannot be inspected; a failed run keeps the file.
  local rc=0
  omc_node mentions "$SETTINGS_FILE" "$1" >/dev/null 2>&1 || rc=$?
  # Exit 1 is a settled no-match; any other failure (for example unreadable settings) keeps the file.
  [[ $rc -ne 1 ]]
}

echo -e "${BLUE}Removing hooks...${NC}"
if [[ ! -L "$CLAUDE_CONFIG_DIR/hooks" ]]; then
  # Legacy entrypoints are removed before the helper scan, so the scan does not count them as surviving hooks.
  rm -f "$CLAUDE_CONFIG_DIR/hooks/keyword-detector.sh"
  rm -f "$CLAUDE_CONFIG_DIR/hooks/stop-continuation.sh"
  rm -f "$CLAUDE_CONFIG_DIR/hooks/silent-auto-update.sh"
  # A copy that a surviving registration still runs stays, with the helpers it loads.
  for hook in $known_hooks; do
    installed_hook="$CLAUDE_CONFIG_DIR/hooks/$hook.mjs"
    if is_bundled_copy "$installed_hook" "$(bundled_hook_source "$hook")" && ! settings_mentions "hooks/$hook.mjs"; then
      rm -f "$installed_hook"
    fi
  done

  # Keep the whole dependency tree while anything that survives needs it: a registered find-node.sh, or a remaining
  # hook file that loads lib/ or find-node.sh (or is a link or unreadable). A bundled find-node.sh is a helper itself.
  keep_helpers=false
  if settings_mentions "hooks/find-node.sh"; then keep_helpers=true; fi
  for entry in "$CLAUDE_CONFIG_DIR"/hooks/* "$CLAUDE_CONFIG_DIR"/hooks/.[!.]*; do
    [[ -e "$entry" || -L "$entry" ]] || continue
    if [[ -d "$entry" && ! -L "$entry" ]] || is_bundled_copy "$entry" "$SCRIPT_DIR/find-node.sh"; then continue; fi
    if [[ -L "$entry" || ! -f "$entry" || ! -r "$entry" ]] || grep -Eq 'lib/|find-node[.]sh' "$entry"; then
      keep_helpers=true
    fi
  done
  if [[ "$keep_helpers" == false && ! -L "$CLAUDE_CONFIG_DIR/hooks/lib" ]]; then
    remove_if_bundled "$CLAUDE_CONFIG_DIR/hooks/find-node.sh" "$SCRIPT_DIR/find-node.sh"
    # Must match STANDALONE_HOOK_LIB_FILES in src/installer/index.ts (enforced by tests/scripts/uninstall.test.ts).
    for name in agent-model-config.mjs atomic-write.mjs beads-detect.mjs bounded-git-timeout.mjs cache-occupancy.mjs completion-claim.mjs config-dir.mjs conflict-scan.mjs context-text-sanitize.mjs discipline.mjs edit-apply.mjs edit-file-targets.mjs effect-accept.mjs effect-guard.mjs end-gates.mjs external-llm.mjs failure-series-state.mjs finalize-config.mjs finalize-receipts.mjs finalize-verdict.mjs github-account.mjs global-state-root.mjs jev-endpoint.mjs jev-failure-series.mjs jev-failure-signature.mjs jev-mask.mjs kernel-path.mjs mcp-config.mjs mcp-list-record.mjs memory-egress.mjs memory-project.mjs memory-root.mjs memory-switch.cjs model-routing-override-message.mjs non-interactive-env.mjs off-record-gate.mjs onepassword.mjs owned-processes.mjs patch-targets.mjs precompact-publisher.mjs precompact-restore.mjs private-tags.mjs project-requirements.mjs push-check.mjs regular-file.mjs requirement-names.mjs research-gate.mjs sandbox-guard.mjs secret-audit.mjs secret-command.cjs secret-hook.mjs secret-literals.mjs secret-mask.mjs secret-store.mjs secret-substitute.mjs session-guard.mjs session-owner.mjs session-recover-host.mjs session-recover.mjs shell-options.mjs shell-parse.mjs shell-wrappers.mjs skill-curator-lock.mjs skill-entitlements.mjs skill-state-gates.mjs skill-states.mjs ssh-agent-link.mjs stalled-waiters.mjs state-root.mjs stdin.mjs stop-reasons.mjs team-api-text-command.mjs team-mail-start.mjs team-mail.mjs team-worker-reports.mjs tool-groups.mjs tool-output-redact.mjs utf8-bom.mjs whats-new-manifest.mjs whats-new-notice.mjs windows-search.mjs wishlist.mjs work-context.mjs worker-conversation.mjs workflow-profile-runtime.mjs workflow-stage-prompts.mjs; do
      remove_if_bundled "$CLAUDE_CONFIG_DIR/hooks/lib/$name" "$SCRIPT_DIR/lib/$name"
    done
    # Retired: an earlier standalone install copied it (RETIRED_STANDALONE_HOOK_LIB_FILES).
    remove_if_bundled "$CLAUDE_CONFIG_DIR/hooks/lib/plan-turn-guard.mjs" "$SCRIPT_DIR/lib/plan-turn-guard.mjs"
    remove_if_bundled "$CLAUDE_CONFIG_DIR/hooks/lib/config-dir.sh" "$SCRIPT_DIR/lib/config-dir.sh"
    if is_state_lock_bridge "$CLAUDE_CONFIG_DIR/hooks/lib/state-lock.mjs"; then
      rm -f "$CLAUDE_CONFIG_DIR/hooks/lib/state-lock.mjs"
    else
      remove_if_bundled "$CLAUDE_CONFIG_DIR/hooks/lib/state-lock.mjs" "$SCRIPT_DIR/lib/state-lock.mjs"
    fi
    if is_openclaw_wake_bridge "$CLAUDE_CONFIG_DIR/hooks/lib/openclaw-wake.mjs"; then
      rm -f "$CLAUDE_CONFIG_DIR/hooks/lib/openclaw-wake.mjs"
    fi
    rmdir "$CLAUDE_CONFIG_DIR/hooks/lib" 2>/dev/null || true
  fi
fi

# Check the surviving status command before removing shared HUD helpers.
echo -e "${BLUE}Removing HUD statusline...${NC}"
hud="$CLAUDE_CONFIG_DIR/hud"
if [[ ! -L "$hud" ]]; then
  if is_omc_hud_file "$hud/omc-hud.mjs" 'OMC HUD - Statusline Script'; then rm -f "$hud/omc-hud.mjs"; fi
  # A user renderer can still run through the bundled cache launcher.
  status_unused() {
    [[ ! -f "$SETTINGS_FILE" ]] || {
      [[ "$(omc_node status "$SETTINGS_FILE" "$1" 2>/dev/null)" == unused ]]
    }
  }
  if is_omc_hud_file "$hud/omc-hud-cache.sh" 'OMC HUD cached statusLine launcher' &&
      status_unused omc-hud-cache.sh; then
    rm -f "$hud/omc-hud-cache.sh"
  fi
  # Shared helpers stay while the surviving status command or another HUD file still references them.
  # Only exit 1 (no match) removes them; exit 2 (grep error) keeps them.
  hud_refs=0
  grep -rIqE --exclude=find-node.sh --exclude=config-dir.mjs --exclude=config-dir.sh 'find-node[.]sh|config-dir[.](mjs|sh)' "$hud" || hud_refs=$?
  if status_unused find-node.sh && [[ $hud_refs -eq 1 ]]; then
    remove_if_bundled "$hud/find-node.sh" "$SCRIPT_DIR/find-node.sh"
    if [[ ! -L "$hud/lib" ]]; then
      remove_if_bundled "$hud/lib/config-dir.mjs" "$SCRIPT_DIR/lib/config-dir.mjs"
      remove_if_bundled "$hud/lib/config-dir.sh" "$SCRIPT_DIR/lib/config-dir.sh"
      rmdir "$hud/lib" 2>/dev/null || true
    fi
  fi
  rmdir "$hud" 2>/dev/null || true
fi

# .omc-config.json holds the nodeBinary that a retained find-node.sh launcher (HUD or hooks) needs, so keep it while one remains.
if [[ ! -e "$CLAUDE_CONFIG_DIR/hud/find-node.sh" && ! -L "$CLAUDE_CONFIG_DIR/hud/find-node.sh" &&
      ! -e "$CLAUDE_CONFIG_DIR/hooks/find-node.sh" && ! -L "$CLAUDE_CONFIG_DIR/hooks/find-node.sh" ]]; then
  rm -f "$CLAUDE_CONFIG_DIR/.omc-config.json"
fi

# Remove only the OMC block from CLAUDE.md. Text outside OMC:START and OMC:END is kept; a symlink is left alone.
if [[ -f "$CLAUDE_CONFIG_DIR/CLAUDE.md" && ! -L "$CLAUDE_CONFIG_DIR/CLAUDE.md" ]]; then
  echo -e "${BLUE}Removing the OMC block from CLAUDE.md...${NC}"
  if ! omc_node claude-md "$CLAUDE_CONFIG_DIR/CLAUDE.md"; then
    echo -e "${YELLOW}⚠ CLAUDE.md was not changed. Delete the lines from <!-- OMC:START --> to <!-- OMC:END --> by hand.${NC}"
  fi
fi

# CLAUDE-omc.md is the companion of the preserve layout: CLAUDE.md imports it through an OMC:IMPORT block.
# The companion loses its OMC block and is deleted when nothing else was in it. The import goes only with the companion,
# so text of your own that stays in CLAUDE-omc.md keeps loading.
if [[ -f "$CLAUDE_CONFIG_DIR/CLAUDE.md" && ! -L "$CLAUDE_CONFIG_DIR/CLAUDE.md" ]]; then
  CLAUDE_OMC_MD="$CLAUDE_CONFIG_DIR/CLAUDE-omc.md"
  if [[ -f "$CLAUDE_OMC_MD" && ! -L "$CLAUDE_OMC_MD" ]]; then
    echo -e "${BLUE}Removing the OMC block from CLAUDE-omc.md...${NC}"
    if ! omc_node companion "$CLAUDE_OMC_MD"; then
      echo "  CLAUDE-omc.md was not changed; delete its OMC block by hand."
    fi
  fi
  if [[ -e "$CLAUDE_OMC_MD" ]]; then
    echo "  CLAUDE-omc.md is still there (it has text of its own, or it is a link), so the OMC import in CLAUDE.md was kept."
  elif ! omc_node import "$CLAUDE_CONFIG_DIR/CLAUDE.md"; then
    echo "  CLAUDE.md was not changed; delete the OMC import block by hand."
  fi
fi

# Remove .omc directory if it exists (plans, notepads, drafts)
if [ -d "$CLAUDE_CONFIG_DIR/../.omc" ] || [ -d ".omc" ]; then
    echo -e "${YELLOW}Note: .omc directory (plans/notepads) was not removed.${NC}"
    echo "  To remove project plans and notepads, run:"
    echo "    rm -rf .omc"
fi

echo ""
echo -e "${GREEN}Uninstallation complete!${NC}"
echo ""
echo -e "${YELLOW}Items NOT removed (manual cleanup if desired):${NC}"
echo "  - backups written by this uninstall (the backup: lines above, named *.bak or *.bak-<date>): delete them when the originals are not needed"
if [[ -n "$SETTINGS_BACKUP" ]]; then echo "  - settings.json backup: rm $SETTINGS_BACKUP"; fi
echo ""
echo "To verify complete removal, check:"
echo "  ls -la $CLAUDE_CONFIG_DIR/"
