; The setup program for Windows. scripts/package-windows.js fills in the names.
[Setup]
AppId={{6E1B4C0D-7F5A-4C55-9E0B-6E79784E5958}
AppName=Nyx
AppVersion={#Version}
AppPublisher=Nyx OS
AppComments={#Description}
DefaultDirName={autopf}\Nyx
PrivilegesRequired=lowest
DisableDirPage=auto
DisableProgramGroupPage=yes
ArchitecturesAllowed={#Arch}
ArchitecturesInstallIn64BitMode={#Arch}
OutputDir={#Output}
OutputBaseFilename={#SetupName}
SetupIconFile={#SourcePath}\..\assets\icon.ico
UninstallDisplayIcon={app}\Nyx.exe
UninstallDisplayName=Nyx
WizardStyle=modern
Compression=lzma2/fast
SolidCompression=yes
; Nyx hides instead of closing, so an update ends her by force.
CloseApplications=force
RestartApplications=no

[InstallDelete]
Type: filesandordirs; Name: "{app}\resources\app"

[Files]
Source: "{#AppFolder}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\Nyx"; Filename: "{app}\Nyx.exe"; AppUserModelID: "os.nyx.desktop"

[Registry]
; Written by the app when "Open at login" is on.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueName: "os.nyx.desktop"; ValueType: none; Flags: uninsdeletevalue

[Run]
Filename: "{app}\Nyx.exe"; Description: "Start Nyx"; Flags: nowait postinstall skipifsilent
