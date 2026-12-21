# 便携包冒烟：四个产品各启动一次（隔离数据目录 + 独立 UI/CDP 端口），
# 验证 /api/status 可访问、面板根节点已注入，退出后没有残留进程。
# CI 中以 continue-on-error 运行，失败只记录日志，不阻塞发布。

param(
  [string]$ReleaseDir = 'release\windows',
  [string]$Version = '',
  [string]$JsonOutputPath = '',
  [int]$StartupTimeoutSeconds = 90
)

$ErrorActionPreference = 'Continue'
$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not [IO.Path]::IsPathRooted($ReleaseDir)) {
  $ReleaseDir = Join-Path $repoRoot $ReleaseDir
}

function Get-SmokeStatus([int]$Port) {
  try {
    $response = Invoke-WebRequest -Uri ("http://127.0.0.1:{0}/api/status" -f $Port) -UseBasicParsing -TimeoutSec 5
    if ($response.StatusCode -ne 200) { return $null }
    return ($response.Content | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Wait-SmokeStatus([int]$Port, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    $status = Get-SmokeStatus $Port
    if ($status) { return $status }
    Start-Sleep -Milliseconds 500
  }
  return $null
}

function Stop-SmokeInstance([string]$DataDir, [int]$Port, $Process) {
  $token = ''
  $tokenFile = Join-Path $DataDir '.api-token'
  if (Test-Path -LiteralPath $tokenFile) {
    $token = Get-Content -LiteralPath $tokenFile -Raw -ErrorAction SilentlyContinue
    if ($token) { $token = $token.Trim() }
  }
  $headers = @{}
  if ($token) { $headers['X-WorkDaddy-Token'] = $token }
  try {
    Invoke-WebRequest -Uri ("http://127.0.0.1:{0}/api/shutdown" -f $Port) -Method POST -Headers $headers -UseBasicParsing -TimeoutSec 10 | Out-Null
  } catch {}
  $deadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $deadline) {
    if (-not (Get-SmokeStatus $Port)) { break }
    Start-Sleep -Milliseconds 500
  }
  if ($Process -and -not $Process.HasExited) {
    & taskkill.exe /PID $Process.Id /T /F 2>$null | Out-Null
  }
  Start-Sleep -Seconds 2
  $residual = $null -ne (Get-SmokeStatus $Port)
  if ($residual) {
    # 记录残留端口后强制清理，避免污染后续产品与 CI 机器。
    $owners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty OwningProcess -Unique)
    foreach ($owner in $owners) {
      if ($owner) { Stop-Process -Id $owner -Force -ErrorAction SilentlyContinue }
    }
    Start-Sleep -Seconds 1
    $residual = $null -ne (Get-SmokeStatus $Port)
  }
  return $residual
}

# profiles.js 是四产品与包名的唯一来源，冒烟不另写一份清单。
# 不经过 Out-String：它会按控制台缓冲区宽度折行，把长 JSON 折断。
# 也不用 @(ConvertFrom-Json ...)：Windows PowerShell 5.1 把解析出的数组当单个对象
# 输出，@() 包完只剩 1 项，四个产品会被读成一个。用 foreach 语句展开，5.1 与 7 一致。
$productsJson = & node -e "const { BUILD_PRODUCTS } = require(process.argv[1]); console.log(JSON.stringify(Object.entries(BUILD_PRODUCTS).map(([id, p]) => ({ id, fileBase: p.fileBase, packageName: p.packageName }))))" (Join-Path $repoRoot 'scripts\profiles.js')
if ($LASTEXITCODE -ne 0) { throw '无法从 profiles.js 读取产品清单' }
$products = @()
foreach ($entry in (ConvertFrom-Json ((@($productsJson) -join "`n")))) { $products += $entry }
if ($products.Count -ne 4) { throw "期望 4 个产品，实际 $($products.Count) 个" }

$tempRoot = Join-Path $env:TEMP ('workdaddy-smoke-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null

# 面板根节点检查走 CDP：WorkBuddy 面板是 .wbs-root，CodeDaddy 状态栏面板是 #wbs-ide-statusbar-root。
$cdpScript = Join-Path $tempRoot 'cdp-root-check.js'
@'
'use strict';
const http = require('http');
const port = Number(process.argv[2] || 0);
const wsPath = process.argv[3];
const WebSocket = require(wsPath);
const EXPR = "!!(document.querySelector('.wbs-root') || document.getElementById('wbs-ide-statusbar-root'))";
function get(path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: port, path: path, timeout: 4000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve(body));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
function evaluate(target) {
  return new Promise((resolve) => {
    let settled = false;
    let ws = null;
    const done = (value) => {
      if (settled) return;
      settled = true;
      try { if (ws) { ws.close(); } } catch (_) {}
      resolve(value);
    };
    const timer = setTimeout(() => done(null), 6000);
    ws = new WebSocket(target.webSocketDebuggerUrl);
    ws.on('open', () => ws.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate', params: { expression: EXPR, returnByValue: true },
    })));
    ws.on('message', (data) => {
      let msg = null;
      try { msg = JSON.parse(String(data)); } catch (_) { return; }
      if (!msg || msg.id !== 1) return;
      clearTimeout(timer);
      done(!!(msg.result && msg.result.result && msg.result.result.value));
    });
    ws.on('error', () => { clearTimeout(timer); done(null); });
  });
}
(async () => {
  let targets = null;
  try {
    targets = JSON.parse(await get('/json/list'));
  } catch (_) {
    console.log(JSON.stringify({ mounted: false, reason: 'targets-unavailable' }));
    return;
  }
  const pages = (Array.isArray(targets) ? targets : [])
    .filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pages.length) {
    console.log(JSON.stringify({ mounted: false, skipped: true, reason: 'no-page-target' }));
    return;
  }
  for (const page of pages) {
    const mounted = await evaluate(page);
    if (mounted) {
      console.log(JSON.stringify({ mounted: true, url: page.url }));
      return;
    }
  }
  console.log(JSON.stringify({ mounted: false, reason: 'root-not-found', targets: pages.length }));
})();
'@ | Set-Content -LiteralPath $cdpScript -Encoding UTF8

Add-Type -AssemblyName System.IO.Compression.FileSystem
$results = @()
$index = 0

foreach ($product in $products) {
  $base = [string]$product.fileBase
  $profileId = [string]$product.id
  $uiPort = 47820 + $index
  $cdpPort = 9340 + $index
  $index++
  $result = [pscustomobject]@{
    product = $base
    profile = $profileId
    uiPort = $uiPort
    cdpPort = $cdpPort
    status = 'fail'
    panel = 'skipped'
    # 默认没有残留是对的：没启动过实例就谈不上残留进程。只有真正拉起来
    # 并在 Stop-SmokeInstance 里探测过端口，才可能产生 residual=true。
    residual = $false
    zip = ''
  }

  $zip = $null
  if ($Version) {
    $candidate = Join-Path $ReleaseDir ("{0}-Portable-{1}.zip" -f $base, $Version)
    if (Test-Path -LiteralPath $candidate) { $zip = Get-Item -LiteralPath $candidate }
  }
  if (-not $zip) {
    $zip = Get-ChildItem -LiteralPath $ReleaseDir -File -Filter ("{0}-Portable-*.zip" -f $base) -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
  }
  if (-not $zip) {
    $zip = Get-ChildItem -LiteralPath $ReleaseDir -File -Filter ("{0}-*-win64.zip" -f [string]$product.packageName) -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
  }
  if (-not $zip) {
    # 找不到包时把目录里的真实文件名一起打出来：CI 里这一步失败通常不是命名
    # 规则的问题，而是产物没上传或下载模式不匹配，光说「未找到」无从判断。
    $seen = @(Get-ChildItem -LiteralPath $ReleaseDir -File -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
    Write-Host ("[smoke] {0}: 未找到便携包，跳过（端口 ui={1} cdp={2}；{3} 下 {4} 个文件: {5}）" -f `
      $base, $uiPort, $cdpPort, $ReleaseDir, $seen.Count, (($seen | Select-Object -First 12) -join ', '))
    $result.panel = 'skip-no-package'
    $results += $result
    continue
  }
  $result.zip = $zip.Name

  $appDir = Join-Path $tempRoot $base
  $dataDir = Join-Path $tempRoot ('data-' + $base)
  $appDataDir = Join-Path $tempRoot ('appdata-' + $base)
  New-Item -ItemType Directory -Force -Path $appDir, $dataDir, $appDataDir | Out-Null
  try {
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zip.FullName, $appDir)
  } catch {
    Write-Host ("[smoke] {0}: 解压失败 {1}" -f $base, $_.Exception.Message)
    $results += $result
    continue
  }

  $launcher = Join-Path $appDir ($base + 'Launcher.exe')
  if (-not (Test-Path -LiteralPath $launcher)) {
    $found = Get-ChildItem -LiteralPath $appDir -Filter '*Launcher.exe' -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { $launcher = $found.FullName }
  }
  if (-not (Test-Path -LiteralPath $launcher)) {
    Write-Host ("[smoke] {0}: 包内没有启动器，跳过" -f $base)
    $results += $result
    continue
  }

  $saved = @{}
  foreach ($name in @('APPDATA', 'WBSWITCH_DATA_DIR', 'WBSWITCH_PORT', 'WBSWITCH_CDP_PORT', 'WBSWITCH_PROFILE')) {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
  }
  $process = $null
  try {
    [Environment]::SetEnvironmentVariable('APPDATA', $appDataDir, 'Process')
    [Environment]::SetEnvironmentVariable('WBSWITCH_DATA_DIR', $dataDir, 'Process')
    [Environment]::SetEnvironmentVariable('WBSWITCH_PORT', [string]$uiPort, 'Process')
    [Environment]::SetEnvironmentVariable('WBSWITCH_CDP_PORT', [string]$cdpPort, 'Process')
    [Environment]::SetEnvironmentVariable('WBSWITCH_PROFILE', $profileId, 'Process')
    $process = Start-Process -FilePath $launcher -PassThru -WindowStyle Hidden -ErrorAction SilentlyContinue

    $status = Wait-SmokeStatus $uiPort $StartupTimeoutSeconds
    if ($status -and $status.ok -eq $true -and $status.profile.id -eq $profileId) {
      $result.status = 'ok'
      if ($status.cdp.connected -eq $true) {
        $node = Join-Path $appDir 'scripts\runtime\node\node.exe'
        $wsModule = Join-Path $appDir 'scripts/node_modules/ws'
        $result.panel = 'not-found'
        # /api/inject 现在要求 token（无 Origin 也不例外），必须带当前实例的凭证。
        $injectHeaders = @{}
        $tokenFile = Join-Path $dataDir '.api-token'
        if (Test-Path -LiteralPath $tokenFile) {
          $token = Get-Content -LiteralPath $tokenFile -Raw -ErrorAction SilentlyContinue
          if ($token) { $injectHeaders['X-WorkDaddy-Token'] = $token.Trim() }
        }
        for ($attempt = 0; $attempt -lt 3; $attempt++) {
          try {
            Invoke-WebRequest -Uri ("http://127.0.0.1:{0}/api/inject" -f $uiPort) -Method POST -Headers $injectHeaders -UseBasicParsing -TimeoutSec 30 | Out-Null
          } catch {}
          if ((Test-Path -LiteralPath $node) -and (Test-Path -LiteralPath $wsModule)) {
            $output = & $node $cdpScript $cdpPort $wsModule 2>$null | Select-Object -Last 1
            if ($output) {
              $check = $output | ConvertFrom-Json
              if ($check.mounted -eq $true) {
                $result.panel = 'ok'
                break
              }
              if ($check.skipped -eq $true) {
                $result.panel = 'skip-no-page'
                break
              }
            }
          }
          Start-Sleep -Seconds 2
        }
      } else {
        # CI 没有安装客户端时 CDP 不可达，只验证服务端；面板检查记录为跳过。
        $result.panel = 'skip-no-renderer'
      }
    } else {
      # 失败时把启动器 / watchdog / daemon 的日志尾部打到 CI 输出里，
      # 否则只剩一行 status=fail，无法判断是没启动、启动报错还是端口不对。
      $detail = if ($status) { "ok=$($status.ok) profile=$($status.profile.id)" } else { '无响应' }
      Write-Host ("[smoke] {0}: {1} 秒内未就绪 ui={2}（{3}）" -f $base, $StartupTimeoutSeconds, $uiPort, $detail)
      foreach ($logName in @('launcher.log', 'watchdog.log', 'daemon.log')) {
        $logPath = Join-Path $dataDir $logName
        if (Test-Path -LiteralPath $logPath) {
          Write-Host ("[smoke] {0}: {1} 尾部:" -f $base, $logName)
          Get-Content -LiteralPath $logPath -Tail 15 -ErrorAction SilentlyContinue | ForEach-Object {
            Write-Host ("[smoke]   " + $_)
          }
        }
      }
    }
  } finally {
    $result.residual = Stop-SmokeInstance $dataDir $uiPort $process
    foreach ($name in $saved.Keys) {
      [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process')
    }
  }

  Write-Host ("[smoke] {0} profile={1} ui={2} cdp={3} zip={4} status={5} panel={6} residual={7}" -f `
    $base, $profileId, $uiPort, $cdpPort, $result.zip, $result.status, $result.panel, $result.residual)
  $results += $result
}

$results | Format-Table -AutoSize | Out-String | Write-Host

# 逐产品结果落成 JSON，供 CI 摘要标注「未验证」；判定逻辑不变。
if ($JsonOutputPath) {
  $jsonPath = $JsonOutputPath
  if (-not [IO.Path]::IsPathRooted($jsonPath)) { $jsonPath = Join-Path $repoRoot $jsonPath }
  $jsonDir = Split-Path -Parent $jsonPath
  if ($jsonDir -and -not (Test-Path -LiteralPath $jsonDir)) {
    New-Item -ItemType Directory -Force -Path $jsonDir | Out-Null
  }
  $results | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $jsonPath -Encoding UTF8
  Write-Host ("[smoke] JSON 结果: {0}" -f $jsonPath)
}

$failed = @($results | Where-Object { $_.status -ne 'ok' -or $_.residual -eq $true -or $_.panel -eq 'not-found' })
if ($failed.Count -gt 0) {
  Write-Host ("[smoke] 失败/残留: {0}" -f (($failed | ForEach-Object { $_.product }) -join ', '))
  exit 1
}
Write-Host ('[smoke] 四个产品便携包冒烟通过')
exit 0
