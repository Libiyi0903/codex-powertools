#!/bin/sh
# Ubuntu source checks for a local checkout or an unprivileged CI runner.
set -eu
umask 077
if [ "$(uname -s)" != Linux ] || [ "$(uname -m)" != x86_64 ] || [ "$(id -u)" = 0 ]; then
    echo '请在 Ubuntu x64 下使用普通用户运行，不要使用 sudo。' >&2
    exit 3
fi
cd -P -- "$(dirname -- "$0")/../.."
case "$PWD" in /mnt/hgfs|/mnt/hgfs/*) echo '请先将源码放在 Ubuntu 本机目录。' >&2; exit 3 ;; esac
node=$(command -v node || :)
case "$node" in /*) ;; *) echo '请先将 Node.js 24.x 加入 PATH。' >&2; exit 3 ;; esac
if [ ! -x /usr/bin/git ] || [ ! -x /usr/bin/python3 ]; then
    echo '需要系统 Git 和 Python 3.10 或更高版本。' >&2
    exit 3
fi
if [ ! -f node_modules/typescript/bin/tsc ] || [ ! -f node_modules/@types/node/package.json ]; then
    echo '请先在项目根目录执行 npm ci --ignore-scripts --no-audit --no-fund 安装测试依赖。' >&2
    exit 3
fi

# No desktop session, paired feed, account, Git credentials or daily profiles.
work=$(mktemp -d /tmp/powertools-ubuntu-check.XXXXXXXX)
trap 'rmdir -- "$work" || echo "测试临时目录非空，已保留 $work" >&2' EXIT
isolated() {
    env -i HOME="$work" TMPDIR="$work" CODEX_HOME="$work/codex" \
        XDG_DATA_HOME="$work/data" XDG_CONFIG_HOME="$work/config" XDG_STATE_HOME="$work/state" \
        PATH="$(dirname -- "$node"):/usr/bin:/bin" LANG=C.UTF-8 "$@"
}

isolated /usr/bin/python3 -I -B -c 'import sys
if sys.version_info < (3, 10): sys.exit("需要 Python 3.10 或更高版本。")'
isolated "$node" -e 'if (process.versions.node.split(".")[0] !== "24") {
  console.error("请使用 Node.js 24.x 运行 Ubuntu 桌面测试。"); process.exit(3);
}'
isolated "$node" node_modules/typescript/bin/tsc --noEmit
isolated /usr/bin/python3 -I -B -m unittest discover -s tests/linux -p 'test_*.py'
# cli.sh includes linux-install and linux-desktop, and runs a CLI install plan.
isolated /bin/sh tests/linux/cli.sh
isolated "$node" --test --test-concurrency=2 \
    tests/unit/linux-account-source.test.ts \
    tests/integration/linux-handover.test.ts tests/integration/linux-inbox.test.ts \
    tests/integration/linux-lifecycle.test.ts tests/integration/linux-private-pipe.test.ts \
    tests/integration/linux-session.test.ts tests/integration/linux-sidebar.test.ts \
    tests/integration/ubuntu-feed.test.ts tests/integration/ubuntu-watch.test.ts
