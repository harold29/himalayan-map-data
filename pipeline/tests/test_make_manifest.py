import hashlib
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import make_manifest  # noqa: E402


class ManifestTests(unittest.TestCase):
    def test_lists_size_and_hash(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "pois.sqlite")
            with open(path, "wb") as f:
                f.write(b"hello")
            m = make_manifest.manifest("2026-12-07", [path], {"fuel": 2}, built_at="2026-12-07T06:00:00Z")
        self.assertEqual(m["version"], "2026-12-07")
        self.assertEqual(m["schema"], 1)
        self.assertEqual(m["files"], [{
            "name": "pois.sqlite", "bytes": 5, "sha256": hashlib.sha256(b"hello").hexdigest(),
        }])
        self.assertEqual(m["poiCounts"], {"fuel": 2})


if __name__ == "__main__":
    unittest.main()
