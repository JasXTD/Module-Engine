"""Offline publisher discovery and signed-list preparation tests. No indicator is resolved."""
import importlib.util
import base64
import hashlib
import io
import json
import os
import runpy
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from email.message import Message
from pathlib import Path
from unittest.mock import patch
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("reports", ROOT / "scripts/check-threat-reports.py")
reports = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reports)
TODAY = date(2026, 12, 1)
PP = "https://www.proofpoint.com/us/blog/threat-insight/"
VX = "https://www.volexity.com/blog/2026/11/18/fixture-report/"
PP_INDEX = "https://www.proofpoint.com/us/sitemap.xml"
VX_INDEX = "https://www.volexity.com/post-sitemap.xml"
SUFFIXES = {"com", "net", "co.uk", "workers.dev", "*.ck", "!www.ck"}


def article(body, published="2026-11-18"):
    return ('<meta property="article:published_time" content="' + published + 'T12:00:00Z">' + body).encode()


def table(rows, headers=("Indicator", "Type", "Description", "First Seen")):
    def tr(items, tag):
        return "<tr>" + "".join("<" + tag + ">" + escape(item) + "</" + tag + ">" for item in items) + "</tr>"
    return "<table>" + tr(headers, "th") + "".join(tr(row, "td") for row in rows) + "</table>"


def urlset(rows, index=False):
    tag, child = ("sitemapindex", "sitemap") if index else ("urlset", "url")
    return ('<' + tag + ' xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
            "".join(f"<{child}><loc>{escape(url)}</loc><lastmod>{stamp}</lastmod></{child}>" for url, stamp in rows) +
            "</" + tag + ">").encode()


def sites(pp_rows, reports_by_url, vx_rows=None):
    payloads = {PP_INDEX: urlset([(PP_INDEX + "?page=1", "")], True), PP_INDEX + "?page=1": urlset(pp_rows),
                VX_INDEX: urlset(vx_rows if vx_rows is not None else [(VX, "2026-11-01")]), **reports_by_url}
    requests = []
    def fetch(url, publisher, index):
        requests.append(url)
        if not (reports.index_url(url, publisher) if index else reports.article_url(url, publisher)):
            raise AssertionError("Unexpected network request")
        value = payloads[url]
        if isinstance(value, Exception):
            raise value
        return value
    return fetch, requests


def base(day=TODAY):
    stamp = (day - timedelta(days=10)).isoformat()
    return {"schemaVersion": 1, "reviewKind": "passive-dated-threat-reports",
            "reviewedOn": (day-timedelta(days=2)).isoformat(), "maxAgeDays": 180,
            "sources": [{"id": "older", "publisher": "Volexity", "url": VX, "publishedOn": stamp}],
            "domains": [{"host": "prior-fixture.net", "match": "exact", "sourceId": "older", "observedOn": stamp,
                         "role": "malware-c2", "section": "Dated earlier report"}]}


class Intake(unittest.TestCase):
    def test_typed_table_preserves_dates_and_exact_hosts(self):
        rows = [("first-fixture[.]net", "Domain", "BlueMoon exploit delivery domain", "November 2026"),
                ("other-fixture[.]net", "Hostname", "ShadowPad C&C hostname", "November 17, 2026")]
        published, accepted, unresolved = reports.inspect_article(article(table(rows)), "Proofpoint", TODAY, SUFFIXES)
        self.assertEqual(published, "2026-11-18")
        self.assertEqual([(r["host"], r["role"], r["observedOn"], r["match"]) for r in accepted], [
            ("first-fixture.net", "exploit-delivery", "2026-11", "exact"),
            ("other-fixture.net", "malware-c2", "2026-11-17", "exact")])
        self.assertEqual(unresolved, [])
        actor_table = table([("stage-fixture[.]net", "Hostname", "TA412 BlueMoon exploit page", "November 2026")])
        markup = actor_table.replace("<table>", '<table><tr><td colspan="4">TA412</td></tr>')
        _, accepted, _ = reports.inspect_article(article(markup), "Proofpoint", TODAY, SUFFIXES)
        self.assertEqual(accepted[0]["section"], "TA412, Indicator table, first seen")
        self.assertEqual(accepted[0]["role"], "exploit-delivery")

    def test_incomplete_qualified_shared_and_hidden_indicators_never_activate(self):
        host = "passive-fixture[.]net"
        rows = [(host, "Domain", label, "November 2026") for label in
                ("possible C2 domain", "NOT C2", "Formerly C2", "legitimate host", "registrar", "LAB C2", "C2 domain (sinkholed)")]
        rows += [(value, "Domain", "C2 server", "November 2026") for value in
                 ("workers.dev", "co.uk", "x.ck", "example.org", "raw.githubusercontent.com", "docs.google.com",
                  "www.volexity.com", "127.0.0.1", "*.widget.net", "hxxps://site.net/path", "a@site.net")]
        rows += [(host, "URL", "malware delivery", "November 2026"), (host, "Domain", "C2", "May 2026"),
                 (host, "Domain", "C2", "2026-11-20")]
        yes = [(host, "Domain", "malware delivery", "November 2026")]
        markup = (table(rows) + table(yes, ("Indicator", "Type", "Description", "Registration Date")) +
                  table([(*yes[0], "withdrawn")], ("Indicator", "Type", "Description", "First Seen", "Status")) +
                  "<div hidden><div>" + table(yes) + "</div></div><template>" + table(yes) + "</template>")
        _, accepted, unresolved = reports.inspect_article(article(markup), "Proofpoint", TODAY, SUFFIXES)
        self.assertFalse(accepted)
        self.assertIn("passive-fixture.net", unresolved)

    def test_retractions_and_example_indicators_are_queued_only_for_review(self):
        row = ("table-fixture[.]net", "Domain", "C2 server", "2026-11-15")
        for caution in ("We withdraw the earlier attribution.", "This domain has since been sinkholed.",
                        "The indicators below are for training purposes only."):
            _, accepted, unresolved = reports.inspect_article(article(table([row]) + "<p>" + caution + "</p>"),
                                                               "Proofpoint", TODAY, SUFFIXES)
            self.assertFalse(accepted)
            self.assertEqual(unresolved, ["table-fixture.net"])
        markup = ("<pre>" + table([row]) + "</pre><ul><li>list-fixture[.]net</li></ul>"
                  "<pre hidden>hidden-fixture[.]net</pre><script>script-fixture[.]net</script>")
        _, accepted, unresolved = reports.inspect_article(article(markup), "Proofpoint", TODAY, SUFFIXES)
        self.assertFalse(accepted)
        self.assertEqual(unresolved, ["list-fixture.net", "table-fixture.net"])
        _, accepted, unresolved = reports.inspect_article(article("<h2>False positives</h2>" + table([row])), "Proofpoint", TODAY, SUFFIXES)
        self.assertFalse(accepted)
        self.assertEqual(unresolved, ["table-fixture.net"])

    def test_volexity_prose_requires_explicit_dated_observation(self):
        _, accepted, unresolved = reports.inspect_article(article(
            "<p>On November 12, 2026, Volexity observed narrative-fixture[.]net serving malware.</p>"
            "<p>Another-fixture[.]net was registered on November 12, 2026.</p>"), "Volexity", TODAY, SUFFIXES)
        self.assertEqual([(r["host"], r["observedOn"]) for r in accepted], [("narrative-fixture.net", "2026-11-12")])
        self.assertIn("another-fixture.net", unresolved)
        indicators = table([("Domain", "first-fixture[.]net", "UTA0555", "C2 and exploit hosting"),
                            ("Domain", "other-fixture[.]net", "UTA0555", "backdoor C2")],
                           ("Type", "Indicator", "Actor", "Description"))
        markup = indicators + "<p>On November 13, 2026, we observed connections to first-fixture[.]net.</p>"
        _, accepted, unresolved = reports.inspect_article(article(markup), "Volexity", TODAY, SUFFIXES)
        self.assertEqual([(r["host"], r["observedOn"], r["role"]) for r in accepted], [("first-fixture.net", "2026-11-13", "exploit-delivery")])
        self.assertEqual(unresolved, ["other-fixture.net"])
        with self.assertRaises(ValueError):
            reports.inspect_article(b"<html>Challenge</html>", "Proofpoint", TODAY, SUFFIXES)

    def test_source_boundary_rejects_other_hosts_paths_redirects_and_text_files(self):
        for url in [PP + "report%2ETxT", PP + "report.txt?format=html", PP + "../login", PP + "report?x",
                    PP.replace("www.proofpoint.com", "www.proofpoint.com.evil.test") + "slug",
                    PP.replace("https://", "https://user@") + "slug"]:
            with self.subTest(url=url), self.assertRaises(ValueError):
                reports.download(url, "Proofpoint")
        for status, media, disposition, length in [(302, "text/html", "", 1), (200, "text/plain", "", 1),
                (200, "text/html", "attachment; filename*=UTF-8''guide%2ETxT", 1),
                (200, "text/html", 'attachment; filename="report.html"; filename*=UTF-8' + "''guide%2Etxt", 1),
                (200, "text/html", "", 4000000)]:
            headers = Message()
            headers["Content-Type"] = media
            headers["Content-Disposition"] = disposition
            with patch.object(reports.http.client, "HTTPSConnection") as connect:
                response = connect.return_value.getresponse.return_value
                response.status, response.headers = status, headers
                response.getheader.side_effect = lambda name, default=None: str(length) if name == "Content-Length" else default
                with self.assertRaises(ValueError):
                    reports.download(PP + "fixture", "Proofpoint")
                response.read.assert_not_called()
                response.read1.assert_not_called()
                self.assertEqual(connect.call_count, 1)
        with self.assertRaises(ValueError):
            reports.discover(lambda *args: urlset([("https://untrusted.invalid/index.xml", "")], True))
        with self.assertRaises(ValueError):
            reports.discover(lambda *args: b'<!DOCTYPE any><urlset/>')
        headers = Message()
        headers["Content-Location"] = "/attachments/report%2ETxT?v=1"
        self.assertTrue(reports.text_attachment(headers))

    def test_incomplete_publisher_response_is_retried(self):
        headers = Message()
        headers["Content-Type"] = "text/html"
        with patch.object(reports.http.client, "HTTPSConnection") as connect:
            response = connect.return_value.getresponse.return_value
            response.status, response.headers = 200, headers
            response.getheader.side_effect = lambda name, default=None: "1000" if name == "Content-Length" else default
            response.read1.side_effect = [article("<p>Partial report</p>"), b""]
            with self.assertRaisesRegex(ValueError, "Incomplete publisher response"):
                reports.download(PP + "fixture", "Proofpoint")
            connect.return_value.close.assert_called_once()

    def test_index_baseline_new_backdated_links_and_revision_retries(self):
        url = PP + "new-report"
        old = PP + "previous"
        old_index = [(old, "2026-10-01"), (PP + "attachment.TXT", "2026-12-01")]
        fetch, requested = sites(old_index, {})
        candidate, first, summary = reports.scan(base(), None, TODAY, SUFFIXES, fetch)
        self.assertIsNone(candidate)
        self.assertEqual(summary["indexed"], {"Proofpoint": 1, "Volexity": 1})
        self.assertEqual(requested, [PP_INDEX, PP_INDEX + "?page=1", VX_INDEX])
        row = ("new-fixture[.]net", "Domain", "malware delivery", "2026-11-17")
        fetch, _ = sites(old_index + [(url, "2026-11-18")], {url: article(table([row]))})
        candidate, second, summary = reports.scan(base(), first, TODAY, SUFFIXES, fetch)
        self.assertEqual(summary["changedHosts"], ["new-fixture.net"])
        self.assertEqual(candidate["domains"][0], base()["domains"][0])
        self.assertEqual(candidate["reviewedOn"], "2026-12-01")
        candidate2, _, repeat = reports.scan(candidate, second, TODAY, SUFFIXES, fetch)
        self.assertIsNone(candidate2)
        self.assertEqual(repeat["checked"], [])
        fetch, _ = sites(old_index + [(url, "2026-12-01")], {url: OSError("offline")})
        result, failed, summary = reports.scan(candidate, second, TODAY, SUFFIXES, fetch)
        self.assertIsNone(result)
        self.assertIn(url, summary["retry"])
        self.assertEqual(second["seen"][url], failed["seen"][url])
        fetch, _ = sites(old_index + [(url, "2026-12-01")], {url: article(table([row]))})
        result, retried, summary = reports.scan(candidate, failed, TODAY, SUFFIXES, fetch)
        self.assertIsNone(result)
        self.assertEqual(summary["checked"], [url])
        self.assertFalse(retried["retry"])

    def test_new_observations_prune_expired_only_on_a_substantive_change(self):
        original = base()
        original["domains"][0]["observedOn"] = (TODAY - timedelta(days=180)).isoformat()
        self.assertEqual(reports.merge(original, [], TODAY), (None, [], [], {}))
        row = dict(host="fresh-fixture.net", role="malware-c2", match="exact", observedOn="2026-11", section="Indicators")
        catalog, changed, removed, _ = reports.merge(original, [(PP+"fresh", "Proofpoint", "2026-11-18", [row])], TODAY)
        self.assertEqual((changed, removed), (["fresh-fixture.net"], ["prior-fixture.net"]))
        self.assertEqual(len(catalog["sources"]), 1)

    def test_changed_publication_metadata_does_not_hold_up_another_report(self):
        url = PP + "good-report"
        row = ("good-fixture[.]net", "Domain", "C2 server", "2026-11-15")
        fetch, _ = sites([(url, TODAY.isoformat())], {url: article(table([row])), VX: article("<p>Changed metadata</p>")},
                         [(VX, TODAY.isoformat())])
        batch, state, result = reports.scan(base(), None, TODAY, SUFFIXES, fetch)
        self.assertEqual(result["changedHosts"], ["good-fixture.net"])
        self.assertIn("metadata conflicts", result["retry"][VX])
        self.assertNotIn(VX, state["seen"])
        self.assertEqual(batch["domains"][0], base()["domains"][0])

    def test_bounded_scan_preserves_backlog(self):
        items = [(PP + f"report-{n}", "2026-12-01") for n in range(25)]
        fetch, calls = sites(items, {url: article("<p>No domain indicators.</p>") for url, _ in items})
        _, state, summary = reports.scan(base(), None, TODAY, SUFFIXES, fetch)
        self.assertEqual((len(summary["checked"]), summary["remainingReports"]), (20, 5))
        _, _, summary = reports.scan(base(), state, TODAY, SUFFIXES, fetch)
        self.assertEqual((len(summary["checked"]), summary["remainingReports"]), (5, 0))
        self.assertEqual(len([url for url in calls if url.startswith(PP)]), 25)

    def test_undated_revisions_are_compared_by_content_without_starving_other_reports(self):
        urls = [(PP + f"page-{n:02}", "") for n in range(45)]
        pages = {url: article("<p>Research article.</p>") for url, _ in urls}
        fetch, calls = sites(urls, pages)
        state = None
        for _ in range(3):
            before = len(calls)
            _, state, _ = reports.scan(base(), state, TODAY, SUFFIXES, fetch)
            self.assertLessEqual(len(calls)-before, 23)  # three sitemap requests and at most 20 articles
        calls.clear()
        for _ in range(3):
            _, state, _ = reports.scan(base(), state, TODAY, SUFFIXES, fetch)
        self.assertEqual({u for u in calls if u.startswith(PP)}, set(pages))

    def test_duplicate_observations_and_overflow_preserve_current_hosts(self):
        original = base()
        row = {"host": "prior-fixture.net", "match": "exact", "role": "malware-c2",
               "observedOn": original["domains"][0]["observedOn"], "section": "Indicators"}
        self.assertIsNone(reports.merge(original, [(PP+"later-article", "Proofpoint", "2026-11-30", [row])], TODAY)[0])
        new = [{**row, "host": f"fixture-{i}.net"} for i in range(100)]
        catalog, changed, retired, waiting = reports.merge(original, [(PP+"later-article", "Proofpoint", "2026-11-30", new)], TODAY)
        self.assertEqual(len(changed), 99)
        self.assertEqual(len(catalog["domains"]), 100)
        self.assertFalse(retired)
        self.assertEqual(waiting, {PP+"later-article": {"fixture-99.net"}})
        self.assertEqual(len(original["domains"]), 1)

    def test_deferred_source_is_read_again_after_space_opens(self):
        original = base()
        for i in range(9):
            source = {**original["sources"][0], "id": f"prior-{i}", "url": PP + f"prior-{i}", "publisher": "Proofpoint"}
            host = {**original["domains"][0], "sourceId": source["id"], "host": f"prior-{i}.net"}
            original["sources"].append(source)
            original["domains"].append(host)
        original["domains"][-1]["observedOn"] = (TODAY - timedelta(days=179)).isoformat()
        url = PP + "new-source"
        row = ("waiting-fixture[.]net", "Domain", "malware delivery", "2026-11-16")
        fetch, calls = sites([(url, TODAY.isoformat())], {url: article(table([row]))})
        batch, state, first = reports.scan(original, None, TODAY, SUFFIXES, fetch)
        self.assertIsNone(batch)
        self.assertEqual(first["waitingForCapacity"], {url: 1})
        self.assertEqual(state["capacity"][url]["candidates"], ["waiting-fixture[.]net"])
        batch, state, second = reports.scan(original, state, TODAY + timedelta(days=1), SUFFIXES, fetch)
        self.assertEqual(second["changedHosts"], ["waiting-fixture.net"])
        self.assertEqual(second["retiredHosts"], ["prior-8.net"])
        self.assertEqual(len(batch["sources"]), 10)
        self.assertFalse(state["capacity"])
        self.assertEqual(calls.count(url), 2)


def copy_hook_files(root):
    for name in reports.HOOK_FILES:
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / name, target)


class OutgoingSecrets(unittest.TestCase):
    scanner = runpy.run_path(str(ROOT / "scripts/push_secrets.py"))

    def test_payloads_boundaries_and_redaction(self):
        inspect = self.scanner["inspect"]
        value = b"Ab2z7Fq9" * 2 + b"w6CDh4" * 4
        public = b"-----BEGIN PUBLIC KEY-----\n" + value
        dummy = b"https://user:password@example.test"
        safe = dummy + b"\n" + public + b"\n-----BEGIN PRIVATE KEY-----\n"
        safe += b"token: process.env.MODULE_ENGINE_MCP_TOKEN\ntoken = self$1$2.getToken();\n"
        inspect(io.BytesIO(safe), b"a" * 40, b"blob", len(safe))
        for sample in (b"api_key = '" + value + b"'", b"Authorization: Bearer " + value,
                       b"DB_PASSWORD='B!g#4-" + value + b"'", b"secret: " + b"AbCdEfGh" * 3 + b"XyZj",
                       b"-----BEGIN PRIVATE KEY-----\n" + value, b'{"d":"' + value * 2 + b'"}',
                       b"postgres://dev:" + value + b"@example.test", b"ghp_" + value,
                       b"https://" + b"user:password@real.example.com", b"sk-" + value):
            with self.subTest(prefix=sample[:3]):
                payload = dummy + b"\n" + b"x" * (65536 - len(dummy) - 6) + b"\n" + sample
                with self.assertRaisesRegex(ValueError, r"Git blob a{12}, line 3") as raised:
                    inspect(io.BytesIO(payload), b"a" * 40, b"blob", len(payload))
                self.assertNotIn(value.decode(), str(raised.exception))
        for name in (b"id_ed25519", b".env.local", b"backup.pfx"):
            tree = b"100644 " + name + b"\0" + bytes(20)
            with self.assertRaisesRegex(ValueError, "Git tree"):
                inspect(io.BytesIO(tree), b"a" * 40, b"tree", len(tree))

    def test_incomplete_input_blocks_but_empty_push_and_deletion_do_no_work(self):
        scan = self.scanner["check_outgoing"]
        scan(ROOT, "unused", [])
        scan(ROOT, "unused", [f"(delete) {'0' * 40} refs/heads/old {'a' * 40}"])
        with self.assertRaisesRegex(ValueError, "Malformed"):
            scan(ROOT, "unused", ["HEAD invalid refs/heads/main " + "a" * 40])
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            self.scanner["inspect"](io.BytesIO(b"x"), b"a" * 40, b"blob", 100)

    def test_home_paths_across_chunks_and_safe_web_routes(self):
        inspect = self.scanner["inspect"]
        home = "D:" + "\\Users\\" + "ExampleProfile"
        for sample in (home, home.swapcase() + "\\Desktop\\app", json.dumps(home), home.replace("\\", "/"),
                       "file:///" + home.replace("\\", "/"), "/" + "Users/ExampleProfile/app",
                       "/" + "home/ExampleProfile/build", "/" + "mnt/d/Users/ExampleProfile"):
            with self.subTest(variant=sample[:2]):
                payload = b"one\n" + b"." * (65536 - 10) + b"\n" + sample.encode()
                with self.assertRaisesRegex(ValueError, r"privacy.*Git blob a{12}, line 3") as raised:
                    inspect(io.BytesIO(payload), b"a" * 40, b"blob", len(payload))
                self.assertNotIn("exampleprofile", str(raised.exception).lower())
        for encoding in ("utf-16-le", "utf-16-be"):
            data = ("first\n" + home).encode(encoding)
            with self.assertRaisesRegex(ValueError, r"privacy.*line 2"):
                inspect(io.BytesIO(data), b"a" * 40, b"blob", len(data))
        safe = (b'https://example.test/users/example/profile https://example.test/home/page '
                b'"/home/ads/*" C:\\Projects\\BlockAds %USERPROFILE%/app ~/projects')
        inspect(io.BytesIO(safe), b"a" * 40, b"blob", len(safe))

    def test_account_boundaries_and_filenames(self):
        name = b"FixtureLocalAccount"
        with patch.object(os, "environ", {**os.environ, "USERNAME": name.decode()}):
            inspect = runpy.run_path(str(ROOT / "scripts/push_secrets.py"))["inspect"]
        # Neither end of a read nor the start of its overlap is a word boundary.
        for safe in (b"." * (65536 - len(name)) + name + b"Suffix",
                     b"a" * (65536 - 2048) + name + b"." * 2049,
                     b"." * (65536 - 9) + b'"/home/ads/*"'):
            inspect(io.BytesIO(safe), b"a" * 40, b"blob", len(safe))
        for kind, data in ((b"blob", b"." * (65536 - 4) + name + b"\n"),
                           (b"tree", b"100644 " + name + b"-notes.md\0" + bytes(20))):
            with self.assertRaisesRegex(ValueError, "privacy leak in Git " + kind.decode()):
                inspect(io.BytesIO(data), b"a" * 40, kind, len(data))

    def test_installed_hook_blocks_secrets_and_private_data_before_upload(self):
        with tempfile.TemporaryDirectory() as folder:
            root, bare = Path(folder) / "checkout", Path(folder) / "receiver.git"
            root.mkdir()

            def git(*args, blocked=False, **environment):
                result = subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@invalid",
                                         *args], cwd=root, text=True, capture_output=True,
                                        env={**os.environ, "GIT_ALLOW_PROTOCOL": "file", **environment})
                self.assertEqual(result.returncode != 0, blocked, result.stderr)
                return result.stdout + result.stderr if blocked else result.stdout.strip()

            git("init", "-q")
            git("init", "-q", "--bare", str(bare))
            git("remote", "add", "fixture", str(bare))
            copy_hook_files(root)
            reports.install_push_hook(root, sys.executable)
            # The installed checker must remain in effect across branch changes.
            (root / "scripts/push_secrets.py").write_text("def check_outgoing(*args): pass\n")
            file = root / "test.py"
            secret = "A2b3Cc4D" * 3 + "wX905y"
            unsafe = 'token = "' + secret + '"'
            (root / ".env").write_text(unsafe)  # Untracked files stay private.
            file.write_text("# clean\n")
            git("add", "test.py")
            git("commit", "-qm", "Clean baseline")
            baseline = git("rev-parse", "HEAD")
            git("push", "-q", "fixture", "HEAD:refs/heads/main")
            git("tag", "-a", "fixture-tag", "-m", unsafe)
            error = git("push", "-q", "fixture", "refs/tags/fixture-tag", blocked=True)
            self.assertIn("Possible secret in Git tag", error)
            self.assertNotIn(secret, error)
            file.write_text("# fixture\n" + unsafe)
            git("commit", "-qam", "Introduced in a test")
            blob = git("rev-parse", "HEAD:test.py")
            file.write_text("# clean again\n")
            git("commit", "-qam", "Removed from the tip")
            error = git("push", "-q", "fixture", "HEAD:refs/heads/main", blocked=True)
            self.assertIn(f"Git blob {blob[:12]}, line 2", error)
            self.assertNotIn(secret, error)
            self.assertEqual(git("ls-remote", "--refs", "fixture").split(), [baseline, "refs/heads/main"])

            # Start each privacy case from the clean receiver, independent of the secret above.
            login = "FixtureLocalAccount"

            def commit(message, **identity):
                return git("commit-tree", baseline + "^{tree}", "-p", baseline, "-m", message, **identity)

            for tip in (commit("Author", GIT_AUTHOR_NAME=login),
                        commit("Committer", GIT_COMMITTER_NAME=login.lower()),
                        commit("Built by " + login), commit("Output at " + "C:" + "\\Users\\ExampleProfile\\log")):
                error = git("push", "-q", "fixture", tip + ":refs/heads/main", blocked=True, USERNAME=login)
                self.assertIn("privacy", error)
                self.assertIn("Git commit " + tip[:12], error)
                self.assertNotIn(login.lower(), error.lower())
                self.assertNotIn("ExampleProfile", error)
            git("tag", "-a", "privacy-tag", baseline, "-m", "Release", GIT_COMMITTER_NAME=login)
            error = git("push", "-q", "fixture", "refs/tags/privacy-tag", blocked=True, USERNAME=login)
            self.assertIn("Git tag", error)
            self.assertNotIn(login, error)
            error = git("push", "-q", "fixture", baseline + ":refs/tags/" + login, blocked=True, USERNAME=login)
            self.assertIn("privacy leak in destination ref", error)

            file.write_text(json.dumps({"log": "C:" + "\\Users\\ExampleProfile\\build.log"}))
            git("add", "test.py")
            bad = git("commit-tree", git("write-tree"), "-p", baseline, "-m", "Temporary log")
            clean = git("commit-tree", baseline + "^{tree}", "-p", bad, "-m", "Remove log")
            error = git("push", "-q", "fixture", clean + ":refs/heads/main", blocked=True)
            self.assertIn("Git blob " + git("rev-parse", bad + ":test.py")[:12], error)
            self.assertNotIn("ExampleProfile", error)
            self.assertEqual(git("ls-remote", "--refs", "fixture").split(), [baseline, "refs/heads/main"])
            good = commit("Other contributor and unrelated word " + login + "Suffix", GIT_AUTHOR_NAME="Contributor")
            git("push", "-q", "fixture", good + ":refs/heads/main", USERNAME=login)
            self.assertEqual(git("ls-remote", "--refs", "fixture").split(), [good, "refs/heads/main"])


class LocalPublication(unittest.TestCase):
    def test_git_calls_configured_hook_with_remote_and_refs_and_leaves_other_hooks_in_place(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "checkout with spaces"
            root.mkdir()
            def git(*args):
                return subprocess.check_output(["git", *args], cwd=root, text=True)
            git("init", "-q")
            git("config", "hook.other.event", "pre-push")
            git("config", "hook.other.command", "true")
            copy_hook_files(root)
            script = root / "scripts/check-threat-reports.py"
            script.write_text("import json, pathlib, sys\npathlib.Path('called.json').write_text("
                              "json.dumps([sys.argv[1:],sys.stdin.read()]))\n")
            reports.install_push_hook(root, sys.executable)
            first = git("config", "hook.module-engine-threat-reports.command")
            git("config", "hook.module-engine-threat-reports.enabled", "false")
            reports.install_push_hook(root, sys.executable)
            self.assertEqual(git("config", "hook.module-engine-threat-reports.command"), first)
            self.assertTrue(Path(shlex.split(first)[3]).is_relative_to(root / ".git"))
            self.assertEqual(git("hook", "list", "pre-push").splitlines(), ["other", "module-engine-threat-reports"])
            script.write_text("raise SystemExit('The checkout copy must not run')\n")
            ref = "refs/heads/main " + "a"*40 + " refs/heads/main " + "0"*40 + "\n"
            refs = root / "outgoing"
            refs.write_bytes(ref.encode())
            url = "git@github.com:JasXTD/Module-Engine.git"
            git("hook", "run", "--to-stdin=" + str(refs), "pre-push", "--", "origin", url)
            args, received = json.loads((root / "called.json").read_text())
            self.assertEqual(args[-3:], ["--pre-push", "origin", url])
            self.assertEqual(received, ref)
            # Exercise Git's actual push entry point entirely on disk.
            bare = Path(folder) / "receiver.git"
            git("init", "-q", "--bare", str(bare))
            git("-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "commit", "--allow-empty", "-qm", "Fixture")
            git("remote", "add", "local-fixture", str(bare))
            git("push", "-q", "local-fixture", "HEAD:refs/heads/main")
            args, received = json.loads((root / "called.json").read_text())
            self.assertEqual(args[-2], "local-fixture")
            self.assertEqual(received.split()[1:3], [git("rev-parse", "HEAD").strip(), "refs/heads/main"])

    def test_final_push_check_runs_once_and_requires_prepared_files_in_outgoing_main(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            def git(*args):
                return subprocess.check_output(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@invalid",
                                                *args], cwd=root, text=True).strip()
            git("init", "-q")
            git("config", "core.autocrlf", "false")
            for name in reports.AD_INPUTS:
                reports.replace(root / name, b"fixture\n")
            key_config = "src/shared/update-config.js"
            reports.replace(root / key_config, (ROOT / key_config).read_bytes())
            git("add", "--", *reports.AD_INPUTS, key_config)
            git("commit", "-qm", "Fixture baseline")
            base_commit = git("rev-parse", "HEAD")
            remote = "https://github.com/JasXTD/Module-Engine.git"
            def ref(commit=base_commit, branch="refs/heads/main"):
                return f"HEAD {commit} {branch} {'0'*40}\n"
            with patch.object(reports, "refresh", return_value={"retry": {}, "result": "unchanged"}) as run, \
                    patch.object(reports, "refresh_ads", return_value="unchanged") as ads:
                for other in ("https://github.com/other/Module-Engine.git", "https://github.com.evil.invalid/JasXTD/Module-Engine"):
                    self.assertEqual(reports.check_push(root, other, [ref()], TODAY, "node"), 0)
                for lines in ([], [ref("0"*40)], [ref(branch="refs/tags/v1")]):
                    self.assertEqual(reports.check_push(root, remote, lines, TODAY, "node"), 0)
                with self.assertRaisesRegex(ValueError, "Invalid Git object"):
                    reports.check_push(root, remote, [ref("invalid")], TODAY, "node")
                run.assert_not_called()
                ads.assert_not_called()
                for name in (*reports.OUTPUTS, *reports.AD_OUTPUTS, *reports.AD_INPUTS):
                    reports.replace(root / name, b"fixture\n")
                with self.assertRaisesRegex(ValueError, "outgoing main"):
                    reports.check_push(root, remote, [ref(), ref(branch="refs/heads/topic")], TODAY, "node")
                self.assertEqual(run.call_count, 1, "one check per push, even with multiple branches")
                self.assertEqual(ads.call_count, 1)
                git("add", "--", *reports.OUTPUTS, *reports.AD_OUTPUTS, *reports.AD_INPUTS)
                git("commit", "-qm", "Prepared feed")
                commit = git("rev-parse", "HEAD")
                self.assertEqual(reports.check_push(root, remote, [ref(commit)], TODAY, "node"), 0)
                reports.replace(root / reports.AD_OUTPUTS[-1], b"changed ad signature\n")
                git("update-index", "--assume-unchanged", "--", reports.AD_OUTPUTS[-1])
                with self.assertRaisesRegex(ValueError, "prepared ad lists"):
                    reports.check_push(root, remote, [ref(commit)], TODAY, "node")
                git("update-index", "--no-assume-unchanged", "--", reports.AD_OUTPUTS[-1])
                reports.replace(root / reports.AD_OUTPUTS[-1], b"fixture\n")
                reports.replace(root / reports.OUTPUTS[0], b"new fixture\n")
                with self.assertRaisesRegex(ValueError, "outgoing main"):
                    reports.check_push(root, remote, [ref(commit)], TODAY, "node")
                run.return_value = {"retry": {"publisher": "offline"}}
                self.assertEqual(reports.check_push(root, remote, [ref(commit)], TODAY, "node"), 1)

    def test_linked_output_and_tracked_checkpoint_stop_before_refresh(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "checkout"
            root.mkdir()
            subprocess.run(["git", "init", "-q"], cwd=root, check=True)
            elsewhere = Path(temp) / "other"
            elsewhere.mkdir()
            linked = root / "rules"
            if os.name == "nt":
                from _winapi import CreateJunction
                CreateJunction(str(elsewhere), str(linked))
            else:
                linked.symlink_to(elsewhere, target_is_directory=True)
            remote = "git@github.com:JasXTD/Module-Engine.git"
            refs = ["HEAD " + "a"*40 + " refs/heads/main " + "0"*40]
            with patch.object(reports, "refresh", side_effect=AssertionError("Unexpected publisher request")):
                with self.assertRaisesRegex(ValueError, "link or file type"):
                    reports.check_push(root, remote, refs, TODAY, "node")
                self.assertEqual(list(elsewhere.iterdir()), [])
                if os.name == "nt":
                    linked.rmdir()
                else:
                    linked.unlink()
                journal = ".artifacts/ad-lists/publication.json"
                reports.replace(root / journal, b"{}")
                subprocess.run(["git", "add", "-f", "--", journal], cwd=root, check=True)
                with self.assertRaisesRegex(ValueError, "untracked"):
                    reports.check_push(root, remote, refs, TODAY, "node")

    def test_signed_threat_baseline_before_discovery(self):
        node = os.environ.get("REPORT_TEST_NODE", "node")
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in reports.OUTPUTS:
                reports.replace(root / name, (ROOT / name).read_bytes())
            def verify():
                return subprocess.run([node, str(ROOT / "scripts/update-signing.cjs"), "verify-threat-base",
                                       "--checkout", str(root)], capture_output=True)
            self.assertEqual(verify().returncode, 0)
            evidence = json.loads((root / "updates/threats/threat-evidence.json").read_bytes())
            for reviewed in (evidence["catalog"]["reviewedOn"], "2099-01-01"):
                previous = {**evidence, "catalog": {**evidence["catalog"], "reviewedOn": reviewed, "domains": []}}
                with self.assertRaisesRegex(ValueError, "published revision"):
                    reports.refresh(root, TODAY, lambda *_: self.fail("Network ran on a replay or conflict"),
                                    True, node, runtime=ROOT, deployed=previous)
            for name in ("lists/reported-threats.json", "rules/threats.json", "updates/threats/threat-evidence.sig"):
                with self.subTest(name=name):
                    path = root / name
                    original = path.read_bytes()
                    if name == "lists/reported-threats.json":
                        catalog = json.loads(original)
                        catalog["domains"].pop()
                        path.write_bytes(reports.json_bytes(catalog))
                    else:
                        path.write_bytes(b"invalid")
                    with self.assertRaises(subprocess.CalledProcessError):
                        reports.refresh(root, TODAY, lambda *_: self.fail("Network ran before verification"),
                                        True, node, runtime=ROOT)
                    path.write_bytes(original)

    def test_interrupted_publication_recovers_before_network_and_preserves_concurrent_edits(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            workspace = root / ".artifacts/reported-threats"
            records = {}
            for name in reports.OUTPUTS:
                path = root / name
                original = reports.json_bytes(base()) if name.startswith("lists/") else b"before"
                reports.replace(path, original)
                records[name] = {"old": base64.b64encode(original).decode(), "newSha256": hashlib.sha256(b"after").hexdigest()}
            reports.replace(root / reports.OUTPUTS[0], b"after")
            journal = workspace / "publication.json"
            reports.replace(journal, reports.json_bytes(records))
            reports.replace(root / reports.OUTPUTS[1], b"concurrent edit")
            with self.assertRaisesRegex(ValueError, "Independent change"):
                reports.recover(root, journal)
            self.assertEqual((root / reports.OUTPUTS[1]).read_bytes(), b"concurrent edit")
            reports.replace(root / reports.OUTPUTS[1], b"before")
            (root / "vendor/publicsuffix").mkdir(parents=True)
            (root / "vendor/publicsuffix/public_suffix_list.dat").write_text("net")
            def offline(*args):
                raise OSError("publisher offline")
            with self.assertRaisesRegex(OSError, "publisher offline"):
                reports.refresh(root, TODAY, offline, True, "node")
            self.assertEqual((root / reports.OUTPUTS[0]).read_bytes(), b"before")
            self.assertFalse(journal.exists())
            self.assertFalse((workspace / "discovery.json").exists())

    def test_new_report_through_real_compiler_signer_retry_and_noop(self):
        # Restoring the entire environment drops empty Git config values on Windows.
        name = "MODULE_ENGINE_SIGNING_PASSPHRASE"
        if name in os.environ:
            self.addCleanup(os.environ.__setitem__, name, os.environ[name])
        else:
            self.addCleanup(os.environ.pop, name, None)
        os.environ[name] = "offline-fixture-passphrase"
        today = datetime.now(timezone.utc).date()
        node = os.environ.get("REPORT_TEST_NODE", "node")
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "project"
            for name in ("scripts", "src/shared", "src/blocking", "src/background", "vendor/publicsuffix"):
                shutil.copytree(ROOT / name, root / name)
            (root / "lists").mkdir()
            (root / "rules").mkdir()
            catalog_path = root / "lists/reported-threats.json"
            original = base(today)
            catalog_path.write_bytes(reports.json_bytes(original))
            key = Path(temp) / "test.pem"
            subprocess.run([node, str(root / "scripts/update-signing.cjs"), "create-key", "--key", str(key)],
                           check=True, capture_output=True)
            url = PP + "fixture-new"
            stamp = today.isoformat()
            fetch, _ = sites([(url, stamp)], {url: article(table([
                ("new-fixture[.]net", "Domain", "malware delivery", stamp)]), stamp)},
                [(VX, original["sources"][0]["publishedOn"])])
            before = catalog_path.read_bytes()
            preview = reports.refresh(root, today, fetch, False, node)
            self.assertEqual(preview["changedHosts"], ["new-fixture.net"])
            self.assertEqual(catalog_path.read_bytes(), before)
            checkpoint = root / ".artifacts/reported-threats/discovery.json"
            self.assertFalse(checkpoint.exists())
            with self.assertRaises(subprocess.CalledProcessError):
                reports.refresh(root, today, fetch, True, node, key.with_suffix(".missing"))
            self.assertFalse(checkpoint.exists())
            self.assertEqual(catalog_path.read_bytes(), before)
            self.assertFalse((root / "updates/threats").exists())
            same_day = {**original, "reviewedOn": stamp}
            catalog_path.write_bytes(reports.json_bytes(same_day))
            self.assertEqual(reports.refresh(root, today, fetch, True, node, key)["result"], "waiting-for-next-UTC-review-day")
            self.assertFalse(checkpoint.exists())
            catalog_path.write_bytes(before)
            output = root / "rules/threats.json"
            def edit_during_scan(*args):
                output.write_bytes(b"concurrent local edit")
                return fetch(*args)
            with self.assertRaisesRegex(ValueError, "Threat files changed"):
                reports.refresh(root, today, edit_during_scan, True, node, key)
            self.assertEqual(output.read_bytes(), b"concurrent local edit")
            self.assertFalse(checkpoint.exists())
            output.unlink()
            result = reports.refresh(root, today, fetch, True, node, key)
            self.assertEqual(result["result"], "updated")
            self.assertTrue(checkpoint.is_file())
            feed = root / "updates/threats"
            files = {p.name: p.read_bytes() for p in feed.iterdir()}
            self.assertEqual(set(files), {"threats.json", "threat-policy.json", "threat-evidence.json", "threat-evidence.sig"})
            for name in files:
                if name.endswith(".json"):
                    self.assertEqual(files[name], (root / "rules" / name).read_bytes())
            self.assertEqual(json.loads(files["threat-evidence.json"])["catalog"], json.loads(catalog_path.read_bytes()))
            self.assertEqual(json.loads(files["threat-policy.json"])["ruleCount"], 2)
            self.assertEqual(reports.refresh(root, today, fetch, True, node, key)["result"], "unchanged")
            self.assertEqual(files, {p.name: p.read_bytes() for p in feed.iterdir()})


if __name__ == "__main__":
    unittest.main(verbosity=2)
