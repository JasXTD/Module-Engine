#Requires -Version 7.0
# Converts local EasyList-format snapshots into browser rules and site-specific
# hiding rules. Offline only: list lines are data; nothing is fetched or resolved.
# Filters that need runtime features this extension does not have are skipped and
# counted, never approximated with a broader rule.

$CommunityTypeMap = @{
    script = 'script'; image = 'image'; stylesheet = 'stylesheet'; css = 'stylesheet'; object = 'object'
    xmlhttprequest = 'xmlhttprequest'; xhr = 'xmlhttprequest'; subdocument = 'sub_frame'; frame = 'sub_frame'
    ping = 'ping'; beacon = 'ping'; media = 'media'; font = 'font'; websocket = 'websocket'; other = 'other'
}
# Chrome guarantees each extension 30,000 enabled static rules; leave room for
# Module Engine's own ad, tracker and threat rulesets.
$CommunityMaxRules = 29000
$CommunityDomainChunk = 1000
$CommunityProcedural = [regex]'(?i):(-abp-|has-text|contains|xpath|matches-|upward|min-text-length|watch-attr|others|remove|style|if\(|if-not|nth-ancestor|matches-path|matches-media)'
$CommunityCosmetic = [regex]'^(?<domains>[^\s/|^$@#]*)(?<sep>#@?[?$%]?#|\$@?\$)(?<body>.+)$'
$CommunityDomainOnly = [regex]'^\|\|(?<host>[^/^*|:?=&]+)\^\|?$'
$CommunityOptions = [regex]'^[A-Za-z0-9~_,=|.*:/\-]+$'
# uBlock Origin's !#if condition names that are false in every browser Module Engine
# supports; every other name is unknown. See evaluateCondition in community-lists.js.
$CommunityFalseConditions = [Collections.Generic.HashSet[string]]::new([string[]]@('false','cap_html_filtering','cap_ipaddress','env_safari','env_mobile','ext_ubol'), [StringComparer]::Ordinal)
$CommunityNotApplying = 'conditional: block that does not apply to Module Engine'
$CommunityUnknownCondition = 'conditional: block for some browsers only, or an unknown condition'

function Invoke-CommunityNegation($Value, [int]$Count) {
    if ($null -eq $Value -or $Count % 2 -eq 0) { return $Value }
    return !$Value
}
function Join-CommunityCondition($Group) {
    $values = $Group.values
    if ($Group.operator -ceq '||') {
        if ($values.Contains($true)) { return $true }
        if ($values.Contains($null)) { return $null }
        return $false
    }
    if ($values.Contains($false)) { return $false }
    if ($values.Contains($null)) { return $null }
    return $true
}
# An !#if condition: $true, $false, or $null when unknown, with three-valued logic.
function Get-CommunityCondition([string]$Text) {
    $tokens = @(($Text -creplace '&&|\|\||[()!]', ' $0 ') -split '\s+' | Where-Object { $_ })
    if ($tokens.Count -gt 50) { return $null }
    $groups = [Collections.Generic.List[object]]::new()
    $groups.Add(@{ values = [Collections.Generic.List[object]]::new(); operator = $null; negations = 0 })
    $operand = $true
    $negations = 0
    foreach ($token in $tokens) {
        $group = $groups[$groups.Count - 1]
        if ($operand) {
            if ($token -ceq '!') { $negations++; continue }
            if ($token -ceq '(') {
                $groups.Add(@{ values = [Collections.Generic.List[object]]::new(); operator = $null; negations = $negations })
                $negations = 0
                continue
            }
            if ($token -cnotmatch '^[a-z0-9_]+$') { return $null }
            $group.values.Add((Invoke-CommunityNegation ($CommunityFalseConditions.Contains($token) ? $false : $null) $negations))
            $negations = 0
            $operand = $false
        } elseif ($token -ceq '&&' -or $token -ceq '||') {
            if ($group.operator -and $group.operator -cne $token) { return $null }
            $group.operator = $token
            $operand = $true
        } elseif ($token -ceq ')' -and $groups.Count -gt 1) {
            $groups.RemoveAt($groups.Count - 1)
            $groups[$groups.Count - 1].values.Add((Invoke-CommunityNegation (Join-CommunityCondition $group) $group.negations))
        } else { return $null }
    }
    if ($operand -or $groups.Count -gt 1) { return $null }
    return Join-CommunityCondition $groups[0]
}
function Get-CommunityConditionReason($Value) {
    if ($null -eq $Value) { return $CommunityUnknownCondition }
    if ($Value) { return $null }
    return $CommunityNotApplying
}

function Invoke-CosmeticCompiler([string]$Script, [string]$Json, [string]$Name) {
    # No shell, packages or network: the installed Node runtime reads bounded
    # local JSON. Explicit UTF-8 preserves Chinese labels on every Windows locale.
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $start.ArgumentList.Add((Join-Path $PSScriptRoot $Script))
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
    $start.StandardOutputEncoding = [Text.UTF8Encoding]::new($false, $true)
    $start.StandardErrorEncoding = [Text.UTF8Encoding]::new($false, $true)
    $process = [Diagnostics.Process]::Start($start)
    try {
        $output = $process.StandardOutput.ReadToEndAsync()
        $errorOutput = $process.StandardError.ReadToEndAsync()
        $write = $process.StandardInput.WriteAsync($Json)
        if (!$write.Wait(10000)) { throw "$Name compiler input timed out." }
        $process.StandardInput.Close()
        if (!$process.WaitForExit(15000)) { throw "$Name compiler timed out." }
        if ($process.ExitCode -ne 0) { throw $errorOutput.GetAwaiter().GetResult() }
        return ($output.GetAwaiter().GetResult() | ConvertFrom-Json -AsHashtable)
    } finally {
        if (!$process.HasExited) { $process.Kill($true); $process.WaitForExit() }
        $process.Dispose()
    }
}

function ConvertTo-ProceduralRules($Candidates) {
    if (!$Candidates.Count) { return @{ rules=@(); skipped=@{} } }
    return Invoke-CosmeticCompiler 'compile-procedural.cjs' (ConvertTo-Json -InputObject @($Candidates) -Depth 5 -Compress) 'Procedural'
}

# Scriptlet filters are checked by the extension's own parser; see compile-scriptlets.cjs.
function ConvertTo-ScriptletRules($Candidates) {
    if (!$Candidates.Count) { return @{ rules=@(); skipped=@{} } }
    return Invoke-CosmeticCompiler 'compile-scriptlets.cjs' (ConvertTo-Json -InputObject @($Candidates) -Depth 5 -Compress) 'Scriptlet'
}

# Generic selectors become two static stylesheets that the extension registers
# instead of sending them to every frame. Selectors some site exempts form the
# second sheet, which is not injected on those sites; see compile-generic-css.cjs.
function ConvertTo-GenericStylesheets($Generic, $Allow, $Rules) {
    $exceptions = @($Rules | Where-Object { $_.exception } | ForEach-Object {
        [ordered]@{ include=@($_.include); exclude=@($_.exclude); selector=$_.selector } })
    $json = ConvertTo-Json -InputObject ([ordered]@{ generic=@($Generic); allow=$Allow; exceptions=$exceptions }) -Depth 5 -Compress
    $result = Invoke-CosmeticCompiler 'compile-generic-css.cjs' $json 'Generic stylesheet'
    return @{
        Stylesheets = $result.stylesheets
        Static = [ordered]@{ excepted=@($result.genericStatic.excepted); exceptedSites=@($result.genericStatic.exceptedSites); perFrame=@($result.genericStatic.perFrame) }
        Counts = $result.counts
    }
}

function ConvertTo-CommunityHost([string]$Value) {
    if (!$Value -or $Value.Length -gt 253) { return $null }
    $hostName = $Value.ToLowerInvariant().TrimEnd('.')
    if ($hostName -match '[^\x21-\x7e]') {
        try { $hostName = [Globalization.IdnMapping]::new().GetAscii($hostName).ToLowerInvariant() } catch { return $null }
    }
    $labels = $hostName.Split('.')
    if ($labels.Count -lt 2) { return $null }
    foreach ($label in $labels) { if ($label -notmatch '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$') { return $null } }
    return $hostName
}

function Read-CommunityListCatalog([string]$Path) {
    $document = Read-BoundedJson $Path 64KB
    try {
        $root = $document.RootElement
        Assert-JsonKeys $root @('schemaVersion','reviewKind','lists')
        if ($root.GetProperty('schemaVersion').ValueKind -ne 'Number' -or $root.GetProperty('schemaVersion').GetInt32() -ne 1 -or
            (Get-JsonString $root.GetProperty('reviewKind')) -cne 'community-filter-snapshots' -or
            $root.GetProperty('lists').ValueKind -ne 'Array' -or $root.GetProperty('lists').GetArrayLength() -gt 10) {
            throw 'Invalid community list catalog.'
        }
        $base = Split-Path ([IO.Path]::GetFullPath($Path)) -Parent
        $ids = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        # The original catalog distinguishes single publisher files from assembled release snapshots.
        $keys = @('id','title','file','source','updates','license','downloadedAtUtc','sha256')
        $lists = foreach ($item in $root.GetProperty('lists').EnumerateArray()) {
            Assert-JsonKeys $item $keys
            $entry = [ordered]@{}
            foreach ($key in $keys) { $entry[$key] = Get-JsonString $item.GetProperty($key) 300 }
            $downloaded = [DateTimeOffset]::MinValue
            if ($entry.id -cnotmatch '^[a-z0-9-]{1,40}$' -or !$ids.Add($entry.id) -or $entry.updates -cnotin @('download','release') -or
                $entry.file -cnotmatch '^community/[A-Za-z0-9._-]+\.txt$' -or $entry.source -cnotmatch '^https://[^\s]+$' -or
                $entry.sha256 -cnotmatch '^[0-9a-f]{64}$' -or $entry.downloadedAtUtc -cnotmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$' -or
                ![DateTimeOffset]::TryParse($entry.downloadedAtUtc, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$downloaded) -or
                $downloaded -gt [DateTimeOffset]::UtcNow.AddMinutes(5)) {
                throw "Invalid community list entry: $($entry.id)"
            }
            $file = Join-Path $base $entry.file
            $info = Get-Item -LiteralPath $file -ErrorAction Stop
            if ($info.Length -gt 8MB) { throw "Community list is too large: $($entry.id)" }
            $bytes = [IO.File]::ReadAllBytes($file)
            if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant() -cne $entry.sha256) {
                throw "Community list $($entry.id) does not match its recorded SHA-256. Update the catalog deliberately after reviewing a new snapshot."
            }
            $entry.text = [Text.UTF8Encoding]::new($false, $true).GetString($bytes)
            $entry
        }
        return @($lists)
    } finally { $document.Dispose() }
}

# $ProtectedDomains are Module Engine's own blocked domains. Community exceptions may
# undo community blocks only, so they never apply to requests for these domains.
function ConvertFrom-CommunityLists($Lists, [string[]]$ProtectedDomains = @()) {
    $protectedSet = [Collections.Generic.HashSet[string]]::new([string[]]$ProtectedDomains, [StringComparer]::Ordinal)
    $isProtected = { param($hostName)
        $labels = $hostName.Split('.')
        for ($i = 0; $i -lt $labels.Count - 1; $i++) { if ($protectedSet.Contains(($labels[$i..($labels.Count - 1)] -join '.'))) { return $true } }
        foreach ($domain in $protectedSet) { if ($domain.EndsWith('.' + $hostName)) { return $true } }
        return $false
    }
    $limitedExceptions = 0
    $skipped = @{}
    $skip = { param($reason) $skipped[$reason] = 1 + ($skipped[$reason] ?? 0) }
    $hide = @{}
    $allow = @{}
    $generic = [Collections.Generic.SortedSet[string]]::new([StringComparer]::Ordinal)
    $scoped = [Collections.Generic.List[object]]::new()
    $proceduralCandidates = [Collections.Generic.List[object]]::new()
    $scriptletCandidates = [Collections.Generic.List[object]]::new()
    $disableGeneric = [Collections.Generic.SortedSet[string]]::new([StringComparer]::Ordinal)
    $disableAll = [Collections.Generic.SortedSet[string]]::new([StringComparer]::Ordinal)
    $groups = [ordered]@{}
    $single = [ordered]@{}
    $infoLists = @()
    foreach ($list in $Lists) {
        $header = @{}
        # Keep supplements additive. A DNR allow would affect other lists too.
        $supplemental = $list.id -cin @('easyprivacy','ublock-privacy','ublock-badware','ublock-quick-fixes')
        # Open !#if blocks, innermost last, and why the current lines are left out
        # ($null while they are used); see convert() in community-lists.js.
        $blocks = [Collections.Generic.List[object]]::new()
        $leftOut = $null
        foreach ($line in $list.text -split "`r?`n") {
            $line = $line.Trim()
            if (!$line) { continue }
            if ($line -cmatch '^!#(if|else|endif)(?![A-Za-z0-9_])(.*)$') {
                $kind = $Matches[1]
                if ($kind -ceq 'if') {
                    $value = Get-CommunityCondition $Matches[2].Trim()
                    $blocks.Add(@{ value = $value; outer = $leftOut; inElse = $false })
                    if ($null -eq $leftOut) { $leftOut = Get-CommunityConditionReason $value }
                } elseif ($blocks.Count -and $kind -ceq 'endif') {
                    $leftOut = $blocks[$blocks.Count - 1].outer
                    $blocks.RemoveAt($blocks.Count - 1)
                } elseif ($blocks.Count) {
                    $block = $blocks[$blocks.Count - 1]
                    # A second !#else leaves the rest of its block out.
                    if ($block.inElse) { $block.value = $null }
                    $block.inElse = $true
                    $leftOut = $block.outer ?? (Get-CommunityConditionReason ($null -eq $block.value ? $null : !$block.value))
                }
                continue
            }
            if ($line[0] -eq '!' -or $line[0] -eq '[') {
                if ($leftOut) { continue }
                if ($line -match '^!\s*(Version|Last modified|Title):\s*(.+)$' -and !$header.ContainsKey($Matches[1])) { $header[$Matches[1]] = $Matches[2].Trim() }
                continue
            }
            if ($leftOut) { & $skip $leftOut; continue }
            if ($supplemental -and ($line.StartsWith('@@') -or $line.Contains('#@'))) {
                & $skip 'supplement: cross-list exception'; continue
            }
            $cosmetic = $CommunityCosmetic.Match($line)
            if ($cosmetic.Success) {
                $sep = $cosmetic.Groups['sep'].Value
                if ($sep -cnotin @('##','#@#','#?#','#@?#')) { & $skip 'cosmetic: snippet or HTML filter'; continue }
                $domainText = $cosmetic.Groups['domains'].Value
                $selector = $cosmetic.Groups['body'].Value.Trim()
                # uBlock Origin's HTML filters (##^...) edit a page's source before it is parsed.
                if ($selector.StartsWith('^', [StringComparison]::Ordinal)) { & $skip 'cosmetic: snippet or HTML filter'; continue }
                # ##+js(...) and #@#+js(...) are scriptlet filters, checked after the lists are read.
                $scriptletBody = $selector.StartsWith('+js(', [StringComparison]::Ordinal)
                $isScriptlet = ($sep -ceq '##' -or $sep -ceq '#@#') -and $scriptletBody
                if (!$isScriptlet -and ($selector.Length -gt 1000 -or $selector -match '[{}\x00-\x1f]|/\*|\*/' -or $scriptletBody)) {
                    & $skip 'cosmetic: procedural or unsafe selector'; continue
                }
                $isProcedure = !$isScriptlet -and ($sep.Contains('?') -or $CommunityProcedural.IsMatch($selector))
                $isException = $sep.Contains('@')
                if (!$domainText) {
                    # A scriptlet for every site, or an exception for every site, is not taken from a list.
                    if ($isScriptlet) { & $skip 'scriptlet: filter without a site'; continue }
                    if ($isProcedure) {
                        $proceduralCandidates.Add([ordered]@{ include=@(); exclude=@(); selector=$selector; exception=$isException })
                        continue
                    }
                    if ($sep -ceq '##') { $null = $generic.Add($selector) }
                    else {
                        if (!$allow.ContainsKey('*')) { $allow['*'] = [Collections.Generic.SortedSet[string]]::new([StringComparer]::Ordinal) }
                        $null = $allow['*'].Add($selector)
                    }
                    continue
                }
                $domains = [Collections.Generic.List[string]]::new()
                $excluded = [Collections.Generic.List[string]]::new()
                $invalid = $false
                $dropped = 0
                foreach ($scope in $domainText.Split(',')) {
                    $negative = $scope.StartsWith('~')
                    $hostName = ConvertTo-CommunityHost ($negative ? $scope.Substring(1) : $scope)
                    if ($hostName) { if ($negative) { $excluded.Add($hostName) } else { $domains.Add($hostName) }; continue }
                    # An unsupported site, such as a name.* wildcard, is dropped from a rule's
                    # sites: the rule then covers fewer sites, never more. Dropping an excluded
                    # site would widen the rule, so that skips the whole rule.
                    if ($negative) { $invalid = $true; break }
                    $dropped++
                }
                # A rule whose every site was dropped is skipped. Applying only its
                # exclusions would make a site rule generic.
                if ($invalid -or ($dropped -and !$domains.Count)) { & $skip 'cosmetic: wildcard or invalid domain'; continue }
                # Counted per dropped site, not per rule: the rule itself is kept.
                if ($dropped) { $partial = 'cosmetic: wildcard or invalid site dropped from a kept rule'; $skipped[$partial] = $dropped + ($skipped[$partial] ?? 0) }
                if ($isScriptlet) {
                    $scriptletCandidates.Add([ordered]@{ include=@($domains); exclude=@($excluded); exception=$isException; body=$selector })
                    continue
                }
                if ($isProcedure) {
                    $proceduralCandidates.Add([ordered]@{ include=@($domains); exclude=@($excluded); selector=$selector; exception=$isException })
                    continue
                }
                if ($excluded.Count) {
                    $scoped.Add([ordered]@{ include=@($domains); exclude=@($excluded); selector=$selector; exception=($sep -ceq '#@#') })
                    continue
                }
                $target = $sep -ceq '##' ? $hide : $allow
                foreach ($domain in $domains) {
                    if (!$target.ContainsKey($domain)) { $target[$domain] = [Collections.Generic.SortedSet[string]]::new([StringComparer]::Ordinal) }
                    $null = $target[$domain].Add($selector)
                }
                continue
            }

            $exception = $line.StartsWith('@@')
            $text = $exception ? $line.Substring(2) : $line
            # Only exact host-wide exceptions have a lossless mapping here.
            # Path/option-specific exceptions stay counted as unsupported.
            # ghide and ehide are uBlock Origin's short names for generichide and elemhide.
            if ($exception -and $text -match '\$(generichide|ghide|elemhide|ehide)$') {
                $kind = $Matches[1].ToLowerInvariant()
                $hostName = $text -match '^\|\|([^/^*|:?=&]+)\^\$(?:generichide|ghide|elemhide|ehide)$' ? (ConvertTo-CommunityHost $Matches[1]) : $null
                if (!$hostName) { & $skip 'network: unsupported cosmetic exception'; continue }
                if ($kind -cin @('generichide','ghide')) { $null = $disableGeneric.Add($hostName) } else { $null = $disableAll.Add($hostName) }
                continue
            }
            # /.../ is a regular expression, with or without $options; its body may contain $.
            if ($text.Length -gt 2 -and $text -match '^/.+/(\$[^$]*)?$') { & $skip 'network: regular expression'; continue }
            $pattern = $text
            $options = @()
            $dollar = $text.LastIndexOf('$')
            if ($dollar -ge 0) {
                # Options with quotes, spaces or other syntax are unsupported, not part of the URL.
                if (!$CommunityOptions.IsMatch($text.Substring($dollar + 1))) { & $skip 'network: unsupported option syntax'; continue }
                $pattern = $text.Substring(0, $dollar)
                $options = $text.Substring($dollar + 1).Split(',')
            }

            $condition = [ordered]@{}
            $types = [Collections.Generic.SortedSet[string]]::new([StringComparer]::Ordinal)
            $excludedTypes = [Collections.Generic.SortedSet[string]]::new([StringComparer]::Ordinal)
            $initiators = [Collections.Generic.SortedSet[string]]::new([StringComparer]::Ordinal)
            $excludedInitiators = [Collections.Generic.SortedSet[string]]::new([StringComparer]::Ordinal)
            $important = $false
            $pageLoad = $false
            $reason = $null
            foreach ($rawOption in $options) {
                $option = $rawOption.Trim().ToLowerInvariant()
                if (!$option) { continue }
                $negated = $option.StartsWith('~')
                $name = $option.TrimStart('~')
                if ($name -in @('third-party','3p')) { $condition.domainType = $negated ? 'firstParty' : 'thirdParty' }
                elseif ($name -in @('first-party','1p')) { $condition.domainType = $negated ? 'thirdParty' : 'firstParty' }
                elseif ($name -match '^(domain|from)=(.+)$') {
                    foreach ($domain in $Matches[2].Split('|')) {
                        $negative = $domain.StartsWith('~')
                        $hostName = $domain.Contains('*') ? $null : (ConvertTo-CommunityHost $domain.TrimStart('~'))
                        if (!$hostName) { $reason = 'network: wildcard or invalid domain option'; break }
                        $null = ($negative ? $excludedInitiators : $initiators).Add($hostName)
                    }
                }
                elseif ($name -ceq 'match-case') { $condition.isUrlFilterCaseSensitive = $true }
                elseif ($name -ceq 'important' -and !$negated) { $important = $true }
                elseif ($name -ceq 'popup' -and !$negated) { $null = $types.Add('main_frame'); $pageLoad = $true }
                elseif ($name -in @('document','doc') -and !$negated -and !$exception) { $null = $types.Add('main_frame'); $pageLoad = $true }
                elseif ($list.id -ceq 'ublock-badware' -and $option -ceq 'all' -and $options.Count -eq 1 -and $CommunityDomainOnly.IsMatch($pattern)) {
                    $null = $types.Add('main_frame')
                    foreach ($type in $CommunityTypeMap.Values) { $null = $types.Add($type) }
                }
                elseif ($CommunityTypeMap.ContainsKey($name)) { $null = ($negated ? $excludedTypes : $types).Add($CommunityTypeMap[$name]) }
                else { $reason = "network: unsupported option $($name -replace '=.*$', '=')" }
                if ($reason) { break }
            }
            if (!$reason -and $exception -and $important) { $reason = 'network: important exception' }
            if ($reason) { & $skip $reason; continue }

            if ($types.Count) {
                $types.ExceptWith($excludedTypes)
                if (!$types.Count) { & $skip 'network: no resource types left'; continue }
                $condition.resourceTypes = @($types)
            } elseif ($excludedTypes.Count) {
                # Without resourceTypes the browser default excludes page loads; keep that.
                $null = $excludedTypes.Add('main_frame')
                $condition.excludedResourceTypes = @($excludedTypes)
            }
            if ($initiators.Count) { $condition.initiatorDomains = @($initiators) }
            if ($excludedInitiators.Count) { $condition.excludedInitiatorDomains = @($excludedInitiators) }
            # Browser rules cannot tell a pop-up from a normal page load. A pop-up or
            # page pattern not tied to one host applies only to loads started by
            # another site, so a site's own redirect links keep working.
            if ($pageLoad -and !$exception -and !$pattern.StartsWith('||') -and !$condition.Contains('domainType')) { $condition.domainType = 'thirdParty' }
            $action = $exception ? 'allow' : 'block'
            $priority = $exception ? 2 : ($important ? 3 : 1)
            # Same options in any order give the same key, so equivalent filters merge.
            $key = "$action|$priority|" + (($condition.Keys | Sort-Object | ForEach-Object { "$_=$(@($condition[$_]) -join ',')" }) -join ';')

            $domainOnly = $CommunityDomainOnly.Match($pattern)
            $anchoredHost = $pattern -match '^\|\|(?<host>[a-z0-9.-]+)(?=[\^/:?|]|$)' ? (ConvertTo-CommunityHost $Matches['host']) : $null
            if ($exception -and $anchoredHost -and (& $isProtected $anchoredHost)) { $limitedExceptions++; & $skip 'network: exception for a BlockAds-blocked domain'; continue }
            if ($domainOnly.Success) {
                $hostName = ConvertTo-CommunityHost $domainOnly.Groups['host'].Value
                if (!$hostName) { & $skip 'network: invalid host'; continue }
                if (!$groups.Contains($key)) { $groups[$key] = @{ action = $action; priority = $priority; condition = $condition; hosts = [Collections.Generic.SortedSet[string]]::new([StringComparer]::Ordinal) } }
                $null = $groups[$key].hosts.Add($hostName)
                continue
            }
            if ($pattern -match '^[|*]*$' -or $pattern.Length -lt 4) { & $skip 'network: pattern too short or broad'; continue }
            if ($pattern.StartsWith('||*') -or $pattern -match '[^\x20-\x7e]') { & $skip 'network: unsupported pattern syntax'; continue }
            $condition.urlFilter = $pattern
            if ($exception -and !$anchoredHost -and $protectedSet.Count) {
                # A path exception could match any host; keep it off Module Engine's domains.
                $condition.excludedRequestDomains = @($ProtectedDomains | Sort-Object -Unique)
                $limitedExceptions++
            }
            $single["$key|$pattern"] = [ordered]@{ priority = $priority; action = @{ type = $action }; condition = $condition }
        }
        $infoLists += [ordered]@{ id = $list.id; title = $header['Title'] ?? $list.title; version = $header['Version']; lastModified = $header['Last modified']
            source = $list.source; updates = $list.updates; file = $list.file; license = $list.license; downloadedAtUtc = $list.downloadedAtUtc; sha256 = $list.sha256 }
    }

    $rules = [Collections.Generic.List[object]]::new()
    $groupedHosts = 0
    foreach ($group in $groups.Values) {
        $hosts = @($group.hosts)
        $groupedHosts += $hosts.Count
        for ($offset = 0; $offset -lt $hosts.Count; $offset += $CommunityDomainChunk) {
            $condition = [ordered]@{ requestDomains = @($hosts[$offset..([Math]::Min($offset + $CommunityDomainChunk, $hosts.Count) - 1)]) }
            foreach ($key in $group.condition.Keys) { $condition[$key] = $group.condition[$key] }
            $rules.Add([ordered]@{ id = $rules.Count + 1; priority = $group.priority; action = @{ type = $group.action }; condition = $condition })
        }
    }
    foreach ($rule in $single.Values) { $rules.Add([ordered]@{ id = $rules.Count + 1; priority = $rule.priority; action = $rule.action; condition = $rule.condition }) }
    if ($rules.Count -gt $CommunityMaxRules) { throw "Community lists produce $($rules.Count) rules; the limit is $CommunityMaxRules." }

    $toMap = { param($map) $sorted = [ordered]@{}; foreach ($key in ($map.Keys | Sort-Object)) { $sorted[$key] = @($map[$key]) }; $sorted }
    $hideMap = & $toMap $hide
    $selectorCount = 0
    foreach ($value in $hideMap.Values) { $selectorCount += $value.Count }
    $procedural = ConvertTo-ProceduralRules $proceduralCandidates
    foreach ($reason in $procedural.skipped.Keys) { $skipped[$reason] = ($skipped[$reason] ?? 0) + $procedural.skipped[$reason] }
    $scriptlets = ConvertTo-ScriptletRules $scriptletCandidates
    foreach ($reason in $scriptlets.skipped.Keys) { $skipped[$reason] = ($skipped[$reason] ?? 0) + $scriptlets.skipped[$reason] }
    $skippedSorted = [ordered]@{}
    foreach ($key in ($skipped.Keys | Sort-Object)) { $skippedSorted[$key] = $skipped[$key] }
    $allowMap = & $toMap $allow
    $sheets = ConvertTo-GenericStylesheets $generic $allowMap (@($scoped) + @($procedural.rules))
    return @{
        Rules = $rules
        Cosmetic = [ordered]@{ schemaVersion=3; hide=$hideMap; allow=$allowMap; generic=@($generic); scoped=@($scoped); procedural=@($procedural.rules)
            scriptlets=@($scriptlets.rules); disableGeneric=@($disableGeneric); disableAll=@($disableAll); genericStatic=$sheets.Static }
        Stylesheets = $sheets.Stylesheets
        Info = [ordered]@{ schemaVersion = 1; lists = $infoLists; networkRules = $rules.Count; groupedDomains = $groupedHosts
            cosmeticSites = $hideMap.Count; cosmeticSelectors = $selectorCount; exceptionsLimitedForBlockAdsRules = $limitedExceptions
            genericCosmeticSelectors = $generic.Count; scopedCosmeticRules = $scoped.Count
            genericStylesheetSelectors = $sheets.Counts.base + $sheets.Counts.excepted
            genericExceptedSelectors = $sheets.Counts.excepted; genericExceptedSites = $sheets.Counts.exceptedSites
            genericPerFrameSelectors = $sheets.Counts.perFrame
            proceduralCosmeticRules = $procedural.rules.Count
            scriptletRules = $scriptlets.rules.Count
            cosmeticSiteExceptions = $disableGeneric.Count + $disableAll.Count
            skipped = $skippedSorted }
    }
}

function Test-CommunityRules($Rules) {
    $validTypes = @('main_frame','sub_frame','stylesheet','script','image','font','object','xmlhttprequest','ping','media','websocket','other')
    $ids = [Collections.Generic.HashSet[int]]::new()
    foreach ($rule in $Rules) {
        $condition = $rule.condition
        $types = @($condition.resourceTypes) + @($condition.excludedResourceTypes) | Where-Object { $_ }
        if ($rule.id -lt 1 -or !$ids.Add($rule.id) -or $rule.priority -notin @(1, 2, 3) -or $rule.action.type -notin @('block','allow') -or
            (($null -ne $condition.urlFilter) -eq ($null -ne $condition.requestDomains)) -or
            ($condition.urlFilter -and ($condition.urlFilter.StartsWith('||*') -or $condition.urlFilter -match '[^\x20-\x7e]')) -or
            @($types | Where-Object { $_ -notin $validTypes }).Count -or
            ($condition.resourceTypes -and $condition.excludedResourceTypes)) {
            throw "Invalid community rule $($rule.id)."
        }
    }
}

# One rule (or one site) per line keeps snapshot updates reviewable in diffs.
function ConvertTo-LineJson($Items) {
    if (!@($Items).Count) { return '[]' }
    return "[`n" + ((@($Items) | ForEach-Object { ConvertTo-Json -InputObject $_ -Compress -Depth 8 }) -join ",`n") + "`n]"
}
function ConvertTo-CosmeticJson($Cosmetic) {
    $sections = foreach ($name in @('hide','allow')) {
        $lines = foreach ($key in $Cosmetic[$name].Keys) { '    ' + (ConvertTo-Json -InputObject $key -Compress) + ': ' + (ConvertTo-Json -InputObject @($Cosmetic[$name][$key]) -Compress) }
        "  `"$name`": {" + ($lines ? "`n" + ($lines -join ",`n") + "`n  }" : '}')
    }
    $extra = foreach ($name in @('schemaVersion','generic','scoped','procedural','scriptlets','disableGeneric','disableAll','genericStatic')) {
        '  "' + $name + '": ' + (ConvertTo-Json -InputObject $Cosmetic[$name] -Compress -Depth 32)
    }
    return "{`n" + (@($sections) + @($extra) -join ",`n") + "`n}"
}
