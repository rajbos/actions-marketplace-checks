BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1

    function New-Commit { Param ($date, $oid = "c1") [PSCustomObject]@{ oid = $oid; committedDate = $date } }
    function New-Tag { Param ($name, $target) [PSCustomObject]@{ name = $name; target = $target } }
    function New-AnnotatedTarget { Param ($taggerDate, $commit) [PSCustomObject]@{ oid = "t"; tagger = [PSCustomObject]@{ date = $taggerDate }; target = $commit } }
    function New-RepoData {
        Param ($head, $tags = @())
        [PSCustomObject]@{
            defaultBranchRef = if ($head) { [PSCustomObject]@{ name = "main"; target = $head } } else { $null }
            refs             = [PSCustomObject]@{ nodes = @($tags) }
        }
    }
    function Get-Utc { Param ($value) [DateTimeOffset]::Parse($value).UtcDateTime }
}

Describe "Get-UpstreamActivityDates" {
    It "Reads the default branch head commit date and a lightweight tag" {
        $data = New-RepoData -head (New-Commit "2026-12-23T10:00:00Z") -tags @(New-Tag "1.0.0" (New-Commit "2026-12-20T10:00:00Z"))

        $dates = Get-UpstreamActivityDates -repoData $data

        $dates.last_commit_at | Should -Be (Get-Utc "2026-12-23T10:00:00Z")
        $dates.latest_tag_name | Should -Be "1.0.0"
        $dates.latest_tag_at | Should -Be (Get-Utc "2026-12-20T10:00:00Z")
    }

    It "Uses the tagger date of an annotated tag and stores it as UTC" {
        $target = New-AnnotatedTarget "2026-12-24T21:29:51-05:00" (New-Commit "2026-12-01T00:00:00Z")
        $json = New-RepoData -head (New-Commit "2026-12-01T00:00:00Z") -tags @(New-Tag "v1.0.0" $target) | ConvertTo-Json -Depth 10

        # Once as ConvertFrom-Json delivers it (DateTime) and once as raw strings
        foreach ($data in @(($json | ConvertFrom-Json), (New-RepoData -tags @(New-Tag "v1.0.0" $target)))) {
            $date = (Get-UpstreamActivityDates -repoData $data).latest_tag_at
            $date.Kind | Should -Be "Utc"
            @{ d = $date } | ConvertTo-Json -Compress | Should -Be '{"d":"2026-12-25T02:29:51Z"}'
        }
    }

    It "Falls back to the commit date when an annotated tag has no tagger" {
        $target = [PSCustomObject]@{ oid = "t"; tagger = $null; target = (New-Commit "2026-12-01T00:00:00Z") }
        $dates = Get-UpstreamActivityDates -repoData (New-RepoData -tags @(New-Tag "v1" $target))
        $dates.latest_tag_at | Should -Be (Get-Utc "2026-12-01T00:00:00Z")
    }

    It "Prefers the specific version over moving tags on the same commit" {
        $commit = New-Commit "2026-12-20T00:00:00Z"
        $tags = @(
            New-Tag "latest" (New-AnnotatedTarget "2026-12-20T00:05:00Z" $commit)
            New-Tag "v4" (New-AnnotatedTarget "2026-12-20T00:04:00Z" $commit)
            New-Tag "v4.2.1" $commit
            New-Tag "v4.2.0" (New-Commit "2026-12-10T00:00:00Z" "c0")
        )

        $dates = Get-UpstreamActivityDates -repoData (New-RepoData -tags $tags)

        $dates.latest_tag_name | Should -Be "v4.2.1"
        $dates.latest_tag_at | Should -Be (Get-Utc "2026-12-20T00:00:00Z")
    }

    It "Recognises an alias that was made from an annotated tag" {
        # git tag -a v4 v4.2.1, where v4.2.1 is annotated: v4 points at a tag, not at a commit
        $version = New-AnnotatedTarget "2026-12-20T00:00:00Z" (New-Commit "2026-12-19T00:00:00Z")
        $tags = @((New-Tag "v4" (New-AnnotatedTarget "2026-12-20T00:05:00Z" $version)), (New-Tag "v4.2.1" $version))

        $dates = Get-UpstreamActivityDates -repoData (New-RepoData -tags $tags)

        $dates.latest_tag_name | Should -Be "v4.2.1"
        $dates.latest_tag_at | Should -Be (Get-Utc "2026-12-20T00:00:00Z")
    }

    It "Ignores a major tag that was moved back to an older version" {
        $old = New-Commit "2026-11-01T00:00:00Z" "old"
        $tags = @(
            New-Tag "v4.2.0" (New-Commit "2026-12-01T00:00:00Z" "new")
            New-Tag "v4" (New-AnnotatedTarget "2026-12-20T00:00:00Z" $old)
            New-Tag "v4.1.0" $old
        )

        $dates = Get-UpstreamActivityDates -repoData (New-RepoData -tags $tags)

        $dates.latest_tag_name | Should -Be "v4.2.0"
        $dates.latest_tag_at | Should -Be (Get-Utc "2026-12-01T00:00:00Z")
    }

    It "Reports the version tagged last when two versions share a commit" {
        $commit = New-Commit "2026-11-01T00:00:00Z"
        $tags = @((New-Tag "v1.2.3" $commit), (New-Tag "v2.0" (New-AnnotatedTarget "2026-12-01T00:00:00Z" $commit)))

        $dates = Get-UpstreamActivityDates -repoData (New-RepoData -tags $tags)

        $dates.latest_tag_name | Should -Be "v2.0"
        $dates.latest_tag_at | Should -Be (Get-Utc "2026-12-01T00:00:00Z")
    }

    It "Reports the release tag [<name>] tagged later on the commit of an older version" -ForEach @(
        @{ name = "action-v2.0.0" }
        @{ name = "release-2026-12" }
    ) {
        $commit = New-Commit "2026-11-01T00:00:00Z"
        $tags = @((New-Tag "v1.0.0" $commit), (New-Tag $name (New-AnnotatedTarget "2026-12-01T00:00:00Z" $commit)))

        $dates = Get-UpstreamActivityDates -repoData (New-RepoData -tags $tags)

        $dates.latest_tag_name | Should -Be $name
        $dates.latest_tag_at | Should -Be (Get-Utc "2026-12-01T00:00:00Z")
    }

    It "Reports the highest version when the dates are equal" {
        $commit = New-Commit "2026-11-01T00:00:00Z"
        $tags = @((New-Tag "v1.9.0" $commit), (New-Tag "v1.10.0" $commit), (New-Tag "v1" $commit))
        (Get-UpstreamActivityDates -repoData (New-RepoData -tags $tags)).latest_tag_name | Should -Be "v1.10.0"
    }

    It "Reports a non-version tag when its commit has no version tag" {
        $tags = @((New-Tag "latest" (New-Commit "2026-12-01T00:00:00Z" "a")), (New-Tag "v1.0.0" (New-Commit "2026-11-01T00:00:00Z" "b")))
        (Get-UpstreamActivityDates -repoData (New-RepoData -tags $tags)).latest_tag_name | Should -Be "latest"
    }

    It "Reports a major tag that moved to a newer commit of its own" {
        $tags = @((New-Tag "v3.9.9" (New-Commit "2026-12-10T00:00:00Z" "c0")), (New-Tag "v4" (New-Commit "2026-12-20T00:00:00Z" "c1")))
        (Get-UpstreamActivityDates -repoData (New-RepoData -tags $tags)).latest_tag_name | Should -Be "v4"
    }

    It "Reports confirmed nulls for an empty repo without tags" {
        $dates = Get-UpstreamActivityDates -repoData (New-RepoData)
        $dates.Keys | Sort-Object | Should -Be @("last_commit_at", "latest_tag_at", "latest_tag_name")
        $dates.Values | Where-Object { $null -ne $_ } | Should -BeNullOrEmpty
    }

    It "Leaves fields out when the answer is unknown" {
        (Get-UpstreamActivityDates -repoData $null).Count | Should -Be 0
        (Get-UpstreamActivityDates -repoData ([PSCustomObject]@{ updatedAt = "x" })).Count | Should -Be 0
        (Get-UpstreamActivityDates -repoData (New-RepoData) -errors @(@{ type = "TIMEOUT" })).Count | Should -Be 0
        # A tag on a blob has no date, which is not the same as having no tags
        $blobTag = New-RepoData -head (New-Commit $null) -tags @(New-Tag "v1" ([PSCustomObject]@{ oid = "b" }))
        (Get-UpstreamActivityDates -repoData $blobTag).Count | Should -Be 0
    }
}

Describe "Get-UpstreamActivityDates with partial errors" {
    BeforeAll {
        $script:data = New-RepoData -head (New-Commit "2026-12-23T10:00:00Z") -tags @($null, (New-Tag "v1.0.0" (New-Commit "2020-01-01T00:00:00Z")))
    }

    It "Keeps the commit date but reports no tag when <case>" -ForEach @(
        @{ case = "a tag node failed"; path = @("r0", "refs", "nodes", 0) }
        @{ case = "the error names no field"; path = @("r0") }
    ) {
        $dates = Get-UpstreamActivityDates -repoData $data -errors @([PSCustomObject]@{ path = $path })
        @($dates.Keys) | Should -Be @("last_commit_at")
    }

    It "Still reports the tag when an unrelated field failed" {
        $dates = Get-UpstreamActivityDates -repoData $data -errors @([PSCustomObject]@{ path = @("r0", "fundingLinks") })
        $dates.latest_tag_name | Should -Be "v1.0.0"
    }
}

Describe "Test-GraphQLFieldFailed" {
    It "Returns <expected> for <case>" -ForEach @(
        @{ case = "no errors"; errors = @(); expected = $false }
        @{ case = "an error on the field"; errors = @([PSCustomObject]@{ path = @("r0", "latestRelease") }); expected = $true }
        @{ case = "an error below the field"; errors = @([PSCustomObject]@{ path = @("r0", "latestRelease", "publishedAt") }); expected = $true }
        @{ case = "an error without a field"; errors = @([PSCustomObject]@{ path = @("r0") }); expected = $true }
        @{ case = "an error on another field"; errors = @([PSCustomObject]@{ path = @("r0", "refs") }); expected = $false }
    ) {
        Test-GraphQLFieldFailed -errors $errors -field "latestRelease" | Should -Be $expected
    }
}

Describe "Set-RepoInfoActivityDates" {
    It "Never touches stored values when the lookup returned nothing" {
        $repoInfo = [PSCustomObject]@{ last_commit_at = "a"; latest_tag_name = "v1"; latest_tag_at = "b" }
        Set-RepoInfoActivityDates -repoInfo $repoInfo -activityDates @{}
        Set-RepoInfoActivityDates -repoInfo $repoInfo -activityDates $null
        $repoInfo.last_commit_at, $repoInfo.latest_tag_name, $repoInfo.latest_tag_at | Should -Be @("a", "v1", "b")
    }

    It "Adds and updates fields on <type> entries, and they survive JSON" -ForEach @(
        @{ type = "loaded"; repoInfo = [PSCustomObject]@{ updated_at = "u"; last_commit_at = "old" } }
        @{ type = "new"; repoInfo = @{ updated_at = "u" } }
    ) {
        Set-RepoInfoActivityDates -repoInfo $repoInfo -activityDates @{ last_commit_at = "new"; latest_tag_name = $null; latest_tag_at = $null }
        $stored = $repoInfo | ConvertTo-Json | ConvertFrom-Json
        $stored.last_commit_at | Should -Be "new"
        $stored.updated_at | Should -Be "u"
        $stored.PSObject.Properties.Name | Should -Contain "latest_tag_name"
        $stored.latest_tag_name | Should -BeNullOrEmpty
    }
}

Describe "GetRepoInfo REST fallback" {
    BeforeAll {
        # repoInfo.ps1 runs on load, so take just this function from it
        $ast = [System.Management.Automation.Language.Parser]::ParseFile("$PSScriptRoot/../.github/workflows/repoInfo.ps1", [ref]$null, [ref]$null)
        $function = $ast.Find({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq "GetRepoInfo" }, $true)
        . ([scriptblock]::Create($function.Extent.Text))
    }

    It "Flags a release lookup that failed with <status> as failed: <failed>" -ForEach @(
        @{ status = 404; failed = $false }
        @{ status = 502; failed = $true }
    ) {
        Mock ApiCall { @{ Data = [PSCustomObject]@{ archived = $false; disabled = $false; updated_at = "u" }; ETag = "e" } } -ParameterFilter { $url -notmatch "releases" }
        Mock ApiCall { @{ Error = $true; StatusCode = $status } } -ParameterFilter { $url -match "releases" }

        $result = GetRepoInfo -owner "o" -repo "r" -accessToken "t" -startTime (Get-Date)

        $result.Count | Should -Be 8
        $result[2] | Should -Be "u"
        $result[3] | Should -BeNullOrEmpty
        $result[7] | Should -Be $failed
    }

    It "Flags a release lookup without any response as failed" {
        Mock ApiCall { @{ Data = [PSCustomObject]@{ archived = $false; disabled = $false; updated_at = "u" }; ETag = "e" } } -ParameterFilter { $url -notmatch "releases" }
        Mock ApiCall { $null } -ParameterFilter { $url -match "releases" }

        (GetRepoInfo -owner "o" -repo "r" -accessToken "t" -startTime (Get-Date))[7] | Should -Be $true
    }
}

Describe "GetMoreInfo refresh through GraphQL" {
    # Runs the real GetMoreInfo; only the calls that leave the process are mocked
    BeforeAll {
        # PSGraphQL is not installed in the test environment
        function Invoke-GraphQLQuery { Param ($Query, $Variables, $Uri, $Headers, [switch] $Raw) }

        # repoInfo.ps1 runs on load, so take only its functions
        $ast = [System.Management.Automation.Language.Parser]::ParseFile("$PSScriptRoot/../.github/workflows/repoInfo.ps1", [ref]$null, [ref]$null)
        foreach ($function in $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
            . ([scriptblock]::Create($function.Extent.Text))
        }

        # An entry with nothing stale, so only the backfill can be a reason to refresh it
        function New-FreshAction {
            Param ($extraRepoInfo = @{})
            $repoInfo = @{
                archived = $false; disabled = $false; updated_at = "2026-01-01T00:00:00Z"
                latest_release_published_at = "2026-01-02T00:00:00Z"; lastFetched = (Get-Date -Format 'o')
            }
            [PSCustomObject]@{
                name = "o_r"; owner = "actions-marketplace-validations"; upstreamFound = $true; mirrorFound = $true
                actionType = [PSCustomObject]@{ actionType = "Node" }
                repoInfo = [PSCustomObject]($repoInfo + $extraRepoInfo)
                tagInfo = @("v1"); tagInfoCheckedAt = Get-Date
                releaseInfo = @("v1"); releaseInfoCheckedAt = Get-Date
                secretScanningEnabled = $true
                immutableReleases = @{ enabled = $true }; immutableReleasesCheckedAt = Get-Date
            }
        }

        function Invoke-Refresh {
            Param ($action, $response)
            $script:graphqlResponse = $response
            $script:errorCounts = @{ UpstreamRepo404 = 0; ForkRepo404 = 0; ActionFile404 = 0; OtherErrors = 0 }
            $script:errorDetails = @{ UpstreamRepo404 = @(); ForkRepo404 = @(); ActionFile404 = @(); OtherErrors = @() }
            $forkOrg = "actions-marketplace-validations"
            $numberOfReposToDo = 10
            GetMoreInfo -existingForks @($action) -accessToken "token" -startTime (Get-Date) | Out-Null
        }

        $script:answer = '"isArchived":false,"isDisabled":false,"updatedAt":"2026-02-01T00:00:00Z","defaultBranchRef":{"name":"main","target":{"oid":"c1","committedDate":"2026-02-02T00:00:00Z"}},"refs":{"nodes":[{"name":"v2","target":{"oid":"c1","committedDate":"2026-02-02T00:00:00Z"}}]}'
        $script:release = '"latestRelease":{"tagName":"v2","publishedAt":"2026-02-03T00:00:00Z"}'
    }

    BeforeEach {
        Mock Invoke-GraphQLQuery { if ($null -eq $script:graphqlResponse) { throw "network error" }; $script:graphqlResponse }
        Mock ApiCall { throw "unexpected REST call to $url" }
        Mock GetRepoInfo { throw "unexpected REST fallback" }
        Mock Write-Message { }
    }

    It "Fills the activity dates of a fresh entry that does not have them" {
        $action = New-FreshAction

        Invoke-Refresh -action $action -response "{`"data`":{`"r0`":{$answer,$release}}}"

        Should -Invoke Invoke-GraphQLQuery -Times 1 -Exactly
        $action.repoInfo.last_commit_at | Should -Be (Get-Utc "2026-02-02T00:00:00Z")
        $action.repoInfo.latest_tag_name | Should -Be "v2"
        $action.repoInfo.latest_tag_at | Should -Be (Get-Utc "2026-02-02T00:00:00Z")
        $action.repoInfo.latest_release_published_at | Should -Be (Get-Utc "2026-02-03T00:00:00Z")
    }

    It "Does not refresh a fresh entry whose activity dates were collected (<case>)" -ForEach @(
        @{ case = "known"; value = "2026-01-01T00:00:00Z" }
        @{ case = "confirmed null"; value = $null }
    ) {
        $action = New-FreshAction -extraRepoInfo @{ last_commit_at = $value; latest_tag_name = $null; latest_tag_at = $null }

        Invoke-Refresh -action $action

        Should -Invoke Invoke-GraphQLQuery -Times 0
        $action.repoInfo.updated_at | Should -Be "2026-01-01T00:00:00Z"
    }

    It "Leaves a fresh entry alone, without REST calls, when the GraphQL request fails" {
        $action = New-FreshAction
        $before = $action | ConvertTo-Json -Depth 5

        Invoke-Refresh -action $action

        Should -Invoke Invoke-GraphQLQuery -Times 1 -Exactly
        Should -Invoke GetRepoInfo -Times 0
        $action | ConvertTo-Json -Depth 5 | Should -Be $before
    }

    It "Keeps stored activity dates when a stale entry falls back to REST" {
        Mock GetRepoInfo { return ($false, $false, "2026-03-01T00:00:00Z", $null, $null, "etag", $false, $true) }
        $action = New-FreshAction -extraRepoInfo @{ last_commit_at = "c"; latest_tag_name = "v1"; latest_tag_at = "t" }
        $action.repoInfo.lastFetched = (Get-Date).AddDays(-20).ToString("o")

        Invoke-Refresh -action $action

        Should -Invoke GetRepoInfo -Times 1 -Exactly
        $action.repoInfo.updated_at | Should -Be "2026-03-01T00:00:00Z"
        $action.repoInfo.last_commit_at, $action.repoInfo.latest_tag_name, $action.repoInfo.latest_tag_at | Should -Be @("c", "v1", "t")
        $action.repoInfo.latest_release_published_at | Should -Be "2026-01-02T00:00:00Z"
    }

    It "Stores release date [<expected>] when <case>" -ForEach @(
        @{ case = "the date failed inside a returned release"; release = '{"tagName":"v2","publishedAt":null}'; path = '"r0","latestRelease","publishedAt"'; expected = "2026-01-02T00:00:00Z" }
        @{ case = "the whole release failed"; release = 'null'; path = '"r0","latestRelease"'; expected = "2026-01-02T00:00:00Z" }
        @{ case = "only the tag name failed"; release = '{"tagName":null,"publishedAt":"2026-02-03T00:00:00Z"}'; path = '"r0","latestRelease","tagName"'; expected = "2026-02-03T00:00:00Z" }
        @{ case = "there is no release"; release = 'null'; path = $null; expected = $null }
    ) {
        $action = New-FreshAction
        $errors = if ($path) { ",`"errors`":[{`"message`":`"failed`",`"path`":[$path]}]" } else { "" }

        Invoke-Refresh -action $action -response "{`"data`":{`"r0`":{$answer,`"latestRelease`":$release}}$errors}"

        # Proves the answer was applied, so a kept date is a decision and not a skipped update
        $action.repoInfo.last_commit_at | Should -Be (Get-Utc "2026-02-02T00:00:00Z")
        $stored = $action.repoInfo.latest_release_published_at
        if ($null -eq $expected) { $stored | Should -BeNullOrEmpty }
        else { ([datetime]$stored).ToUniversalTime() | Should -Be (Get-Utc $expected) }
    }
}
