BeforeAll {
    Import-Module powershell-yaml
    . "$PSScriptRoot/../.github/workflows/example-implementation.ps1"
    function ApiCall { Param ($method, $url, $access_token, $returnErrorInfo) }
}

Describe 'Example implementation inspection' {
    BeforeEach {
        $script:root = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        $script:commitSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
        $script:definitionSha = 'cccccccccccccccccccccccccccccccccccccccc'
        $script:distSha = 'dddddddddddddddddddddddddddddddddddddddd'
        $script:mainSha = 'eb0c4f1adc871512a2702bca5798dd13fc80e8fd'
        $script:yaml = "runs:`n  using: node24`n  main: dist/index.js"
        $script:failTree = $false
        $script:docker = $false
        $script:scriptMode = '100755'
        Mock ApiCall {
            if ($url -match '/commits/HEAD$') {
                return @{ sha = $script:commitSha; commit = @{ tree = @{ sha = $script:root } } }
            }
            if ($url -match "/git/trees/$($script:root)$") {
                if ($script:failTree) { return @{ Error = $true } }
                $entries = @(@{ path = 'action.yml'; type = 'blob'; mode = '100644'; sha = $script:definitionSha })
                if ($script:docker) {
                    $entries += @{ path = 'Dockerfile'; type = 'blob'; mode = '100644'; sha = '2f6124578832d2ce7202d9bb4ff1454fab674a8e' }
                    $entries += @{ path = 'dockerfile'; type = 'blob'; mode = '100644'; sha = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' }
                    $entries += @{ path = 'entrypoint.sh'; type = 'blob'; mode = $script:scriptMode; sha = $script:mainSha }
                }
                else {
                    $entries += @{ path = 'dist'; type = 'tree'; mode = '040000'; sha = $script:distSha }
                }
                return @{ tree = $entries; truncated = $false }
            }
            if ($url -match "/git/trees/$($script:distSha)$") {
                return @{ tree = @(@{ path = 'index.js'; type = 'blob'; mode = '100644'; sha = $script:mainSha }); truncated = $false }
            }
            if ($url -match '/git/blobs/') {
                $content = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($script:yaml))
                return @{ encoding = 'base64'; content = $content; size = $script:yaml.Length }
            }
            throw "Unexpected API call: $url"
        }
    }

    It 'matches the actual node entrypoint and records pinned provenance' {
        $result = Get-ExampleImplementation -owner example -repo action -accessToken token
        $result.status | Should -Be 'match'
        $result.reference.repository | Should -Be 'actions/typescript-action'
        $result.sourceCommit | Should -Be $script:commitSha
        $result.entrypointPath | Should -Be 'dist/index.js'
        $result.evidence[1].gitBlobSha | Should -Be $script:mainSha
    }

    It 'records an inspected nonmatch for a different entrypoint blob' {
        $script:mainSha = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
        $result = Get-ExampleImplementation -owner example -repo action -accessToken token
        $result.status | Should -Be 'inspected_nonmatch'
        $result.reason | Should -Be 'entrypoint_differs'
    }

    It 'does not classify a matching main when a post hook executes' {
        $script:yaml += "`n  post: extra.js"
        $result = Get-ExampleImplementation -owner example -repo action -accessToken token
        $result.status | Should -Be 'unknown'
        $result.reason | Should -Be 'unsupported_definition'
    }

    It 'requires both Dockerfile and copied entrypoint to match' {
        $script:docker = $true
        $script:yaml = "runs:`n  using: docker`n  image: Dockerfile"
        $script:mainSha = 'd7335de080b5e79afc917fd4e90b6139ea930e93'
        (Get-ExampleImplementation -owner example -repo action -accessToken token).status | Should -Be 'match'
        $script:mainSha = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
        (Get-ExampleImplementation -owner example -repo action -accessToken token).status | Should -Be 'inspected_nonmatch'
    }

    It 'rejects a case-mismatched Docker image path even when Dockerfile exists' {
        $script:docker = $true
        $script:yaml = "runs:`n  using: docker`n  image: dockerfile"
        $result = Get-ExampleImplementation -owner example -repo action -accessToken token
        $result.status | Should -Be 'unknown'
        $result.reason | Should -Be 'unsupported_runtime'
    }

    It 'accepts an exact copied entrypoint with regular non-executable mode but rejects symlinks' {
        $script:docker = $true
        $script:yaml = "runs:`n  using: docker`n  image: Dockerfile"
        $script:mainSha = 'd7335de080b5e79afc917fd4e90b6139ea930e93'
        $script:scriptMode = '100644'
        (Get-ExampleImplementation -owner example -repo action -accessToken token).status | Should -Be 'match'
        $script:scriptMode = '120000'
        $result = Get-ExampleImplementation -owner example -repo action -accessToken token
        $result.status | Should -Be 'unknown'
        $result.reason | Should -Be 'entrypoint_unavailable'
    }

    It 'keeps failed or unsupported inspection unknown' {
        $script:failTree = $true
        (Get-ExampleImplementation -owner example -repo action -accessToken token).status | Should -Be 'unknown'
        $script:failTree = $false
        $script:yaml = "runs:`n  using: composite`n  steps: []"
        (Get-ExampleImplementation -owner example -repo action -accessToken token).reason | Should -Be 'unsupported_runtime'
    }

    It 'does not treat a traversal entrypoint as inspectable' {
        $script:yaml = "runs:`n  using: node24`n  main: ../dist/index.js"
        (Get-ExampleImplementation -owner example -repo action -accessToken token).status | Should -Be 'unknown'
    }

    It 'does not query an unsafe or composite repository path' {
        (Get-ExampleImplementation -owner example -repo 'repo/subdir' -accessToken token).status | Should -Be 'unknown'
        Should -Invoke ApiCall -Times 0
    }
}

Describe 'Example inspection scheduling' {
    It 'refreshes missing, stale and changed-mirror results' {
        $action = [pscustomobject]@{ mirrorFound = $true; mirrorCommitSha = 'new'; actionType = [pscustomobject]@{} }
        Test-ExampleInspectionNeeded $action | Should -BeTrue
        $action.actionType | Add-Member exampleImplementation @{ version = 1; checkedAt = [DateTime]::UtcNow.ToString('o'); mirrorCommit = 'new' }
        Test-ExampleInspectionNeeded $action | Should -BeFalse
        $action.mirrorCommitSha = 'different'
        Test-ExampleInspectionNeeded $action | Should -BeTrue
        $action.mirrorCommitSha = 'new'
        $action.actionType.exampleImplementation.checkedAt = [DateTime]::UtcNow.AddDays(-31).ToString('o')
        Test-ExampleInspectionNeeded $action | Should -BeTrue
    }
}
