param(
    [Parameter(Mandatory)][string]$Archive,
    [Parameter(Mandatory)][string]$InstallRoot
)
$ErrorActionPreference = 'Stop'
$expected = '91D079B4A6C21C8ED7FB6EC434227409537119CAE8B74DE34DC150F91793D1F6'
if ((Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash -ne $expected) {
    throw 'Unexpected ZATCA Java SDK 3.4.8 archive SHA-256'
}
$runtime = Join-Path (Resolve-Path -LiteralPath $InstallRoot).Path 'runtime'
$target = Join-Path $runtime 'zatca-sdk'
if (Test-Path -LiteralPath $target) {
    if (([string](Get-Content -LiteralPath (Join-Path $target '.archive-sha256') -Raw -ErrorAction SilentlyContinue)).Trim() -eq $expected) { exit 0 }
    throw 'An existing SDK installation was preserved. Use a separate installation directory to provision this archive.'
}
$temporary = Join-Path $runtime ('.sdk-' + [Guid]::NewGuid().ToString('N'))
try {
    New-Item -ItemType Directory -Path $temporary | Out-Null
    $localArchive = Join-Path $temporary 'official-sdk.zip'
    Copy-Item -LiteralPath $Archive -Destination $localArchive
    if ((Get-FileHash -LiteralPath $localArchive -Algorithm SHA256).Hash -ne $expected) {
        throw 'The SDK archive changed before extraction'
    }
    $staged = Join-Path $temporary 'sdk'
    New-Item -ItemType Directory -Path $staged | Out-Null
    $tar = Join-Path $env:SystemRoot 'System32/tar.exe'
    & $tar -xf $localArchive -C $staged --strip-components 1
    if ($LASTEXITCODE -ne 0) { throw 'Unable to extract the ZATCA SDK archive' }
    if (!(Test-Path -LiteralPath (Join-Path $staged 'Apps/zatca-einvoicing-sdk-238-R3.4.8.jar'))) {
        throw 'The extracted SDK is missing its executable JAR'
    }
    Set-Content -LiteralPath (Join-Path $staged '.archive-sha256') -Value $expected -Encoding Ascii
    [IO.Directory]::Move($staged, $target)
} finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Recurse -Force }
}
