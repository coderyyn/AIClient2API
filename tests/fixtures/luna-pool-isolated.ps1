param([switch]$Realtime600, [ValidateRange(1, 30)][int]$Minutes = 1, [string]$TestNamePattern = '')
$ErrorActionPreference = 'Stop'
if ($Minutes -ne 1 -and -not $Realtime600) { throw 'A duration requires -Realtime600' }
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$name = 'luna-smoke-int-' + [guid]::NewGuid().ToString('N').Substring(0,12)
$stage = Join-Path ([IO.Path]::GetTempPath()) $name
$archive = Join-Path $stage 'source.tar'
$tree = Join-Path $stage 'tree'
$redisStarted = $false
$result = 1
# Source-only allowlist: no live configs, logs, OAuth files, prompts or images.
$overlays = @(
    'src/handlers/request-handler.js', 'src/utils/common.js', 'src/utils/request-attempts.js',
    'src/providers/provider-pool-manager.js', 'src/providers/openai/codex-core.js',
    'src/services/service-manager.js', 'src/runtime/redis-lease-coordinator.js',
    'src/runtime/codex-no-content.js', 'src/runtime/request-abort.js',
    'src/runtime/luna-deadline.js', 'src/runtime/luna-retry-guard.js', 'src/runtime/luna-retry-config.js',
    'src/edge-auth/ingress-context.js', 'src/plugins/request-audit/audit-event.js',
    'src/plugins/request-audit/request-diagnostics.js', 'src/plugins/request-audit/stream-delivery.js',
    'scripts/ops/luna-capacity-model.js', 'tests/luna-pool-http.integration.test.js'
)
try {
    New-Item -ItemType Directory -Path $tree | Out-Null
    & git -C $repo archive --format=tar --output=$archive HEAD src package.json package-lock.json .babelrc jest.config.js
    if ($LASTEXITCODE -ne 0) { throw 'git archive failed' }
    & tar -xf $archive -C $tree
    if ($LASTEXITCODE -ne 0) { throw 'archive extraction failed' }
    foreach ($relative in $overlays) {
        $source = Join-Path $repo $relative
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Required source missing: $relative" }
        $destination = Join-Path $tree $relative
        New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($destination)) -Force | Out-Null
        $beforeHash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
        Copy-Item -LiteralPath $source -Destination $destination
        if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $beforeHash -or
            (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ne $beforeHash) { throw "Source changed while snapshotting: $relative" }
    }
    New-Item -ItemType Directory -Path (Join-Path $tree 'tests/fixtures') | Out-Null
    # Snapshot manifest fixes the exact source candidate without recording data.
    $manifest = @(& git -C $repo rev-parse HEAD)
    foreach ($relative in $overlays) {
        $manifest += ((Get-FileHash -LiteralPath (Join-Path $tree $relative) -Algorithm SHA256).Hash + ' ' + $relative)
    }
    $manifest | Set-Content -LiteralPath (Join-Path $tree 'source-manifest.txt') -Encoding utf8
    Write-Output ('Source candidate: ' + $manifest[0])
    Write-Output ('Source snapshot SHA256: ' + (Get-FileHash -LiteralPath (Join-Path $tree 'source-manifest.txt') -Algorithm SHA256).Hash)
    # Each Docker lifecycle mutation is one explicit call. No published ports,
    # host network, application volume, external services or pull/build step.
    & docker run --rm -d --pull=never --name $name --network none redis:7-alpine
    if ($LASTEXITCODE -ne 0) { throw 'Isolated Redis creation failed' }
    $redisStarted = $true
    & docker inspect $name --format '{{.HostConfig.NetworkMode}} {{json .HostConfig.PortBindings}} {{json .Mounts}}'
    if ($LASTEXITCODE -ne 0) { throw 'Redis inspection failed' }
    $ready = $false
    for ($i=0; $i -lt 30; $i++) {
        $pong = & docker exec $name redis-cli ping
        if ($LASTEXITCODE -eq 0 -and $pong -eq 'PONG') { $ready=$true; break }
        Start-Sleep -Milliseconds 100
    }
    if (-not $ready) { throw 'Private Redis did not become ready' }
    & docker exec $name redis-cli SET luna-pool-http:isolated-owner $name
    if ($LASTEXITCODE -ne 0) { throw 'Redis owner marker creation failed' }
    $testArgs = @('--runInBand', '--silent=false', '--no-cache')
    if ($TestNamePattern) { $testArgs += '--testNamePattern=' + $TestNamePattern }
    $nodeCode = 'const fs=require("node:fs");fs.symlinkSync("/app/node_modules","/work/node_modules","dir");process.chdir("/work");process.argv=[process.execPath,"/app/node_modules/jest/bin/jest.js","tests/luna-pool-http.integration.test.js",...process.argv.slice(1)];require("/app/node_modules/jest/bin/jest.js");'
    & docker run --rm --pull=never --name ($name + '-node') --network ('container:' + $name) `
        --mount ('type=bind,source=' + $tree + ',target=/work') --workdir /work --entrypoint node `
        -e LUNA_POOL_HTTP_ISOLATED=true -e LUNA_POOL_REDIS_HOST=127.0.0.1 -e LUNA_POOL_REDIS_PORT=6379 `
        -e ('LUNA_POOL_REDIS_CONTAINER=' + $name) -e ('LUNA_POOL_HTTP_REALTIME_600=' + $Realtime600.IsPresent.ToString().ToLowerInvariant()) `
        -e ('LUNA_POOL_HTTP_MINUTES=' + $Minutes) `
        aiclient-tests:mainland-8a6849b -e $nodeCode -- @testArgs
    $result = $LASTEXITCODE
} finally {
    if ($redisStarted) {
        & docker stop --timeout 5 $name
        if ($LASTEXITCODE -ne 0) { $result = 1; Write-Error 'Isolated Redis cleanup failed' -ErrorAction Continue }
    }
    # Only remove the newly-created, uniquely named temporary source snapshot.
    $resolvedStage = [IO.Path]::GetFullPath($stage)
    $resolvedTemp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    if (-not $resolvedStage.StartsWith($resolvedTemp,[StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetFileName($resolvedStage) -notmatch '^luna-smoke-int-[a-f0-9]{12}$') { throw 'Unsafe cleanup path' }
    if (Test-Path -LiteralPath $resolvedStage) { Remove-Item -LiteralPath $resolvedStage -Recurse }
    if (Test-Path -LiteralPath $resolvedStage) { throw 'Temporary source cleanup incomplete' }
}
exit $result
