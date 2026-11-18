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
  [string]$AttributesFile = '',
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
if ($AttributesJson -and $AttributesFile) { throw 'Specify either -AttributesJson or -AttributesFile, not both.' }

function Resolve-NormalizedAttributesJson([string]$RawJson, [string]$FilePath) {
  $candidate = $RawJson
  if ($FilePath) {
    $resolvedFile = if ([IO.Path]::IsPathRooted($FilePath)) { [IO.Path]::GetFullPath($FilePath) } else { [IO.Path]::GetFullPath((Join-Path $repo $FilePath)) }
    if (!(Test-Path -LiteralPath $resolvedFile -PathType Leaf)) { throw "Attributes JSON file not found: $resolvedFile" }
    $candidate = [IO.File]::ReadAllText($resolvedFile, [Text.Encoding]::UTF8)
  }
  if (!$candidate -or !$candidate.Trim()) { return '' }
  $trimmed = $candidate.Trim()
  $parsed = $null
  try {
    $parsed = $trimmed | ConvertFrom-Json
  } catch {
    # PowerShell 5.1 -File strips unescaped double quotes from inline JSON arguments (e.g. [{id:BRAND,value_name:Generica}]).
    $repaired = [regex]::Replace($trimmed, '(?<=[{,])\s*(id|value_id|value_name)\s*:\s*([^,}]+?)\s*(?=[,}])', '"$1":"$2"')
    try {
      $parsed = $repaired | ConvertFrom-Json
    } catch {
      throw 'Invalid AttributesJson format; provide a valid JSON array of {id, value_name/value_id} or use -AttributesFile.'
    }
  }
  $items = @()
  if ($parsed -is [System.Array]) { $items = @($parsed) }
  elseif ($null -ne $parsed) { $items = @($parsed) }
  foreach ($item in $items) {
    if ($null -eq $item -or !($item.PSObject.Properties.Name -contains 'id') -or ![string]$item.id) {
      throw 'Each attribute entry must be an object with a non-empty id field.'
    }
  }
  if ($items.Count -eq 0) { return '[]' }
  if ($items.Count -eq 1) { return '[' + ($items[0] | ConvertTo-Json -Compress -Depth 6) + ']' }
  return ($items | ConvertTo-Json -Compress -Depth 6)
}

$normalizedAttributesJson = Resolve-NormalizedAttributesJson $AttributesJson $AttributesFile

$scriptArgs = @(
  '--action', $Action,
  '--workspace', $WorkspaceId,
  '--owner', $OwnerUserId,
  '--connection', $ConnectionId,
  '--expected-seller', $ExpectedSellerId
)
if ($Query) { $scriptArgs += @('--query', $Query) }
if ($CategoryId) { $scriptArgs += @('--category', $CategoryId) }
if ($ItemId) { $scriptArgs += @('--item-id', $ItemId) }
if ($Sku) { $scriptArgs += @('--sku', $Sku) }
if ($Title) { $scriptArgs += @('--title', $Title) }
if ($ListingType) { $scriptArgs += @('--listing-type', $ListingType) }
if ($normalizedAttributesJson) { $scriptArgs += @('--attributes-json', $normalizedAttributesJson) }
if ($PictureUrl) { $scriptArgs += @('--picture-url', $PictureUrl) }
if ($ConfirmPublish) { $scriptArgs += '--confirm-publish' }
if ($ConfirmPause) { $scriptArgs += '--confirm-pause' }

$argsJson = ($scriptArgs | ConvertTo-Json -Compress)
$argsB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($argsJson))
$bootExpr = 'process.argv=[process.argv[0],process.env.MELI_ENTRY,...JSON.parse(Buffer.from(process.env.MELI_ARGS_B64,String.fromCharCode(98,97,115,101,54,52)).toString())];await import(String.fromCharCode(46,47)+process.env.MELI_ENTRY)'

$cmdArgs = @('compose', '--env-file', $config)
if ($ProjectName) { $cmdArgs += @('-p', $ProjectName) }
$cmdArgs += @(
  '-f', (Join-Path $PSScriptRoot 'compose.integrated.yml'),
  'exec', '-T',
  '-e', "MELI_ARGS_B64=$argsB64",
  '-e', 'MELI_ENTRY=apps/hub-api/scripts/docker-meli-listing.ts',
  'app', 'bun', '-e', $bootExpr
)

& docker @cmdArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
