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

Describe "Release date from a GraphQL answer" {
    BeforeAll {
        $source = Get-Content "$PSScriptRoot/../.github/workflows/repoInfo.ps1" -Raw
        $match = [regex]::Match($source, '(?s)if \(\$repoData\.latestRelease\) \{.*?\$releaseLookupFailed = [^\r\n]+')
        $match.Success | Should -Be $true
        $script:releaseBlock = [scriptblock]::Create($match.Value)
    }

    It "Reports failed: <failed> when <case>" -ForEach @(
        @{ case = "the date failed inside a returned release"; release = @{ tagName = "v1"; publishedAt = $null }; path = @("r0", "latestRelease", "publishedAt"); failed = $true }
        @{ case = "the whole release failed"; release = $null; path = @("r0", "latestRelease"); failed = $true }
        @{ case = "only the tag name failed"; release = @{ tagName = $null; publishedAt = "2026-01-01" }; path = @("r0", "latestRelease", "tagName"); failed = $false }
        @{ case = "there is no release"; release = $null; path = $null; failed = $false }
    ) {
        $latest_release_published_at = $null
        $repoData = @{ latestRelease = $release }
        $graphqlEntry = @{ Errors = @(if ($path) { [PSCustomObject]@{ path = $path } }) }
        . $releaseBlock
        $releaseLookupFailed | Should -Be $failed
    }
}

Describe "repoInfo.ps1 wiring" {
    BeforeAll { $script:content = Get-Content "$PSScriptRoot/../.github/workflows/repoInfo.ps1" -Raw }

    It "Backfills entries without activity dates and applies the GraphQL answer" {
        $content | Should -Match 'Get-Member -inputobject \$action\.repoInfo -name "last_commit_at"'
        $content | Should -Match '-or \$graphqlResultsByName\.ContainsKey\(\$action\.name\)\) \{'
        $content | Should -Match 'Get-UpstreamActivityDates -repoData \$repoData -errors \$graphqlEntry\.Errors'
        ([regex]::Matches($content, 'Set-RepoInfoActivityDates -repoInfo')).Count | Should -Be 2
        $content | Should -Match '\$releaseLookupFailed = \$null -eq \$latest_release_published_at -and \(Test-GraphQLFieldFailed -errors \$graphqlEntry\.Errors -field "latestRelease"\)'
        $content | Should -Match '(?s)if \(!\$releaseLookupFailed\) \{\s+\$action\.repoInfo\.latest_release_published_at'
    }
}
