"""Discover revisions and prepare a local reported-threat catalog. Python 3.10+, standard library only."""
import argparse
import base64
import hashlib
import http.client
import json
import os
import re
import runpy
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from email.utils import collapse_rfc2231_value
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
SITES = {
    "Proofpoint": ("www.proofpoint.com", "/us/sitemap.xml", r"/us/blog/threat-insight/[A-Za-z0-9-]+"),
    "Volexity": ("www.volexity.com", "/post-sitemap.xml", r"/blog/20\d\d/\d\d/\d\d/[A-Za-z0-9-]+/"),
}
XML = {"application/xml", "text/xml"}
NS = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
WINDOW = timedelta(days=180)
FILES = ("threats.json", "threat-policy.json", "threat-evidence.json")
OUTPUTS = (*("rules/" + name for name in FILES), *("updates/threats/" + name for name in FILES),
           "updates/threats/threat-evidence.sig", "lists/reported-threats.json")
BLOCKED = {"github.com", "github.io", "api.github.com", "gist.github.com", "raw.githubusercontent.com",
           "gist.githubusercontent.com", "objects.githubusercontent.com", "gmail.com", "outlook.com", "workers.dev",
           "cloudflarestorage.com", "storage.googleapis.com", "docs.google.com", "drive.google.com", "s3.amazonaws.com",
           "onedrive.live.com", "www.dropbox.com", "dl.dropboxusercontent.com", "cdn.discordapp.com", "api.telegram.org"}
MONTHS = "January February March April May June July August September October November December".split()
DAY_PATTERN = r"(?:\d{4}-\d{2}-\d{2}|[A-Z][a-z]+ \d{1,2}, \d{4})"


def article_url(url, publisher):
    host, _, pattern = SITES[publisher]
    return isinstance(url, str) and re.fullmatch(r"https://" + re.escape(host) + pattern, url, re.ASCII) is not None


def index_url(url, publisher):
    host, route, _ = SITES[publisher]
    base = "https://" + host + route
    return url == base or (publisher == "Proofpoint" and re.fullmatch(re.escape(base) + r"\?page=[1-9][0-9]?", url))


def text_attachment(headers):
    if any(unquote(urlsplit(value).path).rstrip(" .").casefold().endswith(".txt")
           for value in headers.get_all("content-location", [])):
        return True
    for header in ("content-disposition", "content-type"):
        if len(headers.get_all(header, [])) > 1:
            return True  # Conflicting response metadata cannot establish an allowed HTML file.
        for field, value in headers.get_params(header=header, failobj=[]) or []:
            if field.lower() in {"filename", "name"}:
                decoded = unquote(collapse_rfc2231_value(value))
                if re.split(r"[?#]", decoded, maxsplit=1)[0].rstrip(" .").casefold().endswith(".txt"):
                    return True
    return False


def download(url, publisher, index=False):
    if not (index_url(url, publisher) if index else article_url(url, publisher)):
        raise ValueError("Address outside the approved publisher routes")
    parts = urlsplit(url)
    connection = http.client.HTTPSConnection(parts.hostname, timeout=12)
    try:
        types = XML if index else {"text/html"}
        connection.request("GET", parts.path + ("?" + parts.query if parts.query else ""), headers={
            "User-Agent": "ModuleEngine-Report-Review/1.0", "Accept": ", ".join(sorted(types)), "Accept-Encoding": "identity"})
        response = connection.getresponse()  # http.client never follows redirects or loads subresources.
        if (response.status != 200 or response.headers.get_content_type() not in types or text_attachment(response.headers)
                or response.getheader("Content-Encoding", "identity").lower() != "identity"):
            raise ValueError(f"Unexpected HTTP status, type, encoding or filename from {parts.hostname} ({response.status})")
        limit = 2 * 1024 * 1024
        length_header = response.getheader("Content-Length")
        length = int(length_header) if length_header is not None else None
        if length is not None and not 0 <= length <= limit:
            raise ValueError("Publisher document exceeds 2 MiB")
        body = bytearray()
        deadline = time.monotonic() + 25
        while len(body) <= limit:
            if time.monotonic() > deadline:
                raise TimeoutError("Publisher response timed out")
            chunk = response.read1(min(65536, limit + 1 - len(body)))
            if not chunk:
                if length is not None and len(body) != length:
                    raise ValueError("Incomplete publisher response")
                return bytes(body)
            body.extend(chunk)
        raise ValueError("Publisher document exceeds 2 MiB")
    finally:
        connection.close()


def sitemap(url, publisher, fetch):
    raw = fetch(url, publisher, True)
    text = raw.decode("utf-8-sig")
    if "<!DOCTYPE" in text.upper() or "<!ENTITY" in text.upper() or "\0" in text:
        raise ValueError("Unexpected declarations in publisher sitemap")
    return ET.fromstring(text)


def instant(text):
    if not isinstance(text, str) or not text:
        raise ValueError("Missing publisher timestamp")
    result = datetime.fromisoformat(text.replace("Z", "+00:00"))
    if result.tzinfo is None:
        raise ValueError("Publisher timestamp needs a timezone")
    return result.astimezone(timezone.utc)


def discover(fetch):
    reports = {}
    for publisher, (host, path, _) in SITES.items():
        index = sitemap("https://" + host + path, publisher, fetch)
        if index.tag == NS + "sitemapindex":
            pages = [item.findtext(NS + "loc", "") for item in index.findall(NS + "sitemap")]
            if not 1 <= len(pages) <= 20 or len(set(pages)) != len(pages) or not all(index_url(url, publisher) for url in pages):
                raise ValueError(f"Unexpected {publisher} sitemap index")
            maps = (sitemap(url, publisher, fetch) for url in pages)
        else:
            maps = [index]
        found = 0
        for page in maps:
            if page.tag != NS + "urlset":
                raise ValueError(f"Missing {publisher} URL set")
            for item in page.findall(NS + "url"):
                url = item.findtext(NS + "loc", "")
                if not article_url(url, publisher):
                    continue
                modified = item.findtext(NS + "lastmod", "")
                # Without a revision marker, compare the article bytes each run.
                if modified:
                    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", modified):
                        date.fromisoformat(modified)
                    else:
                        modified = instant(modified).isoformat()
                if url in reports and reports[url] != (publisher, modified):
                    raise ValueError("Conflicting sitemap revisions")
                reports[url] = (publisher, modified)
                found += 1
        if not found:
            raise ValueError(f"No approved {publisher} reports in the sitemap")
    return reports


class Article(HTMLParser):
    """Collect publisher metadata, table cells and individual prose paragraphs as inert text."""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.published = set()
        self.tables, self.paragraphs = [], []
        self.table = self.row = self.cell = self.paragraph = None
        self.hidden = []
        self.headings = []
        self.heading = None
        self.review_text = []
        self.pre = None

    def handle_starttag(self, tag, attrs):
        data = dict(attrs)
        void = tag in {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}
        if self.hidden:
            if tag == self.hidden[-1] and not void:
                self.hidden.append(tag)
            return
        if (tag in {"script", "style", "noscript", "template", "svg", "nav", "footer", "iframe"} or "hidden" in data
                or (data.get("aria-hidden") or "").lower() == "true" or re.search(r"display\s*:\s*none", data.get("style") or "", re.I)):
            if not void:
                self.hidden.append(tag)
            return
        if self.pre is not None:
            if tag in {"br", "td", "th", "tr", "p", "div", "li"}:
                self.pre.append(" ")
            return
        if tag == "pre":
            self.pre = []
            self.review_text.append(self.pre)
        elif tag == "meta" and data.get("property") == "article:published_time":
            self.published.add(instant(data.get("content", "")).date().isoformat())
        elif tag == "table":
            self.tables.append([])
            self.table = self.tables[-1]
            self.row = self.cell = None
        elif tag == "tr" and self.table is not None:
            self.row = []
            self.table.append(self.row)
            self.cell = None
        elif tag in {"td", "th"} and self.row is not None:
            self.cell = []
            self.row.append(self.cell)
        elif tag == "p" and self.table is None:
            self.paragraph = []
            self.paragraphs.append(self.paragraph)
        elif tag in {"h1", "h2", "h3", "h4", "h5", "h6", "caption"}:
            self.heading = []
            self.headings.append(self.heading)
        elif tag == "br":
            self.handle_data(" ")

    def handle_endtag(self, tag):
        if self.hidden:
            if tag == self.hidden[-1]:
                self.hidden.pop()
            return
        if self.pre is not None:
            if tag == "pre":
                self.pre = None
            return
        if tag in {"td", "th"}:
            self.cell = None
        elif tag == "tr":
            self.cell = self.row = None
        elif tag == "table":
            self.cell = self.row = self.table = None
        elif tag == "p":
            self.paragraph = None
        elif tag in {"h1", "h2", "h3", "h4", "h5", "h6", "caption"}:
            self.heading = None

    def handle_data(self, text):
        if self.hidden:
            return
        target = next((parts for parts in (self.pre, self.cell, self.heading, self.paragraph) if parts is not None), None)
        if target is not None:
            target.append(text)
        elif "[.]" in text:
            self.review_text.append([text])


def observed_date(value):
    if re.fullmatch(r"\d{4}-\d{2}(?:-\d{2})?", value):
        date.fromisoformat(value + ("-01" if len(value) == 7 else ""))
        return value
    match = re.fullmatch(r"([A-Z][a-z]+) (?:(\d{1,2}), )?(\d{4})", value)
    if match and match[1] in MONTHS:
        result = date(int(match[3]), MONTHS.index(match[1]) + 1, int(match[2] or 1))
        return result.isoformat() if match[2] else result.isoformat()[:7]
    raise ValueError("Not an observation date")


def floor_date(value):
    return date.fromisoformat(value + ("-01" if len(value) == 7 else ""))


def hostname(value, suffixes):
    host = value.lower().replace("[.]", ".")
    labels = host.split(".")
    if (len(host) > 253 or len(labels) < 2 or not re.fullmatch(r"[a-z]{2,63}", labels[-1])
            or not all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", part) for part in labels)
            or labels[-1] in {"local", "localhost", "test", "example", "invalid", "internal", "onion", "alt", "arpa", "lan", "corp", "home"}
            or any(host == x or host.endswith("." + x) for x in ("example.com", "example.org", "example.net", "proofpoint.com", "volexity.com"))
            or host in BLOCKED or host in suffixes or ("*." + ".".join(labels[1:]) in suffixes and "!" + host not in suffixes)):
        return None
    return host


# Whole, affirmative role labels. Arbitrary prose, qualifications and URL-only
# indicators stay with the report for review. A family name may precede a label.
ROLES = (
    ("malware-c2", r"(?:malware |backdoor |browser extension )?(?:C2|C&C|command[- ]and[- ]control)(?: (?:domain|hostname|server))?"),
    ("exploit-delivery", r"(?:C2 and )?exploit (?:delivery domain|delivery hostname|hosting|page|server)"),
    ("malware-delivery", r"(?:malware|payload) (?:delivery|download|distribution)(?: (?:domain|hostname|server))?"),
)


def role(value):
    if len(value) > 120:
        return None
    for name, label in ROLES:
        # A mixed-case malware family, all-caps family or TA identifier may
        # qualify the label. A free-form adjective could reverse its meaning.
        if re.fullmatch(r"(?:(?:(?:[A-Z][a-z0-9]+){2,}|[A-Z][A-Z0-9_-]{2,}) )?(?i:" + label + r")", value) and not re.search(
                r"\b(?:not|no|possible|suspected|potential|former|formerly|previously|sinkholed?|legitimate|compromised|shared|test|lab|mock|demo|decoy|benign|simulated|emulated|retired|inactive|training|unconfirmed|unverified|example)\b", value, re.I):
            return name
    return None


def inspect_article(raw, publisher, today, suffixes):
    page = Article()
    page.feed(raw.decode("utf-8-sig"))
    page.close()
    if len(page.published) != 1:
        raise ValueError(f"Missing or conflicting publication date on {publisher} article")
    published = page.published.pop()
    if date.fromisoformat(published) > today:
        raise ValueError("Future article publication date")
    clean = lambda parts: " ".join("".join(parts).split())
    entries = {}
    def add(value, role_name, observed, section):
        host = hostname(value, suffixes)
        if not host or not role_name:
            return
        try:
            observed = observed_date(observed)
        except ValueError:
            return
        when = floor_date(observed)
        if when <= date.fromisoformat(published) and when + WINDOW > today:
            if host not in entries or when > floor_date(entries[host]["observedOn"]):
                entries[host] = dict(host=host, match="exact", observedOn=observed, role=role_name, section=section)

    mentioned = set()
    undated_roles = {}
    for table in page.tables:
        rows = [[clean(cell) for cell in row] for row in table]
        if not rows:
            continue
        actor = ""
        if len(rows[0]) == 1 and re.fullmatch(r"(?:U?TA[0-9]{2,6}|UNK_[A-Za-z0-9]{2,40})", rows[0][0]):
            actor = rows.pop(0)[0]
        if not rows:
            continue
        header = [cell.casefold() for cell in rows[0]]
        indicator = next((s for s in ("indicator", "value") if s in header), None)
        observed = next((s for s in ("last seen", "observed on", "first seen") if s in header), None)
        if not indicator or not {"type", "description"} <= set(header) or len(set(header)) != len(header):
            continue
        for row in rows[1:]:
            if len(row) != len(header):
                continue
            fields = dict(zip(header, row))
            if fields["type"].casefold() in {"domain", "hostname", "fqdn"}:
                mentioned.add(fields[indicator])
                if set(header) <= {indicator, "type", "description", "actor", "threat actor", "first seen", "last seen", "observed on"}:
                    description = fields["description"].removeprefix(actor + " ") if actor else fields["description"]
                    tag = role(description)
                    if observed:
                        section = (actor + ", " if actor else "") + "Indicator table, " + observed
                        add(fields[indicator], tag, fields[observed], section)
                    elif tag and (host := hostname(fields[indicator], suffixes)):
                        undated_roles.setdefault(host, set()).add(tag)

    # Deliberately require the observer, exact hostname, role and observation
    # date in one affirmative sentence. Never infer a date from nearby prose.
    prose_roles = {"serving malware": "malware-delivery", "delivering malware": "malware-delivery",
                   "hosting an exploit": "exploit-delivery", "acting as a command-and-control server": "malware-c2"}
    sentence = re.compile(r"On (" + DAY_PATTERN + r"), (?:we|" + re.escape(publisher) +
                          r") observed ([A-Za-z0-9.\[\]-]+) (" + "|".join(prose_roles) + r")\.")
    traffic = re.compile(r"On (" + DAY_PATTERN + r"), (?:we|" + re.escape(publisher) + r") (?:first |last )?"
                         r"observed (?:connections|network traffic|beaconing) to ([A-Za-z0-9.\[\]-]+)\.")
    for paragraph in page.paragraphs:
        line = clean(paragraph)
        match = sentence.fullmatch(line)
        if match:
            add(match[2], prose_roles[match[3]], match[1], "Dated publisher observation")
        elif match := traffic.fullmatch(line):
            tags = undated_roles.get(hostname(match[2], suffixes), set())
            if len(tags) == 1:
                add(match[2], next(iter(tags)), match[1], "Network indicators and dated observation of the same host")
    # Undated indicators and roles expressed across paragraphs remain visible to
    # the reviewer. Registration dates and links to third-party lists are never evidence.
    text = " ".join([clean(p) for p in page.paragraphs] + [clean(cell) for table in page.tables for row in table for cell in row])
    # Lists and code examples can surface candidates, but never establish a role.
    candidate_text = " ".join([text, *(clean(parts) for parts in page.review_text)])
    mentioned.update(token for token in re.findall(r"[A-Za-z0-9.\[\]-]+", candidate_text) if "[.]" in token)
    headings = " ".join(clean(h) for h in page.headings)
    if (re.search(r"\b(false positives?|retract(?:ed|ion)|benign|legitimate|simulation|sinkhol(?:e|ed)|lab[- ]only)\b", headings, re.I)
            or re.search(r"\b(?:incorrectly|erroneously) (?:listed|attributed|identified)|\bwe (?:retract|withdraw)\b|"
                         r"\bfor (?:illustration|demonstration|training|testing) (?:purposes )?only\b|"
                         r"\b(?:domain|host|infrastructure) (?:has (?:since )?been|(?:is|was)(?: now)?) (?:benign|a false positive|sinkholed)\b",
                         text, re.I)):
        mentioned.update(entries)
        entries.clear()
    unresolved = {host for value in mentioned if (host := hostname(value.rstrip("."), suffixes)) and host not in entries}
    return published, list(entries.values()), sorted(unresolved)


def merge(catalog, observations, today):
    by_host = {item["host"]: item for item in catalog["domains"] if floor_date(item["observedOn"]) + WINDOW > today}
    sources = {item["url"]: dict(item) for item in catalog["sources"]}
    changed, overflow = set(), {}
    for url, publisher, published, rows in observations:
        source = sources.get(url)
        if source is None:
            source_id = publisher.lower() + "-" + hashlib.sha256(url.encode()).hexdigest()[:16]
            source = dict(id=source_id, publisher=publisher, url=url, publishedOn=published)
        for row in rows:
            host = row["host"]
            if host in by_host and floor_date(row["observedOn"]) <= floor_date(by_host[host]["observedOn"]):
                continue
            source_ids = {item["sourceId"] for name, item in by_host.items() if name != host}
            if (host not in by_host and len(by_host) >= 100) or len(source_ids | {source["id"]}) > 10:
                overflow.setdefault(url, set()).add(host)
                continue
            sources[url] = source
            by_host[host] = {**row, "sourceId": source["id"]}
            changed.add(host)
    if not changed:
        return None, [], [], overflow
    kept = list(by_host.values())
    retired = [item["host"] for item in catalog["domains"] if item["host"] not in by_host]
    used = {item["sourceId"] for item in kept}
    sources = [s for s in sources.values() if s["id"] in used]
    return {**catalog, "reviewedOn": today.isoformat(), "sources": sources, "domains": kept}, sorted(changed), retired, overflow


def scan(catalog, state, today, suffixes, fetch=download):
    if state is not None and (not isinstance(state, dict) or state.get("schemaVersion") != 1 or not isinstance(state.get("seen"), dict)
                              or not isinstance(state.get("review"), dict)):
        raise ValueError("Invalid discovery checkpoint")
    seen = dict(state["seen"]) if state is not None else {}
    review = dict(state["review"]) if state is not None else {}
    retries = dict(state.get("retry", {})) if state else {}
    capacity = dict(state.get("capacity", {})) if state else {}
    reports = discover(fetch)
    source_by_id = {source["id"]: source for source in catalog["sources"]}
    known_sources = {source["url"]: source for source in catalog["sources"]}
    previous_hosts = {}
    for entry in catalog["domains"]:
        url = source_by_id[entry["sourceId"]]["url"]
        previous_hosts.setdefault(url, set()).add(entry["host"])
    observations, work, checked, failures = [], [], [], {}
    for url, (publisher, modified) in sorted(reports.items(), key=lambda item: (item[1][1], item[0]), reverse=True):
        if state is None and modified and modified[:10] < catalog["reviewedOn"]:
            seen[url] = modified
        if modified and seen.get(url) == modified and url not in capacity:
            continue
        work.append((url, publisher, modified))
    # Bound traffic per check. Only inspected revisions are acknowledged. Process
    # undated articles after new ones so repeated comparisons cannot starve them.
    undated_after = state.get("undatedAfter", "") if state else ""
    def priority(item):
        url, _, modified = item
        if url in retries:
            return 1, retries[url], url
        if url in capacity and (not modified or seen.get(url) == modified):
            return 2, capacity[url]["checkedOn"], url
        if url in seen and not modified:
            return 3, url <= undated_after, url
        return 0, "", ""  # Keep newest-first sitemap order for new revisions.
    work.sort(key=priority)
    pending = max(0, len(work) - 20)
    for url, publisher, modified in work[:20]:
        try:
            raw = fetch(url, publisher, False)
            revision = modified or "sha256:" + hashlib.sha256(raw).hexdigest()
            if not modified:
                undated_after = url
            if not modified and seen.get(url) == revision and url not in capacity:
                retries.pop(url, None)
                continue
            published, entries, unresolved = inspect_article(raw, publisher, today, suffixes)
            source = known_sources.get(url)
            if source and (source["publisher"] != publisher or source["publishedOn"] != published):
                raise ValueError("Publisher metadata conflicts with the existing reviewed source")
        except (OSError, ValueError, http.client.HTTPException) as error:
            retries[url] = today.isoformat()
            failures[url] = str(error)
            continue
        retries.pop(url, None)
        observations.append((url, publisher, published, entries))
        checked.append(url)
        seen[url] = revision
        # A revision that omits a previously accepted host also merits review.
        previous = previous_hosts.get(url, set())
        unresolved = sorted(set(unresolved) | (previous - {entry["host"] for entry in entries}))
        # An old report may receive a new correction. Its revision date is
        # useful for review triage, never as a host observation.
        recent_report = max(published, modified[:10]) if modified else published
        if unresolved and (previous or floor_date(recent_report) + WINDOW > today):
            review[url] = {"publisher": publisher, "revision": revision, "publishedOn": published,
                           "candidateCount": len(unresolved), "candidates": [host.replace(".", "[.]") for host in unresolved[:100]]}
        else:
            review.pop(url, None)
    candidate, changed, retired, overflow = merge(catalog, observations, today)
    for url in checked:
        if url in overflow:
            capacity[url] = {"checkedOn": today.isoformat(), "count": len(overflow[url]),
                             "candidates": [host.replace(".", "[.]") for host in sorted(overflow[url])[:100]]}
        else:
            capacity.pop(url, None)
    counts = {name: sum(publisher == name for publisher, _ in reports.values()) for name in SITES}
    checkpoint = {"schemaVersion": 1, "seen": seen, "review": review, "undatedAfter": undated_after,
                  "retry": retries, "capacity": capacity}
    summary = {"indexed": counts, "checked": checked, "remainingReports": pending, "changedHosts": changed,
               "retiredHosts": retired, "needsContext": [url for url in checked if url in review],
               "waitingForCapacity": {url: len(hosts) for url, hosts in overflow.items()}, "retry": failures}
    return candidate, checkpoint, summary


def json_bytes(obj):
    return (json.dumps(obj, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def replace(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".report-", suffix=".tmp", delete=False) as tmp:
        name = Path(tmp.name)
        try:
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
        except BaseException:
            tmp.close()
            name.unlink(missing_ok=True)
            raise
    try:
        os.replace(name, path)
    finally:
        name.unlink(missing_ok=True)


@contextmanager
def lock(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as handle:
        handle.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield  # Closing the handle releases the OS lock, including on process exit.


def recover(root, journal, outputs=OUTPUTS, max_bytes=2 * 1024 * 1024):
    """Called under the rules lock. Recover interrupted writes before checking the network."""
    if journal.stat().st_size > max_bytes:
        raise ValueError("Oversized local publication journal")
    records = json.loads(journal.read_bytes())
    if set(records) != set(outputs):
        raise ValueError("Unexpected files in local publication journal")
    restore = {}
    all_new = True
    for name in outputs:
        path = root / name
        saved = records[name]["old"]
        before = None if saved is None else base64.b64decode(saved, validate=True)
        actual = path.read_bytes() if path.exists() else None
        new = actual is not None and hashlib.sha256(actual).hexdigest() == records[name]["newSha256"]
        all_new = all_new and new
        if actual != before:
            if not new:
                raise ValueError(f"Independent change in {name} during publication; preserved for review")
            restore[path] = before
    if not all_new:
        for path, original in reversed(restore.items()):
            if original is None:
                path.unlink()
            else:
                replace(path, original)
    journal.unlink()


def install_outputs(root, journal, outputs, limit):
    records = {}
    for name, data in outputs.items():
        path = root / name
        old = base64.b64encode(path.read_bytes()).decode("ascii") if path.exists() else None
        records[name] = {"old": old, "newSha256": hashlib.sha256(data).hexdigest()}
    record = json_bytes(records)
    if len(record) > limit:
        raise ValueError("Publication journal exceeds its recovery bound")
    replace(journal, record)
    try:
        for name, data in outputs.items():
            path = root / name
            if not path.exists() or path.read_bytes() != data:
                replace(path, data)
    except BaseException:
        recover(root, journal, outputs, limit)
        raise
    journal.unlink()


def publish(root, candidate, baseline, workspace, node, key=None):
    catalog_path = root / "lists/reported-threats.json"
    with tempfile.TemporaryDirectory(dir=workspace) as temporary:
        stage = Path(temporary)
        draft = stage / "reported-threats.json"
        draft.write_bytes(json_bytes(candidate))
        rules, feed = stage / "rules", stage / "feed"
        subprocess.run(["pwsh", "-NoProfile", "-File", str(root / "scripts/build-rules.ps1"), "-ThreatsOnly",
                        "-ThreatCatalogPath", str(draft), "-OutputDirectory", str(rules)], check=True, stdout=sys.stderr)
        sign = [node, str(root / "scripts/update-signing.cjs"), "publish-threats", "--rules", str(rules), "--out", str(feed)]
        subprocess.run(sign + (["--key", str(key)] if key else []), check=True, stdout=sys.stderr)
        outputs = {"rules/" + name: (rules / name).read_bytes() for name in FILES}
        outputs.update({"updates/threats/" + name: (feed / name).read_bytes() for name in (*FILES, "threat-evidence.sig")})
        outputs["lists/reported-threats.json"] = draft.read_bytes()
        with lock(root / "rules/.build.lock"):
            if catalog_path.read_bytes() != baseline:
                raise ValueError("Catalog changed while checking reports. Retry against the latest copy")
            install_outputs(root, workspace / "publication.json", outputs, 2 * 1024 * 1024)


def refresh(root, today, fetch, apply, node, key=None):
    workspace = root / ".artifacts/reported-threats"
    checkpoint = workspace / "discovery.json"
    catalog_path = root / "lists/reported-threats.json"
    with lock(workspace / "scan.lock"):
        journal = workspace / "publication.json"
        if journal.exists():
            if not apply:
                raise ValueError("Pending local publication requires --apply to recover")
            with lock(root / "rules/.build.lock"):
                recover(root, journal)
        baseline = catalog_path.read_bytes()
        catalog = json.loads(baseline)
        if catalog["maxAgeDays"] != WINDOW.days or today < floor_date(catalog["reviewedOn"]):
            raise ValueError("Unexpected evidence window or catalog from the future")
        state = json.loads(checkpoint.read_bytes()) if checkpoint.exists() else None
        suffix_file = root / "vendor/publicsuffix/public_suffix_list.dat"
        suffixes = {line.strip() for line in suffix_file.read_text(encoding="utf-8").splitlines() if line and not line.startswith("//")}
        candidate, next_state, summary = scan(catalog, state, today, suffixes, fetch)
        if candidate is not None and candidate["reviewedOn"] == catalog["reviewedOn"]:
            # The signed feed compares UTC review days. Leave these revisions
            # pending until tomorrow so installed clients can accept the update.
            return {**summary, "result": "waiting-for-next-UTC-review-day"}
        if not apply:
            return {**summary, "result": "preview"}
        if candidate is not None:
            publish(root, candidate, baseline, workspace, node, key)
        elif catalog_path.read_bytes() != baseline:
            raise ValueError("Catalog changed during discovery; retry")
        if state != next_state:
            replace(checkpoint, json_bytes(next_state))
        return {**summary, "result": "updated" if candidate is not None else "unchanged"}


def install_push_hook(root, node):
    # Configured Git hooks coexist with hooks from other tools. Git runs the
    # command in the checkout root and appends the remote name and push URL.
    hooks = subprocess.run(["git", "hook", "list", "pre-push"], cwd=root, capture_output=True)
    if hooks.returncode not in (0, 1):  # An empty hook list exits with 1.
        raise ValueError("This Git must support configuring a pre-push hook with git hook list")
    executable = shutil.which(node)
    if not executable:
        raise ValueError("Pass an installed Node executable with --node")
    command = shlex.join([Path(sys.executable).as_posix(), "-I", "-B", "scripts/check-threat-reports.py",
                          "--node", Path(executable).as_posix(), "--pre-push"])
    for field, value in (("command", command), ("enabled", "true"), ("event", "pre-push")):
        subprocess.run(["git", "config", "--local", "--replace-all", "hook.module-engine-threat-reports." + field, value],
                       cwd=root, check=True)


# -I deliberately excludes the working directory from module resolution.
ad_sources = runpy.run_path(str(Path(__file__).with_name("ad_list_sources.py")))
AD_OUTPUTS = (*ad_sources["SNAPSHOTS"], "lists/community-lists.json", "rules/ads.json", "rules/community.json",
              "rules/community-cosmetic.json", "rules/community-generic.css", "rules/community-generic-excepted.css",
              "rules/community-info.json", "rules/ad-list-update.json")
AD_INPUTS = ("lists/reviewed-domains.json", "lists/browser-patterns.json", "lists/site-ad-hosts.json", "lists/requested-ad-hosts.json")
AD_JOURNAL_LIMIT = 96 * 1024 * 1024


def refresh_ads(root, node, fetch=None, key=None):
    workspace = root / ".artifacts/ad-lists"
    journal = workspace / "publication.json"
    with lock(workspace / "scan.lock"):
        with lock(root / "rules/.build.lock"):
            if journal.exists():
                recover(root, journal, AD_OUTPUTS, AD_JOURNAL_LIMIT)
            originals = {name: (root / name).read_bytes() for name in AD_OUTPUTS}
            inputs = {name: (root / name).read_bytes() for name in AD_INPUTS}
        with tempfile.TemporaryDirectory(dir=workspace) as temporary:
            stage = Path(temporary)
            ad_sources["stage_sources"](root, stage, node, originals, fetch)
            rules = stage / "rules"
            env = {**os.environ, "PATH": str(Path(shutil.which(node) or node).resolve().parent) + os.pathsep + os.environ["PATH"]}
            subprocess.run(["pwsh", "-NoProfile", "-File", str(root / "scripts/build-rules.ps1"), "-CommunityListsPath",
                            str(stage / "lists/community-lists.json"), "-OutputDirectory", str(rules)], check=True, env=env)
            before, after = (json.loads((folder / "rules/community-info.json").read_bytes()) for folder in (root, stage))
            for name in ("networkRules", "cosmeticSelectors"):
                if after[name] < before[name] / 2:
                    raise ValueError("Refusing ad lists that lost over half their " + name)
            subprocess.run([node, str(root / "scripts/update-signing.cjs"), "publish-ads", "--rules", str(rules),
                            "--previous", str(root / "rules/ad-list-update.json")] + (["--key", str(key)] if key else []), check=True)
            outputs = {name: (stage / name).read_bytes() for name in AD_OUTPUTS}
            with lock(root / "rules/.build.lock"):
                if any((root / name).read_bytes() != old for name, old in (originals | inputs).items()):
                    raise ValueError("Ad lists changed during preparation. Retry against the latest files")
                if outputs == originals:
                    return "unchanged"
                install_outputs(root, journal, outputs, AD_JOURNAL_LIMIT)
                return "updated"


def check_push(root, remote_url, refs, today, node, fetch=download):
    repository = re.fullmatch(r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com(?::22)?/)"
                              r"jasxtd/module-engine(?:\.git)?/?", remote_url, re.ASCII | re.I)
    if not repository:
        return 0
    outgoing = {}
    for line in refs:
        _, commit, remote_ref, _ = line.split()
        if remote_ref.startswith("refs/heads/") and re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", commit) and commit.strip("0"):
            outgoing[remote_ref] = commit
    if not outgoing:
        return 0
    result = refresh(root, today, fetch, True, node)
    print(json.dumps(result, indent=2))
    print("Ad lists:", refresh_ads(root, node))
    if result["retry"]:
        return 1
    # The outgoing commit was selected before pre-push. Compare the actual
    # tree to the prepared files, including files that have yet to be tracked.
    if main := outgoing.get("refs/heads/main"):
        for label, outputs in (("threat list", OUTPUTS), ("ad lists", (*AD_OUTPUTS, *AD_INPUTS))):
            diff = subprocess.run(["git", "diff", "--quiet", "--no-ext-diff", main, "--", *outputs], cwd=root)
            committed = subprocess.check_output(["git", "ls-tree", "-r", "--name-only", main, "--", *outputs],
                                                cwd=root, text=True).splitlines()
            if diff.returncode > 1:
                diff.check_returncode()
            if diff.returncode or set(committed) != set(outputs):
                raise ValueError(f"The outgoing main commit does not contain the prepared {label}. "
                                 "Review and commit the catalog, rules and signed feed, then retry the push.")
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--apply", action="store_true", help="apply verified changes to the local catalog and signed feed")
    modes.add_argument("--install-push-hook", action="store_true", help="enable the pre-push check in this Git checkout")
    modes.add_argument("--pre-push", nargs=2, metavar=("REMOTE", "URL"), help=argparse.SUPPRESS)
    parser.add_argument("--node", default="node", help="installed Node 22+ executable used for signing")
    args = parser.parse_args()
    try:
        if args.install_push_hook:
            install_push_hook(ROOT, args.node)
            sys.exit(0)
        today = datetime.now(timezone.utc).date()
        if args.pre_push:
            sys.exit(check_push(ROOT, args.pre_push[1], sys.stdin, today, args.node))
        result = refresh(ROOT, today, download, args.apply, args.node)
        print(json.dumps(result, indent=2))
        if result["retry"]:
            sys.exit(1)
    except (OSError, ValueError, ET.ParseError, subprocess.CalledProcessError, http.client.HTTPException) as error:
        sys.exit(f"List check failed: {error}")
