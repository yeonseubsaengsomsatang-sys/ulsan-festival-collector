// somsatang-grade.js 회귀 시험 — node scripts/test-somsatang-grade.js (실패 시 종료 코드 1)
// 문구는 실제 수집 공고에서 옮긴 것(핀틀·플리마켓닷컴·울산MBC 공고문 등).
const assert = require("assert");
const { detectSaleTerms, gradeItem } = require("./somsatang-grade");

const T = (text) => detectSaleTerms(text);
const cases = [
  ["판매 제외: 키캡·키꾸·뽑기·솜사탕·헤어악세사리", { somsatang: "excluded" }],
  ["참여 제한: 대량 생산된 기성 공산품 참여 제한: 식음료", { food: "prohibited" }],
  ["제한 품목: 즉석 먹거리, 인형 품목", { onsite: "prohibited", food: "unknown" }],
  ["모집 대상은 즉석조리가 불가능한 품목입니다.", { onsite: "prohibited" }],
  ["간단한 먹거리 판매 가능, 전기 사용 불가", { food: "allowed", electricity: "none" }],
  ["✔ 디저트 · 먹거리 (관련 인허가 및 판매 기준 충족 품목)", { food: "allowed" }],
  ["디저트·먹거리 분야는 밀키트만 가능", { onsite: "prohibited", packaged: "allowed", food: "allowed" }],
  ["핸드메이드·사입 품목(단일 품목), 포장된 완제품 디저트·식품 가능", { packaged: "allowed", food: "allowed" }],
  ["모집 품목: 솜사탕, 팝콘 등 간식 판매 가능", { somsatang: "allowed" }],
  ["전기: 전기 지원은 어렵습니다.", { electricity: "none" }],
  ["전기(3kw), 가스, 오폐수 처리 등 조리를 위한 기본 제반시설 제공", { electricity: "provided" }],
  ["즉석 먹거리 판매 불가", { onsite: "prohibited", food: "unknown" }],
  ["트럭 내에서 직접 조리/판매하는 자, 필요 전력 자체 수급", { onsite: "allowed", electricity: "none" }],
  ["모집 지역: 지역 무관", { regionFree: true }],
  ["여성의류, 빈티지, 액세서리, 핸드메이드, 잡화", { food: "unknown", somsatang: "unknown" }],
  ["솜사탕 만들기 무료 체험 제공", { somsatang: "unknown" }],
  // 동성로 놀장 공식 신청 페이지 — "혐오식품 제외"는 식품 판매 불가가 아님(2026-12-10 오판 사례)
  ["모집분야: 지역특화·간편·글로벌·트렌드 먹거리, 디저트 등(혐오식품 제외)", { food: "allowed" }],
  ["단순 가열식품·기계생산품·주류 판매 금지", { food: "unknown" }],
  ["식음료 판매 불가", { food: "prohibited" }],
];
let fail = 0;
for (const [text, expect] of cases) {
  const got = T(text);
  for (const [k, v] of Object.entries(expect)) {
    if (got[k] !== v) {
      fail++;
      console.log(`FAIL "${text}" ${k}: 기대 ${v}, 실제 ${got[k]}`);
    }
  }
}

const TODAY = "2026-12-10";
const base = { name: "테스트 마켓 셀러 모집", region: "울산", noticeType: "recruit", status: "approved", applyEnd: "2026-12-20", applyMethod: "이메일" };
const g = (extra) => gradeItem({ ...base, ...extra }, TODAY).grade;
const gradeCases = [
  ["마감일 경과", { applyEnd: "2026-12-01" }, "closed"],
  ["타 지역 한정", { eligibilityCategory: "local_only", restrictedRegion: "부산광역시", eligibility: "부산광역시 소재 업체" }, "C"],
  ["울산 한정 + 솜사탕 명시", { eligibilityCategory: "local_only", restrictedRegion: "울산광역시", eligibility: "모집 품목: 솜사탕 판매 가능" }, "A+"],
  // 2026-12-10 3시간 작업: 디저트·먹거리 모집 분야가 명시되면 A(솜사탕 허용은 별도 확인), 솜사탕 허용까지 확인되면 A+
  ["디저트·먹거리 모집 분야 명시", { eligibility: "모집분야: 디저트·먹거리, 지역 무관" }, "A"],
  ["포장식품만 가능(현장 조리 불가)", { eligibility: "포장 완제품 디저트·식품 가능, 즉석조리 불가, 지역 무관" }, "A"],
  ["솜사탕 허용 + 현장 조리 불가", { eligibility: "솜사탕 판매 가능, 즉석조리 불가, 지역 무관" }, "A+"],
  ["식품 여부 미확인", { eligibility: "핸드메이드·잡화 모집, 지역 무관" }, "B"],
  ["디저트 모집이지만 지역 제한 미확인", { eligibility: "모집분야: 디저트·먹거리" }, "B"],
  ["솜사탕 제외", { eligibility: "판매 제외: 솜사탕 지역 무관" }, "C"],
  ["사람이 솜사탕 허용 확인", { eligibility: "지역 무관", somsatangManual: { somsatangConfirmed: true, note: "주최 측 전화 확인", checkedAt: TODAY } }, "A+"],
  ["모음 사이트 글(review)", { noticeType: "review", eligibility: "솜사탕 판매 가능, 지역 무관" }, "B"],
  ["사람이 사업 목적 불일치 확인", { somsatangManual: { grade: "C", note: "케이터링 주문" } }, "C"],
  ["수집 대상 아님", { outOfScope: "일자리 모집" }, "excluded"],
  ["중복 공고", { duplicateOf: "gh-x" }, "excluded"],
  ["상시 모집 + 솜사탕 + 지역 무관", { applyEnd: null, recruitStatus: "open", eligibility: "솜사탕 판매 가능, 지역 무관" }, "A+"],
  ["구글폼 응답 마감", { applyLinkStatus: "form_closed", eligibility: "솜사탕 판매 가능, 지역 무관" }, "closed"],
  ["신청 링크 열리지 않음", { applyLinkStatus: "error:HTTP 404", eligibility: "솜사탕 판매 가능, 지역 무관" }, "B"],
  ["혐오식품 제외 문구(동성로 놀장)", { eligibility: "먹거리 판매가 가능한 소상공인, 디저트 등(혐오식품 제외)" }, "B"],
  // 2026-12-10(운영 방향 전환): 확인 안 된 사업자 조건은 충족으로 가정하지 않음, 모집 시작 전은 A가 아님
  // 2026-12-10(사용자 확정 조건: 푸드트럭 미보유·영업신고·생산물배상보험·보건증 보유·울산 북구)
  ["푸드트럭 필수(간절곶)", { name: "2027 간절곶 해맞이 푸드트럭 공모", eligibility: "울산광역시 내 영업신고된 푸드트럭, 디저트·먹거리 모집, 지역 무관" }, "C"],
  ["트럭공고 푸드트럭 모집", { name: "아파트 행사", boothType: "푸드트럭", eligibility: "지역 무관" }, "C"],
  ["복합 모집(푸드트럭+판매부스)", { name: "축제 푸드트럭 및 판매부스 모집", boothType: "푸드트럭", eligibility: "먹거리 판매 가능, 지역 무관" }, "B"],
  ["울산 북구 한정 — 소재지 해당", { eligibilityCategory: "local_only", restrictedRegion: "북구", eligibility: "북구 소재 업체, 디저트·먹거리 모집" }, "A"],
  ["울산 남구 한정 — 소재지 아님", { eligibilityCategory: "local_only", restrictedRegion: "남구", eligibility: "남구 소재 업체, 디저트·먹거리 모집" }, "C"],
  ["휴게음식점 영업신고 요구 — 세부 업종 미확인", { eligibility: "휴게음식점 영업신고 업체, 디저트·먹거리 모집, 지역 무관" }, "B"],
  ["음식물배상책임보험만 요구 — 종류 확인", { eligibility: "음식물배상 책임보험 가입자, 디저트·먹거리 모집, 지역 무관" }, "B"],
  ["생산물배상책임보험·보건증 요구 — 보유", { eligibility: "생산물 배상책임보험 가입, 보건증 제출, 디저트·먹거리 모집, 지역 무관" }, "A"],
  ["운영 경력 2년 조건 — 행사 경력 12년으로 충족", { eligibility: "운영경력 2년이상, 디저트·먹거리 모집, 지역 무관" }, "A"],
  ["운영 경력 15년 조건 — 12년이라 미충족", { eligibility: "운영경력 15년 이상, 디저트·먹거리 모집, 지역 무관" }, "B"],
  ["식품 영업신고 서류 요구(동성로 놀장 신청 서류) — 보유", { applyMethod: "신청서·사업자등록증·영업신고 서류 업로드", eligibility: "디저트·먹거리 모집, 지역 무관" }, "A"],
  ["모집 시작 전", { applyStart: "2026-12-16", eligibility: "디저트·먹거리 모집, 지역 무관" }, "B"],
  ["마감일 없음 + 상시 모집 아님", { applyEnd: null, recruitStatus: "unknown", eligibility: "디저트·먹거리 모집, 지역 무관" }, "B"],
];
for (const [label, extra, want] of gradeCases) {
  const got = g(extra);
  if (got !== want) {
    fail++;
    console.log(`FAIL 등급 [${label}] 기대 ${want}, 실제 ${got} — ${gradeItem({ ...base, ...extra }, TODAY).note}`);
  }
}
// 2026-12-15: 참가비 확인 여부 — 문의 전화번호·"원문 미기재"는 금액이 아니다
const feeCases = [
  ["문의 전화번호만", "연간계약금·회차별 참가비: 운영사무국 문의(010-9351-7702)", false],
  ["원문 미기재 + 전화번호", "참가비 원문 미기재 — 부스신청서 참조·운영사무국 문의(010-9351-7702)", false],
  ["금액 + 전화번호", "A구역 부스1개 39만원 — 문의 010-9351-7702", true],
  ["무료", "무료", true],
  ["금액 표기 없음", "신청서에 금액 표기 없음 — 확정 연락 시 안내(입금 후 확정)", false],
  ["입점비 없음 · 수수료", "입점비 없음 · 수수료 매출 5%", true],
  ["수수료 베이스(요율 없음)", "수수료 베이스", false],
  ["원문 확인만", "입점비 원문 확인", false],
];
for (const [label, fee, want] of feeCases) {
  const got = gradeItem({ ...base, fee }, TODAY).profit.has.fee;
  if (got !== want) {
    fail++;
    console.log(`FAIL 참가비 [${label}] 기대 ${want}, 실제 ${got}`);
  }
}
console.log(fail ? `실패 ${fail}건` : `통과 (판매 조건 ${cases.length}건, 등급 ${gradeCases.length}건, 참가비 ${feeCases.length}건)`);
process.exit(fail ? 1 : 0);
