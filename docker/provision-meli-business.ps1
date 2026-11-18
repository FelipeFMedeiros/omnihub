param(
  [Parameter(Mandatory = $true)][string]$WorkspaceId,
  [Parameter(Mandatory = $true)][string]$OwnerUserId,
  [Parameter(Mandatory = $true)][string]$ConnectionId,
  [Parameter(Mandatory = $true)][string]$ExpectedSellerId,
  [string]$ConfigPath = 'docker/.env.docker',
  [string]$ProjectName = '',
  [string]$ErpConfigKey = 'MELI-DEDICATED-MOCK',
  [string]$Sku = 'SKU-MELI-TESTE-01',
  [string]$Title = 'Item de Teste Omnihub - Não Ofertar',
  [int]$PriceCents = 1000,
  [int]$InitialStock = 5,
  [int]$SafetyStock = 0,
  [string]$ReportPath = '',
  [switch]$Apply,
  [switch]$AllowLocalConnectionForTesting
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$utf8 = New-Object Text.UTF8Encoding($false)

function Resolve-RepoFile([string]$Path) {
  if ([IO.Path]::IsPathRooted($Path)) { return [IO.Path]::GetFullPath($Path) }
  return [IO.Path]::GetFullPath((Join-Path $repo $Path))
}
function New-CsprngSecret {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return [Convert]::ToBase64String($bytes)
}
function Read-KeyValues([string]$Path) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { throw "Required configuration file missing: $Path" }
  $map = @{}
  foreach ($line in [IO.File]::ReadAllLines($Path)) {
    if ($line -match '^\s*([A-Z0-9_]+)=(.*)$') { $map[$matches[1]] = $matches[2].Trim() }
  }
  return $map
}
function ConvertTo-JsonArrayText([object[]]$Items) {
  if (!$Items -or $Items.Count -eq 0) { return "[]`n" }
  if ($Items.Count -eq 1) { return "[`n" + ($Items[0] | ConvertTo-Json -Depth 6) + "`n]`n" }
  return ($Items | ConvertTo-Json -Depth 6) + "`n"
}

foreach ($uuid in @($WorkspaceId, $OwnerUserId, $ConnectionId)) {
  if ($uuid -notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') {
    throw 'WorkspaceId, OwnerUserId and ConnectionId must be explicit UUIDs.'
  }
}
if ($ErpConfigKey -eq 'TASK015-MOCK') { throw 'Refusing to share TASK015-MOCK with another business.' }
if ($ReportPath) {
  $resolvedReport = Resolve-RepoFile $ReportPath
  if (Test-Path -LiteralPath $resolvedReport) { throw 'ReportPath already exists; choose a new file to preserve prior evidence.' }
}

$config = Resolve-RepoFile $ConfigPath
$dockerSettings = Read-KeyValues $config
$rawPrivateDir = if ($env:DOCKER_PRIVATE_DIR) { $env:DOCKER_PRIVATE_DIR } else { $dockerSettings['DOCKER_PRIVATE_DIR'] }
if (!$rawPrivateDir) { throw 'DOCKER_PRIVATE_DIR is required in Docker config or environment.' }
$private = Resolve-RepoFile $rawPrivateDir
$effectiveProject = if ($ProjectName) {
  $ProjectName
} elseif ($env:COMPOSE_PROJECT_NAME) {
  $env:COMPOSE_PROJECT_NAME
} elseif ($dockerSettings['COMPOSE_PROJECT_NAME']) {
  $dockerSettings['COMPOSE_PROJECT_NAME']
} else {
  'omnihub-task015'
}
$runtimePath = Join-Path $private 'runtime.env'
$targetsPath = Join-Path $private 'erp-targets.json'
$keyringPath = Join-Path $private 'connection-keys.json'
$mockMeliEnvPath = Join-Path $private 'mock-meli.env'
$statePath = Join-Path $private 'meli-business-provision.json'

foreach ($req in @($runtimePath, $targetsPath, $keyringPath)) {
  if (!(Test-Path -LiteralPath $req -PathType Leaf)) { throw 'Existing Docker private runtime, erp-targets.json and connection-keys.json are required.' }
}
$keyringHashBefore = (Get-FileHash -LiteralPath $keyringPath -Algorithm SHA256).Hash
$runtimeBefore = [IO.File]::ReadAllText($runtimePath)
$targetsBefore = [IO.File]::ReadAllText($targetsPath)
if ($runtimeBefore -notmatch '(?m)^NODE_ENV=development\r?$') { throw 'This provisioner is restricted to NODE_ENV=development.' }

$trimmedTargets = $targetsBefore.Trim()
if (!$trimmedTargets.StartsWith('[') -or !$trimmedTargets.EndsWith(']')) { throw 'erp-targets.json must contain a JSON array.' }
$existingTargets = @()
if ($trimmedTargets -ne '[]') {
  $parsedTargets = $targetsBefore | ConvertFrom-Json
  if ($parsedTargets -is [System.Array]) { $existingTargets = @($parsedTargets) }
  elseif ($null -ne $parsedTargets) { $existingTargets = @($parsedTargets) }
}

$erpOrigin = 'http://mock-erp-meli:3002'
$erpDestinationId = $null
if (Test-Path -LiteralPath $statePath -PathType Leaf) {
  $savedState = [IO.File]::ReadAllText($statePath) | ConvertFrom-Json
  if ($savedState.workspaceId -cne $WorkspaceId) { throw 'meli-business-provision.json belongs to another workspace; refusing cross-tenant overwrite.' }
  $erpDestinationId = [string]$savedState.erpDestinationId
}
$matchingWorkspaceTargets = @($existingTargets | Where-Object { $_.workspaceId -ceq $WorkspaceId })
if ($matchingWorkspaceTargets.Count -gt 1) { throw 'Multiple ERP targets already exist for this workspace in erp-targets.json.' }
if ($matchingWorkspaceTargets.Count -eq 1) {
  $existingEntry = $matchingWorkspaceTargets[0]
  if ($existingEntry.configKey -cne $ErpConfigKey -or $existingEntry.url -cne $erpOrigin) {
    throw 'Existing ERP target for this workspace has divergent configKey or url.'
  }
  if ($erpDestinationId -and $erpDestinationId -cne [string]$existingEntry.erpDestinationId) {
    throw 'Existing ERP target ID mismatches saved provisioning state.'
  }
  $erpDestinationId = [string]$existingEntry.erpDestinationId
}
if (!$erpDestinationId) { $erpDestinationId = [guid]::NewGuid().ToString() }

foreach ($other in @($existingTargets | Where-Object { $_.workspaceId -cne $WorkspaceId })) {
  if ($other.erpDestinationId -ceq $erpDestinationId -or $other.configKey -ceq $ErpConfigKey -or $other.url -ceq $erpOrigin) {
    throw 'ERP destination ID, configKey or dedicated origin collides with another business in erp-targets.json.'
  }
}

$composeBase = @('compose', '--env-file', $config, '-p', $effectiveProject)
$composeIntegrated = Join-Path $PSScriptRoot 'compose.integrated.yml'
$composeMeliErp = Join-Path $PSScriptRoot 'compose.meli-erp.yml'

# Inspect running app container image so compose.integrated.yml and compose.meli-erp.yml stay strictly aligned with OMNIHUB_IMAGE/active app image.
$prevPrefApp = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$appCidRaw = (& docker ps --filter "label=com.docker.compose.project=$effectiveProject" --filter "label=com.docker.compose.service=app" --format '{{.ID}}' 2>&1 | Out-String)
$appPsExit = $LASTEXITCODE
$ErrorActionPreference = $prevPrefApp
if ($appPsExit -ne 0) { throw "Failed to inspect running app container for project '$effectiveProject': $($appCidRaw.Trim())" }
$appCids = @($appCidRaw -split '\r?\n' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if ($appCids.Count -ne 1) { throw "Expected exactly 1 running 'app' container in project '$effectiveProject' (found $($appCids.Count))." }
$runningAppInspect = ((& docker inspect $appCids[0] 2>&1 | Out-String) | ConvertFrom-Json)[0]
$runningAppImageId = [string]$runningAppInspect.Image
$runningAppConfigImage = [string]$runningAppInspect.Config.Image
$configuredOmnihubImage = if ($env:OMNIHUB_IMAGE) { $env:OMNIHUB_IMAGE } elseif ($dockerSettings['OMNIHUB_IMAGE']) { $dockerSettings['OMNIHUB_IMAGE'] } else { '' }
if ($configuredOmnihubImage) {
  $prevPrefImg = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $selectedImgId = (& docker image inspect --format '{{.Id}}' $configuredOmnihubImage 2>&1 | Out-String).Trim()
  $selectedImgExit = $LASTEXITCODE
  $ErrorActionPreference = $prevPrefImg
  if ($selectedImgExit -ne 0 -or $selectedImgId -cne $runningAppImageId) {
    throw "Selected OMNIHUB_IMAGE ('$configuredOmnihubImage') does not match the image running in '$($runningAppInspect.Name.TrimStart('/'))' ('$runningAppConfigImage' / $runningAppImageId). Recreate app with the selected image first."
  }
  $effectiveOmnihubImage = $configuredOmnihubImage
} else {
  $effectiveOmnihubImage = if ($runningAppConfigImage) { $runningAppConfigImage } else { $runningAppImageId }
}

function Invoke-ProvisionScript([string]$ModeFlag) {
  $scriptArgs = @(
    'apps/hub-api/scripts/docker-provision-business.ts',
    $ModeFlag,
    '--workspace', $WorkspaceId,
    '--owner', $OwnerUserId,
    '--connection', $ConnectionId,
    '--expected-seller', $ExpectedSellerId,
    '--erp-destination', $erpDestinationId,
    '--erp-config-key', $ErpConfigKey,
    '--erp-origin', $erpOrigin,
    '--sku', $Sku,
    '--title', $Title,
    '--price-cents', [string]$PriceCents,
    '--initial-stock', [string]$InitialStock,
    '--safety-stock', [string]$SafetyStock
  )
  if ($AllowLocalConnectionForTesting) { $scriptArgs += '--allow-local-connection' }
  $cmdArgs = $composeBase + @('-f', $composeIntegrated, 'exec', '-T', 'app', 'bun') + $scriptArgs
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $out = (& docker @cmdArgs 2>&1 | Out-String)
  $code = $LASTEXITCODE
  $ErrorActionPreference = $prevPref
  if ($code -ne 0) { throw "Provision validation failed (exit $code): $($out.Trim())" }
  return ($out.Trim() | ConvertFrom-Json)
}

# Always validate target, ownership, connection custody and catalog via dry-run first.
$plan = Invoke-ProvisionScript '--dry-run'

$currentOriginsLine = ''
if ($runtimeBefore -match '(?m)^ERP_ALLOWED_ORIGINS=(.*?)\r?$') { $currentOriginsLine = $matches[1].Trim() }
$originList = @($currentOriginsLine.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$wouldUpdateRuntimeOrigins = $erpOrigin -cnotin $originList
$wouldWriteMockEnv = !(Test-Path -LiteralPath $mockMeliEnvPath -PathType Leaf)
$wouldUpdateErpTargets = ($matchingWorkspaceTargets.Count -eq 0)
$preservedOtherCount = @($existingTargets | Where-Object { $_.workspaceId -cne $WorkspaceId }).Count

if (!$Apply) {
  if (((Get-FileHash -LiteralPath $keyringPath -Algorithm SHA256).Hash -cne $keyringHashBefore) -or
      ([IO.File]::ReadAllText($runtimePath) -cne $runtimeBefore) -or
      ([IO.File]::ReadAllText($targetsPath) -cne $targetsBefore)) {
    throw 'Dry-run invariant violated: files changed unexpectedly.'
  }
  $dryReport = [ordered]@{
    timestamp = [DateTime]::UtcNow.ToString('o')
    mode = 'DRY_RUN'
    projectName = $effectiveProject
    effectiveOmnihubImage = $effectiveOmnihubImage
    runningAppImageId = $runningAppImageId
    databasePlan = $plan
    files = [ordered]@{
      existingTargetsCount = $existingTargets.Count
      preservedOtherTargetsCount = $preservedOtherCount
      wouldWriteDedicatedMockEnv = $wouldWriteMockEnv
      wouldAppendErpTarget = $wouldUpdateErpTargets
      wouldAppendAllowedOrigin = $wouldUpdateRuntimeOrigins
      keyringPreserved = $true
    }
  }
  $jsonOut = $dryReport | ConvertTo-Json -Depth 8
  if ($ReportPath) {
    $resolvedReport = Resolve-RepoFile $ReportPath
    [IO.Directory]::CreateDirectory((Split-Path -Parent $resolvedReport)) | Out-Null
    [IO.File]::WriteAllText($resolvedReport, $jsonOut + "`n", $utf8)
  }
  Write-Output $jsonOut
  return
}

# APPLY mode: prepare or preserve dedicated mock-meli.env without overwriting existing secrets.
$adminToken = $null
$webhookSecret = $null
if (Test-Path -LiteralPath $mockMeliEnvPath -PathType Leaf) {
  $mockVars = Read-KeyValues $mockMeliEnvPath
  $adminToken = $mockVars['MOCK_ERP_ADMIN_TOKEN']
  $webhookSecret = $mockVars['ERP_WEBHOOK_SECRET']
  $expectedHook = "http://app:3000/api/webhooks/erp-stock/$erpDestinationId"
  if (!$adminToken -or $adminToken.Length -lt 32 -or !$webhookSecret -or $webhookSecret.Length -lt 32 -or $mockVars['HUB_ERP_WEBHOOK_URL'] -cne $expectedHook) {
    throw 'Existing mock-meli.env does not match expected dedicated destination or minimum secret length.'
  }
} else {
  $usedSecrets = @($existingTargets | ForEach-Object { @([string]$_.adminToken, [string]$_.webhookSecret) })
  do { $adminToken = New-CsprngSecret } while ($adminToken -in $usedSecrets)
  do { $webhookSecret = New-CsprngSecret } while ($webhookSecret -ceq $adminToken -or $webhookSecret -in $usedSecrets)
  $warehouseJson = (@{ $Sku = $InitialStock } | ConvertTo-Json -Compress)
  $mockContent = @(
    "MOCK_ERP_ADMIN_TOKEN=$adminToken",
    "ERP_WEBHOOK_SECRET=$webhookSecret",
    'MOCK_ERP_HOST=0.0.0.0',
    'MOCK_ERP_PORT=3002',
    'MOCK_ERP_LATENCY_MS=0',
    'MOCK_ERP_MAX_LATENCY_MS=0',
    'MOCK_ERP_FAILURE_RATE=0',
    "MOCK_ERP_WAREHOUSE_JSON=$warehouseJson",
    'HUB_ERP_ALLOWED_ORIGINS=http://app:3000',
    "HUB_ERP_WEBHOOK_URL=http://app:3000/api/webhooks/erp-stock/$erpDestinationId"
  ) -join "`n"
  $tmpMock = "$mockMeliEnvPath.tmp"
  [IO.File]::WriteAllText($tmpMock, $mockContent + "`n", $utf8)
  Move-Item -LiteralPath $tmpMock -Destination $mockMeliEnvPath -Force
}

if ($matchingWorkspaceTargets.Count -eq 1) {
  if ($matchingWorkspaceTargets[0].adminToken -cne $adminToken -or $matchingWorkspaceTargets[0].webhookSecret -cne $webhookSecret) {
    throw 'Existing erp-targets.json entry secrets diverge from mock-meli.env.'
  }
}

$applied = Invoke-ProvisionScript '--apply'

$backupsDir = Join-Path $private 'access-backups'
$targetsChanged = $false
if ($matchingWorkspaceTargets.Count -eq 0) {
  [IO.Directory]::CreateDirectory($backupsDir) | Out-Null
  $targetBackup = Join-Path $backupsDir ("erp-targets-{0}-{1}.json" -f [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ'), [guid]::NewGuid().ToString('N'))
  [IO.File]::Copy($targetsPath, $targetBackup, $false)
  $newEntry = [ordered]@{
    workspaceId = $WorkspaceId
    erpDestinationId = $erpDestinationId
    configKey = $ErpConfigKey
    url = $erpOrigin
    adminToken = $adminToken
    webhookSecret = $webhookSecret
  }
  $mergedTargets = @($existingTargets) + @([pscustomobject]$newEntry)
  $tmpTargets = "$targetsPath.tmp"
  [IO.File]::WriteAllText($tmpTargets, (ConvertTo-JsonArrayText $mergedTargets), $utf8)
  Move-Item -LiteralPath $tmpTargets -Destination $targetsPath -Force
  $targetsChanged = $true
}

$runtimeChanged = $false
if ($wouldUpdateRuntimeOrigins) {
  [IO.Directory]::CreateDirectory($backupsDir) | Out-Null
  $runtimeBackup = Join-Path $backupsDir ("runtime-task018-{0}-{1}.env" -f [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ'), [guid]::NewGuid().ToString('N'))
  [IO.File]::Copy($runtimePath, $runtimeBackup, $false)
  $mergedOrigins = (@($originList) + @($erpOrigin)) -join ','
  $updatedRuntime = $runtimeBefore
  if ([regex]::IsMatch($updatedRuntime, '(?m)^ERP_ALLOWED_ORIGINS=.*?(?=\r?$)')) {
    $updatedRuntime = [regex]::Replace($updatedRuntime, '(?m)^ERP_ALLOWED_ORIGINS=.*?(?=\r?$)', "ERP_ALLOWED_ORIGINS=$mergedOrigins")
  } else {
    $updatedRuntime = $updatedRuntime.TrimEnd("`r", "`n") + "`nERP_ALLOWED_ORIGINS=$mergedOrigins`n"
  }
  $tmpRuntime = "$runtimePath.tmp"
  [IO.File]::WriteAllText($tmpRuntime, $updatedRuntime, $utf8)
  Move-Item -LiteralPath $tmpRuntime -Destination $runtimePath -Force
  $runtimeChanged = $true
}

$stateSummary = [ordered]@{
  workspaceId = $WorkspaceId
  connectionId = $ConnectionId
  erpDestinationId = $erpDestinationId
  erpConfigKey = $ErpConfigKey
  endpointOrigin = $erpOrigin
  sku = $Sku
}
$tmpState = "$statePath.tmp"
[IO.File]::WriteAllText($tmpState, ($stateSummary | ConvertTo-Json -Depth 4) + "`n", $utf8)
Move-Item -LiteralPath $tmpState -Destination $statePath -Force

# Start dedicated mock-erp-meli ONLY if not already running and healthy (never wipe in-memory state on repeat).
# Explicitly propagate $effectiveOmnihubImage so compose.integrated.yml and compose.meli-erp.yml never fall back to stale defaults.
$composeBoth = $composeBase + @('-f', $composeIntegrated, '-f', $composeMeliErp)
$psIdArgs = $composeBoth + @('ps', '-q', 'mock-erp-meli')
$existingContainerId = (& docker @psIdArgs 2>$null | Out-String).Trim()
$mockStartedNow = $false
$mockAlreadyHealthy = $false
$prevEnvOmnihubImage = $env:OMNIHUB_IMAGE
$hadEnvOmnihubImage = Test-Path Env:OMNIHUB_IMAGE
try {
  $env:OMNIHUB_IMAGE = $effectiveOmnihubImage
  if ($existingContainerId) {
    $healthState = (& docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' $existingContainerId 2>$null | Out-String).Trim()
    if ($healthState -eq 'healthy') { $mockAlreadyHealthy = $true }
  }
  if (!$mockAlreadyHealthy) {
    $upMockArgs = $composeBoth + @('up', '-d', '--no-deps', '--wait', 'mock-erp-meli')
    & docker @upMockArgs | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Failed to start dedicated mock-erp-meli service.' }
    $mockStartedNow = $true
  }

  $appRecreated = $false
  if ($targetsChanged -or $runtimeChanged) {
    $recreateAppArgs = $composeBoth + @('up', '-d', '--no-deps', '--force-recreate', '--wait', 'app')
    & docker @recreateAppArgs | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Failed to recreate app with updated ERP targets/allowed origins.' }
    $appRecreated = $true
  }
} finally {
  if ($hadEnvOmnihubImage) { $env:OMNIHUB_IMAGE = $prevEnvOmnihubImage }
  else { Remove-Item Env:OMNIHUB_IMAGE -ErrorAction SilentlyContinue }
}

if ((Get-FileHash -LiteralPath $keyringPath -Algorithm SHA256).Hash -cne $keyringHashBefore) {
  throw 'Keyring integrity check failed.'
}

$checkArgs = $composeBoth + @('exec', '-T', 'app', 'bun', 'apps/hub-api/scripts/docker-erp-ops.ts', '--action', 'reconcile-check', '--workspace', $WorkspaceId)
$coherenceOut = (& docker @checkArgs 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0) { throw "Post-apply ERP coherence check failed: $coherenceOut" }
$coherence = $coherenceOut | ConvertFrom-Json

$applyReport = [ordered]@{
  timestamp = [DateTime]::UtcNow.ToString('o')
  mode = 'APPLY'
  projectName = $effectiveProject
  effectiveOmnihubImage = $effectiveOmnihubImage
  runningAppImageId = $runningAppImageId
  databaseResult = $applied
  runtimeActions = [ordered]@{
    preservedOtherTargetsCount = $preservedOtherCount
    targetsFileUpdated = $targetsChanged
    runtimeOriginsUpdated = $runtimeChanged
    dedicatedMockStartedNow = $mockStartedNow
    dedicatedMockPreservedInMemory = $mockAlreadyHealthy
    appRecreated = $appRecreated
    keyringSha256Preserved = $true
  }
  coherence = $coherence
}
$finalJson = $applyReport | ConvertTo-Json -Depth 8
if ($ReportPath) {
  $resolvedReport = Resolve-RepoFile $ReportPath
  [IO.Directory]::CreateDirectory((Split-Path -Parent $resolvedReport)) | Out-Null
  [IO.File]::WriteAllText($resolvedReport, $finalJson + "`n", $utf8)
}
Write-Output $finalJson
