$proj = "C:\Users\гриффит\Documents\MultiTool\HomeChats\Chat-55\MomyChat"
$site = Join-Path $proj "site"
$port = 8766
$python = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $python) { Write-Host "Python не найден"; exit 1 }
$busy = $false
try { $t = New-Object Net.Sockets.TcpClient; $busy = $t.ConnectAsync("127.0.0.1", $port).Wait(700) -and $t.Connected; $t.Close() } catch {}
if (-not $busy) { Start-Process -FilePath $python -ArgumentList @("-m","http.server","$port","--bind","127.0.0.1","--directory",$site) -WindowStyle Hidden }
Start-Sleep -Seconds 2
$cf = Join-Path $proj "tools\cloudflared.exe"
if (-not (Test-Path $cf)) { Write-Host "cloudflared.exe не найден"; exit 1 }
$log = Join-Path $proj "tools\tunnel\current.log"
New-Item -ItemType Directory -Force -Path (Split-Path $log) | Out-Null
Start-Process -FilePath $cf -ArgumentList @("tunnel","--no-autoupdate","--url","http://127.0.0.1:$port","--logfile",$log,"--loglevel","info") -WindowStyle Hidden
$url = $null
for ($i = 0; $i -lt 40; $i++) {
  Start-Sleep -Seconds 2
  if (Test-Path $log) {
    $m = Select-String -Path $log -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' -AllMatches | Select-Object -First 1
    if ($m) { $url = $m.Matches[0].Value; break }
  }
}
$out = Join-Path $proj "tools\tunnel\url.txt"
if ($url) { Set-Content -Path $out -Value $url -Encoding UTF8; Write-Host "Сайт опубликован: $url" } else { Write-Host "Не удалось получить адрес туннеля. Лог: $log" }
