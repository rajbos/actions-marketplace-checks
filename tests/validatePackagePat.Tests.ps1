Import-Module Pester

# Runs the real script from the composite action in bash, with curl replaced by a
# stub, so no token or network access is needed.
BeforeAll {
    Import-Module powershell-yaml
    $actionPath = Join-Path $PSScriptRoot ".." ".github" "actions" "validate-package-pat" "action.yml"
    $script:actionScript = (Get-Content $actionPath -Raw | ConvertFrom-Yaml).runs.steps[0].run

    $script:bash = "bash"
    if ($IsWindows) {
        # Plain "bash" can resolve to WSL on Windows, so use the one from Git
        $gitRoot = (git --exec-path) -replace '/mingw64/.*$', ''
        $script:bash = Join-Path $gitRoot "bin" "bash.exe"
    }

    function Invoke-PatCheck {
        Param (
            [string] $token,
            [string[]] $userHeaders = @(),
            [string] $userStatus = "200",
            [string] $packageStatus = "200"
        )

        $stub = @'
curl() {
  local out="" dump="" url=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -o) out="$2"; shift ;;
      -D) dump="$2"; shift ;;
      -w|-H) shift ;;
      https://*) url="$1" ;;
    esac
    shift
  done
  local code="$STUB_PACKAGE_STATUS"
  if [ "$url" = "https://api.github.com/user" ]; then
    code="$STUB_USER_STATUS"
    printf '%b' "$STUB_USER_HEADERS" > "$dump"
    echo '{"login":"test-user"}' > "$out"
  fi
  printf '%s' "$code"
  [ "$code" != "000" ]
}
'@
        $id = [guid]::NewGuid().ToString()
        $scriptFile = Join-Path $TestDrive "$id.sh"
        $summaryFile = Join-Path $TestDrive "$id.md"
        [IO.File]::WriteAllText($scriptFile, ("$stub`n$script:actionScript" -replace "`r`n", "`n"))
        [IO.File]::WriteAllText($summaryFile, "")

        $variables = @{
            PAT                 = $token
            PACKAGE             = "@devops-actions/actions-marketplace-client"
            GITHUB_STEP_SUMMARY = $summaryFile -replace '\\', '/'
            STUB_USER_HEADERS   = (@("HTTP/2 $userStatus") + $userHeaders | ForEach-Object { "$_\r\n" }) -join ""
            STUB_USER_STATUS    = $userStatus
            STUB_PACKAGE_STATUS = $packageStatus
        }
        $previous = @{}
        try {
            foreach ($name in $variables.Keys) {
                $previous[$name] = [Environment]::GetEnvironmentVariable($name)
                [Environment]::SetEnvironmentVariable($name, $variables[$name])
            }
            # Same flags as GitHub Actions uses for "shell: bash"
            $output = & $script:bash --noprofile --norc -e -o pipefail ($scriptFile -replace '\\', '/') 2>&1 | Out-String
            $exitCode = $LASTEXITCODE
        }
        finally {
            foreach ($name in $previous.Keys) {
                [Environment]::SetEnvironmentVariable($name, $previous[$name])
            }
        }
        return @{ ExitCode = $exitCode; Output = $output; Summary = (Get-Content $summaryFile -Raw) }
    }

    $script:scopesHeader = "x-oauth-scopes: read:packages"
    $script:expiryHeader = "github-authentication-token-expiration: 2030-01-13 22:35:38 UTC"
}

Describe "validate-package-pat action" {
    It "accepts a classic PAT that can read the package" {
        $result = Invoke-PatCheck -token "ghp_fake" -userHeaders $scopesHeader, $expiryHeader
        $result.ExitCode | Should -Be 0
        $result.Output | Should -Match "classic PAT \| owner: test-user.* \| scopes: read:packages \| expires: 2030-01-13 22:35:38 UTC"
        $result.Output | Should -Not -Match "::error::"
    }

    It "accepts a classic PAT without an expiry date" {
        $result = Invoke-PatCheck -token "ghp_fake" -userHeaders $scopesHeader
        $result.ExitCode | Should -Be 0
        $result.Output | Should -Match "expires: n/a"
    }

    It "names a fine-grained PAT as the cause when the package read is refused" {
        $result = Invoke-PatCheck -token "github_pat_fake" -userHeaders $expiryHeader -packageStatus "403"
        $result.ExitCode | Should -Be 1
        $result.Output | Should -Match "::error::Token \(fine-grained PAT \(does NOT support GitHub Packages\), scopes: none reported\).*HTTP 403"
        $result.Summary | Should -Match "Token type \| fine-grained PAT"
        $result.Summary | Should -Match "HTTP 403"
    }

    It "shows the scopes of a classic PAT without package access" {
        $result = Invoke-PatCheck -token "ghp_fake" -userHeaders "x-oauth-scopes: repo", $expiryHeader -packageStatus "403"
        $result.ExitCode | Should -Be 1
        $result.Output | Should -Match "::error::Token \(classic PAT, scopes: repo\).*HTTP 403"
    }

    It "reports an expired or revoked PAT" {
        $result = Invoke-PatCheck -token "ghp_fake" -userStatus "401"
        $result.ExitCode | Should -Be 1
        $result.Output | Should -Match "::error::PAT does not authenticate against api.github.com \(HTTP 401\)"
    }

    It "reports a connection problem with <target>" -ForEach @(
        @{ target = "api.github.com"; userStatus = "000"; packageStatus = "200" }
        @{ target = "npm.pkg.github.com"; userStatus = "200"; packageStatus = "000" }
    ) {
        $result = Invoke-PatCheck -token "ghp_fake" -userHeaders $scopesHeader -userStatus $userStatus -packageStatus $packageStatus
        $result.ExitCode | Should -Be 1
        $result.Output | Should -Match "::error::Could not reach $([regex]::Escape($target))"
    }

    It "reports an empty secret" {
        $result = Invoke-PatCheck -token ""
        $result.ExitCode | Should -Be 1
        $result.Output | Should -Match "::error::The package PAT secret is empty"
    }

    It "never prints the token" {
        $result = Invoke-PatCheck -token "ghp_fakevalue123" -userHeaders $scopesHeader -packageStatus "403"
        "$($result.Output)$($result.Summary)" | Should -Not -Match "fakevalue123"
    }
}
