# Reviewed domain contract, version 1

`reviewed-domains.json` is the canonical offline catalog. `scripts/build-rules.ps1`
validates it, builds browser rules, and exports the same catalog to
`rules/reviewed-domains.json`. `scripts/export-cyberassist.ps1 -CyberAssistRoot <root>`
validates the export and copies it into CyberAssist source with a backup. Add
`-Check` to verify equality without changing files. CyberAssist embeds that snapshot
in its core assembly; a build is required to use a new catalog.

The structural review contains 94 ad, 80 tracker and 73 unverified domain records.
There are **zero independently evidenced malicious domains in this v1 catalog**. The categories come
from inherited local lists and are not current reputation assertions. Former malware
entries are retained for observation only and generate no browser blocking rules.
`review-decisions.json` records category decisions and the two excluded miner filename
patterns. Six ad URL heuristics remain in `browser-patterns.json`, with their original
third-party and resource-type conditions; they are never exported as domain indicators.

`requested-ad-hosts.json` separately records explicit user ad-block requests, including
the request date and reason. The 12 November exact `pxl.wheelroot.com` request is
retained; the 14 November user report adds `wheelroot.com` and all its subdomains,
including page navigation. The report is not independent malware verification.
These entries are never exported to the
reviewed-domain contract or threat list. They use priority 4 in the ad ruleset, like
custom request filters: community exceptions cannot undo them, while explicit
Always Allowed and custom request exceptions still take precedence. Turning off
the ad layer or pausing protection disables them. The builder accepts canonical DNS
hosts with explicit `exact` or `subdomains` scope, rejects duplicate or malformed
entries, and performs no lookups.

The separate `passive-domain-review-2026-10-18.json` records a later passive search of
all 73 unverified entries. No entry met the user-selected recent dated-evidence
threshold, so it adds no blocks. Four explicit vendor threat descriptions were undated.
This research record is not a version-1 catalog or build input; it must not be imported
as one. See [the complete findings](../docs/history/DOMAIN-REVIEW-2026-10-18.md) for scope and limits.

Each record has a canonical ASCII hostname, `exact` or `subdomains` matching (the latter
includes the apex), its category, source ID and original rule ID, and original browser
priority, party scope and resource types. Parent and child entries are retained when
present in the source: matching reports every applicable entry and its source scope.
Exact duplicate domains or source rule IDs are refused, rather than silently merged.

Source records name the local pre-review rules file and its SHA-256. These identify
the bytes reviewed, not the domain's operator, current reputation, or an upstream
provider. The initial files are preserved in the review backup. `reviewedAtUtc` dates
only the structural review. `lastVerifiedUtc` and `expiresUtc` must be null in version 1:
there is no dated reputation evidence to supply. This version rejects malware categories,
confidence claims, fabricated verification dates and unknown fields. Future evidenced
malware uses the separate browser-only contract below; a download alone is insufficient.

Both the PowerShell importer and CyberAssist validate a closed schema, duplicate JSON
properties, UTF-8/JSON depth, a 1 MiB byte limit, at most 5,000 domains, provenance shape,
category/source relationships, bounds, label lengths, IDN encoding, special/reserved
names, malformed suffixes and browser scope. Production records must be lowercase
ASCII without a trailing dot or URL/filter syntax. Query matching normalizes case,
a single root dot and IDNs, then compares whole DNS labels. It never strips `www` or
looks up an address. Common public-suffix-only shapes such as `co.uk` are rejected;
there is no downloaded public suffix registry, so syntax checks cannot prove that a
name is registered, active, controlled by its previous owner, or currently malicious.

Old online/CSV build switches now fail explicitly. No URLhaus cache is activated by
this workflow. Each build is serialized, stages every output before replacement and
rolls back on publication failure. Rebuilds do not refresh the structural-review date.
The digests detect changed snapshots; they are not signatures against a compromised
local administrator or source tree.

Run `pwsh -NoProfile -File tests/rules.test.ps1` for synthetic offline import, rejection,
scope, rollback, export and drift checks. These checks do not resolve or request any
catalog hostname and do not establish live browser enforcement or reputation.

## Community list snapshots, browser-only layer

`community-lists.json` (`reviewKind: community-filter-snapshots`) records each filter-list
snapshot stored under `community/`: `id`, `title`, `file`, HTTPS `source`, `updates`, `license`,
`downloadedAtUtc` and `sha256`. The builder refuses unknown or missing fields, duplicate ids,
files outside `community/`, non-HTTPS sources, an `updates` other than `download` or `release`,
future download times, files over 8 MiB, and any file whose SHA-256 differs from its record. It
reads the snapshots locally. The maintainer’s pre-push hook refreshes EasyList, EasyList China, EasyPrivacy
and the four uBlock snapshots at a single official uAssets commit. The catalog labels EasyList
family snapshots `download` and uBlock snapshots `release`.
The extension reads the signed project feed. [Development](../docs/DEVELOPMENT.md#filter-list-updates-in-the-extension)

`ublock-filters.txt` is uBlock filters, the main list of uBlock Origin, from the `filters/`
folder of [uBlockOrigin/uAssets](https://github.com/uBlockOrigin/uAssets). The
[snapshot catalog](community-lists.json) records the exact commit and SHA-256 for this release.
`scripts/make-ublock-snapshot.cjs` assembles the approved files offline. It places each included
file between `! >>>>>>>> name` and `! <<<<<<<< name` comments and replaces the
`%timestamp%` in `! Last modified:` with the commit time. The same inputs give the same bytes.
The extension package includes all four uBlock snapshots alongside the compiled rules.
Privacy, Badware risks and Quick fixes are individual files with a commit timestamp.
The additional resource-abuse include in Privacy is inert. EasyPrivacy omits three exact
public filters whose paths or hostnames collide with the repository privacy check.
The hook pins the omitted lines by SHA-256. The catalog hashes the packaged inputs.

The four supplemental lists contribute blocks and hiding rules. Their exceptions cannot
be scoped to that list in a shared ruleset, so the converters skip them and record a count.
For Badware, a plain host with only `$all` covers the supported resource types including
top-level navigation. Other `$all` patterns are skipped. Badware is a community list,
separate from the optional dated Reported Threats evidence.

The converters read uBlock Origin's own syntax as follows:

- **`!#if`, `!#else` and `!#endif` blocks.** A block is used only when its condition holds in
  every browser Module Engine supports, and its `!#else` part only when the condition fails in
  all of them. `false`, `cap_html_filtering`, `cap_ipaddress`, `env_safari`, `env_mobile` and
  `ext_ubol` are false: Module Engine has no HTML filtering or IP-address matching, supports
  desktop Chrome, Edge and Firefox, and is not uBlock Origin Lite. Every other name, such as
  `env_firefox` or `env_chromium`, is unknown. One bundle serves every browser, so a block
  that depends on an unknown name is left out, with its `!#else` part. `!`, `&&`, `||` and
  parentheses combine names with three-valued logic, so `env_firefox && false` is false.
  Mixing `&&` and `||` without parentheses is unknown. Nested blocks are supported; a block
  without `!#endif` ends with its list. Lines left out are counted under two `conditional:`
  reasons.
- **HTML filters** (`##^…`), which edit a page's source before it is parsed, are skipped and
  counted with snippet filters.
- **`$ghide` and `$ehide`** are read as `$generichide` and `$elemhide`.

uBlock filters also uses syntax the converters skip and count: `$redirect`, `$removeparam`,
`$csp`, `$denyallow`, `$badfilter`, `name.*` sites, regular expressions and trusted scriptlets,
among others. `$badfilter` cancels another filter in uBlock Origin. Here it is skipped, so the
filter it names stays. In this snapshot that keeps two exceptions uBlock Origin would cancel:
`@@||succeedscene.com^$script` from EasyList (in effect before this list was added) and
`@@||zefoy.com/assets/$script,1p` from uBlock filters itself. The other cancelled filters use
options the converters skip anyway.

`scripts/community-list-tools.ps1` converts the snapshots into `rules/community.json` (the
switchable `community_ruleset`), `rules/community-cosmetic.json` (generic and site-specific hiding rules
and their exceptions), the registered generic stylesheets `rules/community-generic.css` and
`rules/community-generic-excepted.css`, and `rules/community-info.json` (versions, counts and skipped filters by
reason). Blocks get priority 1, exceptions 2 and `$important` blocks 3; the allow list is 4, reported threats 5, custom blocks 50 and site pauses 10000.
Exceptions for domains on Module Engine's own ad, tracker or site-check lists are dropped, and path
exceptions exclude those domains. The build fails if the snapshots would exceed 29,000
rules, which keeps room in Chrome's guaranteed 30,000-rule budget. The compiled total is
`networkRules` in [community-info.json](../rules/community-info.json).
The lists are third-party data: EasyList, EasyList China and EasyPrivacy under the EasyList licence, and
uBlock filters under the GNU GPL version 3. See the main README for attribution.

The cosmetic bundle now uses `schemaVersion: 3`: `hide` and `allow` retain the
domain-to-selector maps (`allow["*"]` holds global selector exceptions), `generic`
contains global selectors, and `scoped` contains `{include, exclude, selector,
exception}` rules with excluded sites. `disableGeneric` and `disableAll` hold
host-wide `generichide` and `elemhide` exceptions. Path-specific and unsupported
option combinations are counted as skipped rather than expanded to a whole site.
A site the builder cannot represent, such as an `amazon.*` wildcard (which needs a
public-suffix lookup), is dropped from a rule's site list and counted; the rule is kept
for its other sites. A rule is skipped instead when every included site was dropped,
since its exclusions alone would make it generic, or when an excluded site is
unsupported, since dropping an exclusion would widen the rule.
`procedural` contains `{include, exclude, selector, exception, procedure}` records.
The procedure holds a CSS subject and ordered text/child/ancestor operations, with
nested child plans preserved. These are data, never JavaScript or regex source.
The installed Node 22+ runtime runs `scripts/compile-procedural.cjs` offline so the
builder and extension use the same parser in `cosmetic.js`. Unsupported syntax and
unscoped advanced blocking are counted and skipped. Browser-native CSS validation
runs again before a procedure is activated. The runtime still accepts schema 2
bundles, which contain no advanced rules.

`scriptlets` contains `{include, exclude, exception, name, args}` records for
`site##+js(...)` and `site#@#+js(...)` filters; an exception with an empty `name`
turns every scriptlet off on its sites. `scripts/compile-scriptlets.cjs` checks them
offline with the extension's own parser in `src/blocking/scriptlets.js`, so a
filter whose scriptlet or arguments the extension does not support is counted and
skipped, as are scriptlet filters without a site. Names and arguments are data:
the extension runs only its own packaged scriptlets with them. EasyList and EasyList
China contain no scriptlet filters. The build records the accepted count in `scriptletRules`
and the number skipped for unsupported names or arguments in `skipped` in `community-info.json`. Sites
written as `name.*` are dropped as for site hiding. A bundle without the key has no
scriptlets. The converters accept at most 20,000 scriptlet candidates.

Generic selectors are also compiled into two stylesheets that the extension
registers for http(s) frames, instead of sending the list to every frame.
`scripts/compile-generic-css.cjs`, run offline by the builder like the procedural
compiler, writes every generic selector that no exception touches to
`community-generic.css`, and those that some site exempts to
`community-generic-excepted.css`, which is not injected on those sites. The
optional `genericStatic` record lists the `excepted` selectors, their
`exceptedSites`, and `perFrame` selectors that stay in each frame's state: those
with an exception that applies everywhere except listed sites, and any the
compiler cannot rewrite safely. `allow["*"]` selectors are in neither sheet.
Without `genericStatic`, the runtime sends generic selectors in frame state as
before.

Every selector uses the zero-specificity condition `:not(:where([data-me-generic-off] *))`.
Simple classes and IDs share it through CSS nesting (`&.ad` and `&#ad`) to
reduce parsing work. Other selectors carry the same condition directly.
A frame can revoke both sheets by setting the attribute on its root element.
A rule holds at most 256 selectors
and 8,000 selector characters, because Blink ignores selectors after the first
8,192 simple selectors of one rule. Escaped or uncommon selectors get a rule of
their own, so one that a browser rejects cannot void its neighbours.
`tests/generic-css.test.cjs` checks that the committed stylesheets match a
rebuild from the committed bundle.
This browser-only format does not change the shared reviewed-domain v1 contract.

## Site ad hosts, browser-only list

`site-ad-hosts.json` (`reviewKind: observed-site-ad-hosts`) records ad hosts seen on a
named site by the opt-in `tests/site-ad-check.cjs`. Each entry has the canonical
`domain`, the UTC date `observedOnUtc`, the `site` it was seen on, its observed `role`, and
the committed `evidence` file under `lists/evidence/` that records the request. Raw browser
output stays in the ignored `verification/` folder; copy reviewed build inputs into
`lists/evidence/` before adding them to the catalog. The builder turns each
entry into an ad rule (ids from 1001, `||domain^`, page loads included so a click pop-up to
the host is blocked too). Like the URL patterns, the list is browser-only: it is not part of
the v1 catalog and is never exported to CyberAssist.

The builder refuses unknown or missing fields, non-canonical or duplicate hosts, future or
invalid dates, evidence paths outside `lists/evidence/` or to missing files, and any host
already in the v1 catalog, so an `unverified` catalog entry cannot be activated through
this list. A recorded ad role is not a malware verdict, and generated-looking ad domains
may be replaced by their network; recheck the site and add the new host when that happens.

## Dated browser threat reports, separate contract

`reported-threats.json` is a distinct input with `reviewKind: passive-dated-threat-reports`.
It does not change or extend the v1 catalog and is not consumed by the CyberAssist exporter.
The first review covered 24 exact hosts from Proofpoint and Volexity HTML reports dated
2026-09-09. The 2026-12-01 UTC review added two exact hosts, bringing the total to 26.
Volexity documented a malware download from one host and command-and-control traffic
to the other during the September 3–4 campaigns. Both entries use month precision
because the report gives a campaign interval. Registration dates alone did not qualify
a hostname. [Volexity investigation](https://www.volexity.com/blog/2026/09/21/mind-the-patch-gap-part-2-fake-websites-used-to-deploy-chrome-windows-0-day-exploits/).

Each record preserves its source, report section, observed date precision,
and malicious role. No inferred subdomains, speculative shared-IP neighbors, undated
warnings, or former unverified entries are promoted.

`scripts/threat-report-tools.ps1` validates the closed schema, strict UTF-8, 128 KiB / 100
host bounds, unique canonical names, exact-only scope, publisher/report URLs, supported
roles, real calendar dates, and observations recent at review. URLs are references only;
the builder never requests them. Only approved publisher HTTPS blog pages are accepted;
web-hosted text files and binary download URLs are rejected. The maintainer’s pre-push check reads
the publishers' reports and adds an exact hostname when the report explicitly supports
its malicious role and observation date. Ambiguous indicators are saved for human review.

The builder emits `rules/threats.json` and `rules/threat-policy.json` together. The whole
batch expires 180 days after its earliest observation. Month-only evidence uses the first
day of that month conservatively, without inventing a precise last-seen date. The review
date and later rebuilds do not refresh evidence. This batch expires at 00:00 UTC on
2027-02-28. The extension marks an expired list and follows the user's expiry setting.
Enabled installs check for a newer signed list once on browser launch or extension reload.
[Check trusted reports](../docs/DEVELOPMENT.md#checking-trusted-reports) · [Publish a signed list](../docs/DEVELOPMENT.md#publishing-a-reported-threat-update).

The window was 90 days until 18 November 2026. That day's review found no qualifying
newer report from either publisher, and the user chose to keep these 24 hosts for 180
days rather than let the layer lapse on 30 November. No observation date or source
changed; only the allowed age did. The builder and the evidence panel accept only this
window, and the runtime refuses an expiry more than 180 days after the evidence date.

Run `pwsh -NoProfile -File tests/threat-rules.test.ps1` for offline schema, expiry,
exact-boundary, legacy-exclusion and failed-publication checks. See the
[dated-threat review](../docs/history/THREAT-ADDITIONS-2026-10-18.md) for sources and browser validation.
