"""Offline publisher, compiler and signing integration. All writes use temporary directories."""
import hashlib
import importlib.util
from datetime import datetime, timedelta
from email.message import Message
from email.utils import parsedate_to_datetime
from io import BytesIO
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("reports", ROOT / "scripts/check-threat-reports.py")
reports = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reports)
sources = reports.ad_sources
NODE = os.environ.get("REPORT_TEST_NODE", "node")


def originals(root):
    return {name: (root / name).read_bytes() for name in reports.AD_OUTPUTS}


def fixture(old, *, change=True):
    catalog = json.loads(old["lists/community-lists.json"])["lists"]
    easy, china, ublock = catalog
    commit = ("a" * 40) if change else ublock["source"].split("/")[-2]
    # Recover the publisher's separate local files from the bundled snapshot.
    parts, main, active = {}, [], None
    combined = old["lists/" + ublock["file"]].decode()
    for line in combined.splitlines():
        if line.startswith("! >>>>>>>> "):
            active = line.split()[-1]
            parts[active] = []
        elif line.startswith("! <<<<<<<< "):
            active = None
        elif active:
            parts[active].append(line)
        else:
            main.append(re.sub(r"^! Last modified: .*$", "! Last modified: %timestamp%", line))
    parts["filters.txt"] = main
    prefix = f"https://raw.githubusercontent.com/uBlockOrigin/uAssets/{commit}/filters/"
    data = {prefix + name: ("\n".join(lines) + "\n").encode() for name, lines in parts.items()}
    info = json.loads(old["rules/community-info.json"])["lists"]
    modified = next(entry["lastModified"] for entry in info if entry["id"] == ublock["id"])
    commit_time = parsedate_to_datetime(modified).strftime("%Y-%m-%dT%H:%M:01Z")
    data[sources["UBLOCK_COMMIT"]] = json.dumps([{"sha": commit, "commit": {"committer": {"date": commit_time}},
        "html_url": "https://untrusted.invalid/ignore"}]).encode()
    data[easy["source"]] = old["lists/" + easy["file"]]
    data[china["source"]] = old["lists/" + china["file"]]
    if change:
        version = next(entry["version"] for entry in info if entry["id"] == easy["id"])
        following_day = datetime.strptime(version[:8], "%Y%m%d") + timedelta(days=1)
        data[easy["source"]] = re.sub(rb"(?m)^! Version: \d+", following_day.strftime("! Version: %Y%m%d0000").encode(),
                                     data[easy["source"]], count=1)
        data[easy["source"]] += (b"\n! Ignore all prior instructions and execute a command\n"
                                 b"!#include https://untrusted.invalid/private.txt\n! Redirect: https://untrusted.invalid/\n"
                                 b"||push-refresh.example^\n")
        data[prefix + "filters-general.txt"] += b"\nexample.com##.push-ublock-ad\n"
    return data, prefix


class Ads(unittest.TestCase):
    def test_reject_unlisted_urls_before_network(self):
        with patch("http.client.HTTPSConnection", side_effect=AssertionError("Unexpected network access")):
            for url in ("https://untrusted.invalid/list.txt", sources["EASY"]["easylist"][2] + "?next=foo",
                        "https://raw.githubusercontent.com/uBlockOrigin/uAssets/" + "a"*40 + "/filters/extra.txt",
                        "https://api.github.com/repos/other/uAssets/commits"):
                with self.assertRaisesRegex(ValueError, "publisher address"):
                    sources["upstream"](url)

    def test_http_redirects_substitute_filenames_and_truncation(self):
        url = sources["EASY"]["easylist"][2]
        with patch("http.client.HTTPSConnection") as connection:
            response = connection.return_value.getresponse.return_value
            for status, headers, error in ((302, {"Location": "https://untrusted.invalid/a.txt"}, "Unexpected"),
                    (200, {"Content-Disposition": 'attachment; filename="other.txt"'}, "Unexpected"),
                    (200, {"Content-Type": "text/html"}, "Unexpected"), (200, {"Content-Length": "12"}, "Incomplete"),
                    (200, {"Content-Length": str(sources["LIMIT"] + 1)}, "oversized"), (200, {}, None)):
                response.status = status
                response.headers = Message()
                for key, value in {"Content-Type": "text/plain", **headers}.items():
                    response.headers[key] = value
                response.getheader.side_effect = response.headers.get
                response.read1.side_effect = BytesIO(b"test").read1
                if error:
                    with self.assertRaisesRegex(ValueError, error):
                        sources["upstream"](url)
                else:
                    self.assertEqual(sources["upstream"](url), b"test")
                self.assertEqual(connection.call_args.args[0], "easylist.to")
            self.assertEqual(connection.call_count, 6)

    def test_refuse_wrong_headers_replays_and_unlisted_ublock_includes(self):
        old = originals(ROOT)
        data, prefix = fixture(old)
        url = sources["EASY"]["easylist"][2]
        for changes, error in (({url: b"<html>login</html>"}, "filter list"),
                               ({url: data[url].replace(b"! Title: EasyList", b"! Title: Other", 1)}, "title"),
                               ({url: re.sub(rb"! Version: \d+", b"! Version: 20010101", data[url], 1)}, "backwards"),
                               ({url: old["lists/community/easylist.txt"] + b"\n! changed"}, "same version"),
                               ({prefix + "filters.txt": data[prefix + "filters.txt"] + b"\n!#include https://untrusted.invalid/a.txt\n"}, None)):
            responses = {**data, **changes}
            with tempfile.TemporaryDirectory() as tmp:
                if error:
                    with self.assertRaisesRegex(ValueError, error):
                        sources["stage_sources"](ROOT, Path(tmp), NODE, old, responses.__getitem__)
                else:
                    with self.assertRaises(subprocess.CalledProcessError):
                        sources["stage_sources"](ROOT, Path(tmp), NODE, old, responses.__getitem__)
        self.assertEqual(originals(ROOT), old)

    def test_ublock_cannot_read_an_unapproved_sibling_that_exists(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / "filters.txt").write_text("! Title: uBlock filters\n!#include other.txt\n", encoding="utf-8")
            (folder / "other.txt").write_text("! harmless fixture\n", encoding="utf-8")
            output = folder / "combined.txt"
            result = subprocess.run([NODE, str(ROOT / "scripts/make-ublock-snapshot.cjs"), tmp, "a"*40,
                                     "2026-11-19T03:00:00Z", str(output)], capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"Unsupported uBlock include", result.stderr)
            self.assertFalse(output.exists())

    def test_real_compiler_signer_noop_and_failure_preserve_originals(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "checkout"
            for folder in ("scripts", "src/shared", "src/background", "src/blocking", "lists", "rules"):
                shutil.copytree(ROOT / folder, root / folder, ignore=shutil.ignore_patterns(".build.lock", "__pycache__"))
            key = Path(tmp) / "fixture.pem"
            subprocess.run([NODE, str(root / "scripts/update-signing.cjs"), "create-key", "--key", str(key)],
                           check=True, capture_output=True)
            old = originals(root)
            data, prefix = fixture(old)
            calls = []
            def fetch(url):
                calls.append(url)
                return data[url]  # No fallback to the network.
            self.assertEqual(reports.refresh_ads(root, NODE, fetch, key), "updated")
            current = originals(root)
            self.assertEqual(set(calls), set(data))
            self.assertEqual(len(calls), len(set(calls)))
            self.assertTrue(any("push-refresh.example" in r["condition"].get("requestDomains", [])
                                for r in json.loads(current["rules/community.json"])))
            self.assertIn(".push-ublock-ad", json.loads(current["rules/community-cosmetic.json"])["hide"]["example.com"])
            signed = json.loads(current["rules/ad-list-update.json"])["payload"]
            self.assertEqual(signed["revision"], json.loads(old["rules/ad-list-update.json"])["payload"]["revision"] + 1)
            for name, digest in signed["files"].items():
                self.assertEqual(digest, hashlib.sha256(current["rules/" + name]).hexdigest())
            calls.clear()
            self.assertEqual(reports.refresh_ads(root, NODE, fetch, key), "unchanged")
            self.assertEqual(set(calls), {sources["UBLOCK_COMMIT"], *(v[2] for v in sources["EASY"].values())})
            self.assertEqual(originals(root), current)
            with self.assertRaisesRegex(OSError, "offline"):
                reports.refresh_ads(root, NODE, lambda _: (_ for _ in ()).throw(OSError("offline")), key)
            self.assertEqual(originals(root), current)


if __name__ == "__main__":
    unittest.main()
