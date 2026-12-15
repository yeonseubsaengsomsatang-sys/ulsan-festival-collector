// 2026-12-10 신설(요청사항 — 솜사탕연구소 참가 가능성 등급 자동 분류): 공고 하나를 A·B·C·마감으로 나눈다.
// collect.js가 매 실행 저장 직전에 전체 공고(신규+기존)에 gradeAll()을 돌려, 모집기간·참가자격이 바뀌면 등급도 같이 바뀐다.
//
// 판정 원칙(추측 금지 — 원문 문구가 있을 때만 확정, 나머지는 B와 그 이유). 2026-12-10 3시간 작업에서 A+/A로 나누고 "제외"를 따로 뺐다.
//   제외 — 수집 대상 아님(outOfScope)·중복(duplicateOf)·일반 소식 — 등급 집계에 넣지 않는다
//   마감 — 모집 마감일 경과·모집 종료 확인·행사 종료·신청 폼 응답 마감, 또는 사람이 원문으로 마감 확인(somsatangManual.grade "closed")
//   C    — 울산 사업자가 신청할 수 없는 지역 제한, 솜사탕 판매 제외 명시, 식품 판매 불가,
//          또는 사람이 원문으로 사업 목적과 맞지 않다고 확인(somsatangManual.grade "C")
//   A+   — 공통 조건 + 솜사탕 판매·체험이 원문에 허용(또는 사람이 주최 측에 확인 — somsatangManual.somsatangConfirmed)
//   A    — 공통 조건 + 디저트·먹거리·포장식품 등 관련 모집 분야 명시. 솜사탕 허용 여부는 별도 확인 필요(판매 확정 아님)
//          공통 조건: 확인된 모집공고 원문(recruit)·지금 모집 중·울산 사업자 신청 가능·신청방법 확인(링크 오류 없음)
//   B    — 그 밖의 전부. 무엇이 확인되지 않았는지 이유를 함께 남긴다.
//   포장 솜사탕/현장 제조는 등급을 막지 않고 note에 따로 적는다(현장 조리 불가 → "포장 솜사탕만 가능 여부 확인").
//
// 식품 관련 구분(saleTerms): food(식품 판매)·packaged(포장식품)·onsite(현장 조리·제조)·somsatang(솜사탕 언급)·
// electricity(전기)·regionFree(지역 무관) — 값은 "allowed"/"prohibited"/"unknown"(somsatang은 "allowed"/"excluded"/"unknown",
// electricity는 "provided"/"none"/"unknown", regionFree는 true/false). 근거 문구(evidence)를 함께 저장한다.

const CLAUSE = "[^.\\n。!?]"; // 한 문장(줄) 안에서만 문맥을 본다

const re = (s, flags = "") => new RegExp(s.replace(/C\{(\d+)\}/g, (_, n) => `${CLAUSE}{0,${n}}`), flags);

const PATTERNS = {
  // 솜사탕: 제외가 먼저(같은 문장에 판매 제외·불가·금지)
  somsatangExcluded: re("(?:판매\\s*)?(?:제외|불가|금지|제한)C{30}솜사탕|솜사탕C{12}(?:제외|불가|금지|제한)"),
  somsatangAllowed: re("(?:모집|판매|가능|품목|메뉴|분야)C{25}솜사탕|솜사탕C{20}(?:가능|모집|판매|환영)"),
  // 현장 조리·제조
  onsiteProhibited: re(
    "즉석\\s*(?:조리|먹거리|식품)C{15}(?:불가|금지|제한|안\\s*됨)|즉석\\s*조리가?\\s*불가능|(?:제한|금지)\\s*품목\\s*[:：]?C{10}즉석|현장\\s*(?:조리|제조|제작)C{10}(?:불가|금지)|조리\\s*(?:불가|금지)|밀키트만|포장\\s*완제품만|완제품만|포장(?:된|한)?\\s*(?:제품|식품|상품)만"
  ),
  onsiteAllowed: re("(?:현장|직접|즉석)\\s*(?:조리|제조)C{12}(?:가능|하는\\s*자|판매)|트럭\\s*내에서\\s*직접\\s*조리|조리\\s*가능"),
  // 포장식품
  packagedAllowed: re("(?:포장|완제품|밀키트|가공\\s*식품)C{15}(?:가능|허용|모집)|밀키트만\\s*가능|포장\\s*완제품|포장(?:된|한)?\\s*(?:제품|식품|상품)만"),
  packagedProhibited: re("(?:포장|완제품|가공)\\s*(?:식품|제품)?C{8}(?:불가|금지)"),
  // 식품 판매 전체 — 즉석·조리 수식어가 붙은 금지는 현장 조리 금지로만 본다
  foodProhibited: re(
    "(?<!즉석\\s?)(?<![가-힣])(?:식음료|먹거리|음식|식품|식음)\\s*(?:판매\\s*)?(?:참여\\s*)?(?:불가|금지|제외)|참여\\s*제한\\s*[:：]?\\s*식음료|(?:판매\\s*)?제외\\s*품목\\s*[:：]?C{10}(?:식음료|먹거리|식품)"
  ),
  foodAllowed: re(
    "(?:먹거리|식품|디저트|음식|식음료|간식|베이커리|수제청|밀키트|푸드)C{15}(?:가능|모집|판매자|환영|부스)|(?:모집\\s*(?:분야|품목|대상)|판매\\s*품목)C{40}(?:먹거리|식품|디저트|간식|음식)|먹거리\\s*판매가\\s*가능한|먹거리\\s*부스|푸드\\s*트럭|음식판매자동차|(?:디저트|먹거리|간식)\\s*[·,/]\\s*(?:먹거리|디저트|간식|식품)"
  ),
  electricityNone: re("전기C{12}(?:불가|어렵|없음|되지\\s*않|미제공|제공\\s*안)|필요\\s*전력\\s*자체\\s*수급|자가\\s*발전|발전기\\s*(?:자체|지참)"),
  electricityProvided: re("전기C{8}(?:제공|지원|사용\\s*가능)|전기\\s*\\(\\s*\\d+\\s*k?w\\s*\\)", "i"),
  regionFree: re("지역\\s*(?:무관|제한\\s*없)|전국\\s*(?:누구나|셀러|단위|에서\\s*모이)|누구나\\s*(?:참여|신청)\\s*가능|지역\\s*제한\\s*문구\\s*없"),
};

function firstMatch(pattern, text) {
  const m = pattern.exec(text);
  return m ? m[0].replace(/\s+/g, " ").trim().slice(0, 60) : null;
}

// 원문(또는 저장된 칸) 글에서 판매 조건 근거를 찾는다. 금지·제외 문구가 허용 문구보다 우선한다.
// 2026-12-14(요청사항 — 판정 문구 구분): "솜사탕 판매 가능 여부 미확인"·"식품 가능 여부는 확인 필요"처럼 여부를 모른다는 문장을
// "가능"·"불가" 근거로 읽지 않게 먼저 지운다(실측: 사람 메모 "식품 가능 여부는 여전히 미확인"이 식품 가능으로 판정됨).
// 같은 구절(/·|줄바꿈·마침표를 넘지 않는 25자 안)만 지우므로 앞뒤의 실제 허용·금지 문구는 그대로 남는다.
const UNCERTAIN_CLAUSE_RE =
  /[^/|·\n.]{0,25}?(?:가능|허용|불가|금지)\s*(?:여부|한지|할지|인지)(?:는|가|도|를)?\s*[^/|·\n.]{0,10}?(?:미확인|확인\s*(?:필요|안\s*됨|되지\s*않|전|중)|불명|미정|문의(?:\s*필요)?|알\s*수\s*없|모름|표기\s*없)/g;
const neutralizeUncertain = (text) => text.replace(UNCERTAIN_CLAUSE_RE, " [미확인] ");
function detectSaleTerms(text) {
  const t = neutralizeUncertain(text || "");
  const ev = {};
  const pick = (key, pairs, fallback) => {
    for (const [value, pattern] of pairs) {
      const hit = firstMatch(pattern, t);
      if (hit) {
        ev[key] = hit;
        return value;
      }
    }
    return fallback;
  };
  const terms = {
    somsatang: pick("somsatang", [["excluded", PATTERNS.somsatangExcluded], ["allowed", PATTERNS.somsatangAllowed]], "unknown"),
    onsite: pick("onsite", [["prohibited", PATTERNS.onsiteProhibited], ["allowed", PATTERNS.onsiteAllowed]], "unknown"),
    packaged: pick("packaged", [["prohibited", PATTERNS.packagedProhibited], ["allowed", PATTERNS.packagedAllowed]], "unknown"),
    food: pick("food", [["prohibited", PATTERNS.foodProhibited], ["allowed", PATTERNS.foodAllowed]], "unknown"),
    electricity: pick("electricity", [["none", PATTERNS.electricityNone], ["provided", PATTERNS.electricityProvided]], "unknown"),
    regionFree: !!pick("regionFree", [[true, PATTERNS.regionFree]], false),
  };
  // 포장식품이 가능하면 식품 판매 자체는 가능(현장 조리만 제한일 수 있음)
  if (terms.food === "unknown" && terms.packaged === "allowed") terms.food = "allowed";
  return { ...terms, evidence: ev };
}

// 두 근거를 합친다: 금지·제외 > 허용 > 미확인
const RANK = { prohibited: 3, excluded: 3, none: 3, allowed: 2, provided: 2, unknown: 0 };
function mergeTerms(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = { evidence: { ...(b.evidence || {}), ...(a.evidence || {}) } };
  for (const k of ["somsatang", "onsite", "packaged", "food", "electricity"]) {
    const [x, y] = [a[k] || "unknown", b[k] || "unknown"];
    out[k] = (RANK[x] || 0) >= (RANK[y] || 0) ? x : y;
    if (out[k] === y && b.evidence && b.evidence[k]) out.evidence[k] = b.evidence[k];
  }
  out.regionFree = !!(a.regionFree || b.regionFree);
  return out;
}

const ULSAN_WHOLE_RE = /^울산(?:광역시|시)?$/;
const ULSAN_DISTRICT_RE = /^(?:울산\s*)?(?:울산광역시\s*)?(?:중구|남구|동구|북구|울주군?)$/;
// 울산 사업자 신청 가능 여부: "yes"/"no"/"unknown" + 이유
function ulsanApplicability(item, terms) {
  const rr = (item.restrictedRegion || "").trim();
  if (item.eligibilityCategory === "local_only" && rr) {
    const parts = rr.split(/[·,/]|및/).map((s) => s.trim()).filter(Boolean);
    if (parts.some((p) => ULSAN_WHOLE_RE.test(p))) return { value: "yes", why: `참가자격 울산 한정(${rr})` };
    if (item.region === "울산" && parts.some((p) => ULSAN_DISTRICT_RE.test(p))) {
      // 2026-12-10: 사업자 소재지 확정(울산 북구) — 북구 한정이면 신청 가능, 다른 구·군 한정이면 불가.
      const district = BUSINESS_PROFILE.businessDistrict;
      if (!district) return { value: "unknown", why: `참가자격 울산 ${rr} 한정 — 사업장 소재 구·군 확인 필요` };
      return parts.some((p) => p.replace(/^울산(?:광역시)?\s*/, "") === district)
        ? { value: "yes", why: `참가자격 울산 ${rr} 한정 — 사업장 소재지(${district}) 해당` }
        : { value: "no", why: `참가자격 울산 ${rr} 한정 — 사업장 소재지 ${district}라 해당 없음` };
    }
    return { value: "no", why: `참가자격 ${rr} 한정(원문: "${(item.eligibility || rr).slice(0, 40)}")` };
  }
  if (item.eligibilityCategory === "nationwide") return { value: "yes", why: "참가자격 전국(원문 근거 있음)" };
  if (terms && terms.regionFree) return { value: "yes", why: `지역 제한 없음(원문: "${(terms.evidence.regionFree || "").slice(0, 30)}")` };
  return { value: "unknown", why: "참가자격(지역 제한) 미확인" };
}

// 공고에 저장된 글 칸을 모은다(상세 원문 근거 item.saleTerms가 있으면 그것과 합친다).
// somsatangNote(이 모듈이 쓰는 칸)·사람 판정 메모(somsatangManual.note)는 넣지 않는다 — 판정 문장("솜사탕 판매 모집 아님")을
// 원문 근거로 잘못 읽지 않게.
function storedText(item) {
  return [item.name, item.boothType, item.eligibility, item.fee, item.facilities, item.applyMethod, item.memo]
    .filter(Boolean)
    .join("\n");
}

// ---- 2026-12-10(운영 방향 전환 — 수익형 행사 정보) ----
// 사업자 조건: data/business_profile.json의 값과 공고의 참가 조건을 비교한다. 값이 null(확인 안 됨)이면 충족으로 가정하지 않는다.
let BUSINESS_PROFILE = {};
try {
  BUSINESS_PROFILE = JSON.parse(require("fs").readFileSync(require("path").join(__dirname, "..", "data", "business_profile.json"), "utf8"));
} catch {
  BUSINESS_PROFILE = {};
}
// 2026-12-10(사용자 확정 조건 반영): 사업자등록·식품 영업신고·생산물배상책임보험·보건증 보유, 푸드트럭 미보유, 경력 미확인.
// 푸드트럭은 아래 foodTruckNeed()에서 따로 판단한다(필수면 C, 다른 부스 분야도 모집하면 그 분야로 B 판단).
const BIZ_CONDITIONS = [
  { key: "eventExperienceYears", label: "운영·행사 경력", re: /운영\s*경력\s*(\d+)\s*년|경력\s*(\d+)\s*년\s*이상|행사\s*참여\s*경력/ },
  { key: "hasFoodBusinessReport", label: "식품 영업신고(허가)", re: /영업\s*신고\s*(?:증|서류)|식품\s*(?:영업|위생)\s*(?:신고|허가)/ },
  // 영업신고증은 보유했지만 세부 업종·유효기간은 미확인 — 공고가 특정 업종·허가를 요구하면 임의로 판단하지 않고 확인 필요로 둔다.
  { key: "foodBusinessReportDetail", label: "영업신고 세부 업종 일치 여부", re: /휴게음식점|일반음식점|즉석\s*판매\s*제조\s*가공업|제과점\s*영업|한시적\s*영업\s*(?:허가|신고)/ },
  { key: "hasProductLiabilityInsurance", label: "생산물배상책임보험", re: /생산물\s*배상\s*책임\s*보험/ },
  { key: "foodLiabilityInsuranceType", label: "보험 종류 일치 여부(원문은 음식물배상책임보험 — 보유 보험은 생산물배상책임보험)", re: /음식물\s*배상\s*책임\s*보험/ },
  { key: "hasHealthCertificate", label: "보건증(건강진단결과서)", re: /보건증|건강\s*진단\s*결과서/ },
];
function bizConditionGaps(text) {
  const gaps = [];
  for (const c of BIZ_CONDITIONS) {
    const m = c.re.exec(text || "");
    if (!m) continue;
    const v = BUSINESS_PROFILE[c.key];
    if (c.key === "eventExperienceYears") {
      const need = Number(m[1] || m[2]) || 1;
      if (typeof v === "number" ? v < need : true) gaps.push(`${c.label}${m[1] || m[2] ? ` ${need}년 이상` : ""}("${m[0]}")`);
    } else if (c.key === "foodLiabilityInsuranceType") {
      // 같은 문장에 생산물배상책임보험도 허용("or")되면 보유 보험으로 충족
      if (!(BUSINESS_PROFILE.hasProductLiabilityInsurance === true && /생산물\s*배상/.test(text))) gaps.push(`${c.label}("${m[0]}")`);
    } else if (v !== true && !(typeof v === "string" && v)) {
      gaps.push(`${c.label}("${m[0]}")${v === false ? " — 미보유" : ""}`);
    }
  }
  return gaps;
}
// 푸드트럭: required = 푸드트럭(음식판매자동차)으로 참가해야 하는 모집, alternative = 같은 공고가 일반 판매·체험·먹거리 부스나
// 플리마켓 셀러도 모집함(이름·참가 자격·부스 유형 칸 기준 — 트럭공고 메모의 "행사에 프리마켓 30팀" 같은 행사 소개는 보지 않는다).
const FOOD_TRUCK_REQ_RE = /영업신고된\s*푸드트럭|푸드트럭(?:을)?\s*보유|음식판매자동차|푸드트럭\s*(?:영업|운영)\s*(?:허가|신고|자|권)|트럭\s*내에서\s*직접\s*조리|푸드\s*트럭\s*(?:운영자|영업자|입점|참가자)?\s*(?:모집|공모)|푸드카|커피차/;
const BOOTH_ALT_RE = /판매\s*부스|체험\s*부스|먹거리\s*부스|홍보\s*부스|부스\s*(?:운영자|참가|참여)|플리마켓|프리마켓|플마|셀러|장터|판매자\s*모집|판매업체/;
function foodTruckNeed(item) {
  const head = [item.name, item.eligibility, item.boothType].filter(Boolean).join(" ");
  const required = FOOD_TRUCK_REQ_RE.test(`${head} ${item.memo || ""}`) || /푸드\s*트럭/.test(item.boothType || "");
  const alternative = BOOTH_ALT_RE.test([item.name, item.eligibility].filter(Boolean).join(" ")) || /부스|셀러|플리마켓|프리마켓/.test((item.boothType || "").replace(/푸드\s*트럭/g, ""));
  return { required, alternative };
}
// 모집 상태 4단계(원문 기준): before 모집 시작 전 / open 모집 중 / unknown 모집 여부 미확인 / closed 모집 마감
// 마감일이 없는 공고는 원문에서 상시 모집이 확인된 모집공고(recruit + recruitStatus open)만 모집 중으로 본다.
function recruitPhase(item, today, closed) {
  if (closed) return "closed";
  if (item.applyStart && item.applyStart > today) return "before";
  if (item.applyEnd && item.applyEnd >= today) return "open";
  if (!item.applyEnd && item.noticeType === "recruit" && item.recruitStatus === "open") return "open";
  return "unknown";
}
// 판매 방식 6종: allowed(원문 허용) / likely(해당 분야 모집 확인 — 솜사탕 자체는 미확인) / prohibited / unknown
function saleModes(terms, text) {
  const no = terms.somsatang === "excluded" || terms.food === "prohibited";
  const somsatang = terms.somsatang === "allowed";
  const onsite = no || terms.onsite === "prohibited" ? "prohibited" : somsatang && terms.onsite === "allowed" ? "allowed" : terms.onsite === "allowed" ? "likely" : "unknown";
  const packaged = no || terms.packaged === "prohibited" ? "prohibited" : somsatang && terms.packaged === "allowed" ? "allowed" : somsatang || terms.packaged === "allowed" || terms.food === "allowed" ? "likely" : "unknown";
  const experience = terms.somsatang === "excluded" ? "prohibited" : /솜사탕\s*(?:만들기\s*)?체험/.test(text) ? "allowed" : /체험\s*(?:부스|프로그램|셀러|팀|분야)|키즈\s*[·/]?\s*체험|어린이\s*체험/.test(text) ? "likely" : "unknown";
  return {
    onsiteCharacter: onsite,
    onsitePlain: onsite,
    packaged,
    experience,
    catering: /케이터링|출장\s*(?:행사|이벤트)/.test(text) ? "likely" : "unknown",
    vending: /자판기/.test(text) ? "likely" : "unknown",
  };
}
// 금액(원·%)·무료·"참가비/입점비/수수료 없음"이 있으면 확인, "금액 표기 없음·미기재·미정·추후·문의"뿐이면 미확인
// (실측 — 황리단길 "신청서에 금액 표기 없음"의 '없음'이 참가비 없음으로 잡혔음).
function hasConfirmedFee(fee) {
  if (!fee || /^참가비 원문 미기재/.test(fee)) return false;
  const t = fee.replace(/0\d{1,2}[-.\s]?\d{3,4}[-.\s]?\d{4}/g, "");
  if (/\d[\d,.]*\s*(?:만\s*|천\s*)?원|\d+(?:\.\d+)?\s*%|무료|(?:참가비|입점비|부스비|수수료|비용)\s*(?:은\s*|는\s*)?없음/.test(t)) return true;
  // 요율 없는 "수수료 베이스"는 손익분기점을 계산할 수 없어 미확인으로 둔다.
  if (/미기재|표기\s*없음|미정|추후|문의|원문 확인|수수료\s*베이스/.test(t)) return false;
  return /\d|무료|없음|수수료/.test(t);
}
// 수익성 판단에 필요한 정보(원문에 있는 값만): 참가비·행사기간·운영시간·장소·실내외·전기·테이블/텐트·방문객 수
function profitInfo(item, terms, text) {
  const has = {
    // 2026-12-15: 문의 전화번호 숫자를 금액으로 보지 않는다(실측 — 동성로 놀장 연간 먹거리 "운영사무국 문의(010-…)"가 참가비 확인으로 잡힘).
    fee: hasConfirmedFee(item.fee),
    period: !!item.festivalStart,
    hours: /\d{1,2}\s*[:시]\s*\d{0,2}\s*[~∼-]\s*\d{1,2}\s*[:시]|운영\s*시간/.test(text),
    place: !!item.venue,
    indoorOutdoor: /실내|실외|야외|옥외|옥상/.test(text),
    electricity: terms.electricity !== "unknown",
    equipment: /테이블|텐트|천막|캐노피|파라솔|매대|부스\s*\d+\s*[m×x]/i.test(text),
    visitors: /(?:방문객|관람객|유동\s*인구|방문\s*인원)[^.\n]{0,20}\d/.test(text),
  };
  const missing = [];
  if (!has.fee) missing.push("참가비");
  if (!has.period) missing.push("행사기간");
  if (!has.hours) missing.push("운영시간");
  if (!has.electricity) missing.push("전기");
  return { has, ready: has.fee && has.period && has.hours, status: has.fee ? (missing.length ? `일부 정보 부족(${missing.join("·")})` : "검토 가능") : "수익성 판단 보류(참가비 미확인)" };
}
const KIDS_RE = /어린이|가족|키즈|아이와|유아|아동|패밀리|베이비페어/;
// 2026-12-10: 수집 지역의 대표 관광지 지명도 관광지로 본다(경주 황리단길·보문, 해운대·광안리·블루라인파크, 울산 대왕암·간절곶, 청도 프로방스).
const TOURIST_RE = /관광지|관광객|해수욕장|테마파크|리조트|관광단지|관광|휴양림|빛축제|해맞이|황리단길|보문단지|블루라인\s*파크|해운대|광안리|대왕암|간절곶|프로방스/;
const REGULAR_RE = /매주|매월|격주|정기|상시|연간\s*계약|시즌|월\s*단위|매\s*주말/;

function isClosedByDate(item, today) {
  if (item.applyEnd) return item.applyEnd < today;
  if (item.recruitStatus === "closed") return true;
  if (item.festivalEnd && item.festivalEnd < today) return true;
  return false;
}

function gradeItem(item, today) {
  const terms = mergeTerms(item.saleTerms || null, detectSaleTerms(storedText(item)));
  const ulsan = ulsanApplicability(item, terms);
  const manual = item.somsatangManual || {};
  const reasons = [];
  const facts = [];

  const termLabel = {
    food: { allowed: "식품 판매 가능", prohibited: "식품 판매 불가" },
    packaged: { allowed: "포장식품 가능", prohibited: "포장식품 불가" },
    onsite: { allowed: "현장 조리·제조 가능", prohibited: "현장 조리·제조 불가" },
    electricity: { provided: "전기 제공", none: "전기 없음(자체 수급)" },
  };
  for (const k of ["food", "packaged", "onsite", "electricity"]) {
    const v = terms[k];
    if (termLabel[k][v]) facts.push(`${termLabel[k][v]}${terms.evidence[k] ? `("${terms.evidence[k]}")` : ""}`);
  }
  if (terms.somsatang === "allowed") facts.push(`솜사탕 언급("${terms.evidence.somsatang}")`);

  let grade;
  if (item.outOfScope || item.duplicateOf || item.noticeType === "general") {
    // 2026-12-10(3시간 작업): 수집 대상 아님·중복은 C가 아니라 "제외" — 예전엔 C로 세어 C가 332건으로 부풀었다.
    grade = "excluded";
    reasons.push(
      item.duplicateOf ? `중복(같은 공고 ${item.duplicateOf})` : item.outOfScope ? `수집 대상 아님(${item.outOfScope})` : "부스 모집이 아닌 일반 소식"
    );
  } else if (manual.grade === "closed" || isClosedByDate(item, today) || item.applyLinkStatus === "form_closed") {
    grade = "closed";
    reasons.push(
      item.applyLinkStatus === "form_closed"
        ? `신청 폼이 응답을 받지 않음(${item.applyLinkCheckedAt || "-"} 확인)`
        : manual.grade === "closed"
        ? "원문 확인 결과 모집 종료"
        : item.applyEnd
          ? `모집 마감(${item.applyEnd})`
          : item.recruitStatus === "closed"
            ? "모집 종료 표시"
            : `행사 종료(${item.festivalEnd})`
    );
  } else if (ulsan.value === "no") {
    grade = "C";
    reasons.push(`울산 사업자 신청 불가 — ${ulsan.why}`);
  } else if (terms.somsatang === "excluded") {
    grade = "C";
    reasons.push(`솜사탕 판매 제외 명시("${terms.evidence.somsatang}")`);
  } else if (terms.food === "prohibited") {
    grade = "C";
    reasons.push(`식품 판매 불가("${terms.evidence.food}")`);
  } else if (foodTruckNeed(item).required && !foodTruckNeed(item).alternative && BUSINESS_PROFILE.hasFoodTruck === false) {
    grade = "C";
    reasons.push("푸드트럭으로만 참가하는 모집 — 솜사탕연구소 푸드트럭 미보유");
  } else if (manual.grade === "C") {
    grade = "C";
    reasons.push("원문 확인 결과 사업 목적과 맞지 않음");
  } else {
    // 2026-12-10(3시간 작업 — 요청사항: A 기준이 너무 엄격) A+/A/B로 나눈다. 공통 조건이 하나라도 빠지면 B와 그 이유.
    //   A+ : 공통 조건 + 솜사탕 판매·체험이 원문에 허용(또는 사람이 주최 측에 확인)
    //   A  : 공통 조건 + 디저트·먹거리·포장식품 등 관련 모집 분야 명시 — 솜사탕 허용 여부는 별도 확인 필요(판매 확정 아님)
    //   공통 조건: 확인된 모집공고 원문(recruit) · 지금 모집 중 · 울산 사업자 신청 가능 · 신청방법 확인(링크 오류 없음)
    const phase = recruitPhase(item, today, false);
    const common = [];
    if (item.noticeType !== "recruit") common.push("모집공고 원문 확인 전(모음 사이트·SNS 등 — 원문 확인 제한)");
    if (phase === "before") common.push(`모집 시작 전(${item.applyStart}부터)`);
    else if (phase !== "open") common.push("모집 여부 미확인(마감일·상시 모집 표기 없음)");
    // 2026-12-10(운영 방향 전환): 확인되지 않은 사업자 조건(푸드트럭·경력·식품 영업신고)은 충족으로 가정하지 않는다.
    for (const gap of bizConditionGaps(storedText(item))) common.push(`사업자 조건 확인 필요: ${gap}`);
    const truck = foodTruckNeed(item);
    if (truck.required && truck.alternative && BUSINESS_PROFILE.hasFoodTruck === false) {
      common.push("복합 모집 — 푸드트럭 분야는 참가 불가, 일반 판매·체험·먹거리 부스(셀러) 분야로 참가 가능한지 확인 필요");
    }
    if (ulsan.value !== "yes") common.push(ulsan.why);
    if (!(item.applyMethod || item.applyLink)) common.push("신청방법 미확인");
    if (/^error/.test(item.applyLinkStatus || "")) common.push(`신청 링크가 열리지 않음(${item.applyLinkStatus.replace(/^error:?/, "")}, ${item.applyLinkCheckedAt || "-"})`);
    const somsatangOk = terms.somsatang === "allowed" || manual.somsatangConfirmed === true;
    const foodField = terms.food === "allowed" || terms.packaged === "allowed";
    if (!somsatangOk && !foodField) common.push("식품(솜사탕) 판매 가능 여부 미확인");
    // 판매 방식 안내(등급을 막지는 않음): 포장 솜사탕 / 현장 제조 구분, 푸드트럭·전기
    const mode = [];
    if (terms.onsite === "prohibited") mode.push("현장 제조 불가 — 포장 솜사탕만 가능 여부 확인");
    else if (terms.onsite === "allowed") mode.push("현장 조리·제조 가능(원문)");
    if (terms.packaged === "allowed") mode.push("포장식품 가능(원문)");
    if (/푸드\s*트럭|음식판매자동차/.test(item.boothType || "") && !/부스/.test(item.boothType || "")) mode.push("푸드트럭 차량·영업신고 필요");
    if (terms.electricity === "none") mode.push("전기 없음 — 솜사탕 기계 전원 자체 준비");
    if (item.applyLinkStatus === "login") mode.push("신청 폼·원문이 로그인 필요 — 응답 가능 여부는 직접 확인");
    if (common.length) {
      grade = "B";
      reasons.push(...common);
      if (!somsatangOk && foodField) reasons.push("식품 판매 모집은 확인됐지만 솜사탕 품목 허용 여부는 미확인");
    } else if (somsatangOk) {
      grade = "A+";
      reasons.push(
        terms.somsatang === "allowed" ? `솜사탕 판매·체험 허용(원문: "${terms.evidence.somsatang}")` : `솜사탕 허용 — 사람이 주최 측에 확인(${manual.checkedAt || "-"})`
      );
    } else {
      grade = "A";
      reasons.push("관련 모집 분야(디저트·먹거리·포장식품) 명시 — 솜사탕 판매 허용 여부는 주최 측 문의 필요(판매 확정 아님)");
    }
    reasons.push(...mode);
  }

  const head = grade === "B" ? "추가 확인: " : "";
  const parts = [`${head}${reasons.join(" / ")}`];
  if (facts.length) parts.push(`원문 근거: ${facts.join(", ")}`);
  if (manual.note) parts.push(`사람 확인(${manual.checkedAt || "-"}): ${manual.note}`);
  const text = storedText(item);
  return {
    grade,
    note: parts.filter((p) => p && p !== head).join(" · "),
    ulsanApplicable: ulsan.value,
    saleTerms: terms,
    phase: grade === "excluded" ? null : recruitPhase(item, today, grade === "closed"),
    saleModes: saleModes(terms, text),
    profit: profitInfo(item, terms, text),
    kidsFamily: KIDS_RE.test(text),
    tourist: TOURIST_RE.test(text),
    regular: REGULAR_RE.test(text),
  };
}

// 전체 공고 등급 갱신. 값이 바뀐 공고만 somsatangCheckedAt을 오늘로 바꾼다(바뀐 건수 반환).
function gradeAll(items, today) {
  let changed = 0;
  for (const item of items) {
    const r = gradeItem(item, today);
    const before = `${item.somsatangGrade}|${item.somsatangNote}`;
    item.somsatangGrade = r.grade;
    item.somsatangNote = r.note;
    item.ulsanApplicable = r.ulsanApplicable;
    item.foodSale = r.saleTerms.food;
    item.packagedFood = r.saleTerms.packaged;
    item.onsiteCooking = r.saleTerms.onsite;
    item.somsatangMention = r.saleTerms.somsatang;
    item.electricity = r.saleTerms.electricity;
    item.recruitPhase = r.phase;
    item.saleModes = r.saleModes;
    item.profitInfo = r.profit;
    item.kidsFamily = r.kidsFamily;
    item.touristSpot = r.tourist;
    item.regularEvent = r.regular;
    if (before !== `${item.somsatangGrade}|${item.somsatangNote}`) {
      item.somsatangCheckedAt = today;
      changed++;
    }
  }
  return changed;
}

// ---- 신청 링크 확인(요청사항 — 실제 신청 링크·모집 진행 여부 검증) ----
// 모집 중(또는 마감일 미확인)인 A·B 공고의 신청 링크를 열어 본다. 로그인이 필요한 곳(인스타그램·스레드·네이버 카페/블로그)은
// 열지 않고 "login"으로 둔다(접근 제한 우회 금지). 구글폼이 "응답을 받지 않습니다"면 모집 종료(form_closed)로 본다.
const LOGIN_HOST_RE = /(?:^|\.)(?:instagram\.com|threads\.(?:net|com)|cafe\.naver\.com|blog\.naver\.com|m\.blog\.naver\.com|band\.us|kakao\.com|open\.kakao\.com|form\.naver\.com|naver\.me)$/i;
// 2026-12-10: 네이버폼(form.naver.com, naver.me 단축 주소)은 응답하려면 네이버 로그인이 필요하다(실측: 청주 문화제조창 신청 폼 → nid 로그인 화면).
const FORM_CLOSED_RE = /더 이상 응답을 받지 않습니다|no longer accepting responses|응답을 받지 않습니다|설문이 종료|마감된 (?:폼|설문)/;
async function checkApplyLink(url, { timeoutMs = 15000, userAgent = "Mozilla/5.0" } = {}) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return "error:주소 형식 오류";
  }
  if (LOGIN_HOST_RE.test(host)) return "login";
  try {
    const res = await fetch(url, { headers: { "User-Agent": userAgent }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    if (res.status >= 400) return `error:HTTP ${res.status}`;
    const text = /text\/html/.test(res.headers.get("content-type") || "") ? await res.text() : "";
    if (FORM_CLOSED_RE.test(text) && /docs\.google\.com\/forms|forms\.gle/.test(`${url} ${res.url}`)) return "form_closed";
    // tally.so 폼은 마감되면 제목·본문이 "… 모집 마감"으로 바뀐다(실측 2026-12-10: 느린물결마켓 폼 2개).
    if (/(?:^|\.)tally\.so$/.test(new URL(res.url || url).hostname) && /모집\s*마감|마감되었습니다|This form is (?:now )?closed/i.test(text)) return "form_closed";
    return "ok";
  } catch (err) {
    return `error:${err.name === "TimeoutError" ? "응답 시간 초과" : "접속 실패"}`;
  }
}
// 확인 대상만 골라 동시 4개씩 확인한다. 확인한 공고 수를 돌려준다.
// 2026-12-13: 열리지 않으면 3초 뒤 한 번 더 열어 본다. opts.keepRecentOk(GitHub Actions — 해외 IP)면 이틀 안에 "ok"로
// 확인된 링크는 이번 실패로 덮어쓰지 않는다(실측: 공주시 eminwon 공고가 Actions 실행마다 ok·접속 실패·HTTP 400을 오갔고,
// 같은 날 한국 IP에서는 매번 정상). 실제로 막힌 링크는 매일 PC(한국 IP) 수집에서 오류로 기록된다.
const isLinkError = (s) => /^error/.test(s || "");
async function checkApplyLinks(items, today, opts = {}) {
  const targets = items.filter(
    (i) =>
      !i.outOfScope &&
      !i.duplicateOf &&
      i.status !== "rejected" &&
      i.applyLink &&
      (i.somsatangGrade === "A" || i.somsatangGrade === "B" || !i.somsatangGrade) &&
      (!i.applyEnd || i.applyEnd >= today) &&
      !(i.festivalEnd && i.festivalEnd < today)
  );
  let idx = 0;
  const worker = async () => {
    while (idx < targets.length) {
      const item = targets[idx++];
      let status = await checkApplyLink(item.applyLink, opts);
      if (isLinkError(status)) {
        await new Promise((r) => setTimeout(r, opts.retryDelayMs ?? 3000));
        status = await checkApplyLink(item.applyLink, opts);
      }
      const recentOk =
        item.applyLinkStatus === "ok" &&
        item.applyLinkCheckedAt &&
        Date.parse(today) - Date.parse(item.applyLinkCheckedAt) <= 2 * 24 * 60 * 60 * 1000;
      if (isLinkError(status) && opts.keepRecentOk && recentOk) continue;
      item.applyLinkStatus = status;
      item.applyLinkCheckedAt = today;
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return targets.length;
}

module.exports = { detectSaleTerms, mergeTerms, ulsanApplicability, gradeItem, gradeAll, checkApplyLink, checkApplyLinks };
