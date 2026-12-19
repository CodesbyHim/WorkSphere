$ErrorActionPreference = 'Stop'

function Invoke-Docker([string[]] $DockerArgs) {
  $result = & docker @DockerArgs
  if ($LASTEXITCODE -ne 0) { throw "Disposable Docker operation failed: $($DockerArgs[0])" }
  return $result
}

$image = 'postgres:17.12-alpine'
Invoke-Docker -DockerArgs @('image', 'inspect', $image) | Out-Null
$suffix = [guid]::NewGuid().ToString('N').Substring(0, 12)
$source = "worksphere-restore-source-$suffix"
$target = "worksphere-restore-target-$suffix"
$database = 'worksphere_restore_test'
$password = [guid]::NewGuid().ToString('N')
$dumpPath = Join-Path (Join-Path (Get-Location).Path 'tmp') "restore-smoke-$suffix.dump"
$created = @()

try {
  New-Item -ItemType Directory -Force -Path (Split-Path $dumpPath) | Out-Null
  foreach ($name in @($source, $target)) {
    Invoke-Docker -DockerArgs @('create', '--name', $name, '-e', "POSTGRES_PASSWORD=$password",
      '-e', "POSTGRES_DB=$database", $image) | Out-Null
    $created += $name
    Invoke-Docker -DockerArgs @('start', $name) | Out-Null
    $ready = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
      & docker exec $name pg_isready -U postgres -d $database 2>$null | Out-Null
      if ($LASTEXITCODE -eq 0) { $ready = $true; break }
      Start-Sleep -Seconds 1
    }
    if (!$ready) { throw 'Disposable PostgreSQL did not become ready.' }
  }
  Invoke-Docker -DockerArgs @('exec', $source, 'psql', '-U', 'postgres', '-d', $database,
    '-v', 'ON_ERROR_STOP=1', '-c', "CREATE TABLE restore_probe (id integer PRIMARY KEY, marker text NOT NULL); INSERT INTO restore_probe VALUES (1, 'synthetic-restored');") | Out-Null
  Invoke-Docker -DockerArgs @('exec', $source, 'sh', '-c', "pg_dump -U postgres -Fc -d $database > /tmp/restore.dump") | Out-Null
  Invoke-Docker -DockerArgs @('cp', "${source}:/tmp/restore.dump", $dumpPath) | Out-Null
  Invoke-Docker -DockerArgs @('cp', $dumpPath, "${target}:/tmp/restore.dump") | Out-Null
  Invoke-Docker -DockerArgs @('exec', $target, 'pg_restore', '-U', 'postgres', '-d', $database,
    '--no-owner', '--no-privileges', '/tmp/restore.dump') | Out-Null
  $marker = Invoke-Docker -DockerArgs @('exec', $target, 'psql', '-U', 'postgres', '-d', $database,
    '-At', '-c', 'SELECT marker FROM restore_probe WHERE id=1')
  if ($marker.Trim() -ne 'synthetic-restored') { throw 'Restored record did not match the known marker.' }
  Write-Output 'Disposable PostgreSQL dump and isolated restore verified with one known record.'
} finally {
  if (Test-Path -LiteralPath $dumpPath) { Remove-Item -LiteralPath $dumpPath }
  foreach ($name in $created) {
    if ($name -match '^worksphere-restore-(source|target)-[0-9a-f]{12}$') {
      & docker rm -f -v $name 2>$null | Out-Null
    }
  }
}
