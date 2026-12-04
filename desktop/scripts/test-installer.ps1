param(
  [Parameter(Mandatory = $true)][string]$Installer
)

$ErrorActionPreference = 'Stop'
$setup = (Resolve-Path -LiteralPath $Installer).Path
$existing = @(
  Get-ItemProperty HKCU:/Software/Microsoft/Windows/CurrentVersion/Uninstall/* -ErrorAction SilentlyContinue
  Get-ItemProperty HKLM:/Software/Microsoft/Windows/CurrentVersion/Uninstall/* -ErrorAction SilentlyContinue
) | Where-Object { $_.DisplayName -eq 'Sagent' -or $_.DisplayName -like 'Sagent *' }
if ($existing) { throw 'Sagent is already installed on this account or machine. Run this test on a clean Windows account.' }
$shortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Sagent.lnk'
if (Test-Path -LiteralPath $shortcut) { throw 'A Sagent desktop shortcut already exists. Use a clean Windows account.' }

$root = Join-Path ([System.IO.Path]::GetTempPath()) ('sagent-install-check-' + [guid]::NewGuid().ToString('N').Substring(0,8))
$null = New-Item -ItemType Directory -Path $root
$destination = Join-Path $root 'app'
$profile = Join-Path $root 'profile'
$null = New-Item -ItemType Directory -Path $profile
$report = Join-Path $root 'report.json'
$program = Join-Path $destination 'Sagent.exe'
$uninstaller = Join-Path $destination 'Uninstall Sagent.exe'

function Run-Setup {
  $job = Start-Process -FilePath $setup -ArgumentList "/S /D=$destination" -Wait -PassThru -WindowStyle Hidden
  if ($job.ExitCode -ne 0 -or !(Test-Path -LiteralPath $program)) { throw "Installation failed (exit $($job.ExitCode))" }
}
function Run-Smoke([bool]$ExpectPersistence) {
  $env:SAGENT_SMOKE_REPORT = $report
  $env:SAGENT_SMOKE_PROFILE = $profile
  $env:SAGENT_SMOKE_EXPECT_PERSISTENCE = if ($ExpectPersistence) { '1' } else { '' }
  $attempt = if ($ExpectPersistence) { 'reinstall' } else { 'install' }
  $job = Start-Process -FilePath $program -ArgumentList '--smoke-test' -Wait -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root ($attempt + '.out')) -RedirectStandardError (Join-Path $root ($attempt + '.err'))
  if ($job.ExitCode -ne 0 -or !(Test-Path -LiteralPath $report)) {
    Get-Content -LiteralPath (Join-Path $root ($attempt + '.err')) -ErrorAction SilentlyContinue
    throw "Packaged smoke test failed (exit $($job.ExitCode))"
  }
  $data = Get-Content -LiteralPath $report -Raw | ConvertFrom-Json
  if (!$data.packaged -or $data.persisted -ne $ExpectPersistence) { throw 'Packaged state or persistence could not be verified' }
  Write-Output "Packaged smoke passed for $($data.app), retained profile=$($data.persisted)"
}

$previousPath = $env:Path
try {
  $env:Path = ($previousPath -split ';' | Where-Object {
    $_ -and !(Test-Path -LiteralPath (Join-Path $_ 'node.exe') -ErrorAction SilentlyContinue)
  }) -join ';'
  if (Get-Command node.exe -ErrorAction SilentlyContinue) { throw 'Node is still available on PATH' }
  Run-Setup
  Run-Smoke $false
  $originalKeys = @(Get-ChildItem -LiteralPath (Join-Path $profile 'credentials') -File -Filter '*.bin' | Get-FileHash)
  if (!$originalKeys) { throw 'No encrypted credential was created during first launch' }
  Run-Setup
  Run-Smoke $true
  foreach ($key in $originalKeys) {
    if ((Get-FileHash -LiteralPath $key.Path).Hash -ne $key.Hash) {
      throw 'Reinstall changed an existing encrypted credential'
    }
  }
} finally {
  $env:Path = $previousPath
  if (Test-Path -LiteralPath $uninstaller) {
    $job = Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru -WindowStyle Hidden
    if ($job.ExitCode -ne 0) { throw "Uninstall failed (exit $($job.ExitCode))" }
    if (Test-Path -LiteralPath $program) { throw 'The program executable still exists after uninstall' }
    if (!(Test-Path -LiteralPath $profile)) { throw 'The isolated test profile disappeared during uninstall' }
    Write-Output 'Uninstall removed the app and retained the isolated test profile.'
  }
}



