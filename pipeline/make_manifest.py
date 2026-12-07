#!/usr/bin/env python3
"""Writes manifest.json for a build: version, and size + SHA-256 of each file.

Usage: make_manifest.py VERSION OUTPUT.json FILE [FILE ...] [--counts COUNTS.json]
The phone reads it to decide what to download and to check the files.
"""
import hashlib
import json
import os
import sys
from datetime import datetime, timezone


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def manifest(version, files, counts=None, built_at=None):
    return {
        "schema": 1,
        "version": version,
        "builtAt": built_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "files": [
            {"name": os.path.basename(p), "bytes": os.path.getsize(p), "sha256": sha256(p)} for p in files
        ],
        "poiCounts": counts or {},
    }


if __name__ == "__main__":
    args = sys.argv[1:]
    counts = None
    if "--counts" in args:
        i = args.index("--counts")
        with open(args[i + 1], encoding="utf-8") as f:
            counts = json.load(f)
        del args[i:i + 2]
    if len(args) < 3:
        sys.exit(__doc__)
    version, output, files = args[0], args[1], args[2:]
    with open(output, "w", encoding="utf-8") as f:
        json.dump(manifest(version, files, counts), f, indent=2, sort_keys=True)
        f.write("\n")
