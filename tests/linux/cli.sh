#!/bin/sh
# Isolated Ubuntu CLI checks. No real account, desktop or package feed required.
set -eu
umask 077
if [ "$(uname -s)" != Linux ] || [ "$(uname -m)" != x86_64 ] || [ "$(id -u)" = 0 ]; then
    echo '请在 Robot 的 Ubuntu x64 普通用户终端运行。' >&2
    exit 3
fi
cd -P -- "$(dirname -- "$0")/../.."
case "$PWD" in /mnt/hgfs|/mnt/hgfs/*) echo '请先将源码解压到 Ubuntu 本机私有目录。' >&2; exit 3 ;; esac
node=$(command -v node || :)
case "$node" in /*) ;; *) echo '未找到 Node.js 24+，没有安装任何依赖。' >&2; exit 3 ;; esac
if [ ! -x /usr/bin/git ]; then echo '未找到系统 Git，未安装任何依赖。' >&2; exit 3; fi
work=$(mktemp -d /tmp/powertools-cli-check.XXXXXXXX)
trap 'rmdir -- "$work" || echo "测试临时目录非空，已保留。" >&2' EXIT
isolated() {
    env -i HOME="$work" TMPDIR="$work" CODEX_HOME="$work/isolated" XDG_STATE_HOME="$work/state" \
        PATH="$(dirname -- "$node"):/usr/bin:/bin" LANG=C.UTF-8 "$@"
}
isolated "$node" --version
isolated /usr/bin/git --version
isolated /bin/sh ./install.sh --cli --no-statusline --plan
isolated "$node" --test --test-concurrency=2 \
    tests/unit/cli-queries.test.ts tests/unit/statusline.test.ts tests/unit/linux-desktop.test.ts \
    tests/integration/cli-git.test.ts tests/integration/cli-usage.test.ts \
    tests/integration/linux-install.test.ts tests/integration/statusline-config.test.ts \
    tests/integration/statusline-entry.test.ts tests/integration/statusline.test.ts
