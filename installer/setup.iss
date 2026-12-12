#ifndef AppBuildVersion
  #error "AppBuildVersion is required"
#endif
[Setup]
AppId=AlmuhtarizAccounting
AppName=Almuhtariz Accounting
AppVersion={#AppBuildVersion}
VersionInfoVersion={#AppBuildVersion}
DefaultDirName={localappdata}\Programs\AlmuhtarizAccounting
DefaultGroupName=Almuhtariz Accounting
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=Al-Muhtariz-Accounting-Setup-{#AppBuildVersion}
SetupIconFile=..\installer-stage\app.ico
UninstallDisplayIcon={app}\app.ico
Compression=lzma2
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
[Files]
Source: "..\installer-stage\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "provision-official-sdk.ps1"; DestDir: "{app}\installer"; Flags: ignoreversion
Source: "stage-official-sdk.ps1"; DestDir: "{app}\installer"; Flags: ignoreversion
Source: "provision-zatca-crl.mjs"; DestDir: "{app}\installer"; Flags: ignoreversion
[Icons]
Name: "{group}\Almuhtariz Accounting"; Filename: "{app}\Almuhtariz.exe"; WorkingDir: "{app}"; IconFilename: "{app}\app.ico"
Name: "{userdesktop}\Almuhtariz Accounting"; Filename: "{app}\Almuhtariz.exe"; WorkingDir: "{app}"; IconFilename: "{app}\app.ico"

[Code]
var
  SdkPage: TInputFileWizardPage;
  SdkArchive: String;

procedure InitializeWizard;
begin
  SdkPage := CreateInputFilePage(wpSelectDir, 'ZATCA Java SDK', 'Install the official SDK for electronic invoicing',
    'Select the original ZATCA Java SDK 3.4.8 ZIP downloaded from ZATCA. Leave blank to keep an existing SDK or continue without provisioning one.');
  SdkPage.Add('Official SDK ZIP', 'ZIP archives (*.zip)|*.zip', '.zip');
  SdkPage.Values[0] := ExpandConstant('{param:ZatcaSdkArchive|}');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  SdkArchive := Trim(SdkPage.Values[0]);
  if SdkArchive = '' then exit;
  if not FileExists(SdkArchive) then
    Result := 'The selected ZATCA SDK archive could not be opened.'
  else if CompareText(GetSHA256OfFile(SdkArchive), '91D079B4A6C21C8ED7FB6EC434227409537119CAE8B74DE34DC150F91793D1F6') <> 0 then
    Result := 'The selected file does not match the supported ZATCA Java SDK 3.4.8 archive.'
  else if DirExists(ExpandConstant('{app}\runtime\zatca-sdk')) and
    not FileExists(ExpandConstant('{app}\runtime\zatca-sdk\.archive-sha256')) then
    Result := 'The existing SDK was preserved. Select a separate installation directory or leave the archive field blank.';
end;

procedure CurStepChanged(Step: TSetupStep);
var
  ExitCode: Integer;
  Parameters: String;
begin
  if Step <> ssPostInstall then exit;
  if not Exec(ExpandConstant('{app}\runtime\node.exe'),
    '"' + ExpandConstant('{app}\tools\retire-runtime-files.js') + '"',
    ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then
    RaiseException('Could not retire obsolete runtime files. The existing accounting data and credentials were preserved.');
  if SdkArchive = '' then exit;
  Parameters := '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' +
    ExpandConstant('{app}\installer\provision-official-sdk.ps1') + '" -Archive "' + SdkArchive +
    '" -InstallRoot "' + ExpandConstant('{app}') + '"';
  if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Parameters,
    ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ExitCode) or (ExitCode <> 0) then
    RaiseException('ZATCA SDK provisioning failed. The existing accounting data and credentials were preserved.');
end;
