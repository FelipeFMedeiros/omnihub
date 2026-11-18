param(
  [Parameter(Mandatory = $true)][ValidateSet('inspect-seller', 'predict-category', 'inspect-category', 'inspect-item', 'dry-run-publish', 'publish', 'pause')][string]$Action,
  [Parameter(Mandatory = $true)][string]$WorkspaceId,
  [Parameter(Mandatory = $true)][string]$OwnerUserId,
  [Parameter(Mandatory = $true)][string]$ConnectionId,
  [Parameter(Mandatory = $true)][string]$ExpectedSellerId,
  [string]$Query = '',
  [string]$CategoryId = '',
  [string]$ItemId = '',
  [string]$Sku = 'SKU-MELI-TESTE-01',
  [string]$Title = 'Item de Teste - Por Favor, Não Ofertar',
  [string]$ListingType = 'gold_special',
  [string]$AttributesJson = '',
  [string]$PictureUrl = '',
  [switch]$ConfirmPublish,
  [switch]$ConfirmPause,
  [string]$ConfigPath = 'docker/.env.docker',
  [string]$ProjectName = ''
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$config = if ([IO.Path]::IsPathRooted($ConfigPath)) { [IO.Path]::GetFullPath($ConfigPath) } else { [IO.Path]::GetFullPath((Join-Path $repo $ConfigPath)) }
if (!(Test-Path -LiteralPath $config -PathType Leaf)) { throw 'Docker configuration file not found.' }

$cmdArgs = @('compose', '--env-file', $config)
if ($ProjectName) { $cmdArgs += @('-p', $ProjectName) }
$cmdArgs += @(
  '-f', (Join-Path $PSScriptRoot 'compose.integrated.yml'),
  'exec', '-T', 'app', 'bun', 'apps/hub-api/scripts/docker-meli-listing.ts',
  '--action', $Action,
  '--workspace', $WorkspaceId,
  '--owner', $OwnerUserId,
  '--connection', $ConnectionId,
  '--expected-seller', $ExpectedSellerId
)
if ($Query) { $cmdArgs += @('--query', $Query) }
if ($CategoryId) { $cmdArgs += @('--category', $CategoryId) }
if ($ItemId) { $cmdArgs += @('--item-id', $ItemId) }
if ($Sku) { $cmdArgs += @('--sku', $Sku) }
if ($Title) { $cmdArgs += @('--title', $Title) }
if ($ListingType) { $cmdArgs += @('--listing-type', $ListingType) }
if ($AttributesJson) { $cmdArgs += @('--attributes-json', $AttributesJson) }
if ($PictureUrl) { $cmdArgs += @('--picture-url', $PictureUrl) }
if ($ConfirmPublish) { $cmdArgs += '--confirm-publish' }
if ($ConfirmPause) { $cmdArgs += '--confirm-pause' }

& docker @cmdArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
