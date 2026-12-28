Import-Module Pester

BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1

    function Write-Records {
        param($path, $records)
        ConvertTo-Json -InputObject @($records) -Depth 10 | Out-File $path -Encoding UTF8
    }
    function Get-Record {
        param($name)
        (Read-StatusRecords -filePath $statusFile) | Where-Object { $_.name -eq $name }
    }
    # Runs the whole flow: a job starts with $baseline, ends with $updated and saves over $current
    function Invoke-SaveFlow {
        param($baseline, $updated, $current, [switch] $addNewRecords)
        Write-Records "$TestDrive/baseline.json" $baseline
        Write-Records "$TestDrive/updated.json" $updated
        Write-Records $statusFile $current
        Save-StatusChanges -baselineFile "$TestDrive/baseline.json" -updatedFile "$TestDrive/updated.json" -outputFile "$TestDrive/changes.json"
        Update-StatusFileWithChanges -partialStatusFiles "$TestDrive/changes.json" -addNewRecords:$addNewRecords
    }
}

Describe "Saving only what a run changed" {
    BeforeEach {
        $statusFile = "$TestDrive/status.json"
        Mock Write-Host { }
        Mock Write-Message { }
    }

    It "Should keep fields that another workflow saved in the meantime" {
        $saved = Invoke-SaveFlow `
            -baseline @{ name = 'a'; description = 'old'; ossf = 1 } `
            -updated @{ name = 'a'; description = 'new'; ossf = 1 } `
            -current @{ name = 'a'; description = 'old'; ossf = 2; dependabot = $true }

        $saved | Should -BeTrue
        $record = Get-Record 'a'
        $record.description | Should -Be 'new'
        $record.ossf | Should -Be 2
        $record.dependabot | Should -BeTrue
    }

    It "Should merge different fields of the same nested object" {
        Invoke-SaveFlow `
            -baseline @{ name = 'a'; actionType = @{ actionType = 'Docker'; containerScan = $null } } `
            -updated @{ name = 'a'; actionType = @{ actionType = 'Docker'; containerScan = @{ critical = 3 } } } `
            -current @{ name = 'a'; actionType = @{ actionType = 'Docker'; actionDockerType = 'Dockerfile'; containerScan = $null } }

        $record = Get-Record 'a'
        $record.actionType.actionDockerType | Should -Be 'Dockerfile'
        $record.actionType.containerScan.critical | Should -Be 3
    }

    It "Should keep a scan from another run when this run fills in a missing actionType" -ForEach @(
        @{ baseline = @{ name = 'a' } }
        @{ baseline = @{ name = 'a'; actionType = $null } }
    ) {
        Invoke-SaveFlow `
            -baseline $baseline `
            -updated @{ name = 'a'; actionType = @{ actionType = 'Docker'; actionDockerType = 'Dockerfile'; containerScan = $null } } `
            -current @{ name = 'a'; actionType = @{ actionType = 'Docker'; actionDockerType = 'Dockerfile'; containerScan = @{ critical = 3 } } }

        (Get-Record 'a').actionType.containerScan.critical | Should -Be 3

        Invoke-SaveFlow -baseline $baseline -updated @{ name = 'a'; actionType = @{ actionType = 'Node' } } -current $baseline
        (Get-Record 'a').actionType.actionType | Should -Be 'Node'
    }

    It "Should never mix the counts of two scans" {
        $scan = { param($critical, $high) @{ name = 'a'; actionType = @{ actionDockerType = 'Dockerfile'; containerScan = @{ critical = $critical; high = $high } } } }

        Invoke-SaveFlow -baseline (& $scan 1 2) -updated (& $scan 3 2) -current (& $scan 1 5)

        $saved = (Get-Record 'a').actionType.containerScan
        $saved.critical | Should -Be 3
        $saved.high | Should -Be 2
    }

    It "Should not bring back a scan that another run removed" {
        $saved = Invoke-SaveFlow `
            -baseline @{ name = 'a'; actionType = @{ actionDockerType = 'Dockerfile'; containerScan = @{ critical = 1 } } } `
            -updated @{ name = 'a'; actionType = @{ actionDockerType = 'Dockerfile'; containerScan = @{ critical = 3 } } } `
            -current @{ name = 'a'; actionType = @{ actionDockerType = 'Dockerfile' } }

        $saved | Should -BeFalse
        (Get-Record 'a').actionType.PSObject.Properties['containerScan'] | Should -BeNullOrEmpty
    }

    It "Should not mix two scans when two runs added the same record" {
        Invoke-SaveFlow -baseline @{ name = 'a' } `
            -updated @(@{ name = 'a' }, @{ name = 'new'; actionType = @{ actionDockerType = 'Dockerfile'; containerScan = @{ critical = 0; scanError = 'failed' } } }) `
            -current @(@{ name = 'a' }, @{ name = 'new'; actionType = @{ actionDockerType = 'Dockerfile'; containerScan = @{ critical = 3; scanError = $null } } }) -addNewRecords

        $scan = (Get-Record 'new').actionType.containerScan
        $scan.critical | Should -Be 3
        $scan.scanError | Should -BeNullOrEmpty
    }

    It "Should keep the release observations of both runs and recalculate the coverage" {
        $observation = { param($id, $day, $status = 'present') @{ releaseId = $id; publishedAt = "2026-01-0$($id)T00:00:00Z"; immutabilityState = 'unknown'; status = $status; observedAt = "2026-02-0$($day)T00:00:00Z" } }
        $record = { param($observations)
            $coverage = Get-ImmutableReleaseCoverage -observations $observations
            @{ name = 'a'; immutableReleasePolicy = 'enabled'; immutableReleaseObservations = @($observations); immutableReleaseCoverage = $coverage; immutableReleaseSummary = "Enabled; $($coverage.summary)" }
        }
        $first = & $observation 1 1
        $second = & $observation 2 1

        Invoke-SaveFlow `
            -baseline (& $record @($first, $second)) `
            -updated (& $record @($first, $second, (& $observation 1 2 'deleted'))) `
            -current (& $record @($first, $second, (& $observation 2 3 'deleted'), (& $observation 3 3)))

        $saved = Get-Record 'a'
        @($saved.immutableReleaseObservations).Count | Should -Be 5
        $saved.immutableReleaseCoverage.releasesConsidered | Should -Be 1 -Because 'only release 3 is left'
        $saved.immutableReleaseCoverage.unknownCount | Should -Be 1
        $saved.immutableReleaseSummary | Should -Be "Enabled; $($saved.immutableReleaseCoverage.summary)"
    }

    It "Should keep a single first observation as a list" {
        Invoke-SaveFlow -baseline @{ name = 'a' } -current @{ name = 'a' } `
            -updated @{ name = 'a'; immutableReleaseObservations = @(@{ releaseId = 1; status = 'present'; immutabilityState = 'unknown' }) }

        , (Get-Record 'a').immutableReleaseObservations | Should -BeOfType [array]
        (Get-Record 'a').immutableReleaseCoverage.releasesConsidered | Should -Be 1
    }

    It "Should drop the empty <list> list of a failed fetch" -ForEach @(@{ list = 'tagInfo' }, @{ list = 'releaseInfo' }) {
        $record = { param($values, $etag) @{ name = 'a'; $list = $values; "$($list)Etag" = $etag } }

        $saved = Invoke-SaveFlow -baseline (& $record @('v1') 'e1') -updated (& $record @() 'e1') -current (& $record @('v1', 'v2') 'e2')

        $saved | Should -BeFalse
        (Get-Record 'a').$list | Should -Be @('v1', 'v2')
        (Get-Record 'a')."$($list)Etag" | Should -Be 'e2'
    }

    It "Should not let a failed first fetch clear a saved list" {
        Invoke-SaveFlow -baseline @{ name = 'a' } -updated @{ name = 'a'; tagInfo = @() } -current @{ name = 'a'; tagInfo = @('v1'); tagInfoEtag = 'e1' }

        (Get-Record 'a').tagInfo | Should -Be @('v1')
        (Get-Record 'a').tagInfoEtag | Should -Be 'e1'
    }

    It "Should save a list together with its ETag, also when only the ETag changed" {
        Invoke-SaveFlow `
            -baseline @{ name = 'a'; tagInfo = @('v1'); tagInfoEtag = 'e1' } `
            -updated @{ name = 'a'; tagInfo = @('v1'); tagInfoEtag = 'e3' } `
            -current @{ name = 'a'; tagInfo = @('v1', 'v2'); tagInfoEtag = 'e2' }

        (Get-Record 'a').tagInfo | Should -Be @('v1')
        (Get-Record 'a').tagInfoEtag | Should -Be 'e3'
    }

    It "Should save an emptied list when the fetch succeeded" {
        Invoke-SaveFlow `
            -baseline @{ name = 'a'; tagInfo = @('v1'); tagInfoEtag = 'e1' } `
            -updated @{ name = 'a'; tagInfo = $null; tagInfoEtag = 'e2' } `
            -current @{ name = 'a'; tagInfo = @('v1'); tagInfoEtag = 'e1' }

        (Get-Record 'a').tagInfo | Should -BeNullOrEmpty
        (Get-Record 'a').tagInfoEtag | Should -Be 'e2'
    }

    It "Should take a list and its ETag from the same run when two runs added the record" {
        Invoke-SaveFlow -baseline @{ name = 'a' } -addNewRecords `
            -updated @(@{ name = 'a' }, @{ name = 'new'; tagInfo = @('v1'); tagInfoEtag = 'e1'; releaseInfo = @('r1'); releaseInfoEtag = 'e1' }) `
            -current @(@{ name = 'a' }, @{ name = 'new'; tagInfo = @(); releaseInfo = $null; releaseInfoEtag = 'e2' })

        $record = Get-Record 'new'
        $record.tagInfo | Should -Be @('v1')
        $record.tagInfoEtag | Should -Be 'e1'
        $record.releaseInfo | Should -BeNullOrEmpty
        $record.releaseInfoEtag | Should -Be 'e2'
    }

    It "Should keep the funding count and platforms together" {
        Invoke-SaveFlow `
            -baseline @{ name = 'a'; fundingInfo = @{ platformCount = 1; platforms = @('x') } } `
            -updated @{ name = 'a'; fundingInfo = @{ platformCount = 1; platforms = @('y') } } `
            -current @{ name = 'a'; fundingInfo = @{ platformCount = 2; platforms = @('x', 'z') } }

        (Get-Record 'a').fundingInfo.platformCount | Should -Be 1
        (Get-Record 'a').fundingInfo.platforms | Should -Be @('y')
    }

    It "Should save the repo state together with its ETag" {
        Invoke-SaveFlow `
            -baseline @{ name = 'a'; repoInfo = @{ archived = $false; disabled = $false; updated_at = 'd1'; etag = 'e1'; latest_release_published_at = 'r1' } } `
            -updated @{ name = 'a'; repoInfo = @{ archived = $false; disabled = $false; updated_at = 'd3'; etag = 'e3'; latest_release_published_at = 'r1' } } `
            -current @{ name = 'a'; repoInfo = @{ archived = $true; disabled = $false; updated_at = 'd2'; etag = 'e2'; latest_release_published_at = 'r2' } }

        $repoInfo = (Get-Record 'a').repoInfo
        $repoInfo.archived | Should -BeFalse
        $repoInfo.etag | Should -Be 'e3'
        $repoInfo.latest_release_published_at | Should -Be 'r2' -Because 'that comes from another response'
    }

    It "Should not leave the ETag of another run on a repo state without ETag" {
        Invoke-SaveFlow -baseline @{ name = 'a' } `
            -updated @{ name = 'a'; repoInfo = @{ archived = $false; updated_at = 'd2' } } `
            -current @{ name = 'a'; repoInfo = @{ archived = $true; updated_at = 'd1'; etag = 'e1' } }

        (Get-Record 'a').repoInfo.archived | Should -BeFalse
        (Get-Record 'a').repoInfo.etag | Should -BeNullOrEmpty
    }

    It "Should save the action definition as one result and keep the inspection fields" {
        Invoke-SaveFlow `
            -baseline @{ name = 'a'; actionType = @{ actionType = 'Docker'; actionDockerType = 'Image'; nodeVersion = $null; actionTypeLastUpdated = 'd1' } } `
            -updated @{ name = 'a'; actionType = @{ actionType = 'Docker'; actionDockerType = 'Dockerfile'; nodeVersion = $null; actionTypeLastUpdated = 'd3' } } `
            -current @{ name = 'a'; actionType = @{ actionType = 'Node'; actionDockerType = $null; nodeVersion = '20'; actionTypeLastUpdated = 'd2'; dockerBaseImage = 'alpine' } }

        $actionType = (Get-Record 'a').actionType
        $actionType.actionType | Should -Be 'Docker'
        $actionType.actionDockerType | Should -Be 'Dockerfile'
        $actionType.nodeVersion | Should -BeNullOrEmpty
        $actionType.dockerBaseImage | Should -Be 'alpine'
        $actionType.PSObject.Properties.Name | Should -Not -Contain 'fileFound' -Because 'no run saved that field'
    }

    It "Should not mix two responses when two runs added the same record" {
        Invoke-SaveFlow -baseline @{ name = 'a' } -addNewRecords `
            -updated @(@{ name = 'a' }, @{ name = 'new'; repoInfo = @{ archived = $false; etag = 'e1'; lastFetched = '2026-01-01T00:00:00Z' }; actionType = @{ actionType = 'Node'; nodeVersion = '20' } }) `
            -current @(@{ name = 'a' }, @{ name = 'new'; repoInfo = @{ archived = $true }; actionType = @{ actionType = 'Docker'; nodeVersion = $null } })

        $record = Get-Record 'new'
        $record.repoInfo.archived | Should -BeTrue
        $record.repoInfo.etag | Should -BeNullOrEmpty
        $record.repoInfo.lastFetched | Should -Not -BeNullOrEmpty
        $record.actionType.actionType | Should -Be 'Docker'
        $record.actionType.nodeVersion | Should -BeNullOrEmpty
    }

    It "Should save an empty <list> list after a successful fetch, not after a failed one" -ForEach @(
        @{ list = 'tagInfo'; getter = 'GetRepoTagInfo' }, @{ list = 'releaseInfo'; getter = 'GetRepoReleases' }
    ) {
        Mock Write-Host { }
        # An empty response body ends up as $null in the result of ApiCall
        Mock ApiCall { $script:apiResult }
        $record = { param($values, $etag) @{ name = 'a'; $list = $values; "$($list)Etag" = $etag } }
        $fetchAndSave = {
            $result = & $getter -owner 'o' -repo 'a' -accessToken 'fake' -startTime (Get-Date) -etag 'e1'
            $newEtag = if ($result.ETag) { $result.ETag } else { 'e1' }
            Invoke-SaveFlow -baseline (& $record @('v1') 'e1') -updated (& $record $result.Data $newEtag) -current (& $record @('v1') 'e1')
        }

        $script:apiResult = @{ Error = $true; StatusCode = 502 }
        & $fetchAndSave | Should -BeFalse
        (Get-Record 'a').$list | Should -Be @('v1')

        $script:apiResult = @{ NotModified = $false; ETag = 'e2'; Data = $null }
        & $fetchAndSave | Should -BeTrue
        (Get-Record 'a').$list | Should -BeNullOrEmpty
        (Get-Record 'a')."$($list)Etag" | Should -Be 'e2'
    }

    It "Should save the release policy, its reason and its dates as one result" {
        $policy = { param($status, $reason, $checked) @{ name = 'a'; immutableReleasePolicy = $status; immutableReleasePolicyReason = $reason; immutableReleasePolicySource = 's'; immutableReleasePolicyCheckedAt = $checked; immutableReleasePolicyChangedAt = 'd0' } }

        Invoke-SaveFlow -baseline (& $policy 'enabled' $null 'd1') -updated (& $policy 'enabled' $null 'd3') -current (& $policy 'unknown' 'api_error' 'd2')

        $record = Get-Record 'a'
        $record.immutableReleasePolicy | Should -Be 'enabled'
        $record.immutableReleasePolicyReason | Should -BeNullOrEmpty
        $record.immutableReleasePolicyCheckedAt | Should -Be 'd3'
        $record.immutableReleaseSummary | Should -BeLike 'Enabled;*'
    }

    It "Should not add the failure reason of one run to the policy of another for a new record" {
        Invoke-SaveFlow -baseline @{ name = 'a' } -addNewRecords `
            -updated @(@{ name = 'a' }, @{ name = 'new'; immutableReleasePolicy = 'unknown'; immutableReleasePolicyReason = 'api_error'; ossf = $true; ossfScore = 5 }) `
            -current @(@{ name = 'a' }, @{ name = 'new'; immutableReleasePolicy = 'enabled'; immutableReleasePolicyReason = $null })

        $record = Get-Record 'new'
        $record.immutableReleasePolicy | Should -Be 'enabled'
        $record.immutableReleasePolicyReason | Should -BeNullOrEmpty
        $record.ossfScore | Should -Be 5 -Because 'only one run knew the score'
    }

    It "Should save <field> as one result" -ForEach @(@{ field = 'immutableReleases' }, @{ field = 'actionDefinitionRetry' }, @{ field = 'dependentsRetry' }) {
        Invoke-SaveFlow `
            -baseline @{ name = 'a'; $field = @{ x = 1; y = 1 } } `
            -updated @{ name = 'a'; $field = @{ x = 2; y = 1 } } `
            -current @{ name = 'a'; $field = @{ x = 1; y = 3 } }

        (Get-Record 'a').$field.x | Should -Be 2
        (Get-Record 'a').$field.y | Should -Be 1
    }

    It "Should not touch other groups when nothing in them changed" {
        Invoke-SaveFlow `
            -baseline @{ name = 'a'; v = 1; ossfScore = 1; ossfDateLastUpdate = 'd1'; immutableReleases = @{ enabled = $false } } `
            -updated @{ name = 'a'; v = 2; ossfScore = 1; ossfDateLastUpdate = 'd1'; immutableReleases = @{ enabled = $false } } `
            -current @{ name = 'a'; v = 1; ossfScore = 9; ossfDateLastUpdate = 'd2'; immutableReleases = @{ enabled = $true } }

        $record = Get-Record 'a'
        $record.v | Should -Be 2
        $record.ossfScore | Should -Be 9
        $record.immutableReleases.enabled | Should -BeTrue
    }

    It "Should keep an inspection verdict with its own evidence" {
        $inspection = { param($status, $commit) @{ name = 'a'; actionType = @{ actionType = 'Node'; exampleImplementation = @{ status = $status; commit = $commit } } } }

        Invoke-SaveFlow -baseline (& $inspection 'none' 'c1') -updated (& $inspection 'none' 'c3') -current (& $inspection 'match' 'c2')

        $saved = (Get-Record 'a').actionType.exampleImplementation
        $saved.status | Should -Be 'none'
        $saved.commit | Should -Be 'c3'
    }

    It "Should save <first> and <second> together" -ForEach @(
        @{ parent = 'repoInfo'; first = 'latest_tag_name'; second = 'latest_tag_at'; old = '2026-01-01T00:00:00Z'; new = '2026-02-02T00:00:00Z' }
        @{ parent = 'actionType'; first = 'dockerBaseImage'; second = 'dockerfileHasCustomCode'; old = $false; new = $true }
    ) {
        $record = { param($x, $y) @{ name = 'a'; $parent = @{ $first = $x; $second = $y; actionDockerType = 'Dockerfile' } } }

        Invoke-SaveFlow -baseline (& $record 'x1' $old) -updated (& $record 'x3' $old) -current (& $record 'x2' $new)

        (Get-Record 'a').$parent.$first | Should -Be 'x3'
        (Get-Record 'a').$parent.$second | Should -Be ('[{0}]' -f (ConvertTo-Json $old) | ConvertFrom-Json)[0]
    }

    It "Should clear Dockerfile results when another run switched the action to a remote image" {
        $record = { param($type, $image, $custom) @{ name = 'a'; actionType = @{ actionType = 'Docker'; actionDockerType = $type; dockerBaseImage = $image; dockerfileHasCustomCode = $custom } } }

        Invoke-SaveFlow -baseline (& $record 'Dockerfile' $null $null) -updated (& $record 'Dockerfile' 'alpine' $true) -current (& $record 'Image' $null $null)

        $actionType = (Get-Record 'a').actionType
        $actionType.actionDockerType | Should -Be 'Image'
        $actionType.dockerBaseImage | Should -BeNullOrEmpty
        $actionType.dockerfileHasCustomCode | Should -BeNullOrEmpty
    }

    It "Should not add Dockerfile results to a new record that uses a remote image" {
        Invoke-SaveFlow -baseline @{ name = 'a' } -addNewRecords `
            -updated @(@{ name = 'a' }, @{ name = 'new'; actionType = @{ actionType = 'Docker'; actionDockerType = 'Dockerfile'; dockerBaseImage = 'alpine' } }) `
            -current @(@{ name = 'a' }, @{ name = 'new'; actionType = @{ actionType = 'Docker'; actionDockerType = 'Image' } })

        (Get-Record 'new').actionType.actionDockerType | Should -Be 'Image'
        (Get-Record 'new').actionType.dockerBaseImage | Should -BeNullOrEmpty
    }

    It "Should not bring back part of an object that another run removed" {
        Invoke-SaveFlow `
            -baseline @{ name = 'a'; v = 1; repoInfo = @{ archived = $false; extra = @{ x = 1; y = 1 } } } `
            -updated @{ name = 'a'; v = 2; repoInfo = @{ archived = $false; extra = @{ x = 2; y = 1 } } } `
            -current @{ name = 'a'; v = 1; repoInfo = @{ archived = $false } }

        $record = Get-Record 'a'
        $record.v | Should -Be 2
        $record.repoInfo.PSObject.Properties.Name | Should -Be 'archived'
    }

    It "Should only remove the fields it knew when it empties an object" {
        Invoke-SaveFlow `
            -baseline @{ name = 'a'; repoInfo = @{ archived = $false } } `
            -updated @{ name = 'a'; repoInfo = @{} } `
            -current @{ name = 'a'; repoInfo = @{ archived = $false; added = 1 } }

        (Get-Record 'a').repoInfo.PSObject.Properties.Name | Should -Be 'added'
    }

    It "Should keep a fresh scan when this run removed the old one" {
        $saved = Invoke-SaveFlow `
            -baseline @{ name = 'a'; actionType = @{ actionDockerType = 'Image'; containerScan = @{ critical = 1 } } } `
            -updated @{ name = 'a'; actionType = @{ actionDockerType = 'Image' } } `
            -current @{ name = 'a'; actionType = @{ actionDockerType = 'Dockerfile'; containerScan = @{ critical = 4 } } }

        $saved | Should -BeFalse -Because 'nothing changed, so nothing may be uploaded'
        (Get-Record 'a').actionType.containerScan.critical | Should -Be 4
    }

    It "Should drop a new scan when the action no longer uses a Dockerfile" {
        Invoke-SaveFlow `
            -baseline @{ name = 'a'; actionType = @{ actionType = 'Docker'; actionDockerType = 'Dockerfile' } } `
            -updated @{ name = 'a'; actionType = @{ actionType = 'Docker'; actionDockerType = 'Dockerfile'; containerScan = @{ critical = 3 } } } `
            -current @{ name = 'a'; actionType = @{ actionType = 'Node'; actionDockerType = $null } }

        (Get-Record 'a').actionType.PSObject.Properties['containerScan'] | Should -BeNullOrEmpty
    }

    It "Should not count a rewritten date format as a change" {
        $saved = Invoke-SaveFlow `
            -baseline @{ name = 'a'; mirrorLastUpdated = '09/15/2025 22:05:17' } `
            -updated @{ name = 'a'; mirrorLastUpdated = '2025-09-15T22:05:17' } `
            -current @{ name = 'a'; mirrorLastUpdated = '2026-01-01T00:00:00Z' }

        $saved | Should -BeFalse
        Get-Content $statusFile -Raw | Should -Match '2026-01-01T00:00:00Z'
    }

    It "Should not change a record that was deleted and added again" {
        $saved = Invoke-SaveFlow `
            -baseline @{ name = 'a'; owner = 'o'; mirrorFound = $true; description = 'old' } `
            -updated @{ name = 'a'; owner = 'o'; mirrorFound = $true; description = 'new' } `
            -current @{ name = 'a'; owner = 'o' }

        $saved | Should -BeFalse
        (Get-Record 'a').PSObject.Properties['description'] | Should -BeNullOrEmpty
    }

    It "Should not bring back a record that was deleted in the meantime" {
        Invoke-SaveFlow `
            -baseline @(@{ name = 'a'; v = 1 }, @{ name = 'b'; v = 1 }) `
            -updated @(@{ name = 'a'; v = 2 }, @{ name = 'b'; v = 2 }) `
            -current @{ name = 'b'; v = 1 } -addNewRecords

        $records = Read-StatusRecords -filePath $statusFile
        $records.name | Should -Be 'b'
        $records[0].v | Should -Be 2
    }

    It "Should add a new record only when asked" {
        $run = @{ baseline = @{ name = 'a' }; updated = @(@{ name = 'a' }, @{ name = 'new'; v = 1 }); current = @{ name = 'a' } }

        Invoke-SaveFlow @run -addNewRecords
        (Get-Record 'new').v | Should -Be 1

        Invoke-SaveFlow @run
        Get-Record 'new' | Should -BeNullOrEmpty
    }

    It "Should not empty fields when another run added the same new record" {
        Invoke-SaveFlow -baseline @{ name = 'a' } `
            -updated @(@{ name = 'a' }, @{ name = 'new'; description = $null; verified = $true; actionType = @{ actionDockerType = 'Dockerfile'; containerScan = @{ critical = 3 } } }) `
            -current @(@{ name = 'a' }, @{ name = 'new'; description = 'text'; actionType = @{ actionDockerType = 'Dockerfile' } }) -addNewRecords

        $record = Get-Record 'new'
        @($record).Count | Should -Be 1
        $record.description | Should -Be 'text'
        $record.verified | Should -BeTrue
        $record.actionType.containerScan.critical | Should -Be 3
    }

    It "Should remove a field that the run removed" {
        Invoke-SaveFlow `
            -baseline @{ name = 'a'; actionType = @{ actionType = 'Docker'; containerScan = @{ critical = 1 } } } `
            -updated @{ name = 'a'; actionType = @{ actionType = 'Docker' } } `
            -current @{ name = 'a'; actionType = @{ actionType = 'Docker'; containerScan = @{ critical = 1 } } }

        (Get-Record 'a').actionType.PSObject.Properties.Name | Should -Be 'actionType'
    }

    It "Should save false, null, empty and single item array values" {
        Invoke-SaveFlow `
            -baseline @{ name = 'a'; flag = $true; text = 'x'; none = 'x'; tags = @('v1', 'v2'); empty = @('v1') } `
            -updated @{ name = 'a'; flag = $false; text = ''; none = $null; tags = @('v1'); empty = @() } `
            -current @{ name = 'a'; flag = $true; text = 'x'; none = 'x'; tags = @('v1', 'v2'); empty = @('v1') }

        $json = @(Get-Content $statusFile -Raw | ConvertFrom-Json -AsHashtable)
        $json[0].flag | Should -BeFalse
        $json[0].text | Should -Be ''
        $json[0].none | Should -Be $null
        , $json[0].tags | Should -BeOfType [array]
        $json[0].tags | Should -Be @('v1')
        , $json[0].empty | Should -BeOfType [array]
        $json[0].empty.Count | Should -Be 0
    }

    It "Should keep records the run did not return and leave the file alone without changes" {
        $before = @(@{ name = 'a'; date = '2026-01-02T03:04:05Z' }, @{ name = 'b' })
        $saved = Invoke-SaveFlow -baseline $before -updated @{ name = 'a'; date = '2026-01-02T03:04:05.000Z' } -current $before

        $saved | Should -BeFalse
        (Read-StatusRecords -filePath $statusFile).Count | Should -Be 2
    }

    It "Should stop instead of saving when the current status cannot be read" {
        Write-Records "$TestDrive/changes.json" @{ name = 'a'; newRecord = @{ name = 'a' } }
        'not json' | Out-File $statusFile

        { Update-StatusFileWithChanges -partialStatusFiles "$TestDrive/changes.json" } | Should -Throw
        (Get-Content $statusFile -Raw).Trim() | Should -Be 'not json'
    }
}

Describe "Workflows that save in a separate job" {
    It "Should hand over only the changes in [<file>]" -ForEach @(
        @{ file = 'releaseInfo-refresh.yml'; new = $true }
        @{ file = 'repoInfo.yml'; new = $true }
        @{ file = 'description-backfill.yml'; new = $true }
        @{ file = 'ai-description-generation.yml'; new = $true }
        @{ file = 'analyze.yml'; new = $false }
        @{ file = 'update-mirrors.yml'; new = $false }
    ) {
        $yaml = Get-Content "$PSScriptRoot/../.github/workflows/$file" -Raw

        $yaml | Should -Match 'Copy-Item status\.json status-baseline\.json'
        $yaml | Should -Match 'Save-StatusChanges -baselineFile "status-baseline\.json"'
        $yaml | Should -Match 'path: status-changes'
        $yaml | Should -Not -Match 'path: status\.json'
        ($yaml -match 'Update-StatusFileWithChanges .*-addNewRecords') | Should -Be $new
        $yaml | Should -Match '\$hasChanges = Update-StatusFileWithChanges'
        $yaml | Should -Match 'has-changes=\$\(\$hasChanges'
        $yaml | Should -Match 'Merge [^\r\n]+\r?\n +id: merge'
        $yaml | Should -Match "Upload status\.json to blob storage\r?\n +if: always\(\) && steps\.merge\.outputs\.has-changes == 'true'"
    }
}

Describe "Mirror chunk time limit" {
    BeforeAll {
        # Load only this function: running the script would sync real mirrors
        $path = Resolve-Path "$PSScriptRoot/../.github/workflows/update-mirrors-chunk.ps1"
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$null)
        $function = $ast.Find({ $args[0] -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'UpdateForkedReposChunk' }, $true)
        . ([scriptblock]::Create($function.Extent.Text))
    }

    It "Should stop syncing at the deadline and still return the results" {
        $global:RateLimitExceeded = $false
        Mock Write-Host { }
        Mock Write-Message { }
        $script:now = [DateTime]'2026-12-27T00:00:00'
        Mock Get-Date { $script:now }
        Mock SyncMirrorWithUpstream { $script:now = $script:now.AddMinutes(12); @{ success = $true; merge_type = 'none'; message = 'Already up to date' } }
        $forks = 'o_a', 'o_b', 'o_c' | ForEach-Object { [PSCustomObject]@{ name = $_; mirrorFound = $true; upstreamFound = $true } }

        $result = UpdateForkedReposChunk -existingForks $forks -forkNamesToProcess $forks.name -chunkId 0 -deadline $script:now.AddMinutes(22)

        Should -Invoke SyncMirrorWithUpstream -Times 2 -Exactly
        @($result.processedForks).Count | Should -Be 3
    }
}
