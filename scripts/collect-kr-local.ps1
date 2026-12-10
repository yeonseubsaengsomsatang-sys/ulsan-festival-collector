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
# 윈도우 작업 스케줄러가 매일 1회 실행 — PC가 꺼져 있었으면 다음에 켜질 때 실행된다.
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo
$log = Join-Path $env:TEMP "festival-kr-local.log"
Start-Transcript -Path $log -Append | Out-Null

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

try {
  Write-Host "=== $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') kr-local·울산·부산·경남·경북·대구·충남·충북 수집 시작 ==="
  git pull --rebase --autostash origin main
  if ($LASTEXITCODE -ne 0) { throw "git pull 실패" }

  $failedScopes = @()
  foreach ($scope in @("kr-local", "ulsan-busan", "gyeongnam", "gyeongbuk", "daegu", "chungnam", "chungbuk")) {
    Write-Host "--- COLLECT_SCOPE=$scope ---"
    $env:COLLECT_SCOPE = $scope
    node scripts/collect.js
    if ($LASTEXITCODE -ne 0) { Write-Host "collect.js 실패 ($scope, exit $LASTEXITCODE)"; $failedScopes += $scope }
  }

  git add data/collected.json data/seen.json data/board_status.json data/run_history.json data/tracked.json
  git diff --cached --quiet
  if ($LASTEXITCODE -eq 0) {
    Write-Host "변경 없음 — push 생략"
  } else {
    git commit -m "chore: local kr-only + ulsan/busan/gyeongnam/gyeongbuk/daegu/chungnam/chungbuk collection $(Get-Date -Format 'yyyy-MM-dd')"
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
  if ($failedScopes.Count -gt 0) { throw "collect.js 실패 범위: $($failedScopes -join ', ')" }
} finally {
  Stop-Transcript | Out-Null
}
