"""Offline pre-push credential checks. Inspect Git objects, never working-tree files."""
import re
import subprocess


# Match on lowercase bytes. A literal prefilter keeps rule lists out of most regexes.
# Match payloads, not standalone marker strings in the signer or public keys.
PATTERNS = (
    (b"private key", rb"-----begin (?:[a-z0-9 -]{1,32} )?private key(?: block)?-----[ \t\r\n\\n]{1,24}(?:version:|proc-type:|[a-z0-9+/]{20})"),
    (b"dpapi", rb"module-engine-dpapi-1\r?\n[a-z0-9+/]{24}"),
    (b"putty-", rb"putty-user-key-file-[123]: [a-z0-9-]+"),
    (b"age-secret-", rb"age-secret-key-1[a-z0-9]{48}"),
    (b'"d"', rb'"d"\s{0,16}:\s{0,16}"[a-z0-9_-]{43,}={0,2}"'),  # private JWK component
    (b"authorization", rb"""authorization["']?\s{0,12}[:=]\s{0,12}["']?(?:basic\s+[a-z0-9+/]{22}|bearer\s+[a-z0-9_./+~-]{18})"""),
    (b"://", rb"""(?:postgres(?:ql)?|mongodb(?:\+srv)?|rediss?|mysql|amqps?|https?)://"""
             rb"""(?!user:password@[\w.-]+\.(?:test|invalid|example)(?=[:/?#\s"']|$))"""
             rb"""[^:/@\s"'<>]{1,96}:[^/@\s"'<>]{8,128}@"""),
    (b"accountkey", rb"accountkey=[a-z0-9+/]{40}"),
    (b"gh", rb"(?:gh[pousr]_[a-z0-9]{30}|github_pat_[a-z0-9_]{60})"),
    (b"akia", rb"\bakia[a-z0-9]{16}\b"),
    (b"aiza", rb"aiza[a-z0-9_-]{35}"),
    (b"sk-", rb"\bsk-(?:proj-|ant-|svcacct-)?[a-z0-9_-]{32}"),
    (b"sk_live_", rb"\bsk_live_[a-z0-9]{20}"),
    (b"xox", rb"\bxox[baprs]-[a-z0-9-]{20}"),
    (b"eyj", rb"\beyj[a-z0-9_-]{8,512}\.eyj[a-z0-9_-]{8,512}\.[a-z0-9_-]{16}"),
)
CHECKS = [(hint, re.compile(pattern)) for hint, pattern in PATTERNS]
LITERAL = re.compile(
    rb"""(?:api[_-]?key|secret(?:[_-]?(?:access[_-]?)?key)?|token|pass(?:word|phrase)|passwd|pwd)["']?"""
    # Ignore unquoted JS environment reads and function calls.
    rb"""\s{0,12}[:=]\s{0,12}(?!(?:process|import\.meta)\.env\.|[a-z_$][\w$.]{1,255}\()"""
    rb"""["'\x60]?([a-z0-9_+./=~!@#$%^&*?-]{16,256})""")
KEY_FILE = re.compile(
    rb" (?:\.env(?:\.(?!example\0|sample\0)[^\0/]{1,250})?|id_(?:ed25519|rsa|dsa|ecdsa)"
    rb"|[^\0/]{1,250}\.(?:key|pfx|p12|p8|ppk|jks))\0", re.I)
KEY_BYTES = re.compile(rb"\x30(?:\x81.|\x82..|[\x30-\x7f])\x02\x01(?:\x00\x30.{1,3}\x06[\x03-\x0b]|\x01\x04[\x20\x30\x42]|\x00\x02\x82)", re.S)


def match(data, kind):
    if kind == b"tree":
        found = KEY_FILE.search(data)
        if found:
            return found
    if b"\x02\x01" in data:
        found = KEY_BYTES.search(data)
        if found:
            return found
    lower = data.lower()
    for hint, regex in CHECKS:
        if hint in lower:
            found = regex.search(lower)
            if found:
                return found
    if any(word in lower for word in (b"key", b"secret", b"token", b"pass", b"pwd")):
        for found in LITERAL.finditer(lower):
            value = data[found.start(1):found.end(1)]
            if len(set(value)) < 10:
                continue
            if re.search(rb"[0-9]", value) and re.search(rb"[a-zA-Z]", value):
                return found
            # Long mixed-case secrets need not contain digits. Exclude ordinary identifiers.
            if len(value) >= 24 and len(re.findall(rb"[A-Z]", value)) >= 6 and len(re.findall(rb"[a-z]", value)) >= 6:
                return found
    return None


def inspect(stream, oid, kind, size):
    # Overlap chunks so a credential split at a read boundary is still checked.
    tail, line = b"", 1
    while size:
        block = stream.read(min(size, 64 * 1024))
        if not block:
            raise ValueError("Incomplete Git object during secret check")
        size -= len(block)
        data = tail + block
        found = match(data, kind)
        if found:
            position = line + data.count(b"\n", 0, found.start())
            # Names, subjects, exception output and matching lines can themselves contain secrets.
            raise ValueError(f"Possible secret in Git {kind.decode()} {oid[:12].decode()}, line {position}. "
                             "Inspect the outgoing history locally before retrying.")
        tail = data[-2048:]
        line += data.count(b"\n", 0, len(data) - len(tail))


def check_outgoing(root, git, refs):
    """Check every object reachable from outgoing refs except known remote history."""
    tips, bases = set(), set()
    for line in refs:
        fields = line.split()
        if len(fields) != 4 or not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", fields[1]) or not re.fullmatch(
                r"[0-9a-f]{%d}" % len(fields[1]), fields[3]):
            raise ValueError("Malformed Git ref during secret check")
        _, tip, _, base = fields
        if tip.strip("0"):
            tips.add(tip.encode("ascii"))
            if base.strip("0"):
                bases.add(base.encode("ascii"))
    if not tips:
        return

    command = [git, "--no-replace-objects", "--no-lazy-fetch"]

    def query(args, records):
        return subprocess.run(command + args, cwd=root, input=b"\n".join(records) + b"\n",
                              capture_output=True, check=True).stdout.splitlines()

    # Only exclude history advertised by the receiver. For a new ref or missing
    # local base, inspect the full reachable history, including intermediate commits.
    if bases:
        known = query(["cat-file", "--batch-check=%(objectname)"], bases)
        tips.update(b"^" + oid for oid in known if oid in bases)
    objects = query(["rev-list", "--objects", "--no-object-names", "--stdin"], tips)
    with subprocess.Popen(command + ["cat-file", "--batch"], cwd=root, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as reader:
        for oid in objects:
            reader.stdin.write(oid + b"\n")
            reader.stdin.flush()
            header = reader.stdout.readline().split()
            if (len(header) != 3 or header[0] != oid or header[1] not in (b"blob", b"commit", b"tag", b"tree")
                    or not header[2].isdigit()):
                raise ValueError("Cannot read outgoing object during secret check")
            inspect(reader.stdout, oid, header[1], int(header[2]))
            if reader.stdout.read(1) != b"\n":
                raise ValueError("Invalid Git object boundary during secret check")
        reader.stdin.close()
        if reader.wait():
            raise ValueError("Could not finish Git secret check")
    print(f"Local secret check passed for {len(objects)} outgoing Git objects.")
