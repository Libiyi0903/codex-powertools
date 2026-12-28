"""Build the optional paired Ubuntu desktop archive from an explicit allowlist. No Git or credentials."""
from pathlib import Path
import argparse
import runpy
import gzip
import hashlib
import io
import json
import tarfile

ROOT = Path(__file__).resolve().parents[2]
runtime = runpy.run_path(str(Path(__file__).with_name("ubuntu-runtime.py")))
files = runtime["files"]


def build(root, out, key=None):
    original = dict(files(root))
    members = runtime["package"](original, key)
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        for name, raw in members.items():
            entry = tarfile.TarInfo(name)
            entry.size = len(raw)
            entry.mode = 0o600
            archive.addfile(entry, io.BytesIO(raw))
    if original != dict(files(root)):
        raise ValueError("Source changed, rebuild")
    data = gzip.compress(stream.getvalue(), mtime=0)
    digest = hashlib.sha256(data).hexdigest()
    source = Path(__file__).with_name("linux-trial.py").read_bytes()
    bootstrap = source.replace(b"@ARCHIVE_SHA256@", digest.encode())
    if bootstrap == source:
        raise ValueError("Missing package digest")
    code = hashlib.sha256(bootstrap).hexdigest()
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    for name, content in (("desktop-" + digest[:12] + ".tar.gz", data),
                          ("install-" + code[:12] + ".py", bootstrap)):
        target = out / name
        if not target.exists():
            with target.open("xb") as f:
                f.write(content)
        if target.is_symlink() or target.read_bytes() != content:
            raise ValueError("Output conflict")
    print(json.dumps(dict(archive=digest, installer=code, members=len(members))))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("out", type=Path)
    parser.add_argument("--ubuntu-key")
    args = parser.parse_args()
    build(ROOT, args.out, args.ubuntu_key)
