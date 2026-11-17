param(
  [Parameter(Mandatory = $true)][ValidateSet('Local', 'HttpsDev')][string]$Mode,
  [string]$PublicOrigin,
  [string]$ConfigPath = 'docker/.env.docker',
  [switch]$Recreate
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$config = if ([IO.Path]::IsPathRooted($ConfigPath)) { [IO.Path]::GetFullPath($ConfigPath) } else { [IO.Path]::GetFullPath((Join-Path $repo $ConfigPath)) }
if (!(Test-Path -LiteralPath $config -PathType Leaf)) { throw 'Run the initial Docker setup first; this command never creates secrets.' }
$settings = @{}
foreach ($line in [IO.File]::ReadAllLines($config)) {
  if ($line -match '^([A-Z_]+)=(.*)$') { $settings[$matches[1]] = $matches[2] }
}
if (!$settings['DOCKER_PRIVATE_DIR']) { throw 'DOCKER_PRIVATE_DIR is required.' }
$privatePath = $settings['DOCKER_PRIVATE_DIR']
if (![IO.Path]::IsPathRooted($privatePath)) { $privatePath = Join-Path $repo $privatePath }
$private = [IO.Path]::GetFullPath($privatePath)
$runtime = Join-Path $private 'runtime.env'
if (!(Test-Path -LiteralPath $runtime -PathType Leaf)) { throw 'Existing runtime.env is required.' }
if (!$PublicOrigin -and $Mode -eq 'Local') {
  $port = if ($settings['APP_PORT']) { $settings['APP_PORT'] } else { '3000' }
  $PublicOrigin = "http://localhost:$port"
}
$uri = $null
if (!$PublicOrigin -or ![Uri]::TryCreate($PublicOrigin, [UriKind]::Absolute, [ref]$uri) -or
    $uri.UserInfo -or $uri.Query -or $uri.Fragment -or $uri.AbsolutePath -ne '/' -or
    $uri.GetLeftPart([UriPartial]::Authority) -cne $PublicOrigin -or
    $uri.HostNameType -eq [UriHostNameType]::Unknown -or $uri.Port -lt 1) { throw 'Provide an exact origin: scheme://hostname[:port], without slash, credentials, path, query or fragment.' }
$loopback = $uri.Host -in @('localhost', '127.0.0.1', '[::1]', '::1')
if ($Mode -eq 'Local' -and ($uri.Scheme -ne 'http' -or !$loopback)) { throw 'Local mode requires an HTTP loopback origin.' }
if ($Mode -eq 'HttpsDev' -and ($uri.Scheme -ne 'https' -or $loopback -or $uri.HostNameType -ne [UriHostNameType]::Dns -or $uri.Host -notmatch '^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$')) { throw 'HttpsDev requires an explicit HTTPS DNS origin.' }
$text = [IO.File]::ReadAllText($runtime)
if ($text -notmatch '(?m)^NODE_ENV=development\r?$') { throw 'This command is only for the existing development configuration; production is configured separately.' }
$updates = @('PUBLIC_HUB_URL', 'PUBLIC_DASHBOARD_URL', 'CORS_ORIGINS')
foreach ($name in $updates) {
  if ([regex]::Matches($text, "(?m)^${name}=.*$").Count -ne 1) { throw "Exactly one $name entry is required." }
}
$backupDir = Join-Path $private 'access-backups'
[IO.Directory]::CreateDirectory($backupDir) | Out-Null
$backup = Join-Path $backupDir ("runtime-{0}-{1}.env" -f [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ'), [guid]::NewGuid().ToString('N'))
[IO.File]::Copy($runtime, $backup, $false)
foreach ($name in $updates) { $text = [regex]::Replace($text, "(?m)^${name}=.*?(?=\r?$)", "${name}=$PublicOrigin") }
$temporary = "$runtime.tmp"
[IO.File]::WriteAllText($temporary, $text, (New-Object Text.UTF8Encoding($false)))
Move-Item -LiteralPath $temporary -Destination $runtime -Force
Write-Output "Development access mode: $Mode; canonical origin: $PublicOrigin"
Write-Output 'Private backup saved in access-backups beside runtime.env. Cookies are per hostname; changing issuer can require a new login.'
if ($Recreate) {
  & docker compose --env-file $config -f (Join-Path $PSScriptRoot 'compose.integrated.yml') up -d --no-deps --force-recreate --wait app
  if ($LASTEXITCODE -ne 0) { throw 'App recreation failed; the private backup is available for recovery.' }
} else { Write-Output 'Recreate app with Compose up --no-deps --force-recreate --wait app to load the environment.' }
