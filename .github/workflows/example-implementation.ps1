function Get-ExampleTreeEntry {
    Param (
        [string] $owner,
        [string] $repo,
        [string] $rootSha,
        [string] $path,
        [string] $accessToken,
        [hashtable] $treeCache
    )

    if ($path -notmatch '^(?:[A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+$' -or
        @($path.Split('/') | Where-Object { $_ -eq '.' -or $_ -eq '..' }).Count -gt 0) {
        throw "Unsupported repository path"
    }

    $treeSha = $rootSha
    $parts = $path.Split('/')
    for ($index = 0; $index -lt $parts.Count; $index++) {
        if (-not $treeCache.ContainsKey($treeSha)) {
            $tree = ApiCall -method GET -url "/repos/$owner/$repo/git/trees/$treeSha" -access_token $accessToken -returnErrorInfo $true
            if ($null -eq $tree -or $tree.Error -or $tree.truncated -or $null -eq $tree.tree) {
                throw "Unable to inspect repository tree"
            }
            $treeCache[$treeSha] = $tree.tree
        }
        $entry = @($treeCache[$treeSha] | Where-Object { $_.path -ceq $parts[$index] })
        if ($entry.Count -ne 1) { return $null }
        if ($index -lt $parts.Count - 1) {
            if ($entry[0].type -ne 'tree') { return $null }
            $treeSha = $entry[0].sha
        }
        else {
            return $entry[0]
        }
    }
}

function Get-ExampleImplementation {
    Param (
        [string] $owner,
        [string] $repo,
        [string] $accessToken,
        $mirrorCommitSha
    )

    $result = [ordered]@{
        version = 1
        status = 'unknown'
        reason = 'inspection_failed'
        checkedAt = [DateTime]::UtcNow.ToString('o')
        sourceCommit = $null
        mirrorCommit = $mirrorCommitSha
        definitionPath = $null
        entrypointPath = $null
        evidence = @()
        reference = $null
    }
    try {
        if ($owner -notmatch '^[A-Za-z0-9-]+$' -or $repo -notmatch '^[A-Za-z0-9_.-]+$') {
            throw 'Invalid repository name'
        }
        $commit = ApiCall -method GET -url "/repos/$owner/$repo/commits/HEAD" -access_token $accessToken -returnErrorInfo $true
        if ($null -eq $commit -or $commit.Error -or $commit.sha -notmatch '^[0-9a-f]{40}$' -or
            $commit.commit.tree.sha -notmatch '^[0-9a-f]{40}$') {
            throw 'Unable to resolve default-branch commit'
        }
        $result.sourceCommit = $commit.sha
        $rootSha = $commit.commit.tree.sha
        $cache = @{}
        $definition = Get-ExampleTreeEntry -owner $owner -repo $repo -rootSha $rootSha -path 'action.yml' -accessToken $accessToken -treeCache $cache
        $result.definitionPath = 'action.yml'
        if ($null -eq $definition) {
            $definition = Get-ExampleTreeEntry -owner $owner -repo $repo -rootSha $rootSha -path 'action.yaml' -accessToken $accessToken -treeCache $cache
            $result.definitionPath = 'action.yaml'
        }
        if ($null -eq $definition -or $definition.type -ne 'blob' -or $definition.mode -notin @('100644', '100755')) {
            $result.reason = 'definition_unavailable'
            return $result
        }
        $blob = ApiCall -method GET -url "/repos/$owner/$repo/git/blobs/$($definition.sha)" -access_token $accessToken -returnErrorInfo $true
        if ($null -eq $blob -or $blob.Error -or $blob.encoding -ne 'base64' -or $blob.size -gt 65536) {
            throw 'Unable to read action definition'
        }
        $yaml = ConvertFrom-Yaml ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($blob.content))) -ErrorAction Stop
        $runs = $yaml.runs
        if ($null -eq $runs -or $runs.pre -or $runs.post -or $runs.'pre-entrypoint' -or $runs.'post-entrypoint' -or $runs.entrypoint) {
            $result.reason = 'unsupported_definition'
            return $result
        }
        $result.evidence = @(@{ path = $result.definitionPath; gitBlobSha = $definition.sha })
        $references = @()
        if ($runs.using -eq 'node24' -and $runs.main -is [string]) {
            $path = $runs.main -replace '^\.\/', ''
            $references = @(
                @{ repository = 'actions/typescript-action'; commit = '57b9acc0d972b482f0db345fa09703f3612fda95'; path = 'dist/index.js'; sha = 'eb0c4f1adc871512a2702bca5798dd13fc80e8fd' },
                @{ repository = 'actions/javascript-action'; commit = '1fead38ed9c0cc1cee241ecea2e5b3e28772eab6'; path = 'dist/index.js'; sha = '70524110fe9c90dc5ada8a02b0cce4831af39295' }
            )
        }
        elseif ($runs.using -eq 'docker' -and $runs.image -cin @('Dockerfile', './Dockerfile')) {
            $path = 'Dockerfile'
            $references = @(@{ repository = 'actions/hello-world-docker-action'; commit = '8bcd8e1af3c095561f1043123848fc8b2db0f189'; path = 'Dockerfile'; sha = '2f6124578832d2ce7202d9bb4ff1454fab674a8e' })
        }
        else {
            $result.reason = 'unsupported_runtime'
            return $result
        }
        $result.entrypointPath = $path
        $entry = Get-ExampleTreeEntry -owner $owner -repo $repo -rootSha $rootSha -path $path -accessToken $accessToken -treeCache $cache
        if ($null -eq $entry -or $entry.type -ne 'blob' -or $entry.mode -notin @('100644', '100755')) {
            $result.reason = 'entrypoint_unavailable'
            return $result
        }
        $result.evidence += @{ path = $path; gitBlobSha = $entry.sha }
        $match = $references | Where-Object { $_.sha -ceq $entry.sha } | Select-Object -First 1
        if ($null -eq $match) {
            $result.status = 'inspected_nonmatch'
            $result.reason = 'entrypoint_differs'
            return $result
        }
        if ($runs.using -eq 'docker') {
            $script = Get-ExampleTreeEntry -owner $owner -repo $repo -rootSha $rootSha -path 'entrypoint.sh' -accessToken $accessToken -treeCache $cache
            if ($null -eq $script -or $script.type -ne 'blob' -or $script.mode -notin @('100644', '100755')) {
                $result.reason = 'entrypoint_unavailable'
                return $result
            }
            $result.evidence += @{ path = 'entrypoint.sh'; gitBlobSha = $script.sha }
            if ($script.sha -cne 'd7335de080b5e79afc917fd4e90b6139ea930e93') {
                $result.status = 'inspected_nonmatch'
                $result.reason = 'entrypoint_differs'
                return $result
            }
        }
        $result.status = 'match'
        $result.reason = 'exact_implementation_blobs'
        $result.reference = @{ repository = $match.repository; commit = $match.commit; path = $match.path }
        return $result
    }
    catch {
        Write-Host "Example implementation inspection failed for [$owner/$repo]: $($_.Exception.Message)"
        return $result
    }
}

function Test-ExampleInspectionNeeded {
    Param ($action)

    if (-not $action.mirrorFound) { return $false }
    $inspection = $action.actionType.exampleImplementation
    if ($null -eq $inspection -or $inspection.version -ne 1) { return $true }
    if ($action.mirrorCommitSha -and $action.mirrorCommitSha -ne $inspection.mirrorCommit) { return $true }
    try {
        return ([DateTime]::UtcNow - [DateTime]::Parse($inspection.checkedAt).ToUniversalTime()).TotalDays -gt 30
    }
    catch { return $true }
}
