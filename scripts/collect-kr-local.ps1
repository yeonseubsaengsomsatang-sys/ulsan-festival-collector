# 해외 IP 차단 기관(쇠부리축제·마두희축제·울산연극협회·부산시청·부산 중구청·부산진구청)만 사용자 PC(한국 IP)에서 수집해 push한다.
# GitHub Actions에서는 이 기관들이 403/404로 막혀 collect.js가 건너뛴다(KR_IP_ONLY_ORGS 참고).
# 2026-12-02 추가(요청사항): 경남·경북·대구도 이어서 수집한다(GitHub Actions cron은 울산·부산만 — 이 지역 기관
# 상당수가 해외 IP에서 접속 시간 초과·404). 한 범위가 실패해도 나머지는 계속 수집하고, 마지막에 실패로 끝낸다.
# 2026-12-03 추가(요청사항): GitHub 예약 실행이 자주 밀리거나 빠져서 울산·부산(ulsan-busan)도 PC에서 한 번 더 수집한다
# (Actions 수집은 그대로 유지). 부산 동구 고시공고처럼 Actions에서 막히는 게시판(krIpOnly)도 이때 함께 수집된다.
# 2026-12-03 수정(요청사항 — GitHub와 PC가 같은 날 수집해도 충돌·덮어쓰기 없게): push 전 합치기를 rebase(글자 단위)에서
# merge로 바꾸고, data/*.json이 충돌하면 scripts/merge-data.js가 JSON 구조 단위(공고 id·기관별)로 병합한다.
# 2026-12-10 추가(요청사항): 충남·충북(chungnam·chungbuk)도 이어서 수집한다(cron에는 없음). 실측: 기존 5개 범위 31분 +
# 충남 약 7.5분 + 충북 약 4분 ≈ 43분 — 작업 실행 시간 한도(1시간) 안.
# 윈도우 작업 스케줄러가 매일 실행 — PC가 꺼져 있었으면 다음에 켜질 때 실행된다.
# 2026-12-13 추가(사용자 승인 — 12-12 수집 중 절전으로 경남~충북 누락):
#   ① 수집하는 동안 유휴 절전 방지(SetThreadExecutionState). 이 프로세스가 끝나면 Windows가 자동으로 풀어 평소 절전으로 돌아간다.
#      사람이 직접 누르는 절전·덮개 닫기는 막지 않는다. 호출이 실패해도 수집은 그대로 진행한다.
#   ② 범위별 진행 기록(%LOCALAPPDATA%\FestivalCollector\progress-날짜.txt): 같은 날 다시 실행되면 끝난 범위는 건너뛰고
#      남은 범위만 수집한다. 모든 범위가 끝나고 push까지 됐으면 바로 끝낸다. collect.js가 실패한 범위는 기록하지 않아 다음 실행에서 다시 한다.
#   ④ (2026-12-13 승인) 작업 스케줄러의 배터리 실행 제한을 풀고 실행 한도를 1시간 30분으로 늘림 — 대신 배터리로 동작 중
#      남은 양이 25% 미만이면 새 범위를 시작하지 않는다(실행 중인 범위는 끝까지 수집). 기존 작업 설정 백업:
#      %LOCALAPPDATA%\FestivalCollector\task-backup-2026-12-13_pre-battery-timelimit.xml
#   ③ 중단된 실행이 남긴 data 변경(커밋 전)은 시작할 때 먼저 커밋해 두고 origin/main과 구조 병합한다(이전: git pull --rebase).
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo
$log = Join-Path $env:TEMP "festival-kr-local.log"
Start-Transcript -Path $log -Append | Out-Null

$scopes = @("kr-local", "ulsan-busan", "gyeongnam", "gyeongbuk", "daegu", "chungnam", "chungbuk")
$dataFiles = @("data/collected.json", "data/seen.json", "data/board_status.json", "data/run_history.json", "data/tracked.json")
# FESTIVAL_STATE_DIR: 시험할 때만 진행 기록 위치를 바꾼다(평소에는 비어 있음).
$stateDir = if ($env:FESTIVAL_STATE_DIR) { $env:FESTIVAL_STATE_DIR } else { Join-Path $env:LOCALAPPDATA "FestivalCollector" }
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
$today = Get-Date -Format "yyyy-MM-dd"
$progress = Join-Path $stateDir "progress-$today.txt"
function Get-Done { if (Test-Path $progress) { @(Get-Content $progress -Encoding UTF8 | Where-Object { $_ }) } else { @() } }
function Add-Done($line) { Add-Content -Path $progress -Value $line -Encoding UTF8 }

# origin/main을 합친다. data/*.json 충돌은 구조 병합, 그 밖의 충돌이면 merge를 취소하고 실패로 끝낸다.
function Merge-Origin {
  git fetch origin main
  if ($LASTEXITCODE -ne 0) { throw "git fetch 실패" }
  git merge --autostash --no-edit origin/main
  if ($LASTEXITCODE -ne 0) {
    node scripts/merge-data.js
    if ($LASTEXITCODE -ne 0) { git merge --abort; throw "자동 병합 실패(data 밖 충돌) — merge 취소함" }
    git commit --no-edit
    if ($LASTEXITCODE -ne 0) { git merge --abort; throw "병합 커밋 실패 — merge 취소함" }
  }
}

# data 변경이 있으면 커밋한다. 커밋했으면 $true.
function Save-Data($message) {
  git add @dataFiles
  git diff --cached --quiet
  if ($LASTEXITCODE -eq 0) { return $false }
  git commit -m $message | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "커밋 실패" }
  return $true
}

$awake = $null
try {
  Write-Host "=== $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') kr-local·울산·부산·경남·경북·대구·충남·충북 수집 시작 ==="
  Get-ChildItem -Path $stateDir -Filter "progress-*.txt" | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-7) } | Remove-Item -Force
  $done = Get-Done
  $remaining = @($scopes | Where-Object { $done -notcontains $_ })
  if ($remaining.Count -eq 0 -and $done -contains "pushed") {
    Write-Host "오늘($today) 모든 범위 수집·push 완료 — 이번 실행은 생략"
    return
  }
  if ($done.Count -gt 0) { Write-Host "오늘 이미 끝난 범위: $(@($done | Where-Object { $_ -ne 'pushed' }) -join ', ') — 남은 범위만 수집: $($remaining -join ', ')" }

  # ① 유휴 절전 방지(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) — 실패해도 수집은 계속
  try {
    $sig = '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
    $awake = Add-Type -MemberDefinition $sig -Name PowerRequest -Namespace FestivalCollector -PassThru
    if ($awake::SetThreadExecutionState([uint32]"0x80000001") -eq 0) { Write-Host "절전 방지 설정 실패(반환 0) — 수집은 계속"; $awake = $null }
    else { Write-Host "수집 중 유휴 절전 방지 켬" }
  } catch { Write-Host "절전 방지 설정 실패($($_.Exception.Message)) — 수집은 계속"; $awake = $null }

  # ③ 중단된 실행이 남긴 data 변경을 먼저 커밋한 뒤 origin/main과 합친다
  if (Save-Data "chore: local collection data left by an interrupted run $today") { Write-Host "이전 중단 실행의 data 변경을 커밋함" }
  Merge-Origin

  $failedScopes = @()
  $lowBattery = $false
  foreach ($scope in $remaining) {
    # 2026-12-13 추가(사용자 승인 — 작업 스케줄러의 배터리 실행 제한 해제): 배터리로 동작 중이고 남은 양이
    # 기준(기본 25%) 미만이면 새 범위를 시작하지 않는다. 실행 중인 범위는 끝까지 수집하고, 끝난 범위만 저장·push한다.
    # 남은 범위는 진행 기록에 없으니 같은 날 다음 실행(충전 후)에서 이어서 수집된다.
    try {
      $minBattery = if ($env:FESTIVAL_MIN_BATTERY) { [int]$env:FESTIVAL_MIN_BATTERY } else { 25 }
      $bat = @(Get-CimInstance Win32_Battery -ErrorAction Stop)
      if ($bat.Count -gt 0 -and $bat[0].BatteryStatus -eq 1 -and $bat[0].EstimatedChargeRemaining -lt $minBattery) {
        Write-Host "배터리 부족($($bat[0].EstimatedChargeRemaining)% < $minBattery%, 충전 안 됨) — 남은 범위($scope 부터) 수집 중단, 다음 실행에서 이어서"
        $lowBattery = $true
        break
      }
    } catch { Write-Host "배터리 상태 확인 실패($($_.Exception.Message)) — 수집은 계속" }
    Write-Host "--- COLLECT_SCOPE=$scope ---"
    $env:COLLECT_SCOPE = $scope
    node scripts/collect.js
    if ($LASTEXITCODE -ne 0) { Write-Host "collect.js 실패 ($scope, exit $LASTEXITCODE)"; $failedScopes += $scope }
    else { Add-Done $scope }
  }

  Save-Data "chore: local kr-only + ulsan/busan/gyeongnam/gyeongbuk/daegu/chungnam/chungbuk collection $today" | Out-Null
  git fetch origin main
  if ($LASTEXITCODE -ne 0) { throw "git fetch 실패" }
  $ahead = [int](git rev-list --count origin/main..HEAD)
  if ($ahead -eq 0) {
    Write-Host "변경 없음 — push 생략"
  } else {
    # Actions가 그사이 push했을 수 있으니 합친 뒤 push. push 직전에 또 push가 끼어들면 한 번 더 합쳐서 재시도.
    $pushed = $false
    foreach ($attempt in 1..2) {
      Merge-Origin
      git push origin main
      if ($LASTEXITCODE -eq 0) { $pushed = $true; break }
      Write-Host "push 거절(attempt $attempt) — 다시 합쳐서 재시도"
    }
    if (-not $pushed) { throw "git push 실패" }
    Write-Host "push 완료"
  }
  if ($lowBattery) { throw "배터리 부족으로 일부 범위 수집 안 함 — 같은 날 다음 실행에서 이어서 수집" }
  if ($failedScopes.Count -eq 0) { Add-Done "pushed" }
  if ($failedScopes.Count -gt 0) { throw "collect.js 실패 범위: $($failedScopes -join ', ') — 같은 날 다음 실행에서 다시 수집" }
} finally {
  if ($awake) { $awake::SetThreadExecutionState([uint32]"0x80000000") | Out-Null; Write-Host "유휴 절전 방지 해제" }
  Stop-Transcript | Out-Null
}
