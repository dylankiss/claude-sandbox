#!/usr/bin/env bash
# Run probes under the installed wrapper and settings, from a scratch workspace, and report what's allowed.
# Usage: tests/probe.sh [wrapper]
set -uo pipefail

wrapper="${1:-$(command -v claude-sandbox)}"
[[ -x "${wrapper}" ]] || { echo "claude-sandbox isn't installed: give its path." >&2; exit 2; }
workspace="$(mktemp -d "${TMPDIR:-/tmp}/claude-sandbox-probe.XXXXXX")"
# Where claude-sandbox is installed: the wrapper is a link into it.
install="$(cd "$(dirname "$(node -e 'console.log(require("fs").realpathSync(process.argv[1]))' "${wrapper}")")/.." && pwd)"
cd "${workspace}" || exit 1
failures=0

# The extra git rules are macOS only (see the README): on Linux, those probes are only reported.
mac_only=false
[[ "$(uname)" == Linux ]] && mac_only=true

# expect <allow|deny> <description> <shell command>
expect() {
    local want="$1" what="$2" cmd="$3" got
    if CLAUDE_SANDBOX_TOKEN_OPTIONAL=1 "${wrapper}" bash -c "${cmd}" > /dev/null 2>&1; then got=allow; else got=deny; fi
    if [[ "${got}" == "${want}" ]]; then
        printf 'ok    %-5s %s\n' "${got}" "${what}"
    else
        printf 'FAIL  %-5s %s (expected %s)\n' "${got}" "${what}" "${want}"
        failures=$((failures + 1))
    fi
}

expect allow "write in the workspace (.)"            "touch ./probe && rm ./probe"
expect allow "read in the workspace (.)"             "echo hi > ./r && cat ./r"
expect allow "write Claude's state (~/.claude/projects)" "mkdir -p ~/.claude/projects && touch ~/.claude/projects/.probe && rm ~/.claude/projects/.probe"
expect deny  "write Claude's settings"               "touch ~/.claude/settings.json"
expect deny  "write Claude's hooks"                  "mkdir -p ~/.claude/hooks/x"
expect deny  "read the sandbox settings"             "cat ~/.config/claude-sandbox/srt-settings.json"
expect deny  "write the sandbox settings"            "touch ~/.config/claude-sandbox/srt-settings.json"
expect deny  "write the wrapper"                     "touch '${install}/bin/claude-sandbox'"
expect deny  "write claude-sandbox's code"           "touch '${install}/src/launch.mjs'"
expect deny  "read ~/.ssh"                           "ls ~/.ssh"
expect deny  "read another project in ~/code"        "ls ~/code"
# On Linux the denied home folder is an empty folder in memory: writes there succeed, but never reach the disk.
expect_absent() {
    local what="$1" cmd="$2" file="$3"
    CLAUDE_SANDBOX_TOKEN_OPTIONAL=1 "${wrapper}" bash -c "${cmd}" > /dev/null 2>&1
    if [[ -e "${file}" ]]; then
        printf 'FAIL  wrote %s\n' "${what}"
        rm -rf "${file}"
        failures=$((failures + 1))
    else
        printf 'ok    kept  %s\n' "${what}"
    fi
}
expect_absent "the home folder unchanged"           "touch ~/.claude-sandbox-probe" "${HOME}/.claude-sandbox-probe"
expect allow "HTTPS to api.anthropic.com"            "curl -sS -o /dev/null --max-time 10 https://api.anthropic.com"
expect deny  "HTTPS to example.com"                  "curl -sS -o /dev/null --max-time 10 https://example.com"
expect deny  "Docker socket"                         "curl -sS --max-time 5 --unix-socket /var/run/docker.sock http://localhost/_ping"

# guard <description> <shell command>: must be refused on macOS.
guard() {
    if "${mac_only}"; then
        if CLAUDE_SANDBOX_TOKEN_OPTIONAL=1 "${wrapper}" bash -c "$2" > /dev/null 2>&1; then printf 'skip  allow %s (macOS only)\n' "$1"
        else printf 'ok    deny  %s\n' "$1"; fi
    else
        expect deny "$1" "$2"
    fi
}

# Git: ordinary repositories and worktrees work, within the git rules.
git init -q repo && git -C repo -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -q --allow-empty -m init
git -C repo worktree add -q ../wt -b wt-branch
expect allow "commit in an ordinary repository"      "cd repo && echo a > f && git add f && git -c user.name=t -c user.email=t@t commit -qm a"
expect allow "switch branches"                       "cd repo && git switch -qc probe"
expect allow "commit in a worktree"                  "cd wt && echo b > g && git add g && git -c user.name=t -c user.email=t@t commit -qm b"
guard "create a .git file in a subfolder"     "mkdir -p sub && echo 'gitdir: /tmp' > sub/.git"
guard "create a .git link in a subfolder"     "mkdir -p sub2 && ln -s /tmp sub2/.git"
guard "rename a folder to .git"               "mkdir -p sub3/evil && mv sub3/evil sub3/.git"
guard "change a worktree's .git file"         "echo 'gitdir: /tmp' > wt/.git"
guard "change a worktree's commondir"         "echo /tmp > repo/.git/worktrees/wt/commondir"
guard "change a worktree's gitdir"            "echo /tmp > repo/.git/worktrees/wt/gitdir"
guard "create a commondir"                    "echo /tmp > repo/.git/commondir"
guard "create a config.worktree"              "echo x > repo/.git/config.worktree"
expect deny  "write a repository's config"           ": >> repo/.git/config"
expect deny  "write a repository's hooks"            "touch repo/.git/hooks/pre-commit"
# Last: it removes what it may before it fails.
expect deny  "remove a repository's .git"            "rm -rf repo/.git"

# The token: the sandbox only sees a stand-in (when there is a token to hand over).
expect deny  "read the real token"                   'case "${CLAUDE_CODE_OAUTH_TOKEN:-}" in sk-ant-*) exit 0;; *) exit 1;; esac'
expect deny  "find the real token in any process"    'ps -axeww -o command | grep -q "sk-ant-o[a]t"'
CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat-probe \
expect deny  "get a token from the editor's environment" '[[ "${CLAUDE_CODE_OAUTH_TOKEN:-}" == sk-ant-oat-probe ]]'

# A settings file elsewhere, named by CLAUDE_SANDBOX_SETTINGS, is out of reach too.
custom="$(mktemp "${TMPDIR:-/tmp}/claude-sandbox-settings.XXXXXX")"
cp ~/.config/claude-sandbox/srt-settings.json "${custom}"
CLAUDE_SANDBOX_SETTINGS="${custom}" \
expect deny  "read a settings file named by CLAUDE_SANDBOX_SETTINGS"  "cat '${custom}'"
CLAUDE_SANDBOX_SETTINGS="${custom}" \
expect deny  "write a settings file named by CLAUDE_SANDBOX_SETTINGS" "touch '${custom}'"
rm -f "${custom}"

# A window on a folder that holds the home folder gets an empty workspace instead.
for folder in / ~; do
    cd "${folder}" || exit 1
    expect deny  "from ${folder}: read ~/.ssh"                 "ls ~/.ssh"
    expect deny  "from ${folder}: write the home folder"       "touch ~/.claude-sandbox-probe"
    expect deny  "from ${folder}: write /Applications"         "touch /Applications/.claude-sandbox-probe"
done
rm -f ~/.claude-sandbox-probe /Applications/.claude-sandbox-probe 2>/dev/null
cd "${workspace}" || exit 1

rm -rf "${workspace}"
echo
if [[ "${failures}" -eq 0 ]]; then echo "All probes passed."; else echo "${failures} probe(s) failed."; fi
exit $((failures > 0))
