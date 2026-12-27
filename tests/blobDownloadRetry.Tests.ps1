BeforeAll {
    . $PSScriptRoot/../.github/workflows/library.ps1

    function New-HttpError {
        Param ([int] $statusCode)
        $response = [System.Net.Http.HttpResponseMessage]::new([System.Net.HttpStatusCode]$statusCode)
        return [Microsoft.PowerShell.Commands.HttpResponseException]::new("Response status code does not indicate success: $statusCode.", $response)
    }
}

Describe "Blob download retry" {
    BeforeEach {
        $script:callCount = 0
        $script:delays = @()
        $script:sasToken = "https://test.blob.core.windows.net/test/data?sig=secret"
        $script:localFile = Join-Path $TestDrive "status.json"
        Remove-Item $script:localFile -ErrorAction SilentlyContinue
        Mock Write-Host { }
        Mock Write-Message { }
        Mock Start-Sleep { $script:delays += $Seconds }
    }

    It "Should recover from 503 responses in <name>" -ForEach @(
        @{ name = "Get-JsonFromBlobStorage"; extra = @{ blobFileName = "status.json" } }
        @{ name = "Get-JsonFromBlobStorageFolder"; extra = @{ blobFileName = "status.json"; folderPath = "scans" } }
        @{ name = "Get-ActionsJsonFromBlobStorage"; extra = @{} }
    ) {
        Mock Invoke-WebRequest {
            $script:callCount++
            if ($script:callCount -le 2) { throw (New-HttpError 503) }
            "[1]" | Out-File -FilePath $OutFile
        }

        $result = & $name -sasToken $script:sasToken -localFilePath $script:localFile @extra

        $result | Should -Be $true
        $script:delays | Should -Be @(2, 4)
        Get-Content $script:localFile | Should -Be "[1]"
    }

    It "Should give up after 5 retries with exponential backoff" {
        Mock Invoke-WebRequest { throw (New-HttpError 503) }

        $result = Get-JsonFromBlobStorage -sasToken $script:sasToken -blobFileName "status.json" -localFilePath $script:localFile -ErrorAction SilentlyContinue

        $result | Should -Be $false
        Should -Invoke Invoke-WebRequest -Times 6 -Exactly
        $script:delays | Should -Be @(2, 4, 8, 16, 32)
    }

    It "Should retry network errors without an HTTP response" {
        Mock Invoke-WebRequest {
            $script:callCount++
            if ($script:callCount -eq 1) { throw [System.Net.Http.HttpRequestException]::new("Connection reset") }
        }

        Invoke-BlobDownloadWithRetry -blobUrl $script:sasToken -localFilePath $script:localFile

        Should -Invoke Invoke-WebRequest -Times 2 -Exactly
    }

    It "Should not retry 404 and still start with an empty array" {
        Mock Invoke-WebRequest { throw (New-HttpError 404) }

        $result = Get-JsonFromBlobStorage -sasToken $script:sasToken -blobFileName "status.json" -localFilePath $script:localFile

        $result | Should -Be $true
        Get-Content $script:localFile | Should -Be "[]"
        Should -Invoke Invoke-WebRequest -Times 1 -Exactly
        Should -Invoke Start-Sleep -Times 0 -Exactly
    }

    It "Should not retry 403" {
        Mock Invoke-WebRequest { throw (New-HttpError 403) }

        { Invoke-BlobDownloadWithRetry -blobUrl $script:sasToken -localFilePath $script:localFile } | Should -Throw

        Should -Invoke Invoke-WebRequest -Times 1 -Exactly
        Should -Invoke Start-Sleep -Times 0 -Exactly
    }
}
