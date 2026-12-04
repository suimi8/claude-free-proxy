<#
  accounts.ps1 —— 多账号管理 CLI（直接打反代的 /v1/accounts 端点）

  前提：反代已在运行（start.cmd）
  注意：管理端点需要 role: admin 的管理 Key（可在私有 config.json 中查看）

  用法：
    .\accounts.ps1 -List -Key $env:PROXY_ADMIN_KEY
    .\accounts.ps1 -Add -Label example -SessionKey $env:SESSION_KEY -Key $env:PROXY_ADMIN_KEY
    .\accounts.ps1 -Disable <id> -Key $env:PROXY_ADMIN_KEY
    .\accounts.ps1 -Enable <id> -Key $env:PROXY_ADMIN_KEY
    .\accounts.ps1 -Remove <id> -Key $env:PROXY_ADMIN_KEY
    .\accounts.ps1 -Strategy least-loaded -Key $env:PROXY_ADMIN_KEY

  sessionKey 从哪来：
    浏览器登录 claude.ai 后，开发者工具 -> Application -> Cookies -> claude.ai -> sessionKey
    （只要 sessionKey 就够了，org 会自动发现）
#>
param(
  [switch]$List,
  [switch]$Add,
  [string]$Label = "",
  [string]$SessionKey = "",
  [string]$Org = "",
  [string]$UpstreamBase = "",
  [string]$Disable = "",
  [string]$Enable = "",
  [string]$Remove = "",
  [string]$Strategy = "",
  [int]$Port = 8787,
  [string]$Key = ""
)

$ErrorActionPreference = "Stop"
$Px = "http://127.0.0.1:$Port"
$hdr = @{ "Content-Type" = "application/json; charset=utf-8" }
if ($Key) { $hdr["Authorization"] = "Bearer $Key" }

function Show($obj) { $obj | ConvertTo-Json -Depth 8 }

function Format-ResetTime($raw) {
  if ($null -eq $raw -or "$raw".Trim() -eq "") { return "-" }
  $text = "$raw".Trim()
  if ($text -match '^\d+$') {
    $num = [int64]$text
    if ($num -gt 1000000000000) {
      return [DateTimeOffset]::FromUnixTimeMilliseconds($num).LocalDateTime.ToString("yyyy-MM-dd HH:mm:ss")
    }
    return [DateTimeOffset]::FromUnixTimeSeconds($num).LocalDateTime.ToString("yyyy-MM-dd HH:mm:ss")
  }
  $dt = [DateTimeOffset]::MinValue
  if ([DateTimeOffset]::TryParse($text, [ref]$dt)) {
    return $dt.LocalDateTime.ToString("yyyy-MM-dd HH:mm:ss")
  }
  return $text
}

function Invoke-GatewayJson([string]$Uri, [string]$Method = "Get", $BodyObj = $null, [int]$Timeout = 20) {
  try {
    if ($null -ne $BodyObj) {
      $json = if ($BodyObj -is [string]) { $BodyObj } else { $BodyObj | ConvertTo-Json -Depth 8 -Compress }
      $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
      return Invoke-RestMethod $Uri -Method $Method -Headers $hdr -Body $bytes -ContentType "application/json; charset=utf-8" -TimeoutSec $Timeout
    }
    return Invoke-RestMethod $Uri -Method $Method -Headers $hdr -TimeoutSec $Timeout
  } catch {
    $resp = $_.Exception.Response
    if ($resp -and ($resp.StatusCode.value__ -eq 401 -or $resp.StatusCode.value__ -eq 403)) {
      Write-Host "[!] 鉴权或权限失败 (HTTP $($resp.StatusCode.value__))：管理接口必须传入 role=admin 的管理 Key（-Key `$env:PROXY_ADMIN_KEY）" -ForegroundColor Red
    }
    throw
  }
}

if ($List -or (-not $Add -and -not $Disable -and -not $Enable -and -not $Remove -and -not $Strategy)) {
  $s = Invoke-GatewayJson "$Px/v1/accounts" "Get" $null 20
  Write-Host ("strategy={0}  accounts={1}  enabled={2}  eligible_now={3}  concurrency={4}/acct" -f `
      $s.strategy, $s.total, $s.enabled, $s.eligible_now, $s.per_account_concurrency) -ForegroundColor Cyan
  $s.accounts | Format-Table id, label, source, enabled, org, session_key, inflight, `
    cooldown_remaining_s, ok, fail, last_error -AutoSize | Out-String -Width 200 | Write-Host
  if ($s.accounts.quota_5h) {
    Write-Host "5h 配额：" -ForegroundColor Cyan
    foreach ($a in $s.accounts) {
      if ($a.quota_5h) {
        $util = $a.quota_5h.utilization
        $resets = Format-ResetTime $a.quota_5h.resets_at
        Write-Host ("  {0,-16} {1}  util={2:P0}  resets={3}" -f $a.label, $a.quota_5h.status, $util, $resets) `
          -ForegroundColor DarkGray
      }
    }
  }
  return
}

if ($Add) {
  if (-not $SessionKey) { Write-Host "[!] 必须给 -SessionKey" -ForegroundColor Red; exit 1 }
  $body = @{ label = $Label; sessionKey = $SessionKey }
  if ($Org) { $body.org = $Org }
  if ($UpstreamBase) { $body.base = $UpstreamBase }
  $r = Invoke-GatewayJson "$Px/v1/accounts" "Post" $body 60
  Write-Host ("{0} id={1} label={2} org={3}" -f $(if ($r.created) { "已添加" } else { "已存在(已更新)" }), `
      $r.account.id, $r.account.label, $r.account.org) -ForegroundColor Green
  return
}

if ($Disable) {
  $r = Invoke-GatewayJson "$Px/v1/accounts/$Disable" "Patch" '{"enabled":false}' 20
  Write-Host "已停用 $($r.account.label) ($Disable)" -ForegroundColor Yellow; return
}
if ($Enable) {
  $r = Invoke-GatewayJson "$Px/v1/accounts/$Enable" "Patch" '{"enabled":true}' 20
  Write-Host "已启用 $($r.account.label) ($Enable)" -ForegroundColor Green; return
}
if ($Remove) {
  $r = Invoke-GatewayJson "$Px/v1/accounts/$Remove" "Delete" $null 20
  Write-Host "已删除 $Remove" -ForegroundColor Yellow; return
}
if ($Strategy) {
  $r = Invoke-GatewayJson "$Px/v1/pool" "Post" @{ strategy = $Strategy } 20
  Write-Host "策略已切换为 $($r.strategy)" -ForegroundColor Green; return
}
