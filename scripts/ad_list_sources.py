"""Stage the official filter snapshots used by the maintainer's pre-push check."""
import hashlib
import http.client
import json
import re
import subprocess
import time
from datetime import datetime, timedelta, timezone
from email.utils import collapse_rfc2231_value, format_datetime, parsedate_to_datetime
from pathlib import Path
from urllib.parse import unquote, urljoin, urlsplit

EASY = {
    "easylist": ("EasyList", "easylist.txt", "https://easylist.to/easylist/easylist.txt"),
    "easylist-china": ("EasyList China", "easylistchina.txt", "https://easylist-downloads.adblockplus.org/easylistchina.txt"),
    "easyprivacy": ("EasyPrivacy", "easyprivacy.txt", "https://easylist.to/easylist/easyprivacy.txt"),
}
UBLOCK_COMMIT = "https://api.github.com/repos/uBlockOrigin/uAssets/commits?sha=master&path=filters&per_page=1"
UBLOCK_TREE = "https://github.com/uBlockOrigin/uAssets/tree/"
PARTS = tuple(json.loads(Path(__file__).with_name("ublock-filter-files.json").read_bytes()))
EXTRAS = {"ublock-privacy": "privacy.txt", "ublock-badware": "badware.txt", "ublock-quick-fixes": "quick-fixes.txt"}
SNAPSHOTS = (tuple("lists/community/" + entry[1] for entry in EASY.values()) +
             tuple("lists/community/" + key + ".txt" for key in ("ublock-filters", *EXTRAS)))
LIMIT = 8 * 1024 * 1024


def upstream(url):
    target = urlsplit(url)
    raw = re.fullmatch(r"/uBlockOrigin/uAssets/[a-f0-9]{40}/filters/([a-z0-9-]+\.txt)", target.path)
    pinned_part = raw and raw[1] in (*PARTS, *EXTRAS.values()) and url == "https://raw.githubusercontent.com" + target.path
    if url != UBLOCK_COMMIT and url not in {item[2] for item in EASY.values()} and not pinned_part:
        raise ValueError("Unexpected ad-list publisher address")
    metadata = url == UBLOCK_COMMIT
    limit = 128 * 1024 if metadata else LIMIT
    types = {"application/json"} if metadata else {"text/plain", "application/octet-stream"}
    connection = http.client.HTTPSConnection(target.hostname, timeout=18)
    try:
        connection.request("GET", target.path + ("?" + target.query if target.query else ""),
                           headers={"User-Agent": "Module-Engine-list-refresh", "Accept-Encoding": "identity"})
        response = connection.getresponse()
        # HTTPConnection never follows redirects. Publisher headers cannot select a file.
        kind = response.headers.get_content_type()
        headers = response.headers
        filename = target.path.rsplit("/", 1)[1]
        named = [unquote(collapse_rfc2231_value(value)) for header in ("content-type", "content-disposition")
                 for field, value in (headers.get_params(header=header, failobj=[]) or [])
                 if field.casefold() in ("filename", "name")]
        if (response.status != 200 or kind not in types or
                response.getheader("Content-Encoding", "identity").lower() != "identity" or
                any(len(headers.get_all(header, [])) > 1 for header in ("content-type", "content-disposition", "content-location")) or
                any(name != filename for name in named) or
                any(urljoin(url, value) != url for value in headers.get_all("content-location", []))):
            raise ValueError(f"Unexpected response from {target.hostname} (HTTP {response.status}, {kind})")
        length_header = response.getheader("Content-Length")
        expected = int(length_header) if length_header is not None else None
        if expected is not None and not 0 < expected <= limit:
            raise ValueError("Empty or oversized ad-list publisher response")
        body = bytearray()
        deadline = time.monotonic() + 45
        while len(body) <= limit:
            if time.monotonic() >= deadline:
                raise TimeoutError("Ad-list publisher response timed out")
            chunk = response.read1(min(65536, limit + 1 - len(body)))
            if not chunk:
                if not body or (expected is not None and len(body) != expected):
                    raise ValueError("Incomplete ad-list publisher response")
                return bytes(body)
            body.extend(chunk)
        raise ValueError("Oversized ad-list publisher response")
    finally:
        connection.close()


# Exact public filters which collide with this project's privacy checks (one
# path and two account-like labels). Pin the bytes, never inspect or record a
# maintainer's environment. A changed line goes through the normal scanner.
PRIVACY_OMISSIONS = frozenset({
    "78008991724fa9b8fb528fba8a761c637f3295d040c17d669e31af6cdd1a3167",
    "5414b72012dfbac62d16754517739f78fdc1e1266dd8147cf5ba649f2cd7c7f4",
    "1f53a48480872674fa20856f01ed50016c76bf20091af6056ad527f906a081be",
})


def privacy_snapshot(data):
    return b"".join(line for line in data.splitlines(keepends=True)
                    if hashlib.sha256(line.rstrip(b"\r\n")).hexdigest() not in PRIVACY_OMISSIONS)


def easy_version(data, title):
    lines = data.decode("utf-8-sig", errors="strict").splitlines()
    if not lines or not re.fullmatch(r"\[Adblock Plus \d+(?:\.\d+)*\]", lines[0].strip(), re.I):
        raise ValueError(title + " did not download as a filter list")
    headers = {}
    for line in lines[:400]:
        match = re.fullmatch(r"!\s*(Title|Version):\s*(.+)", line.strip(), re.I)
        if match:
            field, value = match[1].lower(), match[2].strip()
            if headers.setdefault(field, value) != value:
                raise ValueError("Conflicting publisher headers for " + title)
    if headers.get("title") != title or not re.fullmatch(r"[0-9]{8}(?:[0-9]{2}){0,3}", headers.get("version", "")):
        raise ValueError("Unexpected title or version in " + title)
    return datetime.strptime(headers["version"].ljust(14, "0"), "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc)


def ublock_revision(fetch):
    records = json.loads(fetch(UBLOCK_COMMIT))
    if not isinstance(records, list) or len(records) != 1:
        raise ValueError("Unexpected uBlock commit metadata")
    record = records[0]
    try:
        commit = record["sha"]
        committed = record["commit"]["committer"]["date"]
    except (TypeError, KeyError) as error:
        raise ValueError("Invalid uBlock commit metadata") from error
    if (not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{40}", commit) or
            not isinstance(committed, str) or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", committed)):
        raise ValueError("Invalid uBlock commit metadata")
    stamp = datetime.fromisoformat(committed.replace("Z", "+00:00"))
    return commit, committed, stamp


EXTRA_TITLES = {
    "ublock-privacy": "uBlock filters – Privacy",
    "ublock-badware": "uBlock₀ filters – Badware risks",
    "ublock-quick-fixes": "uBlock₀ filters – Quick fixes",
}


def extra_snapshot(key, data, stamp):
    # Standalone files are data. Do not resolve includes, even relative paths.
    text = data.decode("utf-8-sig").replace("\r\n", "\n")
    if (re.findall(r"(?m)^!\s*Title:[ \t]*(.+)$", text) != [EXTRA_TITLES[key]] or
            not text.startswith("! Title: " + EXTRA_TITLES[key] + "\n") or
            re.findall(r"(?m)^! Last modified: (.+)$", text) != ["%timestamp%"]):
        raise ValueError("Unexpected uBlock snapshot headers: " + key)
    date = format_datetime(stamp)[5:22] + " UTC"
    return text.replace("! Last modified: %timestamp%", "! Last modified: " + date, 1).encode("utf-8")


def ublock_source(key, commit):
    if key == "ublock-filters":
        return UBLOCK_TREE + commit + "/filters"
    return f"https://github.com/uBlockOrigin/uAssets/blob/{commit}/filters/{EXTRAS[key]}"


def stage_sources(root, stage, node, originals, fetch=None):
    fetch = fetch or upstream
    catalog = json.loads(originals["lists/community-lists.json"])
    info = json.loads(originals["rules/community-info.json"])
    now = datetime.now(timezone.utc)
    entries = catalog["lists"]
    if [e["id"] for e in entries] != [*EASY, "ublock-filters", *EXTRAS]:
        raise ValueError("Unexpected ad-list catalog")
    (stage / "lists/community").mkdir(parents=True)
    for entry, name in zip(entries, SNAPSHOTS):
        previous = originals[name]
        signed = next((item for item in info["lists"] if item["id"] == entry["id"]), {})
        if ("lists/" + entry["file"] != name or hashlib.sha256(previous).hexdigest() != entry["sha256"] or
                any(signed.get(field) != entry.get(field) for field in ("file", "source", "sha256"))):
            raise ValueError("Local catalog or snapshot differs from signed publisher metadata: " + name)
        source = entry["source"]
        if entry["id"] in EASY:
            title, _, url = EASY[entry["id"]]
            if source != url or entry["title"] != title:
                raise ValueError("Unexpected official EasyList source")
            data = fetch(url)
            if entry["id"] == "easyprivacy":
                data = privacy_snapshot(data)
            new, old = easy_version(data, title), easy_version(previous, title)
            if new > now + timedelta(minutes=5):
                raise ValueError(title + " has a future publisher version")
            if new < old or (new == old and data != previous):
                raise ValueError(title + " moved backwards or changed at the same version")
        else:
            key = entry["id"]
            if key == "ublock-filters":
                match = re.fullmatch(re.escape(UBLOCK_TREE) + r"([0-9a-f]{40})/filters", source)
                if not match:
                    raise ValueError("Unexpected official uBlock source")
                previous_commit = match[1]
                commit, committed, stamp = ublock_revision(fetch)
                prefix = f"https://raw.githubusercontent.com/uBlockOrigin/uAssets/{commit}/filters/"
            if (source != ublock_source(key, previous_commit) or
                    entry["title"] != EXTRA_TITLES.get(key, "uBlock filters")):
                raise ValueError("Unexpected official uBlock source")
            source = ublock_source(key, commit)
            previous_date = parsedate_to_datetime(signed["lastModified"])
            if stamp > now + timedelta(minutes=5) or stamp < previous_date:
                raise ValueError("Invalid or older uBlock commit time")
            if commit == previous_commit:
                data = previous
            elif key in EXTRAS:
                data = extra_snapshot(key, fetch(prefix + EXTRAS[key]), stamp)
            else:
                parts = stage / "ublock"
                parts.mkdir()
                total = 0
                # Download only this reviewed set at this commit. An include in
                # filters.txt can select an already-staged sibling, never a URL.
                for part in PARTS:
                    content = fetch(prefix + part)
                    total += len(content)
                    if total > LIMIT:
                        raise ValueError("Oversized uBlock snapshot")
                    (parts / part).write_bytes(content)
                subprocess.run([node, str(root / "scripts/make-ublock-snapshot.cjs"), str(parts), commit, committed,
                                str(stage / name)], cwd=root, check=True, stdout=subprocess.DEVNULL)
                data = (stage / name).read_bytes()
        if not data or len(data) > LIMIT or len(data) * 2 < len(previous):
            raise ValueError("Truncated or oversized ad-list snapshot: " + name)
        if data != previous or source != entry["source"]:
            entry.update(source=source, sha256=hashlib.sha256(data).hexdigest(),
                         downloadedAtUtc=now.strftime("%Y-%m-%dT%H:%M:%SZ"))
        (stage / name).write_bytes(data)
    original = originals["lists/community-lists.json"]
    (stage / "lists/community-lists.json").write_bytes(original if catalog == json.loads(original) else
        (json.dumps(catalog, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))
