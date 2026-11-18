$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$root = Join-Path $repo ('output/docker-provision-config-tests/' + [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($root) | Out-Null
$utf8 = New-Object Text.UTF8Encoding($false)
$script = Join-Path $repo 'docker/provision-meli-business.ps1'

function Assert-True([bool]$Condition, [string]$Message) { if (!$Condition) { throw $Message } }

$ws1 = '019a0000-0000-7000-8000-000000000101'
$ws2 = '019a0000-0000-7000-8000-000000000102'
$owner = '019a0000-0000-7000-8000-000000000201'
$conn = '019a0000-0000-7000-8000-000000000301'
$passed = 0

function New-FixtureFolder([string]$Name, [string]$Runtime = "NODE_ENV=development`nERP_ALLOWED_ORIGINS=http://mock-erp:3002`n", [string]$Targets = '[]', [bool]$WithKeyring = $true) {
  $folder = Join-Path $root $Name
  $priv = Join-Path $folder 'private'
  [IO.Directory]::CreateDirectory($priv) | Out-Null
  $cfg = Join-Path $folder 'docker.env'
  [IO.File]::WriteAllText($cfg, "DOCKER_PRIVATE_DIR=$priv`n", $utf8)
  [IO.File]::WriteAllText((Join-Path $priv 'runtime.env'), $Runtime, $utf8)
  [IO.File]::WriteAllText((Join-Path $priv 'erp-targets.json'), $Targets, $utf8)
  if ($WithKeyring) {
    [IO.File]::WriteAllText((Join-Path $priv 'connection-keys.json'), '{"activeVersion":"v1","keys":{"v1":"synthetic-key-material-preserve"}}', $utf8)
  }
  return @{ Folder = $folder; Private = $priv; Config = $cfg }
}

function Invoke-ExpectFailure([string]$CaseName, [string[]]$ExtraArgs, [hashtable]$Fixture) {
  $argsList = @('-NoProfile', '-File', $script, '-ConfigPath', $Fixture.Config) + $ExtraArgs
  $ErrorActionPreference = 'Continue'
  $out = (& powershell @argsList 2>&1 | Out-String)
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  Assert-True ($code -ne 0) "$CaseName expected non-zero exit code."
  Assert-True (!$out.Contains('synthetic-key-material-preserve')) "$CaseName leaked keyring material."
  $script:passed++
  Write-Output "PASS $CaseName"
}

$f1 = New-FixtureFolder 'reject-demo-key'
Invoke-ExpectFailure 'reject-demo-config-key' @('-WorkspaceId', $ws1, '-OwnerUserId', $owner, '-ConnectionId', $conn, '-ExpectedSellerId', '12345', '-ErpConfigKey', 'TASK015-MOCK') $f1

$f2 = New-FixtureFolder 'reject-bad-uuid'
Invoke-ExpectFailure 'reject-invalid-uuid' @('-WorkspaceId', 'not-a-uuid', '-OwnerUserId', $owner, '-ConnectionId', $conn, '-ExpectedSellerId', '12345') $f2

$f3 = New-FixtureFolder 'reject-production' "NODE_ENV=production`n"
Invoke-ExpectFailure 'reject-production-mode' @('-WorkspaceId', $ws1, '-OwnerUserId', $owner, '-ConnectionId', $conn, '-ExpectedSellerId', '12345') $f3

$f4 = New-FixtureFolder 'reject-missing-keyring' "NODE_ENV=development`n" '[]' $false
Invoke-ExpectFailure 'reject-missing-keyring' @('-WorkspaceId', $ws1, '-OwnerUserId', $owner, '-ConnectionId', $conn, '-ExpectedSellerId', '12345') $f4

$f5 = New-FixtureFolder 'reject-cross-tenant-state'
[IO.File]::WriteAllText((Join-Path $f5.Private 'meli-business-provision.json'), (@{ workspaceId = $ws2; erpDestinationId = [guid]::NewGuid().ToString() } | ConvertTo-Json), $utf8)
Invoke-ExpectFailure 'reject-cross-tenant-saved-state' @('-WorkspaceId', $ws1, '-OwnerUserId', $owner, '-ConnectionId', $conn, '-ExpectedSellerId', '12345') $f5

$f6 = New-FixtureFolder 'reject-colliding-origin' "NODE_ENV=development`n" ('[{"workspaceId":"' + $ws2 + '","erpDestinationId":"019a0000-0000-7000-8000-000000000999","configKey":"MELI-DEDICATED-MOCK","url":"http://mock-erp-meli:3002","adminToken":"a","webhookSecret":"b"}]')
Invoke-ExpectFailure 'reject-colliding-other-workspace-target' @('-WorkspaceId', $ws1, '-OwnerUserId', $owner, '-ConnectionId', $conn, '-ExpectedSellerId', '12345') $f6

$f7 = New-FixtureFolder 'reject-existing-report'
$existingReport = Join-Path $f7.Folder 'report.json'
[IO.File]::WriteAllText($existingReport, '{}', $utf8)
Invoke-ExpectFailure 'reject-overwrite-existing-report' @('-WorkspaceId', $ws1, '-OwnerUserId', $owner, '-ConnectionId', $conn, '-ExpectedSellerId', '12345', '-ReportPath', $existingReport) $f7

$backupScript = Join-Path $repo 'docker/backup-runtime-images.ps1'
function Invoke-BackupExpectFailure([string]$CaseName, [string[]]$ExtraArgs, [hashtable]$Fixture) {
  $argsList = @('-NoProfile', '-File', $backupScript, '-ConfigPath', $Fixture.Config) + $ExtraArgs
  $ErrorActionPreference = 'Continue'
  $out = (& powershell @argsList 2>&1 | Out-String)
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  Assert-True ($code -ne 0) "$CaseName expected non-zero exit code."
  Assert-True (!$out.Contains('synthetic-key-material-preserve')) "$CaseName leaked keyring material."
  $script:passed++
  Write-Output "PASS $CaseName"
}

$f8 = New-FixtureFolder 'reject-bad-backup-label'
Invoke-BackupExpectFailure 'reject-invalid-backup-label' @('-BackupLabel', 'BAD LABEL!') $f8

$f9 = New-FixtureFolder 'reject-existing-backup-manifest'
$existingBackupManifest = Join-Path $f9.Folder 'existing-manifest.json'
[IO.File]::WriteAllText($existingBackupManifest, '{}', $utf8)
Invoke-BackupExpectFailure 'reject-overwrite-existing-backup-manifest' @('-ProjectName', 'omnihub-nonexistent-guard', '-ManifestPath', $existingBackupManifest) $f9

$f10 = New-FixtureFolder 'reject-missing-project-app-container'
Invoke-BackupExpectFailure 'reject-missing-running-app-container' @('-ProjectName', 'omnihub-nonexistent-guard-018') $f10

$listingScript = Join-Path $repo 'docker/meli-listing.ps1'
function Invoke-ListingExpectFailure([string]$CaseName, [string[]]$ExtraArgs, [hashtable]$Fixture) {
  $argsList = @('-NoProfile', '-File', $listingScript, '-ConfigPath', $Fixture.Config, '-Action', 'dry-run-publish', '-WorkspaceId', $ws1, '-OwnerUserId', $owner, '-ConnectionId', $conn, '-ExpectedSellerId', '12345') + $ExtraArgs
  $ErrorActionPreference = 'Continue'
  $out = (& powershell @argsList 2>&1 | Out-String)
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  Assert-True ($code -ne 0) "$CaseName expected non-zero exit code."
  Assert-True (!$out.Contains('synthetic-key-material-preserve')) "$CaseName leaked keyring material."
  $script:passed++
  Write-Output "PASS $CaseName"
}

$f11 = New-FixtureFolder 'reject-conflicting-attributes-flags'
$attrFile = Join-Path $f11.Folder 'attrs.json'
[IO.File]::WriteAllText($attrFile, '[{"id":"BRAND","value_name":"Generica"}]', $utf8)
Invoke-ListingExpectFailure 'reject-both-attributes-json-and-file' @('-AttributesJson', '[{"id":"BRAND","value_name":"Generica"}]', '-AttributesFile', $attrFile) $f11

$f12 = New-FixtureFolder 'reject-malformed-attributes-json'
Invoke-ListingExpectFailure 'reject-malformed-attributes-entry-missing-id' @('-AttributesJson', '[{"value_name":"SemId"}]') $f12

$f13 = New-FixtureFolder 'reject-conflicting-picture-flags'
Invoke-ListingExpectFailure 'reject-both-picture-url-and-use-app-test-picture' @('-PictureUrl', 'https://example.com/pic.png', '-UseAppTestPicture') $f13

$f14 = New-FixtureFolder 'reject-conflicting-sale-terms-flags'
$saleTermsFile = Join-Path $f14.Folder 'terms.json'
[IO.File]::WriteAllText($saleTermsFile, '[{"id":"WARRANTY_TYPE","value_name":"Sem garantia"}]', $utf8)
Invoke-ListingExpectFailure 'reject-both-sale-terms-json-and-file' @('-SaleTermsJson', '[{"id":"WARRANTY_TYPE","value_name":"Sem garantia"}]', '-SaleTermsFile', $saleTermsFile) $f14

function Invoke-ListingActionExpectFailure([string]$CaseName, [string]$ActionName, [string[]]$ExtraArgs, [hashtable]$Fixture) {
  $argsList = @('-NoProfile', '-File', $listingScript, '-ConfigPath', $Fixture.Config, '-Action', $ActionName, '-WorkspaceId', $ws1, '-OwnerUserId', $owner, '-ConnectionId', $conn, '-ExpectedSellerId', '12345') + $ExtraArgs
  $ErrorActionPreference = 'Continue'
  $out = (& powershell @argsList 2>&1 | Out-String)
  $code = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  Assert-True ($code -ne 0) "$CaseName expected non-zero exit code."
  Assert-True (!$out.Contains('synthetic-key-material-preserve')) "$CaseName leaked keyring material."
  $script:passed++
  Write-Output "PASS $CaseName"
}

$f15 = New-FixtureFolder 'reject-activate-missing-item-id'
Invoke-ListingActionExpectFailure 'reject-activate-without-item-id' 'activate' @('-ConfirmActivate') $f15

$f16 = New-FixtureFolder 'reject-activate-missing-confirm'
Invoke-ListingActionExpectFailure 'reject-activate-without-confirm' 'activate' @('-ItemId', 'MLB9998887771') $f16

$f17 = New-FixtureFolder 'reject-conflicting-activate-pause-confirm'
Invoke-ListingActionExpectFailure 'reject-both-confirm-activate-and-pause' 'activate' @('-ItemId', 'MLB9998887771', '-ConfirmActivate', '-ConfirmPause') $f17

$f18 = New-FixtureFolder 'reject-inspect-order-missing-id'
Invoke-ListingActionExpectFailure 'reject-inspect-order-without-order-id' 'inspect-order' @() $f18

$f19 = New-FixtureFolder 'reject-inspect-order-bad-id'
Invoke-ListingActionExpectFailure 'reject-inspect-order-with-invalid-order-id' 'inspect-order' @('-OrderId', 'abc-not-numeric') $f19

Remove-Item -LiteralPath $root -Recurse -Force
Write-Output "$passed provisioner & image-backup configuration guard cases passed; no real containers, databases or credentials were used."
