#!/bin/sh
# Linux source install. Keep the caller's PATH and working directory intact.
set -eu
if [ "$(uname -s)" != Linux ] || [ "$(uname -m)" != x86_64 ] || [ "$(id -u)" = 0 ]; then
    echo '请在 Ubuntu 22.04 x64 中用普通用户运行，不要使用 sudo。' >&2
    exit 3
fi

root=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd -P)
node=$(command -v node || :)
case "$node" in
    /*) ;;
    *) echo '未找到 Node.js，请先自行安装 Node.js 24.x 的最新补丁版并检查 PATH。' >&2; exit 3 ;;
esac
if ! "$node" --input-type=module -e '
    import { zstdDecompressSync } from "node:zlib";
    import { DatabaseSync } from "node:sqlite";
    import { Worker } from "node:worker_threads";
    if (process.platform !== "linux" || process.arch !== "x64" ||
        Number(process.versions.node.split(".")[0]) < 24 ||
        typeof import.meta.main !== "boolean" || !process.features.typescript ||
        ![zstdDecompressSync, DatabaseSync, Worker].every(x => typeof x === "function")) process.exit(1);
' 2>/dev/null; then
    echo '需要 Linux x64 Node.js 24+，支持直接执行 TypeScript、import.meta.main、SQLite、Zstandard 和 Worker。请自行检查 Node.js 版本。' >&2
    exit 3
fi
exec "$node" "$root/scripts/codex-pt.ts" install "$@"
