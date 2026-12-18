<#
Run only repository-owned tests from a committed candidate. The three test
files below are overlaid explicitly to support the initial uncommitted batch.
No service ports, application volumes, user credentials, pulls or builds.
#>
param(
    [ValidatePattern('^(HEAD|[0-9a-fA-F]{8,40})$')][string]$Revision = 'HEAD',
    [switch]$Full,
    [string]$TestImage = 'aiclient-tests:mainland-hardened'
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$id = [guid]::NewGuid().ToString('N')
$name = 'luna-smoke-int-' + $id
$stage = Join-Path ([IO.Path]::GetTempPath()) $name
$redisId = $null
$result = 1
function Get-CoreTestImageId([string]$ref) {
    $image = docker image inspect --format '{{.Id}}' -- $ref
    if ($LASTEXITCODE -or $image -notmatch '^sha256:[a-f0-9]{64}$') { throw "Missing local image: $ref" }
    return $image
}
$nodeImage = Get-CoreTestImageId $TestImage
$redisImage = Get-CoreTestImageId 'redis:7-alpine'
$commit = git -C $repo rev-parse --verify "$Revision^{commit}"
if ($LASTEXITCODE -or $commit -notmatch '^[0-9a-f]{40}$') { throw 'Invalid Git revision' }
$files = 'scripts/ops/core-regression.mjs','tests/core-regression.test.mjs','tests/core-business-http.test.js'
foreach ($file in $files) {
    $item = Get-Item -LiteralPath (Join-Path $repo $file)
    if ($item.LinkType -or $item.PSIsContainer) { throw "Invalid test file: $file" }
}
Write-Output "Git archive $commit + test overlay only. Other working-tree changes excluded."
Write-Output "Test image $nodeImage Redis $redisImage"
New-Item -ItemType Directory -Path $stage | Out-Null
try {
    git -C $repo archive -o (Join-Path $stage 'source.tar') $commit
    if ($LASTEXITCODE) { throw 'Source export failed' }
    tar -cf (Join-Path $stage 'overlay.tar') -C $repo @files
    if ($LASTEXITCODE) { throw 'Overlay export failed' }
    foreach ($file in 'source.tar','overlay.tar') {
        Write-Output "$file SHA256 $((Get-FileHash -LiteralPath (Join-Path $stage $file)).Hash)"
    }
    $created = docker run --rm -d --pull=never --name $name --network none --tmpfs /data $redisImage
    if ($LASTEXITCODE -or $created -notmatch '^[a-f0-9]{64}$') { throw 'Isolated Redis creation failed' }
    $redisId = $created
    $info = docker inspect $redisId | ConvertFrom-Json
    if ($LASTEXITCODE -or $info.HostConfig.NetworkMode -ne 'none' -or
        @($info.Mounts | Where-Object { $_.Type -ne 'tmpfs' }).Count -or
        @($info.HostConfig.PortBindings.PSObject.Properties).Count) { throw 'Unexpected Redis isolation' }
    for ($i=0; $i -lt 30; $i++) {
        $pong = docker exec $redisId redis-cli ping
        if (!$LASTEXITCODE -and $pong -eq 'PONG') { break }
        Start-Sleep -Milliseconds 100
    }
    if ($pong -ne 'PONG') { throw 'Redis unavailable' }
    $ack = docker exec $redisId redis-cli SET luna-pool-http:isolated-owner $name NX
    if ($LASTEXITCODE -or $ack -ne 'OK') { throw 'Unexpected Redis owner' }
    # The security-hardening suite resolves native module realpaths. Keep all
    # dependencies inside /work without widening the application's allowlist.
    $command = 'tar xf /input/source.tar; tar xf /input/overlay.tar; cp -a /app/node_modules ./node_modules; node --test tests/core-regression.test.mjs; node scripts/ops/core-regression.mjs'
    if ($Full) { $command += ' --full' }
    docker run --rm --pull=never --network "container:$redisId" --name "$name-node" `
        --mount "type=bind,source=$stage,target=/input,readonly" -w /work `
        -e CORE_REGRESSION_ISOLATED=true -e LUNA_POOL_HTTP_ISOLATED=true `
        -e LUNA_POOL_REDIS_HOST=127.0.0.1 -e LUNA_POOL_REDIS_PORT=6379 `
        -e LUNA_RETRY_TEST_REDIS_PORT=6379 -e "LUNA_POOL_REDIS_CONTAINER=$name" `
        --entrypoint sh $nodeImage -ec $command
    $result = $LASTEXITCODE
} finally {
    if ($redisId) {
        docker stop --timeout 5 $redisId | Out-Null
        if ($LASTEXITCODE) { $result = 1; Write-Warning 'Check isolated Redis cleanup' }
    }
    $actual = (Resolve-Path -LiteralPath $stage).Path
    if ($actual -ne [IO.Path]::GetFullPath($stage) -or (Get-Item -LiteralPath $actual).LinkType) { throw 'Unexpected staging path' }
    foreach ($file in 'source.tar','overlay.tar') {
        $path = Join-Path $actual $file
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path }
    }
    if (Get-ChildItem -LiteralPath $actual -Force) { throw 'Unexpected staging files' }
    Remove-Item -LiteralPath $actual
    if (Test-Path -LiteralPath $actual) { throw 'Incomplete staging cleanup' }
}
exit $result
