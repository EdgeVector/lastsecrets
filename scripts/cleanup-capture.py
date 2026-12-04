#!/usr/bin/env python3
"""Create or remove only an inode-bound capture directory in its selected CI app temp folder."""
import argparse
import json
import os
from pathlib import Path
import shutil
import stat
import tempfile

if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("LASTDB_DEV_ACTIVE") != "1":
    raise SystemExit("Use the generated CI dev session")
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("action", choices=("create", "remove"))
parser.add_argument("--parent", type=Path, required=True)
parser.add_argument("--path", type=Path)
parser.add_argument("--device", type=int)
parser.add_argument("--inode", type=int)
args = parser.parse_args()
parent = args.parent.resolve(strict=True)
if args.action == "create":
    path = Path(tempfile.mkdtemp(prefix="lastsecrets-capture.", dir=parent))
    info = path.lstat()
    print(json.dumps({"path": str(path), "parent": str(parent), "device": info.st_dev, "inode": info.st_ino}))
else:
    path = args.path
    if path is None or args.device is None or args.inode is None:
        raise SystemExit("Supply the exact owned path, device and inode")
    info = path.lstat()
    if (path.is_symlink() or not stat.S_ISDIR(info.st_mode) or path.resolve() != path
            or path.parent != parent or not path.name.startswith("lastsecrets-capture.")
            or info.st_uid != os.getuid() or info.st_dev != args.device or info.st_ino != args.inode):
        raise SystemExit("Owned capture directory changed; retaining it")
    shutil.rmtree(path)
    if os.path.lexists(path):
        raise SystemExit("Owned capture directory remains")
    print("Owned capture directory removed")
