param(
    [Parameter(Mandatory)][string]$SdkHome,
    [Parameter(Mandatory)][string]$Stage
)
$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath $SdkHome).Path
$stageRoot = (Resolve-Path -LiteralPath $Stage).Path
$target = Join-Path $stageRoot 'runtime/zatca-sdk'
if (Test-Path -LiteralPath $target) { throw 'Use a clean staging directory' }

$components = @(
    'Apps/zatca-einvoicing-sdk-238-R3.4.8.jar',
    'Lib',
    'Configuration/defaults.json',
    'Configuration/usage.txt',
    'Data/Rules',
    'Data/Schemas',
    'Data/PIH',
    'Data/Input',
    'Data/Certificates',
    'LICENSE.txt'
)
foreach ($component in $components) {
    if (!(Test-Path -LiteralPath (Join-Path $source $component))) { throw "Missing SDK component: $component" }
}
foreach ($component in $components) {
    $output = Join-Path $target $component
    New-Item -ItemType Directory -Force (Split-Path -Parent $output) | Out-Null
    Copy-Item -LiteralPath (Join-Path $source $component) -Destination $output -Recurse
}
