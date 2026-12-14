// 모집기간·행사기간 구분 시험(2026-12-10). 실행: node scripts/test-date-periods.js
const c = require("./collect.js");
const { gradeAll } = require("./somsatang-grade");

let fail = 0;
const check = (name, ok, detail = "") => {
  if (!ok) fail++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${ok ? "" : " — " + detail}`);
};
const range = (text, posted = "2026-10-15") => c.extractDateRange(text, posted);

// 1) 모집기간 추출 — 라벨 구분
const cases = [
  // [이름, 본문, 기대 시작, 기대 마감]
  ["크리스마스 빌리지 부산 원문(윗줄 '[ 행사 기간 ]')", "🔔 장소 : 영화의전당\n[ 행사 기간 ]\n2026년 11월 26일~12월 25일 중 지정 운영일\n🕐 운영 시간", null, null],
  ["행사기간 라벨 같은 줄", "행사기간 : 11월 26일 ~ 12월 25일", null, null],
  ["운영 일시 윗줄", "운영 일시\n11월 26일~12월 25일", null, null],
  ["라벨 없는 범위는 추정하지 않음", "11월 26일~12월 25일 중 지정 운영일", null, null],
  ["모집기간 같은 줄", "모집기간: 10월 1일 ~ 10월 5일", "2026-10-01", "2026-10-05"],
  ["모집 기간 윗줄", "■ 모집 기간\n10월 1일~10월 5일", "2026-10-01", "2026-10-05"],
  ["모집 일정(일정을 행사로 오인하지 않음)", "모집 일정 10월 1일~10월 5일", "2026-10-01", "2026-10-05"],
  ["행사일 먼저, 신청기간 나중", "운영 일시\n11월 26일~12월 25일\n신청기간: 11월 1일~11월 10일", "2026-11-01", "2026-11-10"],
  ["행사 라벨이 더 가까우면 행사", "모집 안내 / 행사 기간 11월 26일~12월 25일", null, null],
  ["공백 낀 점 표기", "접수기간: 2026.  4 . 29.(수) ~ 5. 13.(수)", "2026-04-29", "2026-05-13"],
  ["연도 포함 범위", "모집기간 : 2026.8.1 ~ 2026.8.30", "2026-08-01", "2026-08-30"],
  ["끝 날짜 연도 없음", "서류제출 기간: 2026. 10. 23.(금)~11. 6.(금)", "2026-10-23", "2026-11-06"],
  // 2026-12-11 안동문화원 상가 모집 공고 본문 — 윗줄 제목 "상가 모집"이 있어도 뒤의 "개최함에 따라"면 행사 기간
  ["제목 '모집' 아래 개최 문장(안동 실측)", "「2026 차전장군노국공주축제」상가 모집 공고\n「2026 차전장군노국공주축제」가 2026년 5월 1일부터 5월 5일(5일간)까지 개최함에 따라\n상가 모집을 다음과 같이", null, null],
  ["'모집' 한 단어는 바로 앞일 때만", "모집: 10월 1일 ~ 10월 5일", "2026-10-01", "2026-10-05"],
  ["'모집' 단어 뒤 다른 말이 끼면 라벨 아님", "셀러 모집 안내 올해도 10월 1일~10월 5일", null, null],
  // 2026-12-13 울산중소벤처기업청 동행축제 판매전 첨부 공고문(실측) — "기한" 라벨 + 날짜 + 시각
  ["신청기한 단일 날짜+시각(울산중기청 실측)", "○ (기간) 2026. 5. 8.(금) ~ 5. 10.(일)\n○ (신청기한) 2026. 4. 10.(금) 18:00까지", null, "2026-04-10"],
  ["제출기한 단일 날짜", "제출기한 : 2026. 4. 10.", null, "2026-04-10"],
  ["신청기한 뒤 범위면 시작일을 마감으로 읽지 않음", "신청기한: 2026. 12. 1.(화) 09:00 ~ 12. 10.(목)", "2026-12-01", "2026-12-10"],
  ["신청·접수가 아닌 기한은 마감 아님", "사용기한 2026. 4. 10.", null, null],
];
for (const [name, text, s, e] of cases) {
  const r = range(text);
  check(name, r.applyStart === s && r.applyEnd === e, `받은 값 ${r.applyStart}~${r.applyEnd}`);
}

// 2) 확인할 수 없으면 모집 상태는 unknown(확인 필요) — "모집 중"으로 만들지 않음
{
  const r = range("[ 행사 기간 ]\n2026년 11월 26일~12월 25일");
  check("모집기간 없으면 recruitStatus unknown", r.recruitStatus === "unknown", r.recruitStatus);
}

// 3) 마감된 공고가 신규 모집으로 보이지 않음
{
  const r = range("모집기간: 2026. 4. 29. ~ 5. 13.", "2026-04-28");
  check("지난 모집기간은 closed", r.recruitStatus === "closed", r.recruitStatus);
  const item = {
    id: "t1", name: "시험 플리마켓 셀러 모집", region: "울산", sourceOrg: "시험", sourceUrl: "https://example.com/1",
    applyStart: r.applyStart, applyEnd: r.applyEnd, recruitStatus: r.recruitStatus, festivalStart: "2026-06-05", festivalEnd: "2026-06-05",
    eligibility: null, memo: "", noticeType: "booth",
  };
  gradeAll([item], "2026-12-10");
  check("마감 공고 등급 closed", item.somsatangGrade === "closed", item.somsatangGrade);
  check("마감 공고 모집 단계 closed", item.recruitPhase === "closed", item.recruitPhase);
}

// 4) 저장 직전 검증 — 모집기간=행사기간이면 비움, 사람 확인 공고는 유지
{
  const base = { applyStart: "2026-11-26", applyEnd: "2026-12-25", festivalStart: "2026-11-26", festivalEnd: "2026-12-25", recruitStatus: "open", memo: "" };
  const auto = { ...base, name: "자동" };
  const manual = { ...base, name: "사람 확인", somsatangManual: { note: "원문 확인", checkedAt: "2026-12-10" } };
  const normal = { ...base, name: "정상", applyStart: "2026-10-19", applyEnd: "2026-10-31", recruitStatus: "closed" };
  const closedSame = { ...base, name: "마감", recruitStatus: "closed" };
  const fixed = c.validateApplyVsEventPeriods([auto, manual, normal, closedSame], "2026-12-10");
  check("같은 범위 자동 공고는 모집기간 비움", auto.applyStart === null && auto.applyEnd === null && auto.recruitStatus === "unknown", JSON.stringify(auto));
  check("사람 확인 공고는 그대로", manual.applyStart === "2026-11-26" && manual.recruitStatus === "open");
  check("정상 공고는 그대로", normal.applyStart === "2026-10-19" && normal.applyEnd === "2026-10-31");
  check("마감 상태는 다시 열지 않음", closedSame.recruitStatus === "closed", closedSame.recruitStatus);
  check("수정 건수 2", fixed.length === 2, String(fixed.length));
}

// 5) 플리모아 갱신 — 사람 확인 공고를 모집 중으로 다시 열지 않음, 채워진 값은 덮어쓰지 않음
{
  const fresh = { recruitStatus: "open", alwaysOpen: true, applyEnd: "2026-12-31", festivalStart: "2026-12-20", collectedAt: "2026-12-10T00:00:00Z" };
  const manual = { recruitStatus: "unknown", applyEnd: "2026-12-01", festivalStart: null, memo: "", somsatangManual: { note: "x" } };
  c.refreshFleamoaItem(manual, fresh);
  check("사람 확인 공고 상시 모집으로 안 바뀜", manual.recruitStatus === "unknown", manual.recruitStatus);
  check("채워진 마감일 유지", manual.applyEnd === "2026-12-01", manual.applyEnd);
  check("빈 행사일은 채움", manual.festivalStart === "2026-12-20", manual.festivalStart);
  const auto = { recruitStatus: "unknown", applyEnd: null, memo: "" };
  c.refreshFleamoaItem(auto, fresh);
  check("자동 공고는 상시 모집 반영", auto.recruitStatus === "open");
  const closing = { recruitStatus: "open", memo: "", somsatangManual: { note: "x" } };
  c.refreshFleamoaItem(closing, { recruitStatus: "closed", collectedAt: "2026-12-10T00:00:00Z" });
  check("마감 표시는 사람 확인 공고에도 반영", closing.recruitStatus === "closed");
}

// 6) 행사기간 추출은 그대로
{
  const ev = c.extractEventPeriod("행사기간: 2026 . 6 . 5 .(금) ~ 6 . 28 .(일)");
  check("행사기간 추출", ev.festivalStart === "2026-06-05" && ev.festivalEnd === "2026-06-28", JSON.stringify(ev));
  const ko = c.extractEventPeriod("일시: 2026년 6월 13일(토) 오전 10시 ~ 오후 3시");
  check("한글 단일 행사일(침산 실측)", ko.festivalStart === "2026-06-13" && ko.festivalEnd === "2026-06-13", JSON.stringify(ko));
  const md = c.extractEventPeriod("■ 부스운영일시 : 2026년 6월 19일(금) ~ 21일(일) / 3일간 (오전 10시~21시)");
  check("한글 날짜 끝 일만 있는 범위(마두희 실측)", md.festivalStart === "2026-06-19" && md.festivalEnd === "2026-06-21", JSON.stringify(md));
  const mm = c.extractEventPeriod("행사 일시: 2026년 12월 30일(수) ~ 1월 2일(토)");
  check("한글 날짜 연도 넘김 범위", mm.festivalStart === "2026-12-30" && mm.festivalEnd === "2027-01-02", JSON.stringify(mm));
  const pdf = c.extractEventPeriod("m \t기 \t간 \t: \t2026. \t9. \t26.(토) \t~ \t2026. \t10. \t18.(일)");
  check("PDF 탭 구분 행사기간(비짓부산 실측)", pdf.festivalStart === "2026-09-26" && pdf.festivalEnd === "2026-10-18", JSON.stringify(pdf));
}

// 7) 참가자격 지역 판정(2026-12-11 포항 중앙상가 야시장 실측 — 신청서 우대 체크 항목을 지역 한정으로 오인하지 않음)
{
  const elig = [
    ["◦ 참가자격 ▪ 거주지 제한 없음 / 신청서: □ 포항시 거주 □ 청년창업", "nationwide"],
    ["사업장 소재지 제한 없음", "nationwide"],
    ["참가자격: 포항시에 주소를 둔 사업자만 신청 가능", "local_only"],
    // 2026-12-13 진해군항제 한시적 영업시설 공고문(실측) — 창원 우선, 그 외 지역 사업자도 신청 가능
    ["1) 개인사업자(6개월 이상 창원시 내 사업장 소재)에 우선 입점 자격 부여\n※ 단, 식당 업종은 1년 이상 창원시 내 사업장 소재\n2) 그 외 지역 개인 사업자 및 단체, 조합, 법인사업자 등", "unknown"],
    ["참가자격: 창원시 내 사업장 소재 업체에 한함", "local_only"],
    ["개인사업자에 우선 입점 자격을 부여(공고일\n기준 6개월 이상 대표자가 창원시 주민등록 등재 또는 6개월 이상 창원시 내 사업장\n소재 시)하며, 참가 규정에 동의하는 자는 신청서를 제출한다.", "unknown"],
    ["지역 업체를 우선 선정하며 체험 부스는 별도로 심사한다. 참가자격: 울산광역시 소재 업체만 신청 가능", "local_only"],
  ];
  for (const [t, e] of elig) {
    const r = c.detectEligibility(t, "경북");
    check(`참가자격 판정: ${t.slice(0, 24)}`, r.eligibilityCategory === e, r.eligibilityCategory);
  }
}

// 2026-12-13 플리모아 "M월 D일에 모집이 끝났어요" 연도 — 아직 오지 않은 마감일(행사 마지막 날)이 작년으로 저장되던 오류
{
  const notice = [
    // [문구 날짜, 재확인일, 기대 마감일]
    ["12월 13일", "2026-12-12", "2026-12-13"], // 실측: 신세계 프리미엄아울렛 부산점 라이프마켓(행사 12/11~12/13)
    ["12월 5일", "2026-12-04", "2026-12-05"],
    ["12월 1일", "2026-12-10", "2026-12-01"],
    ["12월 30일", "2027-01-03", "2026-12-30"],
    ["1월 2일", "2026-12-30", "2027-01-02"],
    ["3월 1일", "2026-12-13", "2026-03-01"],
  ];
  for (const [d, today, e] of notice) {
    const r = c.parseFleamoaRecruitState({ closedNotice: `이 공고는 ${d}에 모집이 끝났어요.` }, today).applyEnd;
    check(`플리모아 마감 문구 연도: ${d} (재확인 ${today})`, r === e, r);
  }
}

// 2026-12-14 해외 박람회·수출 상담회 제외 — 국내 판매·체험 부스 모집(국제 축제 포함)은 제외하지 않는다
{
  const target = [
    ["2027 보스턴 국제수산박람회 참가업체 모집 공고", true], // 실측: 통영시 eminwon
    ["2027 도쿄 국제식품박람회(FOODEX) 한국관 참가업체 모집", true],
    ["상하이 수출상담회 참가기업 모집", true],
    ["2026 안동국제탈춤페스티벌 플리마켓 판매부스 참가자 모집", false],
    ["부산국제수산엑스포 판매부스 참가업체 모집", false],
    ["제8회 선진리성 벚꽃축제 판매부스 참가자 모집", false],
    ["경주 크리스마스 페어 판매부스 모집", false],
    ["세계 음식 페스티벌 셀러 모집", false],
    ["미국 독립기념일 행사 푸드트럭 모집(평택 미군기지 인근)", false],
  ];
  for (const [t, overseas] of target) {
    const why = c.checkCollectTarget({ name: t, noticeType: "recruit" });
    check(`해외 박람회 제외: ${t.slice(0, 28)}`, /해외 박람회/.test(why || "") === overseas, why);
  }
}

// 2026-12-14 판정 문구 구분 — 가능 / 불가 / 가능 여부 미확인 / 포장 제품만 / 현장 제작 불가
{
  const { detectSaleTerms } = require("./somsatang-grade");
  const wording = [
    ["솜사탕 판매 가능", "somsatang", "allowed"],
    ["솜사탕 판매 불가", "somsatang", "excluded"],
    ["솜사탕 판매 가능 여부 미확인", "somsatang", "unknown"],
    ["솜사탕 판매 가능 여부는 주최 측 문의 필요", "somsatang", "unknown"],
    ["포장 제품만 판매 가능", "packaged", "allowed"],
    ["포장 제품만 판매 가능", "onsite", "prohibited"],
    ["현장 제작 불가", "onsite", "prohibited"],
    ["식품 가능 여부는 여전히 미확인", "food", "unknown"], // 실측: 2026-12-14 사람 메모가 식품 가능으로 읽혔던 문장
    ["식품 판매 가능 여부 미확인 / 먹거리 부스 모집", "food", "allowed"],
    ["모집 분야: 먹거리(디저트) · 솜사탕 허용 여부 미확인", "food", "allowed"],
    ["모집 분야: 먹거리(디저트) · 솜사탕 허용 여부 미확인", "somsatang", "unknown"],
    ["즉석조리 불가", "onsite", "prohibited"],
    ["현장 조리 가능 여부 확인 필요", "onsite", "unknown"],
    ["디저트류 등 포장된 완제품만 가능", "packaged", "allowed"],
    ["식품 판매 불가", "food", "prohibited"],
  ];
  for (const [t, k, e] of wording) {
    const r = detectSaleTerms(t)[k];
    check(`판정 문구: "${t}" ${k}`, r === e, r);
  }
}

console.log(fail ? `실패 ${fail}건` : "전부 통과");
process.exit(fail ? 1 : 0);
