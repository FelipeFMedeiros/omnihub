param(
  [string]$ConfigPath = 'docker/.env.docker',
  [string]$ProjectName = '',
  [string]$BackupLabel = 'pre-task018',
  [string]$ManifestPath = '',
  [switch]$Apply
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$utf8 = New-Object Text.UTF8Encoding($false)

function Resolve-RepoFile([string]$Path) {
  if ([IO.Path]::IsPathRooted($Path)) { return [IO.Path]::GetFullPath($Path) }
  return [IO.Path]::GetFullPath((Join-Path $repo $Path))
}
function Read-KeyValues([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { throw "Required Docker configuration file missing: $Path" }
  $map = @{}
  foreach ($line in [IO.File]::ReadAllLines($Path)) {
    if ($line -match '^\s*([A-Z0-9_]+)=(.*)$') { $map[$matches[1]] = $matches[2].Trim() }
  }
  return $map
}

if ($BackupLabel -notmatch '^[a-z0-9][a-z0-9._-]{1,62}$') {
  throw 'BackupLabel must match ^[a-z0-9][a-z0-9._-]{1,62}$ (lowercase alphanumeric, dot, underscore or hyphen).'
}

$config = Resolve-RepoFile $ConfigPath
$dockerSettings = Read-KeyValues $config
$rawPrivateDir = if ($env:DOCKER_PRIVATE_DIR) { $env:DOCKER_PRIVATE_DIR } else { $dockerSettings['DOCKER_PRIVATE_DIR'] }
if (!$rawPrivateDir) { throw 'DOCKER_PRIVATE_DIR is required in Docker config or environment.' }
$private = Resolve-RepoFile $rawPrivateDir
if (!(Test-Path -LiteralPath $private -PathType Container)) {
  throw "Private Docker directory does not exist: $private"
}

$effectiveProject = if ($ProjectName) {
  $ProjectName
} elseif ($env:COMPOSE_PROJECT_NAME) {
  $env:COMPOSE_PROJECT_NAME
} elseif ($dockerSettings['COMPOSE_PROJECT_NAME']) {
  $dockerSettings['COMPOSE_PROJECT_NAME']
} else {
  'omnihub-task015'
}
if ($effectiveProject -notmatch '^[a-z0-9][a-z0-9_-]{1,62}$') {
  throw "Invalid Compose project name: $effectiveProject"
}

$selectedOmnihubImage = if ($env:OMNIHUB_IMAGE) {
  $env:OMNIHUB_IMAGE
} elseif ($dockerSettings['OMNIHUB_IMAGE']) {
  $dockerSettings['OMNIHUB_IMAGE']
} else {
  $null
}

$resolvedManifest = if ($ManifestPath) {
  Resolve-RepoFile $ManifestPath
} else {
  Join-Path (Join-Path $private 'image-backups') ("backup-{0}-{1}.json" -f $effectiveProject, $BackupLabel)
}

if (Test-Path -LiteralPath $resolvedManifest) {
  throw "Backup manifest already exists at '$resolvedManifest'; refusing to overwrite previous backup. Specify a new -BackupLabel or -ManifestPath."
}

$serviceNames = @('db', 'migrate', 'app', 'mock-erp', 'mock-erp-meli')
$taggableServices = @('migrate', 'app', 'mock-erp', 'mock-erp-meli')
$services = @()

foreach ($svc in $serviceNames) {
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $idsRaw = (& docker ps -a --filter "label=com.docker.compose.project=$effectiveProject" --filter "label=com.docker.compose.service=$svc" --format '{{.ID}}' 2>&1 | Out-String)
  $psExit = $LASTEXITCODE
  $ErrorActionPreference = $prevPref
  if ($psExit -ne 0) { throw "Failed to query Docker containers for project '$effectiveProject': $($idsRaw.Trim())" }

  $ids = @($idsRaw -split '\r?\n' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  if ($ids.Count -gt 1) {
    throw "Multiple containers found for service '$svc' in project '$effectiveProject'; inspect manually before backup."
  }
  if ($ids.Count -eq 0) { continue }

  $cid = $ids[0]
  $inspectRaw = (& docker inspect $cid 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) { throw "Failed to inspect container '$cid' for service '$svc'." }
  $info = ($inspectRaw | ConvertFrom-Json)[0]
  $imageId = [string]$info.Image
  $configImage = [string]$info.Config.Image
  $containerName = ([string]$info.Name).TrimStart('/')
  $stateStatus = [string]$info.State.Status
  $healthStatus = if ($info.State.Health) { [string]$info.State.Health.Status } else { $null }

  $imgInspectRaw = (& docker image inspect $imageId 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) { throw "Failed to inspect image '$imageId' used by service '$svc'." }
  $imgInfo = ($imgInspectRaw | ConvertFrom-Json)[0]
  $repoDigests = @()
  if ($imgInfo.RepoDigests) { $repoDigests = @($imgInfo.RepoDigests | ForEach-Object { [string]$_ }) }
  $repoTags = @()
  if ($imgInfo.RepoTags) { $repoTags = @($imgInfo.RepoTags | ForEach-Object { [string]$_ }) }

  $backupTag = if ($svc -in $taggableServices) {
    "omnihub-backup:{0}-{1}-{2}" -f $effectiveProject, $svc, $BackupLabel
  } else {
    $null
  }

  $services += [pscustomobject]([ordered]@{
    service = $svc
    containerId = $cid
    containerName = $containerName
    state = $stateStatus
    health = $healthStatus
    configImage = $configImage
    imageId = $imageId
    repoTags = $repoTags
    repoDigests = $repoDigests
    backupTag = $backupTag
    tagApplied = $false
  })
}

$appEntry = @($services | Where-Object { $_.service -eq 'app' })
if ($appEntry.Count -ne 1) {
  throw "Required running/existing 'app' container was not found in Compose project '$effectiveProject'."
}

# Pre-flight overwrite protection on all planned Docker backup tags before creating any tag.
foreach ($entry in $services) {
  if (!$entry.backupTag) { continue }
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & docker image inspect $entry.backupTag *> $null
  $existsExit = $LASTEXITCODE
  $ErrorActionPreference = $prevPref
  if ($existsExit -eq 0) {
    throw "Docker backup tag '$($entry.backupTag)' already exists; refusing to overwrite existing backup tag. Choose a new -BackupLabel."
  }
}

if ($Apply) {
  foreach ($entry in $services) {
    if (!$entry.backupTag) { continue }
    & docker image tag $entry.imageId $entry.backupTag
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to create backup tag '$($entry.backupTag)' from immutable image ID '$($entry.imageId)'."
    }
    $entry.tagApplied = $true
  }
}

$appBackupRef = $appEntry[0].backupTag
$mockEntry = @($services | Where-Object { $_.service -eq 'mock-erp' })
$distinctRuntimeImages = @($services | Where-Object { $_.service -in @('app', 'mock-erp', 'mock-erp-meli') } | ForEach-Object { $_.imageId } | Select-Object -Unique)

$manifest = [ordered]@{
  timestamp = [DateTime]::UtcNow.ToString('o')
  mode = if ($Apply) { 'APPLY' } else { 'CHECK_ONLY' }
  projectName = $effectiveProject
  configPath = $config
  privateDir = $private
  configuredOmnihubImage = $selectedOmnihubImage
  distinctAppErpImageCount = $distinctRuntimeImages.Count
  appAndLegacyMockUseDistinctImages = ($mockEntry.Count -eq 1 -and $mockEntry[0].imageId -cne $appEntry[0].imageId)
  manifestPath = if ($Apply) { $resolvedManifest } else { $null }
  services = $services
  rollbackGuidance = [ordered]@{
    note = 'Rollback recreates ONLY app using its immutable backup tag, never recreating legacy mock-erp and never removing db/volumes.'
    stopDedicatedMeliErp = "docker compose --env-file `"$ConfigPath`" -p $effectiveProject -f docker/compose.integrated.yml -f docker/compose.meli-erp.yml stop mock-erp-meli"
    restoreAppOnlyPowerShell = "`$env:OMNIHUB_IMAGE='$appBackupRef'; docker compose --env-file `"$ConfigPath`" -p $effectiveProject -f docker/compose.integrated.yml up -d --no-deps --force-recreate --wait app; Remove-Item Env:OMNIHUB_IMAGE"
    legacyMockErpPreservedTag = if ($mockEntry.Count -eq 1) { $mockEntry[0].backupTag } else { $null }
  }
}

$jsonText = ($manifest | ConvertTo-Json -Depth 8)
if ($Apply) {
  [IO.Directory]::CreateDirectory((Split-Path -Parent $resolvedManifest)) | Out-Null
  $tmpManifest = "$resolvedManifest.tmp"
  [IO.File]::WriteAllText($tmpManifest, $jsonText + "`n", $utf8)
  Move-Item -LiteralPath $tmpManifest -Destination $resolvedManifest
}
Write-Output $jsonText
