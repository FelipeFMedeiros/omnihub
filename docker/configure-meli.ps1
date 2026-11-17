param(
  [string]$EnvFile = '.env',
  [string]$ConfigPath = 'docker/.env.docker',
  [switch]$Check,
  [switch]$Recreate
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
function Resolve-RepoFile([string]$Path) {
  if ([IO.Path]::IsPathRooted($Path)) { return [IO.Path]::GetFullPath($Path) }
  return [IO.Path]::GetFullPath((Join-Path $repo $Path))
}
function Read-SelectedSettings([string]$Path, [string[]]$Names) {
  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { throw 'Required local configuration file was not found.' }
  $values = @{}
  foreach ($line in [IO.File]::ReadAllLines($Path)) {
    if ($line -notmatch '^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*?)\s*$') { continue }
    $name = $matches[1]; $value = $matches[2]
    if ($name -notin $Names) { continue }
    if ($values.ContainsKey($name)) { throw "Duplicate setting: $name" }
    if ($value -match '^"([^"]*)"(?:\s+#.*)?$' -or $value -match "^'([^']*)'(?:\s+#.*)?$") { $value = $matches[1] }
    else { $value = [regex]::Replace($value, '\s+#.*$', '').TrimEnd() }
    $values[$name] = $value
  }
  return $values
}
$config = Resolve-RepoFile $ConfigPath
$settings = Read-SelectedSettings $config @('DOCKER_PRIVATE_DIR')
if (!$settings['DOCKER_PRIVATE_DIR']) { throw 'Run docker:setup first; DOCKER_PRIVATE_DIR is required.' }
$private = Resolve-RepoFile $settings['DOCKER_PRIVATE_DIR']
$runtime = Join-Path $private 'runtime.env'
$keyring = Join-Path $private 'connection-keys.json'
if (!(Test-Path -LiteralPath $keyring -PathType Leaf)) { throw 'Existing Docker connection-keys.json is required; this command never creates or replaces keys.' }
$current = Read-SelectedSettings $runtime @('NODE_ENV', 'PUBLIC_HUB_URL', 'PUBLIC_DASHBOARD_URL', 'CORS_ORIGINS')
if ($current['NODE_ENV'] -ne 'development') { throw 'This helper is only for the existing development environment.' }
$names = @('MELI_APP_ID', 'MELI_CLIENT_SECRET', 'MELI_REDIRECT_URI')
$source = Read-SelectedSettings (Resolve-RepoFile $EnvFile) $names
foreach ($name in $names) {
  if (!$source[$name] -or $source[$name] -match 'SUBSTITUIR|PLACEHOLDER|[\r\n\x00]') { throw "Missing or placeholder setting: $name" }
}
if ($source['MELI_APP_ID'] -notmatch '^\d+$') { throw 'MELI_APP_ID must be the numeric application ID.' }
# Copy opaque, single-line token values literally; never evaluate shell/env expressions.
if ($source['MELI_CLIENT_SECRET'] -notmatch '^[A-Za-z0-9_.~+/=-]+$') { throw 'MELI_CLIENT_SECRET must be a literal single-line application secret, without substitutions.' }
$origin = $null; $redirect = $null
if (![Uri]::TryCreate($current['PUBLIC_HUB_URL'], [UriKind]::Absolute, [ref]$origin) -or
    $origin.Scheme -ne 'https' -or $origin.UserInfo -or $origin.Query -or $origin.Fragment -or $origin.HostNameType -ne [UriHostNameType]::Dns -or
    $origin.GetLeftPart([UriPartial]::Authority) -cne $current['PUBLIC_HUB_URL']) { throw 'Select the exact HTTPS origin with docker:origin before enabling Mercado Livre.' }
if (!$current['CORS_ORIGINS'] -or $current['PUBLIC_DASHBOARD_URL'] -cne $current['PUBLIC_HUB_URL'] -or
    $current['PUBLIC_HUB_URL'] -cnotin @($current['CORS_ORIGINS'].Split(',') | ForEach-Object { $_.Trim() })) { throw 'Hub, dashboard and CORS must use the selected HTTPS origin.' }
if (![Uri]::TryCreate($source['MELI_REDIRECT_URI'], [UriKind]::Absolute, [ref]$redirect) -or
    $redirect.UserInfo -or $redirect.Query -or $redirect.Fragment -or
    $source['MELI_REDIRECT_URI'] -cne ($current['PUBLIC_HUB_URL'] + '/api/oauth/meli/callback')) { throw 'MELI_REDIRECT_URI must match the selected HTTPS origin and /api/oauth/meli/callback exactly.' }
$updates = @{
  MELI_APP_ID = $source['MELI_APP_ID']
  MELI_CLIENT_SECRET = $source['MELI_CLIENT_SECRET']
  MELI_REDIRECT_URI = $source['MELI_REDIRECT_URI']
  CONNECTIONS_ENABLED = 'true'
  CONNECTION_KEYS_FILE = '/run/secrets/connection-keys'
}
$text = [IO.File]::ReadAllText($runtime)
foreach ($name in $updates.Keys) {
  $pattern = "(?m)^${name}=.*?(?=\r?$)"
  if ([regex]::Matches($text, $pattern).Count -gt 1) { throw "Duplicate runtime setting: $name" }
  $replacement = "${name}=$($updates[$name])"
  if ([regex]::IsMatch($text, $pattern)) { $text = [regex]::Replace($text, $pattern, $replacement) }
  else { $text = $text.TrimEnd("`r", "`n") + "`n$replacement`n" }
}
if ($Check) { Write-Output 'Mercado Livre Docker configuration validated; no files changed and no credentials displayed.'; return }
if ($text -cne [IO.File]::ReadAllText($runtime)) {
  $backups = Join-Path $private 'access-backups'
  [IO.Directory]::CreateDirectory($backups) | Out-Null
  [IO.File]::Copy($runtime, (Join-Path $backups ("runtime-meli-{0}.env" -f [guid]::NewGuid().ToString('N'))), $false)
  $temporary = "$runtime.meli.tmp"
  [IO.File]::WriteAllText($temporary, $text, (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $temporary -Destination $runtime -Force
}
Write-Output 'Mercado Livre configured in the private Docker runtime. Existing encryption keys and other settings were preserved.'
if ($Recreate) {
  Push-Location -LiteralPath $repo
  try {
    & docker compose --env-file $config -f (Join-Path $PSScriptRoot 'compose.integrated.yml') up -d --no-deps --force-recreate --wait app
    if ($LASTEXITCODE -ne 0) { throw 'App recreation failed; the private runtime backup is available for recovery.' }
  } finally { Pop-Location }
} else { Write-Output 'Recreate app to load the new runtime settings, or use -Recreate.' }
