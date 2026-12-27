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
            -current @{ name = 'a'; actionType = @{ actionType = 'Node'; containerScan = $null } }

        $record = Get-Record 'a'
        $record.actionType.actionType | Should -Be 'Node'
        $record.actionType.containerScan.critical | Should -Be 3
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
            -updated @(@{ name = 'a' }, @{ name = 'new'; description = $null; verified = $true }) `
            -current @(@{ name = 'a' }, @{ name = 'new'; description = 'text' }) -addNewRecords

        $record = Get-Record 'new'
        @($record).Count | Should -Be 1
        $record.description | Should -Be 'text'
        $record.verified | Should -BeTrue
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
        $yaml | Should -Match 'Update-StatusFileWithChanges'
    }
}
