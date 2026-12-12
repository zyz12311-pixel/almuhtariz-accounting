param(
  [Parameter(Mandatory)][string]$WorkRoot,
  [Parameter(Mandatory)][string]$DesktopTools,
  [Parameter(Mandatory)][string]$Icon
)

$ErrorActionPreference = 'Stop'
$revision = 'b3b41c8e7db094938ade67981db1e7c1e6476fd1'
$version = '0.10.13701'
git fetch --no-tags --depth=1 origin $revision
if ($LASTEXITCODE -ne 0) { throw 'Could not fetch the previous release source' }
$archive = Join-Path $WorkRoot 'baseline-source.zip'
git archive --format=zip --output=$archive $revision
if ($LASTEXITCODE -ne 0) { throw 'Could not archive the previous release source' }
$source = Join-Path $WorkRoot 'source'
Expand-Archive -LiteralPath $archive -DestinationPath $source
Push-Location -LiteralPath $source
try {
  npm.cmd ci
  if ($LASTEXITCODE -ne 0) { throw 'Baseline dependency installation failed' }
  npm.cmd version $version --no-git-tag-version --ignore-scripts
  if ($LASTEXITCODE -ne 0) { throw 'Baseline version stamping failed' }
  npm.cmd run build:zatca-deps
  if ($LASTEXITCODE -ne 0) { throw 'Baseline ZATCA dependency installation failed' }
  & ./tools/build-zatca-xmlsec.ps1 -JavaHome $env:JAVA_HOME

  $stage = New-Item -ItemType Directory -Path 'installer-stage'
  foreach ($directory in 'server', 'web', 'node_modules', 'tools') {
    Copy-Item -LiteralPath $directory -Destination $stage.FullName -Recurse
  }
  Copy-Item -LiteralPath package.json,package-lock.json,installer/start.cmd -Destination $stage.FullName
  $runtime = New-Item -ItemType Directory -Path 'installer-stage/runtime'
  Copy-Item -LiteralPath (Get-Command node.exe).Source -Destination "$runtime/node.exe"
  Copy-Item -LiteralPath $env:JAVA_HOME -Destination "$runtime/java" -Recurse

  $env:ZATCA_JAVA = "$env:JAVA_HOME/bin/java.exe"
  $env:ZATCA_XMLSEC_HELPER_DIR = (Resolve-Path 'server/zatca/java/build').Path
  $env:ZATCA_XMLSEC_CLASSPATH = (Get-ChildItem tools/zatca-lib -Filter '*.jar' -File).FullName -join ';'
  $evidence = 'installer-stage/acceptance-evidence'
  node --no-warnings tools/collect-acceptance-evidence.js $evidence --portal-acceptance
  if ($LASTEXITCODE -ne 0) { throw 'Baseline evidence collection failed' }
  node --no-warnings tools/seal-acceptance-evidence.js "$evidence/acceptance-report.json" --installer-bundle
  if ($LASTEXITCODE -ne 0) { throw 'Baseline evidence signing failed' }
  node --no-warnings installer-stage/tools/seal-acceptance-evidence.js --verify-installer-bundle
  if ($LASTEXITCODE -ne 0) { throw 'Baseline evidence verification failed' }

  Copy-Item "$DesktopTools/node_modules/electron/dist/*" -Destination $stage.FullName -Recurse
  Rename-Item -LiteralPath 'installer-stage/electron.exe' -NewName 'Almuhtariz.exe'
  New-Item -ItemType Directory -Path 'installer-stage/resources/app' | Out-Null
  Copy-Item installer/desktop.cjs installer-stage/resources/app/main.cjs
  @{name='almuhtariz-desktop';version=$version;main='main.cjs'} | ConvertTo-Json -Compress |
    Set-Content installer-stage/resources/app/package.json -Encoding ascii
  Copy-Item -LiteralPath $Icon -Destination 'installer-stage/app.ico'
  $editor = Get-ChildItem "$DesktopTools/node_modules/rcedit" -Recurse -Filter rcedit-x64.exe | Select-Object -First 1
  & $editor.FullName installer-stage/Almuhtariz.exe --set-icon installer-stage/app.ico --set-file-version $version --set-product-version $version
  if ($LASTEXITCODE -ne 0) { throw 'Baseline executable metadata failed' }
  $iscc = "${env:ProgramFiles(x86)}/Inno Setup 6/ISCC.exe"
  & $iscc "/DAppBuildVersion=$version" installer/setup.iss
  if ($LASTEXITCODE -ne 0) { throw 'Baseline installer compilation failed' }
} finally {
  Pop-Location
}
