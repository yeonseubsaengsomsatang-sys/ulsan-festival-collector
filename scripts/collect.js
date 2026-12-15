// Ulsan festival / booth-recruitment collector.
// Pure HTTP + regex — no LLM calls, runs entirely inside GitHub Actions.
//
// How it works:
// 1. For each configured government board URL, fetch the raw HTML.
// 2. Extract every <a href="...">text</a> whose text matches KEYWORD_RE.
// 3. Diff against data/seen.json (URLs already surfaced in a past run).
// 4. Anything genuinely new gets appended to data/collected.json (the
//    public feed the homepage artifact fetches and merges into its
//    "자동수집 대기" queue for human review/approval).
//
// Adapter confidence:
//   VERIFIED  - URL structure confirmed byte-for-byte during manual testing
//   INFERRED  - built from the site's own view.do/list.do naming convention;
//               not yet confirmed to return rows. Check the Action log's
//               per-board item count on the first few runs.
//   SKIPPED   - board requires session/POST state (eminwon) or an exact
//               endpoint we don't have yet; left out rather than guessed.

const fs = require("fs");
const path = require("path");
// 2026-10-21: 모집공고 본문에 없는 세부정보(참가비·부스크기·전기·참가자격 등)가 공식
// 첨부파일(PDF)에만 있는 경우가 실제로 매우 흔함(경주 윈터포차라이트 사례로 실측 확인).
// pdf-parse는 무료 오픈소스(MIT) 라이브러리로 외부 API 호출이 전혀 없어 이 프로젝트의
// "LLM 호출 없는 순수 HTTP+정규식" 철학에 맞음 — 비용 $0, GitHub Actions에 npm install
// 단계만 추가됨. .hwp(구 바이너리 한글파일)는 2026-10-22부터 외부 라이브러리 없이
// CFBF+HWP5 레코드 구조를 직접 해석해 지원함(extractHwp5BodyText 참고, 2026
// 울산옹기축제 플리마켓 모집 공고 실제 .hwp로 실측 검증).
const { PDFParse } = require("pdf-parse");
const zlib = require("zlib");
// 2026-12-10 신설(요청사항 — 솜사탕연구소 참가 가능성 등급 자동 분류): 판정 규칙은 별도 모듈(scripts/somsatang-grade.js).
const { gradeAll, detectSaleTerms, checkApplyLinks } = require("./somsatang-grade");
// 2026-12-14(사용자 승인): 당진시청·울산 중구청 주소만 기존 TLS 키 교환으로 연결(scripts/tls-classic.js — 인증서·호스트명 검증 유지).
require("./tls-classic").installClassicTlsFetch();
// 2026-10-23 신설: 북구청·동구청·남구청의 eminwon(새올전자민원) "고시공고" 목록은
// 페이지 로드 시 JS가 자동으로 서버에 POST를 보내 채우는 구조라 순수 fetch()로는
// 빈 틀만 받아진다 — 목록 "발견"에만 헤드리스 브라우저(Playwright)를 쓰고, 상세 조회·
// 분류·첨부파일 분석은 그대로 기존 순수 HTTP 로직을 재사용한다(collect-playwright.js
// 참고). playwright 자체는 그 모듈 안에서만 지연 로딩하므로, 설치가 안 된 환경에서도
// 이 기관들만 "fetch_failed"로 분리될 뿐 다른 지역 수집에는 영향이 없다.
const {
  fetchEminwonCandidates,
  buildEminwonDetailUrl,
  extractEminwonDetailTitle,
  fetchFleamoaMarkets,
} = require("./collect-playwright.js");

const DATA_DIR = path.join(__dirname, "..", "data");
const SEEN_PATH = path.join(DATA_DIR, "seen.json");
const OUT_PATH = path.join(DATA_DIR, "collected.json");
const BOARD_STATUS_PATH = path.join(DATA_DIR, "board_status.json");
// 2026-11-09 신설: 실행별 결과 기록(관공서 전체 실패·자동 재실행 결과·실패 기관 원인). 최근 60회분만 보관.
const RUN_HISTORY_PATH = path.join(DATA_DIR, "run_history.json");
// 자동 재실행 판정 대상 — 울산 관공서 6곳(이 6곳이 "모두" 실패한 경우만 재실행).
const ULSAN_GOV_ORGS = [
  "울산광역시청",
  "울산광역시 중구청",
  "울산광역시 남구청",
  "울산광역시 동구청",
  "울산광역시 북구청",
  "울산광역시 울주군청",
];

// 2026-10-21: 대형 축제/보도자료뿐 아니라 소규모 프리마켓·주말장터·벼룩시장의 셀러
// 모집공고도 놓치지 않도록 "주말장터"·"벼룩시장"을 추가(기존 "나눔장터"와 같은 성격의
// 소규모 장터 용어 — 전국 17개 시도 확대 요청에 따른 보강).
// 2026-10-23 보강: 울산쇠부리축제(북구) 실측 — "먹거리장터 운영단체 모집"처럼 "부스"
// 없이 "먹거리장터"만 쓰는 표현도 여기(게시판 단위 1차 키워드 필터)에서 걸려야
// classifyNotice까지 도달한다. 아래 BOOTH_KEYWORD_RE와 짝을 맞춤.
// 2026-10-24 보강: 요청사항 — 푸드트럭·아파트 행사·행정복지센터 주관 장터/체험부스
// 모집공고도 놓치지 않도록 추가. "아파트"·"행정복지센터"는 단독으로는 무관한 공지에도
// 흔히 등장하는 일반 명사라(예: "OO행정복지센터 민원 안내"), 뒤에 장터/체험/모집 등
// 실제 행사성 단어가 붙은 조합만 매치하도록 좁혀서 오탐을 막는다.
// 2026-12-03: "입점업체·입점자 모집"(수집 대상 — 판매부스 및 입점업체 모집) 추가. 실측: 문경 "가은아자개장터 외식 테마파크 입점자 모집 공고"가 키워드에 안 걸려 빠졌음.
const KEYWORD_RE =
  /(축제|체험\s*부스|판매\s*부스|먹거리\s*부스|식음료\s*부스|먹거리\s*장터|프리마켓|플리마켓|나눔장터|주말장터|벼룩시장|셀러\s*모집|셀러모집|부스\s*모집|부스운영|부스\s*참가|판매자\s*모집|참여상인\s*모집|운영자\s*모집|참가업체\s*모집|참가자\s*모집|입점\s*(?:업체|자|셀러)\s*모집|푸드트럭(\s*모집)?|아파트\s*(축제|행사|나눔장터|플리마켓|장터)|행정복지센터[^.\n]{0,15}(모집|장터|체험|부스|축제))/;

// Titles that structurally match the keyword regex but are almost never a
// real recruitment notice (menu labels, past-tense wrap-up articles, etc.)
const NOISE_RE = /(성황리|마무리|종료|안내드립니다$|바랍니다$|메뉴|사이트맵)/;

// 2026-10-24 신설(요청사항): "학교는 제외" — 초·중·고·대학교, 유치원, 어린이집이
// 주관/대상인 모집공고는 이 프로젝트의 수집 대상(축제·프리마켓·먹거리장터·행정복지센터·
// 아파트 행사·푸드트럭·판매부스·체험부스)이 아니므로, 제목에 학교 관련 단어가 있으면
// 다른 키워드와 매치되더라도 최종적으로 걸러낸다(예: "OO고등학교 축제 체험부스 모집").
const SCHOOL_EXCLUDE_RE = /(유치원|어린이집|초등학교|중학교|고등학교|대학교|학교)/;

// 2026-11-03 신설(요청사항 — 울산 외 지역 혼입 방지): 울산 게시판에도 다른 지역 행사
// 안내가 섞여 올라온다(실측: 울주군청 검색에 "제8회 진안고원 김치보쌈축제 안내"). 제목에
// 다른 시·도/시·군 이름이 있고 울산 지명은 하나도 없을 때만 제외한다. 일반 단어와 겹치는
// 지명(예산·영광·고령·영양·상주·공주·음성·구리·장수·성남 등)은 오탐 방지를 위해 뺐다.
const OTHER_REGION_RE = new RegExp(
  "(" +
    [
      "서울", "부산", "대구", "인천", "광주", "대전", "세종", "경기도", "강원", "충북", "충남", "전북", "전남", "경북", "경남", "제주",
      "수원", "고양", "용인", "부천", "안산", "안양", "남양주", "화성", "평택", "의정부", "시흥", "파주", "김포", "광명", "군포", "하남", "오산", "이천", "안성", "의왕", "양평", "여주", "동두천", "과천", "가평", "연천", "포천", "양주",
      "춘천", "원주", "강릉", "태백", "속초", "삼척", "홍천", "횡성", "영월", "평창", "정선", "철원", "화천", "양구", "인제", "양양",
      "청주", "충주", "제천", "옥천", "증평", "진천", "괴산", "단양",
      "천안", "보령", "아산", "서산", "논산", "계룡", "당진", "금산", "서천", "청양", "홍성", "태안",
      "전주", "군산", "익산", "정읍", "남원", "김제", "완주", "진안", "무주", "임실", "순창", "고창", "부안",
      "목포", "여수", "순천", "나주", "광양", "담양", "곡성", "구례", "고흥", "보성", "화순", "장흥", "강진", "해남", "영암", "무안", "함평", "장성", "완도", "신안",
      "포항", "경주", "김천", "안동", "구미", "영주", "영천", "문경", "경산", "의성", "청송", "영덕", "청도", "성주", "칠곡", "예천", "봉화", "울진", "울릉",
      "창원", "진주", "통영", "사천", "김해", "밀양", "거제", "양산", "의령", "함안", "창녕", "고성", "남해", "하동", "산청", "함양", "거창", "합천", "서귀포",
    ].join("|") +
    ")"
);
const ULSAN_PLACE_RE =
  /(울산|울주|중구|남구|동구|북구|태화|장생포|언양|온산|방어진|일산|성남동|삼산|범서|웅촌|두동|두서|상북|삼남|청량|서생|강동|농소|호계|달천|병영|학성|대왕암|간절곶|반구대|외고산|옹기|쇠부리|처용)/;
function isOutsideUlsanTitle(title) {
  return OTHER_REGION_RE.test(title) && !ULSAN_PLACE_RE.test(title);
}

const KEYWORDS_FOR_SEARCH = ["축제", "부스", "셀러", "프리마켓", "체험부스", "판매부스", "모집"];

// 2026-11-08 신설: 수집 실패 원인 분류(board_status의 failureType, 실행 요약, 수집 범위 기록에 사용).
function classifyFailure(msg) {
  // 2026-11-08 수정(GitHub Actions 실측 오분류): Playwright 오류의 "Call log"에는 방문하려던 주소가 들어 있어
  // 주소 속 글자("OfrNotAncmtLSub.jsp"의 "tLS")를 인증서 오류(TLS)로 잘못 판정했음 — Call log 앞부분만 보고,
  // 인증서 오류는 실제 오류 코드 형태(ERR_TLS_*, CERT_*, *_CERT, SELF_SIGNED, 독립 단어 TLS/SSL/certificate)로만 판정한다.
  const s = String(msg || "").split(/Call log/i)[0];
  if (/HTTP 403/.test(s)) return "접근 차단(HTTP 403)";
  if (/HTTP 404/.test(s)) return "주소 없음(HTTP 404)";
  const http = s.match(/HTTP (\d{3})/);
  if (http) return `서버 오류(HTTP ${http[1]})`;
  if (/ERR_(?:TLS|SSL)_|\bCERT_[A-Z_]+|[A-Z_]+_CERT\b|SELF_SIGNED|LEAF_SIGNATURE|\b(?:TLS|SSL)\b|certificate/i.test(s)) return "인증서 오류";
  if (/ENOTFOUND|EAI_AGAIN/.test(s)) return "주소 조회 실패(DNS)";
  // 페이지는 열렸는데 목록 요소가 안 나타난 경우(waitForSelector 시간 초과)는 접속 문제가 아니라 구조 변경 의심.
  if (/waitForSelector/i.test(s)) return "페이지 구조 변경 의심";
  if (/CONNECT_TIMEOUT|ETIMEDOUT|Timeout|timed out|aborted/i.test(s)) return "접속 시간 초과";
  if (/ECONNRESET|socket hang up|ECONNREFUSED/i.test(s)) return "연결 끊김";
  return "기타";
}

// 2026-11-08 신설: 날짜 기준 쪽 넘김용 게시판 묶음 — 1..maxPages 쪽 URL을 만들되, 실제로 몇 쪽까지
// 읽을지는 main()의 BOARDS 반복문이 각 쪽의 게시일을 보고 정한다(최근 7일 이상 확보 시 중단).
function pagedBoards({ org, sourceOrg, city, minPages, maxPages, pageUrl }) {
  return Array.from({ length: maxPages }, (_, i) => ({
    org,
    sourceOrg,
    url: pageUrl(i + 1),
    ...(city ? { city } : {}),
    pageGroup: sourceOrg,
    page: i + 1,
    minPages,
    maxPages,
  }));
}
// 목록 쪽에서 게시일로 보이는 날짜(YYYY-MM-DD / YYYY.MM.DD)만 모아 오름차순으로 돌려준다.
// 바닥글의 "최종수정일"·저작권 연도 같은 잡음을 줄이려고 오늘 기준 최근 60일 안의 날짜만 쓴다.
// 실측(2026-11-08): 남구청 "최근 업데이트:<span>날짜", 울산시청 "<strong>최종수정일</strong><span>날짜"처럼
// 게시일이 아닌 페이지 정보 날짜가 섞여 있어, 바로 앞 60자에 수정일·업데이트·갱신 표현이 있으면 제외한다.
function listPageDates(html, todayIso = new Date().toISOString().slice(0, 10)) {
  const from = new Date(Date.parse(todayIso) - 60 * 86400000).toISOString().slice(0, 10);
  const out = [];
  for (const m of html.matchAll(/20\d\d[-.]\d{2}[-.]\d{2}/g)) {
    const before = html.slice(Math.max(0, m.index - 60), m.index);
    if (/수정일|업데이트|갱신/.test(before)) continue;
    const d = m[0].replace(/\./g, "-");
    if (d >= from && d <= todayIso) out.push(d);
  }
  return out.sort();
}

const BOARDS = [
  // ---- 북구청 (VERIFIED 2026-09-24: raw HTML confirmed server-rendered) ----
  // 2026-10-24 신설: city 필드 추가 — 홈페이지 "시·군·구" 필터(북구 전용 보기)가
  // 이 값으로 걸러낸다. 게시판을 운영하는 기관이 명확히 특정 구·군 소속일 때만
  // 채움(울산시청처럼 시 전체 공지는 특정 구·군으로 단정할 수 없어 비워둠).
  //
  // 2026-10-24 조사(요청사항 — CONNECT_TIMEOUT 대체 경로 조사): GitHub Actions에서
  // 독립된 두 번 실행 중 한 번은 이 3개 게시판 전부 정상 응답(run #40), 다른 한 번은
  // 전부 CONNECT_TIMEOUT(run #41, 3분 간격) — 사이트가 지속적으로 막힌 게 아니라
  // 간헐적인 연결 문제. 대체 경로도 점검함: ?rss=Y 파라미터는 무시되고 평범한 HTML이
  // 그대로 내려오고, /rss/<게시판ID>.xml은 200이지만 실제로는 "이미지를 찾을 수
  // 없습니다" 에러 페이지(진짜 RSS 아님) — 이 CMS는 RSS를 제공하지 않음. 공공데이터
  // 포털(data.go.kr)에도 북구청 공지사항·고시공고 실시간 API는 없음(정적 스냅샷
  // 데이터셋만 존재). 즉 대체 경로가 없고, 현재 재시도(3회) 전략이 최선 — 간헐적
  // 문제라 매일 자동 수집에서는 대부분 통과될 것으로 보임.
  //
  // 2026-11-03 수정(버그 — 점검 요청으로 발견): 주소의 "/A/1/"은 게시판 번호이고 1번은
  // 알림사항이다. 북구공보·타기관소식도 "/A/1/"로 등록돼 있어 처음부터 세 게시판 모두
  // 알림사항 목록만 읽고 있었음(실제 브라우저로도 확인). 사이트 메뉴의 실제 주소는
  // 타기관소식 /A/25/, 북구공보 /A/26/. 최근 글만 보던 것도 3쪽(30개)으로 넓힘.
  ...[
    ["북구청 알림사항", "S1T62C83/A/1"],
    ["북구청 북구공보", "S1T1903C104/A/26"],
    ["북구청 타기관소식", "S1T62C101/A/25"],
  ].flatMap(([sourceOrg, path]) =>
    pagedBoards({ org: "울산광역시 북구청", sourceOrg, city: "북구", minPages: 3, maxPages: 12,
      pageUrl: (page) => `https://www.bukgu.ulsan.kr/lay1/bbs/${path}/list.do?rows=10&cpage=${page}` })
  ),

  // ---- 중구청 (INFERRED: view.ulsan -> list.ulsan by the site's own naming convention) ----
  // 2026-11-03 보강(점검 요청): 새소식 1쪽만 보던 것을 3쪽으로 넓히고, 사이트 메뉴에서
  // 확인한 보도자료(BBS_0000090)·타기관소식(BBS_0000093)을 추가함(실제 fetch로 글 목록 확인).
  ...[
    ["중구청 새소식", "BBS_0000057", "DOM_000000102003001000"],
    ["중구청 보도자료", "BBS_0000090", "DOM_000000102003002000"],
    ["중구청 타기관소식", "BBS_0000093", "DOM_000000102003005000"],
  ].flatMap(([sourceOrg, boardId, menuCd]) =>
    pagedBoards({ org: "울산광역시 중구청", sourceOrg, city: "중구", minPages: 3, maxPages: 12,
      pageUrl: (page) => `https://www.junggu.ulsan.kr/board/list.ulsan?boardId=${boardId}&menuCd=${menuCd}&paging=ok&startPage=${page}` })
  ),

  // ---- 동구청 (FIXED 2026-10-05: ?searchWrd= does nothing — the site's real search
  // submits via POST with a CSRF token, so GET keyword search was silently returning
  // the same unfiltered page 1 every time. Switched to plain multi-page listing
  // (like 북구청) so the existing local keyword regex has real content to scan.) ----
  ...["BBSMSTR_000000000323", "BBSMSTR_000000000322"].flatMap((bbsId) =>
    pagedBoards({ org: "울산광역시 동구청", sourceOrg: bbsId === "BBSMSTR_000000000323" ? "동구청 알림사항" : "동구청 보도자료",
      city: "동구", minPages: 3, maxPages: 12,
      pageUrl: (page) => `https://www.donggu.ulsan.kr/cop/bbs/selectBoardList.do?bbsId=${bbsId}&pageIndex=${page}` })
  ),

  // ---- 남구청 (FIXED 2026-10-05: bbsId=namguNews is a traffic/tax/civil-affairs board —
  // checked 18 pages back, zero festival-related posts. bbsId=press (보도자료) actually
  // carries them, e.g. "고래문화재단, 제30회 울산고래축제 자원봉사 활동가 모집".) ----
  ...pagedBoards({ org: "울산광역시 남구청", sourceOrg: "남구청 보도자료", city: "남구", minPages: 3, maxPages: 12,
    pageUrl: (page) => `https://www.ulsannamgu.go.kr/cop/bbs/selectBoardList.do?bbsId=press&pageIndex=${page}` }),

  // ---- 울주군청 (VERIFIED working search endpoint per site testing 2026-09-24) ----
  ...KEYWORDS_FOR_SEARCH.map((kw) => ({
    org: "울산광역시 울주군청",
    sourceOrg: "울주군청 통합검색",
    url: `https://www.ulju.ulsan.kr/search/front/Search.jsp?searchKey=total&qt=${encodeURIComponent(kw)}`,
    city: "울주",
  })),

  // ---- 울산광역시청 (INFERRED: bbs/view.do -> bbs/list.do convention) ----
  // 2026-11-08: 1쪽만 읽던 것을 최소 5쪽(요청사항)·최대 12쪽으로. 이 게시판은 pageIndex가 아니라
  // page 파라미터로 쪽이 바뀜(실측 — pageIndex=2는 1쪽과 같은 글이 나옴). 1쪽 주소는 기존과 동일.
  ...pagedBoards({ org: "울산광역시청", sourceOrg: "울산시청 울산소식", minPages: 5, maxPages: 12,
    pageUrl: (page) => "https://www.ulsan.go.kr/u/rep/bbs/list.do?bbsId=BBS_0000000000000003&mId=001004001001000000" + (page > 1 ? `&page=${page}` : "") }),

  // ---- 북구청·동구청·남구청 고시공고(eminwon) — 2026-10-23: 목록 발견용 헤드리스
  // 브라우저 + 상세조회용 고정 GET URL 조합으로 해결(EMINWON_PLAYWRIGHT_BOARDS 참고).
  // 과거엔 "POST/세션 필요"로 제외했던 보드였음.
];

// 2026-10-23 신설: 북구청·동구청·남구청 eminwon "고시공고" 목록 — 일반 BOARDS와 달리
// 목록 자체를 Playwright로 렌더링해야 해서(위 require 주석 참고) main()의 기존 두
// 반복문과는 별도의 세 번째 루프로 처리한다. ALL_BOARDS(진단 스크립트가 "board.url을
// 그대로 fetch 가능"하다고 가정하고 쓰는 목록)에는 포함하지 않음 — 이 보드들은 목록
// 발견에 Playwright가 필요해 그 가정이 깨지기 때문.
const EMINWON_PLAYWRIGHT_BOARDS = [
  // 2026-11-03: 북구는 기본 목록이 "고시"만 보여줘(전체 17건) 공고가 빠짐 — 중구청
  // 홈페이지가 쓰는 것과 같은 "list_gubun=A&not_ancmt_se_code=01,02,04"(고시+공고 전체)를
  // 쓴다(실측: 28,914건). 중구 고시공고는 이번에 새로 추가.
  { org: "울산광역시 북구청", sourceOrg: "북구청 고시공고(eminwon)", host: "eminwon.bukgu.ulsan.kr", city: "북구", query: "?list_gubun=A&not_ancmt_se_code=01,02,04" },
  { org: "울산광역시 중구청", sourceOrg: "중구청 고시공고(eminwon)", host: "eminwon.junggu.ulsan.kr", city: "중구", query: "?list_gubun=A&not_ancmt_se_code=01,02,04" },
  { org: "울산광역시 동구청", sourceOrg: "동구청 고시공고(eminwon)", host: "eminwon.donggu.ulsan.kr", city: "동구" },
  { org: "울산광역시 남구청", sourceOrg: "남구청 고시공고(eminwon)", host: "eminwon.ulsannamgu.go.kr", city: "남구" },
  // 2026-11-11 추가(요청사항 — 울산 수집 기관 추가): 울주군만 빠져 있었음. 실측: 다른 구와
  // 같은 eminwon 화면이며, 기본 목록은 "고시"만 보여 북구·중구처럼 고시+공고 전체 조건을 쓴다.
  { org: "울산광역시 울주군청", sourceOrg: "울주군청 고시공고(eminwon)", host: "eminwon.ulju.ulsan.kr", city: "울주", query: "?list_gubun=A&not_ancmt_se_code=01,02,04" },
  // 2026-12-01 추가(요청사항 — 부산 수집): 부산 구·군도 같은 eminwon 화면. 16곳을 실측해 헤드리스
  // 브라우저로 목록이 읽히는 11곳만 등록(고시+공고 전체 조건 — 동래·기장은 기본 목록이 안 읽힘).
  // SKIPPED: 중구(상세가 POST로만 열림)·동구(웹 방화벽 차단). 금정·사상·영도는 2026-12-03 추가(아래).
  ...[
    ["서구청", "eminwon.bsseogu.go.kr", "서구"],
    ["부산진구청", "eminwon.busanjin.go.kr", "부산진구"],
    ["동래구청", "eminwon.dongnae.go.kr", "동래구"],
    ["남구청", "eminwon.bsnamgu.go.kr", "남구"],
    ["북구청", "eminwon.bsbukgu.go.kr", "북구"],
    ["해운대구청", "eminwon.haeundae.go.kr", "해운대구"],
    ["사하구청", "eminwon.saha.go.kr", "사하구"],
    ["강서구청", "eminwon.bsgangseo.go.kr", "강서구"],
    ["연제구청", "eminwon.yeonje.go.kr", "연제구"],
    ["수영구청", "eminwon.suyeong.go.kr", "수영구"],
    ["기장군청", "eminwon.gijang.go.kr", "기장군"],
    // 2026-12-03 추가: 금정·사상은 글 링크가 href="javascript:searchDetail('N')"라 예전 선택자로 못 읽었음 — 선택자를
    // 넓힌 뒤 목록·GET 상세 본문 실측 확인. 중구(상세가 POST로만 열림)·동구(웹 방화벽 차단)·영도(400)는 계속 제외.
    ["금정구청", "eminwon.geumjeong.go.kr", "금정구"],
    ["사상구청", "eminwon.sasang.go.kr", "사상구"],
    // 2026-12-03 재실측: 영도는 조건 없는 주소만 400이고 고시+공고 조건 주소는 정상(3쪽 30건, GET 상세 200).
    // 동구 eminwon은 국내 IP에선 열리지만 해외 IP에선 웹 방화벽 차단 — 아래에 PC 전용(krIpOnly)으로 따로 등록.
    ["영도구청", "eminwon.yeongdo.go.kr", "영도구"],
  ].map(([name, host, city]) => ({
    org: `부산광역시 ${name}`, sourceOrg: `부산 ${name} 고시공고(eminwon)`, host, city, region: "부산", query: "?list_gubun=A&not_ancmt_se_code=01,02,04",
  })),
  // 2026-12-03 추가(요청사항 — 부산 동구 고시공고를 국내 PC 수집 대상에): 국내 IP에선 목록 3쪽·GET 상세 정상(실측),
  // 해외 IP(Actions)에선 웹 방화벽 차단이라 이 게시판만 krIpOnly — Actions는 건너뛰고 PC(kr-local·ulsan-busan)만 수집.
  // 동구청 홈페이지 게시판 2개는 Actions에서도 정상이라 기관 전체(KR_IP_ONLY_ORGS)로 묶지 않았다.
  {
    org: "부산광역시 동구청", sourceOrg: "부산 동구청 고시공고(eminwon)", host: "eminwon.bsdonggu.go.kr", city: "동구", region: "부산",
    query: "?list_gubun=A&not_ancmt_se_code=01,02,04", krIpOnly: true,
  },
  // 2026-12-02 추가(요청사항 — 대구 구·군 추가): 홈페이지 고시/공고 메뉴가 eminwon iframe인 곳(DAEGU_BOARDS 주석 참고).
  // 중구는 홈페이지 게시판을 못 쓰는 대신 eminwon 고시공고로 수집. 동구는 홈페이지 공고/고시로 수집.
  // (예전 SKIPPED였던 남구·군위군 eminwon은 표 칸 읽기 추가로 2026-12-03 등록 — 아래 목록 끝 참고.)
  ...[
    ["중구청", "eminwon.jung.daegu.kr", "중구"],
    ["서구청", "eminwon.dgs.go.kr", "서구"],
    ["북구청", "eminwon.buk.daegu.kr", "북구"],
    ["달서구청", "eminwon.dalseo.daegu.kr", "달서구"],
    ["달성군청", "eminwon.dalseong.daegu.kr", "달성군"],
    // 2026-12-03 추가: 수성구는 홈페이지 공지사항만 읽고 있었음 — eminwon 고시공고 목록·GET 상세 실측 확인(3쪽 30건).
    // 동구 eminwon도 읽히지만 홈페이지 공고/고시로 같은 글을 이미 수집해 중복이 생겨 넣지 않음.
    ["수성구청", "eminwon.suseong.kr", "수성구"],
    // 2026-12-03 재실측: 남구·군위군은 글 링크 대신 표 칸에 searchDetail이 걸린 화면이었음 — 칸 읽기 추가 후 3쪽 30건,
    // GET 상세 200 확인. 군위군은 이번이 첫 수집 경로.
    ["남구청", "eminwon.nam.daegu.kr", "남구"],
    ["군위군청", "eminwon.gunwi.go.kr", "군위군"],
  ].map(([name, host, city]) => ({
    org: `대구광역시 ${name}`, sourceOrg: `대구 ${name} 고시공고(eminwon)`, host, city, region: "대구", query: "?list_gubun=A&not_ancmt_se_code=01,02,04",
  })),
  // 2026-12-03 추가(요청사항 — 기존 기관 누락 개선): 경남·경북 시·군청은 보도자료·소식만 읽어 판매부스 모집이 주로
  // 올라오는 고시공고가 빠져 있었다. 같은 eminwon 화면을 헤드리스 브라우저로 실측해 목록이 읽히는 곳만 등록
  // (창원·통영 등은 글 링크 대신 표 칸에 searchDetail이 걸린 화면 — collect-playwright.js에서 칸도 읽도록 수정).
  // 기관 이름(org)은 기존 보도자료 게시판과 같게 써서 기관 상태가 한 줄로 합쳐지게 했다. 양산·의령은 신규 기관.
  // SKIPPED: 의성(인증서 이름 불일치 — 우회 안 함),
  // 경주(홈페이지 고시공고 게시판을 이미 읽어 같은 글이 다른 주소로 두 번 들어옴)·경산·성주(고시공고 이미 수집).
  ...[
    ["경상남도 창원특례시청", "창원시청", "eminwon.changwon.go.kr", "창원"],
    ["경상남도 통영시청", "통영시청", "eminwon.tongyeong.go.kr", "통영"],
    ["경상남도 사천시청", "사천시청", "eminwon.sacheon.go.kr", "사천"],
    ["김해시청", "김해시청", "eminwon.gimhae.go.kr", "김해"],
    ["경상남도 거제시청", "거제시청", "eminwon.geoje.go.kr", "거제"],
    ["경상남도 양산시청", "양산시청", "eminwon.yangsan.go.kr", "양산"],
    ["경상남도 의령군청", "의령군청", "eminwon.uiryeong.go.kr", "의령"],
    ["경상남도 함안군청", "함안군청", "eminwon.haman.go.kr", "함안"],
    ["경상남도 창녕군청", "창녕군청", "eminwon.cng.go.kr", "창녕"],
    ["경상남도 고성군청", "고성군청", "eminwon.goseong.go.kr", "고성"],
    ["경상남도 남해군청", "남해군청", "eminwon.namhae.go.kr", "남해"],
    ["경상남도 하동군청", "하동군청", "eminwon.hadong.go.kr", "하동"],
    ["경상남도 산청군청", "산청군청", "eminwon.sancheong.go.kr", "산청"],
    ["경상남도 함양군청", "함양군청", "eminwon.hygn.go.kr", "함양"],
    ["경상남도 거창군청", "거창군청", "eminwon.geochang.go.kr", "거창"],
    // 2026-12-03 재실측: 진주는 조건 없는 주소만 400이고 고시+공고 조건 주소는 정상(3쪽 30건, GET 상세 200).
    ["경상남도 진주시청", "진주시청", "eminwon.jinju.go.kr", "진주"],
    // 2026-12-03 재실측: 합천은 목록 조회(POST) 응답이 가끔 40초를 넘지만(3회 중 1~2회는 4초 내 정상, 3쪽·50칸 확인)
    // 수집기의 3회 재시도로 충분해 추가. 실패해도 기존 합천 홈페이지 게시판은 그대로 수집됨.
    ["경상남도 합천군청", "합천군청", "eminwon.hc.go.kr", "합천"],
  ].map(([org, short, host, city]) => ({
    org, sourceOrg: `${short} 고시공고(eminwon)`, host, city, region: "경남", query: "?list_gubun=A&not_ancmt_se_code=01,02,04", pages: 3,
  })),
  // 2026-12-03 재실측(밀양 "40초 내 미응답" 원인): 목록 화면이 불러오는 /emwp/js/common.js 한 파일만 서버에서 응답이
  // 오지 않아(curl로도 20초 0바이트, 같은 화면의 /emwp/js/cmm/jsp/common.js는 0.2초) 화면 전체가 멈춘다. 목록·쪽 이동에
  // 쓰이지 않는 파일이라 그 요청만 기다리지 않게 하면 3.6초에 목록이 열린다(3쪽 이동·GET 상세 200 확인). 접근 제한과는 무관.
  {
    org: "경상남도 밀양시청", sourceOrg: "밀양시청 고시공고(eminwon)", host: "eminwon.miryang.go.kr", city: "밀양", region: "경남",
    query: "?list_gubun=A&not_ancmt_se_code=01,02,04", pages: 3, abort: ["**/emwp/js/common.js"],
  },
  ...[
    ["경상북도 김천시청", "김천시청", "eminwon.gc.go.kr", "김천"],
    ["경상북도 영주시청", "영주시청", "eminwon.yeongju.go.kr", "영주"],
    ["경상북도 청송군청", "청송군청", "eminwon.cs.go.kr", "청송"],
    ["경상북도 고령군청", "고령군청", "eminwon.goryeong.go.kr", "고령"],
    ["경상북도 칠곡군청", "칠곡군청", "eminwon.chilgok.go.kr", "칠곡"],
    ["경상북도 울진군청", "울진군청", "eminwon.uljin.go.kr", "울진"],
    // 2026-12-03 추가: 경북에서 아예 수집하지 않던 시·군(같은 경북 지역 — 지역 확대 아님). 3쪽 읽기 실측 확인.
    // 영덕·예천·포항은 아래에서 재실측 후 추가.
    ["경상북도 안동시청", "안동시청", "eminwon.andong.go.kr", "안동"],
    ["경상북도 구미시청", "구미시청", "eminwon.gumi.go.kr", "구미"],
    ["경상북도 영천시청", "영천시청", "eminwon.yc.go.kr", "영천"],
    ["경상북도 상주시청", "상주시청", "eminwon.sangju.go.kr", "상주"],
    ["경상북도 문경시청", "문경시청", "eminwon.gbmg.go.kr", "문경"],
    ["경상북도 청도군청", "청도군청", "eminwon.cheongdo.go.kr", "청도"],
    ["경상북도 봉화군청", "봉화군청", "eminwon.bonghwa.go.kr", "봉화"],
    ["경상북도 영양군청", "영양군청", "eminwon.yyg.go.kr", "영양"],
    ["경상북도 울릉군청", "울릉군청", "eminwon.ulleung.go.kr", "울릉"],
    // 2026-12-03 재실측: 영덕도 조건 붙인 주소는 정상(3쪽 30건, GET 상세 200). 포항은 아래에 별도 추가(폼 직접 제출).
    ["경상북도 영덕군청", "영덕군청", "eminwon.yd.go.kr", "영덕"],
    // 2026-12-03 재실측: 예천은 eminwon.yecheon이 아니라 eminwon.ycg.kr(군 홈페이지 주소와 같은 계열) — 목록 3쪽·GET 상세 200 확인.
    // 예천은 이번이 첫 수집 경로.
    ["경상북도 예천군청", "예천군청", "eminwon.ycg.kr", "예천"],
  ].map(([org, short, host, city]) => ({
    org, sourceOrg: `${short} 고시공고(eminwon)`, host, city, region: "경북", query: "?list_gubun=A&not_ancmt_se_code=01,02,04", pages: 3,
  })),
  // 2026-12-03 재실측(포항 "목록 0건" 원인): 목록 화면 스크립트에 문법 오류가 있어 브라우저에서 자동 조회가 안 된다.
  // 조회 폼을 직접 제출하면 1~3쪽 각 10건이 읽히고 GET 상세도 200(curl·헤드리스 확인). 포항은 이번이 첫 수집 경로.
  {
    org: "경상북도 포항시청", sourceOrg: "포항시청 고시공고(eminwon)", host: "eminwon.pohang.go.kr", city: "포항", region: "경북",
    query: "?list_gubun=A&not_ancmt_se_code=01,02,04", pages: 3, formSubmit: true,
  },
  // 2026-12-10 추가(요청사항 — 충남·충북 수집): 시·군청 고시공고(같은 eminwon 화면). 헤드리스 브라우저로 2쪽씩 실측해
  // 목록이 읽히는 곳만 등록(충남 12·충북 9). 영동군은 eminwon.yd21.go.kr(eminwon.yd.go.kr은 경북 영덕).
  // SKIPPED: 논산·제천(접속 시간 초과)·태안·보은(목록 HTTP 500)·금산(목록에 2020년 글만 나옴 — 갱신 안 되는 화면으로 보임).
  ...[
    ["충청남도 천안시청", "천안시청", "eminwon.cheonan.go.kr", "천안", "충남"],
    ["충청남도 공주시청", "공주시청", "eminwon.gongju.go.kr", "공주", "충남"],
    ["충청남도 보령시청", "보령시청", "eminwon.brcn.go.kr", "보령", "충남"],
    ["충청남도 아산시청", "아산시청", "eminwon.asan.go.kr", "아산", "충남"],
    ["충청남도 서산시청", "서산시청", "eminwon.seosan.go.kr", "서산", "충남"],
    ["충청남도 계룡시청", "계룡시청", "eminwon.gyeryong.go.kr", "계룡", "충남"],
    ["충청남도 당진시청", "당진시청", "eminwon.dangjin.go.kr", "당진", "충남"],
    ["충청남도 부여군청", "부여군청", "eminwon.buyeo.go.kr", "부여", "충남"],
    ["충청남도 서천군청", "서천군청", "eminwon.seocheon.go.kr", "서천", "충남"],
    ["충청남도 청양군청", "청양군청", "eminwon.cheongyang.go.kr", "청양", "충남"],
    ["충청남도 홍성군청", "홍성군청", "eminwon.hongseong.go.kr", "홍성", "충남"],
    ["충청남도 예산군청", "예산군청", "eminwon.yesan.go.kr", "예산", "충남"],
    ["충청북도 청주시청", "청주시청", "eminwon.cheongju.go.kr", "청주", "충북"],
    ["충청북도 충주시청", "충주시청", "eminwon.chungju.go.kr", "충주", "충북"],
    ["충청북도 옥천군청", "옥천군청", "eminwon.oc.go.kr", "옥천", "충북"],
    ["충청북도 영동군청", "영동군청", "eminwon.yd21.go.kr", "영동", "충북"],
    ["충청북도 증평군청", "증평군청", "eminwon.jp.go.kr", "증평", "충북"],
    ["충청북도 진천군청", "진천군청", "eminwon.jincheon.go.kr", "진천", "충북"],
    ["충청북도 괴산군청", "괴산군청", "eminwon.goesan.go.kr", "괴산", "충북"],
    ["충청북도 음성군청", "음성군청", "eminwon.eumseong.go.kr", "음성", "충북"],
    ["충청북도 단양군청", "단양군청", "eminwon.danyang.go.kr", "단양", "충북"],
  ].map(([org, short, host, city, region]) => ({
    org, sourceOrg: `${short} 고시공고(eminwon)`, host, city, region, query: "?list_gubun=A&not_ancmt_se_code=01,02,04", pages: 3,
    // 2026-12-10: 천안은 목록 조회가 느려(실측 17초~40초 초과) 대기 한도를 70초로.
    ...(host === "eminwon.cheonan.go.kr" ? { timeoutMs: 70000 } : {}),
  })),
  // 2026-12-03: 기존 울산·부산·대구 고시공고도 여러 쪽을 읽는다 — 1쪽 10건이 하루치도 안 됨(실측 12/3: 울산 북구·중구,
  // 대구 달서구·북구는 1쪽 10건이 모두 당일 글). GitHub 예약 실행이 하루 이상 밀리기도 해 울산(핵심 지역)은 5쪽.
].map((b) => ({
  ...b,
  region: b.region || "울산",
  pages: b.pages || ((b.region || "울산") === "울산" ? 5 : 3),
  listUrl: `https://${b.host}/emwp/jsp/ofr/OfrNotAncmtLSub.jsp${b.query || ""}`,
}));

// 2026-10-23 신설: 북구청 산하 행사 주관기관(울산쇠부리축제추진위원회) 공식 공지사항 —
// 순수 HTTP로 서버 렌더링되는 일반 게시판이라(extractSoeburiCandidates 참고) 아래
// main()의 두 번째 반복문(board.extractor 쓰는 쪽)에 다른 신규 사이트들과 함께 들어감.
//
// 2026-10-24 조사(요청사항 — "기존 방법으로 반복 재시도 말고 합법적인 대체 경로를
// 조사"): GitHub Actions에서 독립된 두 번 실행(run #40, #41) 모두 soeburi.org가
// HTTP 403을 반환함. 반면 이 저장소 작업환경(로컬 네트워크)에서는 http/https/www
// 세 가지 변형 모두 즉시(200ms 이하) 정상 200 응답 — 사이트 자체가 막힌 게 아니라
// GitHub Actions의 공개된 클라우드 IP 대역을 호스팅사 방화벽이 차단하는 것으로 보임
// (응답 헤더가 Cloudflare 등 WAF 없이 평범한 nginx라 호스팅사 자체 방화벽 규칙으로
// 추정). 접근 제한을 우회하지 않는 선에서 아래 대체 경로를 실제로 점검함:
//   - RSS(https://soeburi.org/?act=rss&mid=Notice): 실제로 응답은 오지만 본문이
//     "<description>피드(Feed) 기능이 잠겨 있습니다.</description>" — 사이트 운영자가
//     RSS 기능 자체를 공식적으로 잠가둔 상태. 사용 불가.
//   - 공공데이터포털(data.go.kr)·울산시 데이터포털: 쇠부리축제/북구청 관련 데이터셋은
//     전부 정적 스냅샷 파일(제조업체 현황 등)이고, 공지사항·모집공고를 실시간 제공하는
//     API는 없음.
//   - 북구청 "타기관소식" 게시판(이미 수집 중)이 쇠부리축제 공고를 미러링하는지 직접
//     확인 — 현재 시점 응답에는 "쇠부리" 문자열이 인스타그램 링크(@bukgu_soeburi)로만
//     등장하고 실제 공고 미러링은 없음. 안정적인 대체 경로로 볼 수 없음.
//   - 비공식 우회(프록시·IP 위장 등)는 요청에 따라 시도하지 않음.
// 결론: 합법적으로 접근 가능한 대체 경로를 찾지 못함 — 아래 accessUnavailableNote로
// 명시해 실패 시 로그/상태에 "수집 불가(대체 경로 없음)"임을 분명히 남긴다(재시도는
// 계속하되, 사람이 볼 때 "언젠가 재시도하면 될 것"처럼 보이지 않게 함).
const SOEBURI_NO_ALTERNATIVE_NOTE =
  "수집 불가: GitHub Actions IP가 호스팅사 방화벽에 차단된 것으로 추정(로컬에서는 정상 접속됨). " +
  "대체 경로 없음 확인(2026-10-24) — RSS는 사이트에서 공식적으로 잠가둠, 공개 API·안정적인 대체 공식 게시판 없음.";
// 2026-11-03 수정(점검 요청): 1쪽(20개 글)만 보던 것을 2쪽까지 넓힘 — 2026-02-10
// "철철철문화장터(프리마켓) 셀러 모집"·"먹거리장터 운영단체 모집" 공고가 2쪽에 있어
// 누락됐던 것을 실측으로 확인. GitHub Actions에서의 HTTP 403은 그대로 "수집 실패"로 남는다.
const BUKGU_FESTIVAL_BOARDS = ["https://soeburi.org/Notice", "https://soeburi.org/Notice?page=2"].map((url) => ({
  org: "울산쇠부리축제추진위원회",
  sourceOrg: "쇠부리축제 공지사항(북구)",
  url,
  region: "울산",
  city: "북구",
  extractor: extractSoeburiCandidates,
  accessUnavailableNote: SOEBURI_NO_ALTERNATIVE_NOTE,
}));

// 2026-11-03 신설: 울산문화관광재단(uctf.or.kr) 공지사항 — 울산 크리스마스 마켓 참여상인
// 모집 공고(공고 제2026-252호)가 실제로 이 게시판에 올라왔는데 기존 수집 대상에 없었음.
// 화면은 JS(Vue)로 그려지지만, 그 화면이 쓰는 공개 JSON API(/api/notices?page=N)가 제목·
// 본문·첨부파일 경로를 그대로 주므로 순수 HTTP로 수집한다(실측 확인). 첨부파일은
// "?name=파일명"이 없으면 HTTP 400이라 붙여서 넘긴다.
function extractUctfCandidates(jsonText) {
  // NEW_SITE_KEYWORD_RE는 이 파일 아래쪽에서 정의되므로 호출 시점에 만든다.
  const UCTF_KEYWORD_RE = new RegExp(NEW_SITE_KEYWORD_RE.source + "|(마켓|야시장|장터).{0,15}(모집|공모)");
  const out = [];
  let data;
  try {
    data = JSON.parse(jsonText);
  } catch {
    return out;
  }
  for (const n of (data && data.content) || []) {
    const title = cleanTitle(String(n.title || "").replace(/\s+/g, " ").trim());
    if (!n.id || title.length < 4 || title.length > 200) continue;
    if (!UCTF_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    const paths = String(n.filePath || "").split("&").filter(Boolean);
    const names = String(n.fileName || "").split("&");
    const files = paths
      .map((p, i) => {
        const name = names[i] || p.split("/").pop();
        return `<a href="${p}?name=${encodeURIComponent(name)}">${name}</a>`;
      })
      .join(" ");
    out.push({
      title,
      url: `https://www.uctf.or.kr/board/notice/view/${n.id}`,
      postedDate: normalizePostedDate(n.registrationDatetime),
      detailHtml: `<h1>${title}</h1>${n.content || ""}<div>게시판 상태: ${n.state || ""}</div><div class="file">첨부파일 ${files}</div>`,
    });
  }
  return out;
}
// 2026-11-08 신설(요청사항 — "중구·동구도 수집"): 태화강마두희축제추진위원회 공지사항
// (ulsanmaduhee.co.kr). 중구 대표 축제의 "체험부스 입점 단체 및 업체 모집"·"치맥페스티벌
// F&B 음식부스 모집" 같은 부스 모집공고가 중구청 게시판이 아니라 이 사이트에만 올라오는
// 것을 실측으로 확인함. 목록은 순수 HTTP로 서버 렌더링되고, 날짜는 연도 없이 "MM/DD"만
// 있어 postedDate는 비워 둔다(추측 금지 — 상세 본문 분석에 맡김).
// 동구 조선해양축제 공식 사이트(ussf.co.kr)는 공지 게시판이 없는 홍보 페이지라 추가하지 않음.
const MADUHEE_ITEM_RE =
  /<td class='text-left board-subject'><a href='(view\.php\?db=notice_2013&idx=\d+)[^']*'[^>]*>([^<]+)<\/a>/g;
function extractMaduheeCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(MADUHEE_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(m[1], pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: null });
  }
  return out;
}
// 2026-11-08 신설(민간·주최기관 수집 1차 — 승인됨): 고래문화재단 울산고래축제 공식 누리집
// 공지사항(ulsanwhale.com, 남구). 플리마켓 판매자·푸드트럭 운영자·고래밥상(먹거리) 참여단체·
// 체험·홍보부스 모집공고가 남구청 게시판이 아니라 이 게시판에 올라오는 것을 실측으로 확인함.
// 목록은 순수 HTTP로 서버 렌더링(<td class="date">YYYY-MM-DD</td>), 공고문은 첨부 PDF.
// 상세 주소의 pg=(목록 쪽수) 값은 쪽마다 달라 같은 글이 두 주소로 잡히지 않도록 떼어낸다.
// sourceCategory: "organizer" — 관공서 게시판과 구분해 관리하기 위한 출처 구분값.
const WHALE_ITEM_RE =
  /<a href="(\/menu_03\/03\.jsp\?prc=view&(?:amp;)?n=(\d+))[^"]*">([^<]+)<\/a>[\s\S]{0,200}?<td class="date">(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractWhaleFestivalCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(WHALE_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[3]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(`/menu_03/03.jsp?prc=view&n=${m[2]}`, pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[4] });
  }
  return out;
}
const NAMGU_FESTIVAL_BOARDS = [1, 2].map((page) => ({
  org: "고래문화재단",
  sourceOrg: "울산고래축제 공지사항(남구)",
  url: `https://www.ulsanwhale.com/menu_03/03.jsp?pg=${page}`,
  region: "울산",
  city: "남구",
  sourceCategory: "organizer",
  extractor: extractWhaleFestivalCandidates,
}));

const JUNGGU_FESTIVAL_BOARDS = [1, 2].map((page) => ({
  org: "태화강마두희축제추진위원회",
  sourceOrg: "마두희축제 공지사항(중구)",
  url: `https://ulsanmaduhee.co.kr/board/list.php?db=notice_2013&page=${page}`,
  region: "울산",
  city: "중구",
  extractor: extractMaduheeCandidates,
}));

const ULSAN_FOUNDATION_BOARDS = [0, 1, 2].map((page) => ({
  org: "울산문화관광재단",
  sourceOrg: "울산문화관광재단 공지사항",
  url: `https://www.uctf.or.kr/api/notices?page=${page}`,
  region: "울산",
  city: null,
  extractor: extractUctfCandidates,
}));

// 2026-11-11 신설(요청사항 — 울산 수집 기관 추가): 울산시설공단(uic.or.kr) 알림사항 —
// 울산대공원·어린이테마파크·태화강수상스포츠센터 등 시설 운영기관. 실측: 전체 약 290건 중
// "푸드트럭(음식판매자동차) 영업자 모집 공고" 2건이 이 게시판에만 올라옴. 목록의 글 링크는
// CSRF 토큰이 든 POST 폼이지만, 같은 상세 주소를 bbsId·nttId GET으로 열어도 본문이 그대로
// 나오는 것을 확인해(HTTP 200) 그 GET 주소를 고정 링크로 쓴다. 날짜는 작성자 칸 다음 칸.
const UIC_ITEM_RE =
  /name="bbsId" value="(BBSMSTR_\d+)"[\s\S]{0,200}?name="nttId"\s+value="(\d+)"[\s\S]{0,600}?submit\(\);">([^<]+)<\/a>[\s\S]{0,400}?<td class="mobilehidden">(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractUicCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(UIC_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[3]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(`/uimc/notify/noti01/selectBoardArticle.do?bbsId=${m[1]}&nttId=${m[2]}`, pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[4] });
  }
  return out;
}
const ULSAN_FACILITIES_BOARDS = [1, 2].map((page) => ({
  org: "울산시설공단",
  sourceOrg: "울산시설공단 알림사항",
  url: `https://www.uic.or.kr/notify/noti01.do?pageIndex=${page}`,
  region: "울산",
  city: null,
  extractor: extractUicCandidates,
}));

// 2026-11-12 신설(요청사항 — 울산 새 모집처 추가): 울산광역시청소년활동진흥센터(yesulsan.kr)
// 공지사항 — 매년 3월 "울산광역시 청소년활동페스타(울청스타) 체험 부스 운영팀 모집 공고"가
// 이 게시판에만 올라옴(실측: 2026-03-17 nf_num=418, 2025년 학과부스 공고도 확인). 서버 렌더링
// HTML이고 글은 한 달 5건 안팎이라 2쪽(30건)이면 충분. 행: <a href="/notify/notice_view.jsp?
// nf_num=N&crp=1">제목</a> … <td class="date">YYYY-MM-DD</td>. 자원봉사·직무교육 "참가자 모집"
// 글이 대부분이라 NEW_SITE_KEYWORD_RE로는 잡음이 들어와(실측 2건), 연극협회·일자리진흥원처럼
// 부스 관련 제목(isBoothRelatedTitle)만 받는다.
const YESULSAN_ITEM_RE =
  /<a href="(\/notify\/notice_view\.jsp\?nf_num=\d+)[^"]*">([^<]+)<\/a>[\s\S]{0,300}?<td class="date">(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractYesulsanCandidates(html, pageUrl) {
  const out = [];
  for (const m of html.matchAll(new RegExp(YESULSAN_ITEM_RE.source, "g"))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!isBoothRelatedTitle(title) || NOISE_RE.test(title)) continue;
    out.push({ title, url: new URL(m[1], pageUrl).href, postedDate: m[3] });
  }
  return out;
}
const ULSAN_YOUTH_BOARDS = [1, 2].map((page) => ({
  org: "울산광역시청소년활동진흥센터",
  sourceOrg: "울산청소년활동진흥센터 공지사항",
  url: `https://www.yesulsan.kr/notify/notice.jsp?crp=${page}`,
  region: "울산",
  city: null,
  extractor: extractYesulsanCandidates,
}));

// ---- 2026-12-10 신설(요청사항 — 수집 누락 최소화): 울산MBC "문화행사 안내" ----
// 실측: 2027 간절곶 해맞이 푸드트럭 공모(주최 울산MBC)의 공식 원문이 이 게시판에만 올라왔다(트럭공고 표기 "울산MBC
// 문화행사 안내에 올라온 글"). robots.txt 전체 허용, 서버 렌더링 목록(한 쪽 10건, 전체 3쪽 — 글이 적어 1쪽만 읽음).
// 목록에 날짜가 없어 게시일은 비워 둔다. 첨부(…/download{번호}-0, 링크 글자에 파일명)는 기존 첨부 패턴으로 읽힌다.
const USMBC_ITEM_RE = /<a href="(\/CulturalEventGuide\/\d+\/view(\d+))"[^>]*>[\s\S]{0,600}?<p class="desc">([^<]+)<\/p>/g;
function extractUsmbcCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(USMBC_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[3]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(`/CulturalEventGuide/view${m[2]}`, pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: null });
  }
  return out;
}
// ---- 2026-12-10 신설(3시간 작업 — 충청권 누락): 제천시청 홈페이지 고시·공고 ----
// 제천 eminwon은 접속 시간 초과로 등록하지 못했다(12/10 재확인: http·https 모두 응답 없음). 홈페이지 고시·공고
// 게시판(selectBbsNttList.do?bbsNo=18)은 서버 렌더링 목록(한 쪽 10건)이고 상세도 GET으로 열린다(실측). 3쪽 읽음.
const JECHEON_ITEM_RE =
  /<a href="(\.\/selectBbsNttView\.do\?key=5233[^"]*nttNo=\d+[^"]*)"\s*>\s*([^<]{4,200}?)\s*<[\s\S]{0,1500}?<time datetime="(\d{4}-\d{2}-\d{2})"/g;
function extractJecheonCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(JECHEON_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}
const JECHEON_BOARDS = [1, 2, 3].map((page) => ({
  org: "충청북도 제천시청",
  sourceOrg: "제천시청 고시·공고",
  url: `https://www.jecheon.go.kr/www/selectBbsNttList.do?bbsNo=18&key=5233&pageIndex=${page}`,
  region: "충북",
  city: "제천",
  extractor: extractJecheonCandidates,
}));
// ---- 2026-12-10 신설(3시간 작업 — 공식 출처 확대): 공용 링크 패턴 추출기 + 재단·진흥재단 게시판 3곳 ----
// 발견 경로: 핀틀 행사 화면의 "큐릿 자동 수집" 출처 표시(7개 지역 9월 이후 행사 197건)를 모아, 마켓·부스 공고가 실제로 올라온
// 공식 게시판 중 이 수집기에 없던 곳을 골랐다. 목록이 서버 렌더링이고 robots가 허용하는 곳만 등록(실측 12/10):
//   대구전통시장진흥재단 공지(목록 10건), 계룡시문화관광재단 공지(10건 — robots Crawl-delay 30, 목록 1쪽만),
//   충남문화관광재단 공지(11건). 보류: 금정문화재단·경산·홍주(목록이 스크립트로 그려짐), 고령(403), 영양(404), 칠곡(접속 실패).
// 글 링크 주소가 hrefRe에 맞는 <a>만 읽고, 제목은 링크 안 .title 칸(없으면 링크 글자 전체), 날짜는 링크 안·뒤 600자에서 찾는다.
function extractAnchorPatternCandidates(html, pageUrl, hrefRe) {
  const out = [];
  const seenUrls = new Set();
  const re = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]{0,1500}?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const href = m[1].replace(/&amp;/g, "&");
    if (!hrefRe.test(href)) continue;
    const titleCell = (m[2].match(/class="title"[^>]*>([\s\S]*?)<\/div>/) || [])[1];
    const title = cleanTitle(
      decodeEntities((titleCell || m[2]).replace(/<span class="notify">[\s\S]*?<\/span>/g, "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()
    );
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(href, pageUrl).href;
    } catch {
      continue;
    }
    if (seenUrls.has(absUrl)) continue;
    seenUrls.add(absUrl);
    const near = decodeEntities(`${m[2]} ${html.slice(re.lastIndex, re.lastIndex + 600)}`.replace(/<[^>]+>/g, ""));
    const d = near.match(/(20\d{2})\s*[.\-/]\s*(\d{1,2})\s*[.\-/]\s*(\d{1,2})/);
    out.push({ title, url: absUrl, postedDate: d ? `${d[1]}-${d[2].padStart(2, "0")}-${d[3].padStart(2, "0")}` : null });
  }
  return out;
}
const FOUNDATION_BOARDS = [
  ["대구전통시장진흥재단", "대구전통시장진흥재단 공지사항", "대구", null, "https://www.dtmsa.or.kr/announcement", /^\/announcement\/\d+/],
  ["계룡시문화관광재단", "계룡시문화관광재단 공지사항", "충남", "계룡", "https://www.gcfct.org/announcement", /^\/announcement\/view\/id\/\d+/],
  ["충남문화관광재단", "충남문화관광재단 공지사항", "충남", null, "https://www.cacf.or.kr/site/board/index.php?table_nm=tbl_notice", /table_nm=tbl_notice&fn=view&no=\d+/],
].map(([org, sourceOrg, region, city, url, hrefRe]) => ({
  org, sourceOrg, region, city, url, extractor: (html, pageUrl) => extractAnchorPatternCandidates(html, pageUrl, hrefRe),
  ...(/gcfct.org/.test(url) ? { crawlDelayMs: 30000 } : {}),
}));
// 2026-12-10: 글 링크가 스크립트 호출(raiseHit·pageviewform)인 게시판 — 번호·제목·날짜를 읽어 GET 상세 주소를 만든다(실측 GET 200).
//   경산문화관광재단 공지(raiseHit(1499,'/user/notice/announcement/view?idx=')), 홍주문화관광재단 일반공고(pageviewform('1911','1'))
function extractScriptLinkCandidates(html, rowRe, toUrl) {
  const out = [];
  const re = new RegExp(rowRe.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    out.push({ title, url: toUrl(m[1]), postedDate: m[3] ? m[3].replace(/\./g, "-") : null });
  }
  return out;
}
const SCRIPT_LINK_BOARDS = [
  // 칠곡문화관광재단 공지: goTo.view('list','205190','425','0501000000') → view.do?bIdx=205190&ptIdx=425&mId=0501000000(GET 200 실측)
  {
    org: "칠곡문화관광재단", sourceOrg: "칠곡문화관광재단 공지사항", region: "경북", city: "칠곡",
    url: "https://www.chilgokctf.or.kr/ctf/bbs/list.do?ptIdx=425&mId=0501000000",
    extractor: (html) =>
      extractScriptLinkCandidates(
        html,
        /goTo\.view\('list','(\d+)','425','0501000000'\);[^"]*"\s*title="([^"]{4,200}?)\s*게시글 바로가기"[\s\S]{0,1200}?list_date">(\d{4}-\d{2}-\d{2})/,
        (id) => `https://www.chilgokctf.or.kr/ctf/bbs/view.do?bIdx=${id}&ptIdx=425&mId=0501000000`
      ),
  },
  {
    org: "경산문화관광재단", sourceOrg: "경산문화관광재단 공지사항", region: "경북", city: "경산",
    url: "https://gsctf.or.kr/user/notice/announcement",
    extractor: (html) =>
      extractScriptLinkCandidates(
        html,
        /raiseHit\((\d+),'\/user\/notice\/announcement\/view\?idx='\);"[^>]*>([^<]{4,200})<\/a>[\s\S]{0,600}?(\d{4}-\d{2}-\d{2})/,
        (id) => `https://gsctf.or.kr/user/notice/announcement/view?idx=${id}`
      ),
  },
  {
    org: "홍주문화관광재단", sourceOrg: "홍주문화관광재단 일반공고", region: "충남", city: "홍성",
    url: "https://hongju.or.kr/home/board/brdList.do?menu_cd=000030",
    extractor: (html) =>
      extractScriptLinkCandidates(
        html,
        /pageviewform\('(\d+)',\s*'\d+'\);"[^>]*>\s*([^<]{4,200}?)\s*<\/a>[\s\S]{0,600}?ico_date">(\d{4}-\d{2}-\d{2})/,
        (id) => `https://hongju.or.kr/home/board/brdDetail.do?menu_cd=000030&num=${id}`
      ),
  },
];
// ---- 2026-12-10 신설(요청사항 — 서문야시장·상상마당 자동 수집) ----
// 서문·칠성야시장(대구전통시장진흥재단 운영) 공지사항: 그누보드 공개 목록. 매년 1월 매대운영자 본 모집 + 3·6월 추가 모집,
// 4~5월 프리마켓 운영 단체 공모(2023·2025·2026 확인). "매대운영자 추가 모집"처럼 단어 사이에 말이 끼어 공통 키워드로는
// 빠지므로 이 게시판 전용 제목 조건을 쓴다(모집·공모 + 매대·셀러·프리마켓·판매·부스·입점·운영자). 합격자·결과 공지는
// 상세 분류(결과·선정 공고)에서 걸러진다. 첨부 HWP는 2026-12-10 시험 수집에서 읽히지 않았다(본문 텍스트로만 판정).
const SEOMUN_TOPIC_RE = /매대|셀러|프리마켓|플리마켓|판매|부스|입점|운영자/;
function extractSeomunCandidates(html, pageUrl) {
  const out = [];
  const seenUrls = new Set();
  const re = /<a\b[^>]*href="([^"]*bo_table=notice&(?:amp;)?wr_id=(\d+)[^"]*)"[^>]*>([\s\S]{0,600}?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[3].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());
    if (title.length < 6 || title.length > 200) continue;
    if (!/모집|공모/.test(title) || !SEOMUN_TOPIC_RE.test(title)) continue;
    const url = `https://www.nightseomun.com/bbs/board.php?bo_table=notice&wr_id=${m[2]}`;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    out.push({ title, url, postedDate: null });
  }
  return out;
}
const SEOMUN_BOARDS = [
  {
    org: "서문·칠성야시장(대구전통시장진흥재단)",
    sourceOrg: "서문·칠성야시장 공지사항",
    url: "https://www.nightseomun.com/bbs/board.php?bo_table=notice",
    region: "대구",
    city: "중구",
    extractor: extractSeomunCandidates,
  },
];
// 2026-12-11 신설(요청사항 — 운영업체 공식 모집 채널 감시): 안동문화원 공지(그누보드, robots.txt 없음). 매년 3월 중순
// 「차전장군노국공주축제」(5월 초 5일간) 상가 모집 공고(2026: 제2026-7호, 3/16~3/31 — 사업자등록증 소지자 누구나, 안동 사업장 우선,
// 체험상가·플리마켓·일반상가 등)와 대형 먹거리존 부스 운영자 모집(제2026-6호)이 올라온다. 문화원 행사(사투리 대회·공모전 등)도
// 같은 게시판이라 모집·공모 + 상가·부스·먹거리·플리·판매·입점·셀러·매대·체험 제목만 담는다.
const ANDONG_CC_TOPIC_RE = /상가|부스|먹거리|플리|판매|입점|셀러|매대|체험/;
function extractAndongCcCandidates(html) {
  const out = [];
  const seenUrls = new Set();
  const re = /<a\b[^>]*href="([^"]*bo_table=notice&(?:amp;)?wr_id=(\d+)[^"]*)"[^>]*>([\s\S]{0,600}?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[3].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());
    if (title.length < 6 || title.length > 200) continue;
    if (!/모집|공모/.test(title) || !ANDONG_CC_TOPIC_RE.test(title)) continue;
    const url = `https://www.adcc.or.kr/bbs/board.php?bo_table=notice&wr_id=${m[2]}`;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    out.push({ title, url, postedDate: null });
  }
  return out;
}
const ANDONG_CC_BOARDS = [
  {
    org: "안동문화원",
    sourceOrg: "안동문화원 공지(차전장군노국공주축제)",
    url: "https://www.adcc.or.kr/bbs/board.php?bo_table=notice",
    region: "경북",
    city: "안동시",
    extractor: extractAndongCcCandidates,
  },
  {
    org: "안동문화원",
    sourceOrg: "안동문화원 공지(차전장군노국공주축제)",
    url: "https://www.adcc.or.kr/bbs/board.php?bo_table=notice&page=2",
    region: "경북",
    city: "안동시",
    extractor: extractAndongCcCandidates,
  },
];
// 2026-12-11 신설(요청사항): 비짓부산(부산관광공사 관광 포털) 공지사항 — robots 전체 허용. 별바다부산 나이트마켓 푸드부스 입점
// 공개모집(2026: 8/19~9/6, 첨부 공고문 PDF)이 부산관광공사 bto.or.kr 게시판에는 없고 여기만 올라왔다(실측). 목록 링크는
// "/ja/board/view.do?...&dataSid=N" 형태(제목 전체는 title 속성, 등록일은 같은 행의 날짜 칸)라 한국어 상세 주소로 바꿔 담는다.
// 공모전·교육 공지가 대부분이라 모집·공모 + 판매·입점·부스·셀러·마켓·푸드·플리 제목만 담는다.
const VISITBUSAN_TOPIC_RE = /입점|부스|셀러|마켓|푸드|플리|판매|참가\s*업체|운영\s*(?:업체|자)/;
function extractVisitBusanCandidates(html) {
  const out = [];
  const seenUrls = new Set();
  const re = /<a\b[^>]*href="[^"]*board\/view\.do\?[^"]*dataSid=(\d+)[^"]*"[^>]*title="([^"]+)"[^>]*>[\s\S]{0,400}?<\/a>\s*<\/td>[\s\S]{0,300}?(\d{4}\.\d{2}\.\d{2})/g;
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (!/모집|공모/.test(title) || !VISITBUSAN_TOPIC_RE.test(title)) continue;
    const url = `https://www.visitbusan.net/board/view.do?boardId=BBS_0000001&menuCd=DOM_000000204001000000&dataSid=${m[1]}`;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    out.push({ title, url, postedDate: m[3].replace(/\./g, "-") });
  }
  return out;
}
const VISITBUSAN_BOARDS = [1, 2, 3, 4].map((page) => ({
  org: "비짓부산(부산관광공사 관광 포털)",
  sourceOrg: "비짓부산 공지사항",
  url: `https://www.visitbusan.net/board/list.do?boardId=BBS_0000001&menuCd=DOM_000000204001000000&paging=ok&startPage=${page}`,
  region: "부산",
  city: "부산",
  extractor: extractVisitBusanCandidates,
}));
// 2026-12-11 신설(요청사항): 대구 북구도시재생지원센터 '홍보모집' 갤러리 게시판(그누보드, robots 허용 — /adm만 금지).
// 침산오봉산길장터 셀러 모집 등 도시재생 마을 장터 셀러 모집이 올라온다(교육·수강생·입주기업 모집 글이 더 많음).
// 제목은 class="pic_li_tit" 링크 안(주석 뒤)에 있다. 모집·공모 + 셀러·장터·마켓·판매·플리·부스 제목만 담는다.
const DGBG_TOPIC_RE = /셀러|장터|마켓|판매|플리|부스/;
function extractDgbgCandidates(html) {
  const out = [];
  const seenUrls = new Set();
  const re = /<a\b[^>]*href="[^"]*bo_table=prShare&(?:amp;)?wr_id=(\d+)[^"]*"[^>]*class="pic_li_tit"[^>]*>([\s\S]{0,600}?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2].replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());
    if (title.length < 4 || !/모집|공모/.test(title) || !DGBG_TOPIC_RE.test(title)) continue;
    const url = `https://newdgbg.or.kr/bbs/board.php?bo_table=prShare&wr_id=${m[1]}`;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    out.push({ title, url, postedDate: null });
  }
  return out;
}
const DGBG_BOARDS = [1, 2].map((page) => ({
  org: "대구 북구도시재생지원센터",
  sourceOrg: "대구 북구도시재생지원센터 홍보모집",
  url: `https://newdgbg.or.kr/bbs/board.php?bo_table=prShare&page=${page}`,
  region: "대구",
  city: "북구",
  extractor: extractDgbgCandidates,
}));
// 2026-12-11 신설(요청사항 — 수동 확인 대상 중 공개 경로): 예천문화관광재단 공지(robots: /admin·/home·/gallery만 금지).
// 예천활축제(가을) 먹거리부스·푸드트럭, 삼강나루주막축제 푸드트럭, 용궁순대축제 보물장터 모집이 올라온다. 목록은
// <a href="/notice/{uuid}">제목</a> + <time datetime="YYYY-MM-DD ..."> 형태. 공고문 PDF가 스캔 이미지인 경우가 있어(2026 예천활축제
// 먹거리부스 실측 — 추출 글자 없음) 조건은 첨부 원문 확인이 필요할 수 있다(메모에 자동 표시). 예천 소재 한정 공고가 많다.
const YCTF_TOPIC_RE = /먹거리|부스|푸드|장터|플리|셀러|판매|입점|마켓/;
function extractYctfCandidates(html) {
  const out = [];
  const seenUrls = new Set();
  const re = /<a\b[^>]*href="\/notice\/([0-9a-f-]{36})"[^>]*>([\s\S]{0,300}?)<\/a>[\s\S]{0,200}?<time\s+datetime="(\d{4}-\d{2}-\d{2})/g;
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());
    if (!/모집|공모/.test(title) || !YCTF_TOPIC_RE.test(title)) continue;
    const url = `https://www.yctf.kr/notice/${m[1]}`;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    out.push({ title, url, postedDate: m[3] });
  }
  return out;
}
const YCTF_BOARDS = [1, 2].map((page) => ({
  org: "예천문화관광재단",
  sourceOrg: "예천문화관광재단 공지사항",
  url: page === 1 ? "https://www.yctf.kr/notice" : `https://www.yctf.kr/notice?page=${page}`,
  region: "경북",
  city: "예천군",
  extractor: extractYctfCandidates,
}));
// 2026-12-12 신설(요청사항 — 정기 주말 판매처 공식 모집 경로): 동성로 놀장 운영사무국 누리집 공지사항(dnf25.com/notice, robots는
// /admin·/home·/gallery·/login 등만 금지). 2026년 연중 매주 토·일 동성로(대구 중구) 판매 부스를 매달 "N월 부스 참가자 모집"으로
// 올리고(실측: 8·9·10·11·12월·2027 설날), 연간 먹거리 부스(2027: 11/23~2027-02-05, '디저트' 명시)·문화예술 체험부스 공고도 여기
// 올라온다. 목록은 <a class="title" href="/board/view/{번호}/1326"><span class="title-text">제목</span> + board-date 칸.
const DNF25_TOPIC_RE = /부스|셀러|먹거리|판매|참가자/;
function extractDnf25Candidates(html) {
  const out = [];
  const seenUrls = new Set();
  const re = /<a class="title" href="\/board\/view\/(\d+)\/(\d+)"><span class="title-text">([^<]{4,200})<\/span>[\s\S]{0,300}?board-date">(\d{4}-\d{2}-\d{2})/g;
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[3]).replace(/\s+/g, " ").trim());
    if (!/모집|공모/.test(title) || !DNF25_TOPIC_RE.test(title)) continue;
    // 지난달 회차 공고("2026 동성로놀장 8월 부스 참가자 모집")는 이미 끝난 운영분이라 담지 않는다(제목의 연·월 기준).
    const ym = title.match(/(20\d{2})\s*년?[^\d]{0,12}?(\d{1,2})\s*월/);
    if (ym && `${ym[1]}-${ym[2].padStart(2, "0")}` < new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 7)) continue;
    const url = `https://dnf25.com/board/view/${m[1]}/${m[2]}`;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    out.push({ title, url, postedDate: m[4] });
  }
  return out;
}
// 2026-12-12 신설(요청사항 — 울산 사업자가 자격을 충족하는 판매전): 울산지방중소벤처기업청 공지사항(mss.go.kr, robots 전체 허용).
// 동행축제 '소상공인 제품 상생판매전'(2026: 현대백화점 울산동구점 광장 5/8~10·롯데백화점 울산점 광장 5/4~6 — 3/27 공고, 4/10 마감)
// 참가기업 모집이 여기 올라온다(울산지역 소재 소상공인 대상, 부스·전기·테이블 무료, 식품 완제품·먹거리 조리 업체 가능 — 첨부 공고문
// 실측). 수출·R&D 지원 공고가 대부분이라 모집·공고 + 동행축제·판매전·페스타·축제·마켓·장터·부스 제목만 담는다. 목록 행은
// <tr onclick="doBbsFView('254','{번호}',…)" title="제목"> … <td>YYYY.MM.DD</td>, 상세는 View.do GET.
const ULSAN_SME_TOPIC_RE = /동행\s*축제|판매전|페스타|축제|마켓|장터|부스|입점|셀러/;
function extractUlsanSmeCandidates(html) {
  const out = [];
  const seenUrls = new Set();
  const re = /doBbsFView\('254','(\d+)'[^"]*"\s*title="([^"]{4,200})"[\s\S]{0,12000}?<td>(\d{4})\.(\d{2})\.(\d{2})<\/td>/g; // 행 안 공백이 길다(실측 제목→등록일 5.6천 자)
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (!/모집|공고|공모/.test(title) || !ULSAN_SME_TOPIC_RE.test(title)) continue;
    const url = `https://www.mss.go.kr/site/ulsan/ex/bbs/View.do?cbIdx=254&bcIdx=${m[1]}&parentSeq=${m[1]}`;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    out.push({ title, url, postedDate: `${m[3]}-${m[4]}-${m[5]}` });
  }
  return out;
}
const ULSAN_SME_BOARDS = [
  {
    org: "울산지방중소벤처기업청",
    sourceOrg: "울산지방중소벤처기업청 공지사항(동행축제 판매전)",
    url: "https://www.mss.go.kr/site/ulsan/ex/bbs/List.do?cbIdx=254",
    region: "울산",
    city: null,
    extractor: extractUlsanSmeCandidates,
  },
];
const DNF25_BOARDS = [
  {
    org: "동성로 놀장 운영사무국",
    sourceOrg: "동성로 놀장 공지사항",
    url: "https://dnf25.com/notice",
    region: "대구",
    city: "중구",
    extractor: extractDnf25Candidates,
  },
];
// 2026-12-11 신설(요청사항 — 포항 집중 조사): 포항시 누리집 고시/일반 공고(www.pohang.go.kr/portal/saeol/gosi, robots 허용).
// 포항시 축제 부스 모집(해병대문화축제 플리마켓·먹거리, 미앤미 페스티벌, 낙화의 밤, 해뜨면 국수축제, 10미 야장축제, 포항독서대전
// 북마켓·체험부스, 철길숲야행, 동해면 막걸리축제, 달빛포차 등 — 2026년만 10건 이상)이 여기에 올라오지만, 기존 eminwon 목록 수집은
// 하루 수십 건의 행정 공고 중 앞쪽 몇 쪽만 봐서 거의 놓쳤다(실측: 포항 eminwon에서 저장된 모집 0건). 이 게시판은 제목 검색이
// GET(seCode=01&searchType=tit&searchTxt=…)으로 동작하므로 키워드별 1쪽(최신 10건)을 읽는다. 상세는 GET, 첨부는
// goDownload(소문자) → eminwon FileDown.jsp(GODOWNLOAD_RE에서 처리).
const POHANG_GOSI_TOPIC_RE = /부스|셀러|플리|마켓|야시장|입점|판매|장터|체험\s*(?:부스|셀러)|먹거리|푸드|팝업/; // "체험" 단독은 체험주택·체험단 등 무관 공고가 걸려(실측) 체험부스·셀러만
function extractPohangGosiCandidates(html) {
  const out = [];
  const seenUrls = new Set();
  const re = /data-action="\/portal\/saeol\/gosi\/view\.do\?notAncmtMgtNo=(\d+)&(?:amp;)?mid=0202010000"[^>]*>([\s\S]{0,400}?)<\/a>[\s\S]{0,300}?class="list_date">\s*(\d{4}-\d{2}-\d{2})/g;
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());
    if (!/모집|공모/.test(title) || !POHANG_GOSI_TOPIC_RE.test(title)) continue;
    const url = `https://www.pohang.go.kr/portal/saeol/gosi/view.do?notAncmtMgtNo=${m[1]}&mid=0202010000`;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    out.push({ title, url, postedDate: m[3] });
  }
  return out;
}
const POHANG_GOSI_BOARDS = ["부스", "셀러", "플리마켓", "마켓", "야시장", "입점", "체험", "판매자", "팝업"].map((kw) => ({
  org: "포항시청 고시/일반 공고(누리집)",
  sourceOrg: "포항시청 고시/일반 공고(누리집 제목 검색)",
  url: `https://www.pohang.go.kr/portal/saeol/gosi/list.do?mid=0202010000&seCode=01&searchType=tit&searchTxt=${encodeURIComponent(kw)}&page=1`,
  region: "경북",
  city: "포항시",
  extractor: extractPohangGosiCandidates,
}));
// 2026-12-11 신설(요청사항 — 경주 집중 조사): 경주시청 공지사항(mnu_uid=416)은 제목 검색이 GET으로 동작한다
// (pageNo=1&step=1&srchEnable=1&srchColumn=bod_title&srchKeyword=…&srchSDate=1960-01-01&srchEDate=9999-12-31). 기존 공지사항 수집은
// 목록 앞쪽만 봐서 국가유산야행 공예장터·아나바다 부스, 윈터포차라이트 음식부스, 여성행복드림센터 가족친화 장터(플리마켓·체험부스),
// 동궁장터 입점 공모 같은 모집을 놓쳤다(실측). 상세 주소는 기존 경주 공지 수집과 같은 형식(srchKeyword 빈 값)으로 맞춰 중복을 막는다.
// 첫 5행은 고정 공지라 제목 조건(모집·공모 + 부스·셀러·플리 등)으로 걸러진다. 상세 본문은 document.write로 그려진다(expandDocumentWriteBlocks).
const GYEONGJU_NOTICE_TOPIC_RE = /부스|셀러|플리|마켓|야시장|입점|판매|장터|체험\s*(?:부스|셀러)|먹거리|푸드|팝업/;
function extractGyeongjuNoticeSearchCandidates(html) {
  const out = [];
  const seenUrls = new Set();
  // 첨부가 있는 행은 파일 아이콘 링크가 여러 개 붙어 날짜 칸이 멀어진다 — 같은 행(</tr> 전) 안에서만 찾는다.
  const re = /parm_bod_uid=(\d+)[^"]*"[^>]*>([^<]{2,200})<\/a>(?:(?!<\/tr>)[\s\S]){0,6000}?<td class="date">\s*(\d{4}-\d{2}-\d{2})/g;
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (!/모집|공모/.test(title) || !GYEONGJU_NOTICE_TOPIC_RE.test(title)) continue;
    // 제목 검색은 2014년 글까지 나온다 — 최근 3년(등록일 기준) 모집만 담는다(요청사항: 최근 3년 이력).
    if (m[3] < new Date(Date.now() - 3 * 365 * 864e5).toISOString().slice(0, 10)) continue;
    const url =
      `https://www.gyeongju.go.kr/open_content/ko/page.do?pageNo=1&pagePrvNxt=1&pageRef=0&pageOrder=0&step=258&parm_bod_uid=${m[1]}` +
      `&srchVoteType=-1&parm_mnu_uid=0&srchEnable=1&srchBgpUid=-1&srchKeyword=&srchSDate=1960-01-01&srchColumn=&srchEDate=9999-12-31&mnu_uid=416&`;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    out.push({ title, url, postedDate: m[3] });
  }
  return out;
}
const GYEONGJU_NOTICE_SEARCH_BOARDS = ["부스", "셀러", "플리마켓", "야시장", "입점", "장터", "마켓", "판매자", "먹거리"].map((kw) => ({
  org: "경주시청 공지사항(제목 검색)",
  sourceOrg: "경주시청 공지사항(제목 검색)",
  url:
    `https://www.gyeongju.go.kr/open_content/ko/page.do?pageNo=1&step=1&srchEnable=1&srchColumn=bod_title&srchKeyword=${encodeURIComponent(kw)}` +
    `&srchSDate=1960-01-01&srchEDate=9999-12-31&mnu_uid=416`,
  region: "경북",
  city: "경주시",
  extractor: extractGyeongjuNoticeSearchCandidates,
}));
// 2026-12-11 신설(지역 집중 조사 — 기장): 기장군 알림사항(BBS_0000002) 제목 검색이 GET(searchType=DATA_TITLE&keyword=…)으로 동작.
// 정관·기장 나눔 프리마켓 셀러(상·하반기), 일광읍 프리마켓, 다시미마켓(기장 소재 사회적경제기업), 차성문화제·청소년어울마당 부스 모집이
// 올라온다(기존 기장군 eminwon 고시공고 수집에는 없음 — 실측). 행: <a … dataSid=N" title="제목">…</a> … | 부서 | YY.MM.DD
const GIJANG_TOPIC_RE = /부스|셀러|플리|프리마켓|마켓|장터|입점|판매|먹거리|체험\s*(?:부스|셀러)/;
function extractGijangNoticeCandidates(html) {
  const out = [];
  const seenUrls = new Set();
  const re = /href="[^"]*board\/view\.gijang\?[^"]*dataSid=(\d+)[^"]*"\s+title="([^"]+)"[\s\S]{0,600}?(\d{2})\.(\d{2})\.(\d{2})/g;
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (!/모집|공모/.test(title) || !GIJANG_TOPIC_RE.test(title)) continue;
    const postedDate = `20${m[3]}-${m[4]}-${m[5]}`;
    if (postedDate < new Date(Date.now() - 3 * 365 * 864e5).toISOString().slice(0, 10)) continue;
    const url = `https://www.gijang.go.kr/board/view.gijang?boardId=BBS_0000002&menuCd=DOM_000000101001001000&dataSid=${m[1]}`;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    out.push({ title, url, postedDate });
  }
  return out;
}
const GIJANG_NOTICE_BOARDS = ["부스", "셀러", "프리마켓", "플리마켓", "장터", "입점", "먹거리"].map((kw) => ({
  org: "기장군 알림사항(제목 검색)",
  sourceOrg: "기장군 알림사항(제목 검색)",
  url: `https://www.gijang.go.kr/board/list.gijang?boardId=BBS_0000002&menuCd=DOM_000000101001001000&searchType=DATA_TITLE&searchOperation=OR&keyword=${encodeURIComponent(kw)}`,
  region: "부산",
  city: "기장군",
  extractor: extractGijangNoticeCandidates,
}));
// 2026-12-11 신설(지역 집중 조사 — 창원): 창원시청 '새소식'(gcode=1009) 제목 검색이 GET(amode=list&stype=title&sstring=…)으로 동작.
// 창원음식문화축제 홍보판매·체험부스, 반려동물 문화축제 댕냥이 플리마켓 판매자, 마산국화축제 체험부스 입점자, 진해중앙시장
// 플리마켓·야시장 판매참가자 모집이 여기에 올라온다(기존 수집은 보도자료 게시판 — 실측). 최근 3년 등록일만 담는다.
const CHANGWON_NEWS_TOPIC_RE = /부스|셀러|플리|프리마켓|마켓|야시장|장터|입점|판매|먹거리|체험\s*(?:부스|셀러)/;
function extractChangwonNewsCandidates(html) {
  const out = [];
  const seenUrls = new Set();
  const re = /href="\?gcode=1009&(?:amp;)?idx=(\d+)&(?:amp;)?amode=view[^"]*"[^>]*>([\s\S]{0,400}?)<\/a>(?:(?!<\/tr>)[\s\S]){0,600}?<td>\s*(\d{4}-\d{2}-\d{2})\s*<\/td>/g;
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());
    if (!/모집|공모/.test(title) || !CHANGWON_NEWS_TOPIC_RE.test(title)) continue;
    if (m[3] < new Date(Date.now() - 3 * 365 * 864e5).toISOString().slice(0, 10)) continue;
    const url = `https://www.changwon.go.kr/cwportal/10310/10429/10430.web?gcode=1009&idx=${m[1]}&amode=view`;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    out.push({ title, url, postedDate: m[3] });
  }
  return out;
}
// 2026-12-14(요청사항 — 2027 진해 벚꽃 시즌 감시 강화): "벚꽃"·"군항"도 제목 검색한다. 제목에 모집·공모와 부스·판매 등 주제어가 함께 있어야 하는 조건은 그대로
// (2022~2026 실측: 이 두 낱말의 모집 글은 문화아카데미·자원봉사·공모전뿐이라 걸러지고, 판매 부스 모집이 올라오면 잡힌다).
const CHANGWON_NEWS_BOARDS = ["부스", "셀러", "플리마켓", "프리마켓", "야시장", "입점", "장터", "먹거리", "벚꽃", "군항"].map((kw) => ({
  org: "창원시청 새소식(제목 검색)",
  sourceOrg: "창원시청 새소식(제목 검색)",
  url: `https://www.changwon.go.kr/cwportal/10310/10429/10430.web?gcode=1009&amode=list&cpage=1&stype=title&sstring=${encodeURIComponent(kw)}`,
  region: "경남",
  city: "창원시",
  extractor: extractChangwonNewsCandidates,
}));
// 2026-12-13 신설(요청사항 — 진해구 최우선 집중 조사, 2027 진해군항제 참가 목표): 창원시 누리집 '군항제 > 공지사항'(gcode=1329,
// 관광과). 진해군항제 공식 누리집(jgfestival.or.kr)은 2026-12-13 실측 HTTPS 인증서 만료(2026-04-13)·HTTP 503이라 읽지 않고, 같은
// 공고가 함께 게시되는 이 게시판을 쓴다(실측: 『제62회』 한시적 영업시설 추가 모집 2024-03-16, 『제63회』 입점 모집 2025-02-18,
// 『제64회』 입점 모집(추가공고) 2026-03-10 — 공고문은 첨부 PDF·HWP). 판매·입점·부스·마켓 모집만 담고, 푸드트럭 전용 모집·행사 대행
// 용역·평가위원·봉사자·공연/경연 참가자 모집은 뺀다(요청사항: 푸드트럭 전용 제외).
const CHANGWON_GUNHANG_TOPIC_RE = /영업\s*시설|입점|부스|마켓|플리|셀러|판매|향토|브랜드\s*페어|빌리지|포차|장터/;
const CHANGWON_GUNHANG_EXCLUDE_RE = /용역|평가\s*위원|봉사자|통역|공모전|경연|가요|예선|퍼레이드|주관\s*단체|심포니|문화행사\s*참여자/;
function extractChangwonGunhangCandidates(html) {
  const out = [];
  const seenUrls = new Set();
  // 행 안 공백이 길어 제목~등록일 사이가 600자를 넘는 행이 있다(실측) — 같은 행(</tr> 전) 안에서 1500자까지 본다.
  const re = /href="\?gcode=1329&(?:amp;)?idx=(\d+)&(?:amp;)?amode=view[^"]*"[^>]*>([\s\S]{0,400}?)<\/a>(?:(?!<\/tr>)[\s\S]){0,1500}?<td>\s*(\d{4}-\d{2}-\d{2})\s*<\/td>/g;
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());
    if (!/모집|공모|공고/.test(title) || !CHANGWON_GUNHANG_TOPIC_RE.test(title) || CHANGWON_GUNHANG_EXCLUDE_RE.test(title)) continue;
    // 푸드트럭만 모집하는 공고는 제외(제목에 부스·입점·영업시설 등 다른 판매 형태가 함께 있으면 담는다)
    if (/푸드\s*트럭/.test(title) && !/영업\s*시설|입점|부스|셀러|플리/.test(title)) continue;
    if (m[3] < new Date(Date.now() - 3 * 365 * 864e5).toISOString().slice(0, 10)) continue;
    const url = `https://www.changwon.go.kr/cwportal/depart/11063/11090/13030.web?gcode=1329&idx=${m[1]}&amode=view`;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    out.push({ title, url, postedDate: m[3] });
  }
  return out;
}
const CHANGWON_GUNHANG_BOARDS = [1, 2, 3, 4].map((page) => ({
  org: "창원시 진해군항제 공지사항",
  sourceOrg: "창원시 진해군항제 공지사항(관광과)",
  url: `https://www.changwon.go.kr/cwportal/depart/11063/11090/13030.web?gcode=1329&amode=list&cpage=${page}`,
  region: "경남",
  city: "창원시 진해구",
  extractor: extractChangwonGunhangCandidates,
}));
// 2026-12-13 신설(요청사항 — 진해군항상권 벚꽃 플리마켓): 창원시상권활성화재단 진해군항상권활성화센터 카카오톡 채널(pf.kakao.com/_KmxhFG,
// robots.txt 전체 허용)의 공개 글 목록. 채널 화면이 쓰는 공개 JSON(로그인 불필요)을 읽는다. 실측: 2025-03-19 '5차년도 진해군항상권 벚꽃
// 플리마켓 셀러 모집'(모집 3/7~3/20 17:00, 행사 4/4~6 화천상가 골목, 신청 카카오톡채널 '군항상권 벚꽃플리마켓')은 월별 소식 글 안에
// 들어 있어 본문까지 보고 고른다. 셀러·판매자·부스 모집 줄이 있는 글만 담고(강사·수강생·공연 참가자 모집 제외), 그 줄을 이름으로 쓴다.
const KAKAO_SELLER_LINE_RE = /^.*(?:셀러|판매자|판매\s*부스|입점|참가\s*업체|플리마켓\s*참가)[^\n]{0,30}(?:모집|공모)[^\n]*$/m;
async function loadKakaoChannelPosts(board) {
  let lastErr;
  for (let attempt = 0; attempt <= FETCH_MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(`https://pf.kakao.com/rocket-web/web/profiles/${board.kakaoChannel}/posts?includePinnedPost=true`, {
        headers: { "User-Agent": BROWSER_UA, Referer: board.url },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt < FETCH_MAX_RETRIES) await sleep(FETCH_RETRY_DELAY_MS);
    }
  }
  throw lastErr;
}
function extractKakaoChannelCandidates(text, boardUrl) {
  const items = JSON.parse(text).items;
  if (!Array.isArray(items)) throw new Error("카카오 채널 글 목록 형식 변경 의심");
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const out = [];
  for (const p of items) {
    const body = (p.contents || []).map((c) => c.v || "").join("\n");
    // 모집 줄이 여러 개면 "…셀러 모집"처럼 모집으로 끝나는 공고 제목 줄을 고른다("…모집했습니다~" 같은 소개 문장보다 우선).
    const lines = body.split("\n").filter((l) => new RegExp(KAKAO_SELLER_LINE_RE.source).test(l));
    const line = lines.find((l) => /(?:모집|공모)\s*$/.test(l.trim())) || lines[0];
    if (!line) continue;
    const title = cleanTitle(line.replace(/[^\p{L}\p{N}\s()·,.\-~:]/gu, " ").replace(/\s+/g, " ").trim()) || p.title;
    const postedDate = p.published_at ? new Date(p.published_at + 9 * 3600e3).toISOString().slice(0, 10) : null;
    out.push({
      title,
      url: `${boardUrl.replace(/\/$/, "")}/${p.id}`,
      postedDate,
      detailHtml: `<div class="post"><h1>${esc(p.title || title)}</h1><p>${esc(body).replace(/\n/g, "<br>")}</p></div>`,
    });
  }
  return out;
}
const KAKAO_CHANNEL_BOARDS = [
  {
    org: "진해군항상권활성화센터(카카오 채널)",
    sourceOrg: "진해군항상권활성화센터 카카오톡 채널",
    url: "https://pf.kakao.com/_KmxhFG",
    kakaoChannel: "_KmxhFG",
    region: "경남",
    city: "창원시 진해구",
    sourceCategory: "organizer",
    listLoader: loadKakaoChannelPosts,
    extractor: extractKakaoChannelCandidates,
  },
];
// 2026-12-15 신설(요청사항 — 신규 민간 모집 경로): 당근 동네업체(비즈프로필) 공개 화면. robots.txt "User-agent: *"는 /kr/local-profile/을
// 막지 않는다(실측). 프로필 HTML에 든 소식 목록(bizPosts: 주소·제목·작성일·본문)에서 셀러·입점 모집 글만 고른다. 운영자가 옛 모집 글을
// 지우지 않아 첫 실행에 2024년 글이 새 공고처럼 들어오지 않도록 최근 120일 안에 쓴 글만 담는다.
// 대상은 셀러 모집 글이 실제로 확인된 운영자만(2026-12-15 확인): 태화강 에코마켓(2024-05·09 셀러 모집), 마켓보인동(2024-09·2025-04·2026-04),
// 경주 밤도깨비마켓(2025-03), SC플리마켓(2025-02 상시 모집), 창원프리마켓(창플 — 먹거리업체 선주문·회차 안내), 마켓 담다(진해 — 회차 안내 감시).
const DAANGN_SELLER_RE = /(?:셀러|샐러|판매자|입점|참가\s*업체|먹거리\s*업체|부스)[^\n]{0,30}(?:모집|공모|신청)/;
const DAANGN_RECENT_DAYS = 120;
function extractDaangnProfileCandidates(html, boardUrl, nowMs = Date.now()) {
  const at = html.indexOf('"bizPosts":[');
  if (at < 0) {
    if (!/당근/.test(html)) throw new Error("당근 프로필 화면 형식 변경 의심");
    return []; // 소식이 없는 프로필
  }
  // 글마다 content 배열이 들어 있어 정규식으로는 끝을 못 찾는다 — 문자열 안을 건너뛰며 대괄호 짝으로 배열 끝을 찾는다.
  const start = at + '"bizPosts":'.length;
  let depth = 0;
  let end = -1;
  for (let i = start, inStr = false; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (ch === "\\") i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  let posts;
  try {
    posts = JSON.parse(html.slice(start, end));
  } catch {
    throw new Error("당근 프로필 소식 목록 형식 변경 의심");
  }
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const out = [];
  for (const p of posts) {
    const body = (p.content || []).map((c) => c.value || "").join("");
    if (!DAANGN_SELLER_RE.test(`${p.title || ""}\n${body}`)) continue;
    const created = Date.parse(p.createdAt || "");
    if (!created || nowMs - created > DAANGN_RECENT_DAYS * 86400e3) continue;
    out.push({
      title: cleanTitle(p.title || "") || "당근 소식(제목 없음)",
      url: new URL(p.id, "https://www.daangn.com").href,
      postedDate: new Date(created + 9 * 3600e3).toISOString().slice(0, 10),
      detailHtml: `<div class="post"><h1>${esc(p.title || "")}</h1><p>${esc(body).replace(/\n/g, "<br>")}</p></div>`,
    });
  }
  return out;
}
const DAANGN_PROFILE_BOARDS = [
  ["태화강 에코마켓", "태화강-에코마켓-g371zp8q1e83", "울산", "중구"],
  ["마켓보인동", "마켓보인동-nxpgua8zkau2", "경북", "경산시"],
  ["경주 밤도깨비마켓", "경주-밤도깨비마켓-6c1q5xrsd9rw", "경북", "경주시"],
  ["SC플리마켓", "에스씨플리마켓-qej7x8bb4r7a", "대구", null],
  ["창원프리마켓(창플)", "창원프리마켓-9e2zt4mb6mba", "경남", "창원시"],
  ["마켓 담다(진해)", "마켓-담다-koahk6d819oz", "경남", "창원시 진해구"],
].map(([name, slug, region, city]) => ({
  org: `${name}(당근 비즈프로필)`,
  sourceOrg: `${name} 당근 비즈프로필 소식`,
  url: `https://www.daangn.com/kr/local-profile/${encodeURIComponent(slug)}/`,
  region,
  city,
  sourceCategory: "organizer",
  extractor: extractDaangnProfileCandidates,
}));
// 2026-12-11 신설(robots 준수 점검 — 등록 URL 298개를 각 사이트 robots.txt "User-agent: *" 규칙과 대조): 아래 사이트는 일반 수집기에
// 사이트 전체(Disallow: /) 또는 해당 게시판 경로를 금지한다 — 충북도청·세종시청·대구시 뉴스룸·부산 남구청·대구 달서구청·산청군청·
// 서귀포시청·마포구청(전체 금지), 부산관광공사(전체 + /*Board.do), 남양주시청(/*selectBbsNttList.do*), 송파구청(/www/selectBbsNttList.do).
// 밀양시청 /web/bbs/는 MIRYANG_BOARDS를 비워 처리. 사이트가 robots를 바꾸면 다시 점검한다.
const ROBOTS_DISALLOWED_URL_RE =
  /^https?:\/\/(?:www\.chungbuk\.go\.kr\/|www\.sejong\.go\.kr\/|info\.daegu\.go\.kr\/|www\.bsnamgu\.go\.kr\/|www\.dalseo\.daegu\.kr\/|www\.sancheong\.go\.kr\/|www\.seogwipo\.go\.kr\/|www\.mapo\.go\.kr\/|bto\.or\.kr\/|www\.nyj\.go\.kr\/[^?]*selectBbsNttList\.do|www\.songpa\.go\.kr\/www\/selectBbsNttList\.do)/;
// KT&G 상상마당 공모/지원사업: 목록 화면(/support/list)이 POST JSON(/support/selectSupportList/ALL)으로 채워진다(robots 전체 허용).
// 부산 공간(spaceCd "BS")의 셀러·마켓 모집만 담는다(실측: '상상하는 마케트' 매월 셀러 모집 — 10월분 9/1~9/20, 11월분 10/14~11/1).
// 상세(/support/detail/{seq})는 GET으로 열린다. 홍대(HD) 등 수집 지역 밖 공간은 담지 않는다.
const SANGSANG_TOPIC_RE = /셀러|마케트|마켓|플리|프리마켓|부스|입점|판매/;
async function loadSangsangSupportList(board) {
  let lastErr;
  for (let attempt = 0; attempt <= FETCH_MAX_RETRIES; attempt++) {
    try {
      const res = await fetch("https://www.sangsangmadang.com/support/selectSupportList/ALL", {
        method: "POST",
        headers: { "User-Agent": BROWSER_UA, "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", Referer: board.url },
        body: "spaceCd=ALL&page=&srchTxt=",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt < FETCH_MAX_RETRIES) await sleep(FETCH_RETRY_DELAY_MS);
    }
  }
  throw lastErr;
}
function extractSangsangCandidates(text) {
  const list = ((JSON.parse(text).supportListInfo || {}).supportList || []);
  if (!list.length) throw new Error("공모 목록 0건(응답 구조 변경 의심)");
  return list
    .filter((r) => r.spaceCd === "BS" && SANGSANG_TOPIC_RE.test(r.title || ""))
    .map((r) => ({
      title: cleanTitle(decodeEntities(r.title).replace(/\s+/g, " ").trim()),
      url: `https://www.sangsangmadang.com/support/detail/${r.seq}`,
      postedDate: (r.receiptStartDt || "").replace(/\./g, "-") || null,
    }));
}
const SANGSANG_BOARDS = [
  {
    org: "KT&G 상상마당 부산",
    sourceOrg: "상상마당 부산 공모(상상하는 마케트)",
    url: "https://www.sangsangmadang.com/support/list",
    region: "부산",
    city: "부산진구",
    listLoader: loadSangsangSupportList,
    extractor: extractSangsangCandidates,
  },
];
const USMBC_BOARDS = [
  {
    org: "울산MBC",
    sourceOrg: "울산MBC 문화행사 안내",
    url: "https://www.usmbc.co.kr/CulturalEventGuide",
    region: "울산",
    city: null,
    extractor: extractUsmbcCandidates,
  },
];

// ---- 경주시·김해시 확대 (2026-10-15 수동 검증) ----
// 조사 방법: 각 사이트를 직접 fetch해서 실제 서버 렌더링 HTML에 글 목록이 나오는지
// 확인하고, 나온 경우에만 등록함(추측 URL 없음). 조사 결과:
//   - 경주시청 메인 사이트(gyeongju.go.kr)는 "page.do?mnu_uid=N" 게시판이 서버
//     렌더링되어 VERIFIED. 공지사항(416)·고시공고(423)는 실제 글이 있었음.
//   - 경주시 신라문화제 공식 사이트(gyeongju.go.kr/sillafestival)도 같은 CMS라
//     VERIFIED — 실제로 "2026 제53회 신라문화제 지역예술인 버스킹 참여자 모집
//     공고"(2026-09-03 게시)를 확인함.
//   - 김해시청 메인 사이트(gimhae.go.kr)는 공지사항/고시공고 URL(00024.web,
//     00029.web)에 접속은 되지만 실제 게시글 목록이 서버 HTML에 없고 자바스크립트로
//     그려지는 구조라 정규식 수집이 불가능 — SKIPPED(추측 등록 금지 원칙에 따라 제외).
//     김해문화관광재단(ghcf.or.kr)도 접속 자체가 실패(ERR fetch failed)해 제외.
//   - 김해시 진영단감축제 공식 사이트(gimhae.go.kr/dangam)는 서버 렌더링되어
//     VERIFIED — 실제로 "제42회 김해진영단감축제 체험부스팀. 공연팀 모집안내"
//     (2026-08-14 게시)를 확인함.
// 한계(정직하게 기록): 두 사이트 모두 모집기간·참가자격·신청방법이 본문 텍스트가
// 아니라 첨부파일(포스터 이미지 .jpg 또는 한글파일 .hwp)에만 들어있어, 정규식으로는
// 읽을 수 없음. 날짜를 추출하지 못한 항목은 recruitStatus를 "unknown"(확인필요)으로
// 남기고, memo에 "첨부파일 원문 확인 필요"라고 명시함 — 절대 임의로 모집중/마감을
// 추정하지 않음.
// 2026-10-22 수정: 경주시청의 3개 게시판(공지사항·고시공고·신라문화제)은 영주·경산과
// 완전히 같은 "open_content/.../page.do?mnu_uid=" CMS(parm_bod_uid= 링크 + title 속성 +
// 근처 YYYY-MM-DD 날짜)라는 게 실제 fetch로 재확인됨(OPEN_CONTENT_ITEM_RE가 그대로
// 매치됨) — 그런데도 처음 추가할 때(2026-10-15) extractor를 지정하지 않아 기본
// extractPostCandidates()가 쓰였고, 이 기본 추출기는 postedDate를 전혀 뽑지 않음.
// 그래서 "접수기간: 공고일 ~ M.D"(공고일을 postedDate로 추론하는 extractDateRange의
// APPLY_PERIOD_ANNOUNCE_RE 분기)가 postedDate 없이는 시작일을 못 메워 "확인 필요"로
// 남는 사례가 실제로 있었음(윈터포차라이트 음식부스 모집 — 참가자격·마감일·장소·참가비는
// PDF에서 정상 추출됐는데 postedDate가 없어 시작일만 비어 있었음). extractor를 명시해
// postedDate를 채워주면, 앞으로 수집되는 글은 이 분기가 실제 시작일까지 확정할 수 있다.
const GYEONGJU_GIMHAE_BOARDS = [
  {
    org: "경주시청",
    sourceOrg: "경주시청 공지사항",
    url: "https://www.gyeongju.go.kr/open_content/ko/page.do?mnu_uid=416",
    region: "경북",
    city: "경주",
    extractor: extractOpenContentCandidates,
  },
  {
    org: "경주시청",
    sourceOrg: "경주시청 고시공고",
    url: "https://www.gyeongju.go.kr/open_content/ko/page.do?mnu_uid=423",
    region: "경북",
    city: "경주",
    extractor: extractOpenContentCandidates,
  },
  {
    org: "신라문화제추진위원회",
    sourceOrg: "신라문화제 공식사이트 공지사항",
    url: "https://www.gyeongju.go.kr/sillafestival/page.do?mnu_uid=1895",
    region: "경북",
    city: "경주",
    extractor: extractOpenContentCandidates,
  },
  {
    org: "김해시청",
    sourceOrg: "진영단감축제 공식사이트 단감축제소식",
    // 주의: html/sub/05_01.jsp(게시판 목록 URL)는 실제로는 글 목록이 비어
    // 있었음(검증 결과 0건) — 루트 페이지(/dangam/)에 최근 글 위젯이 서버
    // 렌더링되어 있어 이쪽을 VERIFIED 수집처로 등록함.
    url: "https://www.gimhae.go.kr/dangam/",
    region: "경남",
    city: "김해",
  },
  // SKIPPED(검증 결과 수집 불가):
  //  - 김해시청 공지사항 https://www.gimhae.go.kr/00024.web (자바스크립트 렌더링, 글목록 없음)
  //  - 김해시청 고시공고 https://www.gimhae.go.kr/00029.web (위와 동일 사유)
  //  - 김해문화관광재단 http://www.ghcf.or.kr/ (접속 실패)
];

// ---- 경상남도 밀양시청 보도자료 (2026-10-16 추가, 실제 fetch로 검증) ----
// 조사 결과: www.miryang.go.kr 메인의 "보도자료" 메뉴가 실제로 가리키는 목록 URL은
// /web/bbs/selectBoardList.do?bbsId=BBSMSTR_000000000356&mnNo=20100000000 (처음 추정했던
// /cop/bbs/... 경로는 전부 404 — 메뉴 링크를 직접 따라가 재확인함). 페이지 제목이
// "목록 > 보도자료"이고 페이지네이션이 939페이지까지 있어 실제 운영 중인 게시판임을 확인.
// 이 사이트의 목록 카드 마크업은 <a href="...selectBoardDetail.do..."> 하나 안에 썸네일
// 이미지(alt=제목 중복) + 제목(<span class="Br-h3tit1">) + 날짜(<span class="BrDate">)가
// 전부 중첩돼 있어, 기존 ANCHOR_RE_WIDE(500자 캡처)로는 제목 앞뒤에 다른 텍스트가 섞여
// 들어오거나 길이 제한에 걸려 추출되지 않음(실측 확인). 그래서 이 사이트 전용으로
// href(selectBoardDetail.do) · 제목(Br-h3tit1) · 날짜(BrDate)를 한 번에 짝지어 뽑는
// 전용 정규식을 따로 둠 — 실제 10건 추출 테스트에서 제목·원문링크·게시일(2026.10.15 등)이
// 전부 정상 추출됨을 확인했음.
const MIRYANG_ITEM_RE =
  /<a href="([^"]+selectBoardDetail\.do[^"]+)">[\s\S]{0,700}?Br-h3tit1">([^<]{4,200})<[\s\S]{0,700}?BrDate">([^<]{4,20})</g;

function extractMiryangCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(MIRYANG_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    const rawHref = m[1].replace(/;jsessionid=[^?]*/, "");
    let absUrl;
    try {
      const u = new URL(decodeEntities(rawHref), pageUrl);
      // 2026-10-16 수정: pageIndex는 "지금 몇 페이지에서 봤는지"일 뿐 글의 정체성과
      // 무관한데, 이 게시판은 날짜순이라 새 글이 쌓이면 같은 글이 다음 실행 때 다른
      // pageIndex로 밀려 다른 URL(=다른 id)로 다시 "신규"로 잡히는 실제 중복 수집
      // 버그가 있었음(nttId=198627 글이 pageIndex=2 -> 3으로 밀리며 중복 수집된 걸
      // 재시도 기능 테스트 중 실측으로 발견). nttId가 글의 진짜 식별자이므로
      // pageIndex는 URL에서 제거해 항상 같은 URL(=같은 id)이 나오게 고정한다.
      u.searchParams.delete("pageIndex");
      absUrl = u.href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3].trim() });
  }
  return out;
}

// 2026-12-11 중지(robots 준수): www.miryang.go.kr/robots.txt가 "Disallow:/web/bbs/"(게시판 경로)와 Crawl-delay 60을 명시 —
// 이 보도자료 목록(/web/bbs/selectBoardList.do)은 수집하지 않는다. 밀양 고시공고(eminwon.miryang.go.kr)는 별도 호스트라 유지.
const MIRYANG_BOARDS_DISABLED = [1, 2, 3].map((page) => ({
  org: "경상남도 밀양시청",
  sourceOrg: "밀양시청 보도자료",
  url: `https://www.miryang.go.kr/web/bbs/selectBoardList.do?bbsId=BBSMSTR_000000000356&mnNo=20100000000&pageIndex=${page}`,
  region: "경남",
  city: "밀양",
  extractor: extractMiryangCandidates,
}));
const MIRYANG_BOARDS = []; // 위 robots 금지로 비움(정의는 기록용으로 남김)

// ---- 경상북도 영주시청 공지사항 · 경상북도 경산시청 고시공고 (2026-10-16 추가, 실제 fetch로 검증) ----
// 둘 다 경주시청과 같은 "open_content/.../page.do?mnu_uid=" CMS 계열이지만, 목록 행의 CSS
// 클래스가 배포마다 다름(영주: <td class="subject">, 경산: <td class="aL sub_tit">, 날짜 칸도
// 영주는 class="date", 경산은 class="con_rgstDateTime") — 그래서 특정 클래스 이름에 기대지
// 않고 "parm_bod_uid=가 포함된 링크의 title 속성(=항상 전체 제목이 온전히 들어있음) + 그 뒤
// 가장 가까운 YYYY-MM-DD 날짜"를 뽑는 공용 추출기로 둘 다 처리한다. title 속성을 쓰는 이유:
// 화면에 보이는 링크 텍스트는 "...긴 제목 중간에서 잘림... &nbsp;" 형태로 잘려 있어서, 잘린
// 지점 뒤에 있던 키워드(예: "...행사 개최..." 뒤의 "참가자 모집")가 통째로 사라지는 걸
// 영주시청 실제 응답으로 확인함 — title 속성에는 항상 전체 제목이 들어있어 이 문제가 없음.
// 경산 "공지사항"(mnu_uid=6055)은 실제로 받아보니 게시판 목록이 아니라 포털 메인 화면이
// 그대로 응답됨(parm_bod_uid= 링크 0개) — 추측 등록 금지 원칙에 따라 SKIPPED, 고시공고만 등록.
// 날짜 탐색 범위를 4000자로 넉넉히 둔 이유: 첨부파일이 여러 개 달린 글(영주 실측 사례 —
// 첨부 5개짜리 행)은 제목과 날짜 칸 사이에 첨부파일 목록 HTML이 2000자 넘게 끼어 있어,
// 1500자로는 그 행의 날짜를 못 찾아 해당 글 자체가 통째로 누락됐음(실측으로 발견·수정).
const OPEN_CONTENT_ITEM_RE =
  /<a href="([^"]*parm_bod_uid=[^"]*)"[^>]*title="([^"]{4,200})">[\s\S]{0,4000}?(\d{4}-\d{2}-\d{2})/g;

function extractOpenContentCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(OPEN_CONTENT_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

const YEONGJU_GYEONGSAN_BOARDS = [
  {
    org: "경상북도 영주시청",
    sourceOrg: "영주시청 공지사항",
    url: "https://www.yeongju.go.kr/open_content/main/page.do?mnu_uid=1521",
    region: "경북",
    city: "영주",
    extractor: extractOpenContentCandidates,
  },
  {
    org: "경상북도 경산시청",
    sourceOrg: "경산시청 고시공고",
    url: "https://www.gbgs.go.kr/open_content/ko/page.do?mnu_uid=6334",
    region: "경북",
    city: "경산",
    extractor: extractOpenContentCandidates,
  },
  // SKIPPED: 경산시청 공지사항 mnu_uid=6055 — 실제 응답이 포털 메인 화면이라 게시판 목록 없음.
];

// ---- 경상남도 창원특례시청·진주시청 보도자료 (2026-10-16 추가, 실제 fetch로 검증) ----
// 둘 다 같은 "카드형" CMS(클래스명까지 완전히 동일: wrap1/a1/t1/t2/wrap1t3/t3)를 쓴다.
// 카드형 목록이라 제목(<strong class="t1">)에는 실제로 "축제"라는 단어가 없는 경우가 있었음
// (실측 사례: 창원 "합성동의 가을밤, 맥주와 청춘으로 다시 들썩인다." — 실제 행사명("마산
// 합성동 젊음의 거리 맥주 축제")은 그 아래 요약문 <span class="t2">에만 등장) — 제목만 보면
// 이 글을 완전히 놓치므로, 제목+요약문을 합쳐서 키워드 판정을 한다.
// 윈도우 크기(800/1000/2000/800/800)를 넉넉히 둔 이유: 진주시청 글 중 첨부파일 아이콘
// (<img>)이 여러 개 달린 행은 제목(<strong class="t1">) 안에만 공백 포함 790자가 들어있어
// 처음에 쓰던 더 좁은 창(500/300/150/500)으로는 통째로 매치 실패했음(실측으로 발견·수정).
// 고시공고 게시판(창원)은 카드형이 아니라 단순 표 형태라 이번엔 추출기를 따로 검증하지 못해
// SKIPPED — 보도자료만 등록.
const CHANGWON_ITEM_RE =
  /<a href="(\?[^"]*amode=view[^"]*)"[^>]*>[\s\S]{0,800}?<strong class="t1">([\s\S]{0,1000}?)<\/strong>[\s\S]{0,2000}?<span class="t2">([\s\S]{0,800}?)<\/span>[\s\S]{0,800}?<span class="t3">([^<]{4,20})<\/span>/g;

function extractChangwonCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(CHANGWON_ITEM_RE.source, "g");
  let m;
  const clean = (s) => decodeEntities(s.replace(/<[^>]*>/g, "")).replace(/새\s*글/g, "").trim();
  while ((m = re.exec(html))) {
    const title = clean(m[2]);
    const summary = clean(m[3]);
    if (title.length < 4 || title.length > 200) continue;
    const combined = `${title} ${summary}`;
    if (!NEW_SITE_KEYWORD_RE.test(combined) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[4].trim() });
  }
  return out;
}

const CHANGWON_BOARDS = [
  {
    org: "경상남도 창원특례시청",
    sourceOrg: "창원시청 보도자료",
    url: "https://www.changwon.go.kr/cwportal/10310/10429/10432.web",
    region: "경남",
    city: "창원",
    extractor: extractChangwonCandidates,
  },
  {
    org: "경상남도 진주시청",
    sourceOrg: "진주시청 보도자료",
    url: "https://www.jinju.go.kr/00138.web",
    region: "경남",
    city: "진주",
    extractor: extractChangwonCandidates,
  },
  // SKIPPED: 창원시청 고시공고 — 보도자료와 마크업이 전혀 달라(카드형 아닌 단순 표) 이번엔
  // 추출기를 따로 검증하지 못함. 추측 등록 금지 원칙에 따라 제외.

  // ---- 2026-10-18 전국 확대: 창원·진주와 완전히 동일한 카드형 CMS(class="t1"/"t2"/"t3")를
  // 쓰는 것으로 실제 fetch + 정규식 매치로 검증된 5개 기관 추가. 검증 과정에서 창녕군청은
  // class="t3"(날짜) 자체가 없어 매치 0건으로 확인되어 제외했고(추측 등록 금지), 군위·의성은
  // 이전 조사에서 "같은 CMS일 것"으로 추정됐던 URL이 실제로는 parm_bod_uid= 링크가 전혀
  // 없는 다른 페이지로 확인되어 역시 제외함 — 반드시 실제 응답을 받아 매치 건수를 확인한
  // 기관만 등록.
  {
    org: "경상남도 통영시청",
    sourceOrg: "통영시청 보도자료",
    url: "https://www.tongyeong.go.kr/00852/00853/00859.web",
    region: "경남",
    city: "통영",
    extractor: extractChangwonCandidates,
  },
  {
    org: "경상남도 사천시청",
    sourceOrg: "사천시청 보도자료",
    url: "https://www.sacheon.go.kr/news/00009/00010.web",
    region: "경남",
    city: "사천",
    extractor: extractChangwonCandidates,
  },
  {
    org: "경상남도 함안군청",
    sourceOrg: "함안군청 보도자료",
    url: "https://www.haman.go.kr/00956/00958.web",
    region: "경남",
    city: "함안",
    extractor: extractChangwonCandidates,
  },
  {
    org: "경상남도 함양군청",
    sourceOrg: "함양군청 보도자료",
    url: "https://www.hygn.go.kr/01997/02007.web",
    region: "경남",
    city: "함양",
    extractor: extractChangwonCandidates,
  },
  {
    org: "경상남도 합천군청",
    sourceOrg: "합천군청 보도자료",
    url: "https://www.hc.go.kr/04923/04924/04953.web",
    region: "경남",
    city: "합천",
    extractor: extractChangwonCandidates,
  },
];

// ---- 경상남도 하동군청 보도자료 (2026-10-16 추가, 실제 fetch로 검증) ----
// 창원·진주와 같은 CMS 계열(URL에 amode=view)이지만 화면 스킨이 전혀 다름 — 카드형이
// 아니라 단순 표(<td class="tal"><a href="?...amode=view...">제목<i>새 글</i></a></td>,
// 그 다음다음 칸에 날짜 <td>YYYY-MM-DD</td>)라 전용 추출기를 따로 둠(영주/경산이 같은
// open_content CMS인데도 클래스명이 서로 달랐던 것과 같은 패턴).
const HADONG_ITEM_RE =
  /<a href="(\?[^"]*amode=view[^"]*)">([\s\S]{0,400}?)<\/a>[\s\S]{0,800}?(\d{4}-\d{2}-\d{2})/g;

function extractHadongCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(HADONG_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = decodeEntities(m[2].replace(/<[^>]*>/g, "")).replace(/새\s*글/g, "").replace(/\s+/g, " ").trim();
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

const HADONG_BOARDS = [
  {
    org: "경상남도 하동군청",
    sourceOrg: "하동군청 보도자료",
    url: "https://www.hadong.go.kr/media/00013/03607.web",
    region: "경남",
    city: "하동",
    extractor: extractHadongCandidates,
  },
];

// ---- 2026-12-10 신설(요청사항 — 축제 추진기관 확대): 진주남강유등축제(진주문화예술재단, yudeung.com) 공지사항 ----
// 화면은 JS로 그려지고, 화면이 쓰는 공개 JSON(/API/board/list?type=notice, /API/board/get?id=N)이 제목·본문·첨부를
// 그대로 준다(robots.txt 없음 — 실측 12/10). 해마다 8월 말 "먹거리 부스 모집", "푸드트럭 모집", "상품 판매 운영자 모집"
// 공고가 올라온다. 공지가 전부 "…유등축제" 제목이라 판매·부스 모집 표현이 있는 제목만 후보로 넘긴다
// (아르바이트·평가위원·기술요원 채용·포스터 공모 제외). 상세는 board.detailLoader로 본문 HTML을 만들어 분석기에 넘긴다.
const YUDEUNG_SALES_TITLE_RE = /(부스|판매|푸드\s*트럭|셀러|플리\s*마켓|프리\s*마켓|입점|참가\s*업체|운영자).{0,15}(모집|공모)/;
function extractYudeungCandidates(jsonText) {
  let data;
  try {
    data = JSON.parse(jsonText);
  } catch {
    return [];
  }
  return ((data && data.data) || [])
    .map((n) => ({
      id: n.id,
      title: cleanTitle(String(n.title || "").replace(/^\[[^\]]*\]\s*/, "").replace(/\s+/g, " ").trim()),
      url: `https://yudeung.com/community/notice/${n.id}`,
      postedDate: normalizePostedDate(String(n.date || "").replace(/\./g, "-")),
    }))
    // 지난해 공고까지 한 쪽에 나오므로 게시 1년 이내 글만(첫 수집 때 이미 끝난 2025년 공고가 대량으로 들어오지 않게).
    .filter((c) => c.id && YUDEUNG_SALES_TITLE_RE.test(c.title) && !/선정자|결과|발표|아르바이트|채용|평가위원/.test(c.title))
    .filter((c) => !c.postedDate || c.postedDate >= new Date(Date.now() - 365 * 86400e3).toISOString().slice(0, 10));
}
async function loadYudeungDetail(c) {
  const j = JSON.parse(await fetchText(`https://yudeung.com/API/board/get?id=${c.id}`));
  const d = (j && j.data) || {};
  const files = (d.files || []).map((f) => `<a href="${encodeURI(f.path)}">${f.name}</a>`).join(" ");
  return `<h1>${d.title || c.title}</h1>${d.content || ""}<div class="file">첨부파일 ${files}</div>`;
}
const YUDEUNG_BOARDS = [
  {
    org: "진주문화예술재단(진주남강유등축제)",
    sourceOrg: "진주남강유등축제 공지사항",
    url: "https://yudeung.com/API/board/list?type=notice&page=0&size=20",
    region: "경남",
    city: "진주",
    extractor: extractYudeungCandidates,
    detailLoader: loadYudeungDetail,
  },
];

// 경주·김해 확대분 전용 키워드 — 기존 KEYWORD_RE는 그대로 두고(울산 보드 동작 불변),
// 이 사이트들에서 실제로 관찰된 표현("버스킹 참여자 모집", "체험부스팀. 공연팀 모집안내")을
// 추가로 포함한 더 넓은 정규식을 따로 둠.
const NEW_SITE_KEYWORD_RE = new RegExp(
  KEYWORD_RE.source + "|참여자\\s*모집|공연팀\\s*모집|모집\\s*안내|지역예술인.{0,10}모집"
);
// 목록 페이지의 순수 메뉴 링크(예: "축제안내", "축제갤러리")가 "축제"라는 글자 때문에
// KEYWORD_RE에 걸려 글이 아닌데도 후보로 들어오는 것을 막기 위해, 실제 게시글 상세
// URL에서만 쓰이는 파라미터(parm_bod_uid= 또는 amode=view)가 포함된 링크만 인정함.
const POST_LINK_RE = /parm_bod_uid=|amode=view/;

// 기존 ANCHOR_RE({1,200})는 그대로 두고(울산 보드 영향 없음), 새 사이트 전용으로만
// 더 넉넉한 캡처 범위를 씀 — 김해 진영단감축제 사이트의 "알림판" 배너 링크는 <img alt=...>
// 긴 설명문 때문에 태그 내부 길이가 200자를 넘어 기존 정규식으로는 아예 안 잡혔음(실측 296자).
const ANCHOR_RE_WIDE = /<a\s+[^>]*href="([^"#][^"]*)"[^>]*>([\s\S]{1,500}?)<\/a>/g;

// ---- 2026-10-18 전국 확대 1단계: 충북도청·제주 서귀포시청·인천광역시청 (실제 fetch +
// 정규식 매치 테스트로 각 10건씩 검증 완료, 울산·경남·경북과 전혀 다른 CMS라 신규
// 추출기 3종을 새로 만듦). 이 3곳은 이전 조사(전국 14개 시도 약 30개 기관 조사)에서
// 유일하게 "정적 HTML에 깨끗한 글 목록 패턴이 있다"고 확인된 곳들 — 나머지 지역
// (수도권 대부분은 JS로 목록을 그려서 fetch로는 글 목록 자체가 안 보임, 강원·충청·호남·
// 부산·대구는 각각 또 다른 CMS)는 이번 단계에서 다루지 못함.

// 충북도청 보도자료: selectBbsNttList.do(목록)/selectBbsNttView.do(상세) 계열,
// 제목은 <span class="p-table__text">, 날짜는 <time datetime="YYYY-MM-DD">.
const CHUNGBUK_ITEM_RE =
  /<a href="(\.\/selectBbsNttView\.do\?[^"]*nttNo=\d+[^"]*)"[^>]*>[\s\S]{0,500}?<span class="p-table__text">([^<]{4,200})<\/span>[\s\S]{0,500}?<time datetime="(\d{4}-\d{2}-\d{2})">/g;

function extractChungbukCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(CHUNGBUK_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 제주 서귀포시청 보도자료: 블로그형 목록(<p class="title"><a>제목</a></p> ...
// <p class="date"> 부서명 | YYYY-MM-DD</p>).
const SEOGWIPO_ITEM_RE =
  /<p class="title"><a href="([^"]*act=view[^"]*)">([^<]{4,200})<\/a><\/p>[\s\S]{0,1500}?<p class="date">[^|]*\|\s*(\d{4}-\d{2}-\d{2})<\/p>/g;

function extractSeogwipoCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(SEOGWIPO_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 인천광역시청 보도자료: repSeq= 파라미터 게시판뷰형, 제목은
// <strong class="subject">, 날짜는 <dt>제공일자</dt><dd>YYYY-MM-DD</dd>.
const INCHEON_ITEM_RE =
  /<a href="([^"]*repSeq=[^"]*)">[\s\S]{0,500}?<strong class="subject">([^<]{4,200})<\/strong>[\s\S]{0,800}?<dt>제공일자<\/dt>\s*<dd>(\d{4}-\d{2}-\d{2})<\/dd>/g;

function extractIncheonCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(INCHEON_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 강원특별자치도청 보도자료: eGovFrame 계열, <td class="skinTb-sbj"><a>제목</a></td>,
// 날짜는 <td class="skinTb-date">YYYY-MM-DD</td> (실제 fetch로 15/15건 매치 검증).
const GANGWON_ITEM_RE =
  /<td class="skinTb-sbj"><a href="([^"]*seq=\d+[^"]*)">\s*([^<]{4,200}?)\s*<\/a><\/td>[\s\S]{0,300}?<td class="skinTb-date">(\d{4}-\d{2}-\d{2})<\/td>/g;

function extractGangwonCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(GANGWON_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// ---- 2026-10-18 전국 확대 2단계: 서울 3개 구(강남·송파·마포), 경기 3개 시(용인·화성·
// 남양주), 세종시청, 충남 보령시청, 전북 군산시청, 전남 목포시청 — 10개 기관 전부 실제
// fetch + 정규식 매치로 직접 검증(각 8~16건) 후 등록. CMS가 전부 제각각이라 추출기도
// 전부 따로 둠 — 같은 "전자정부" 계열이라도 스킨(클래스명)이 다르면 매치가 전혀 안 되는
// 경우가 많다는 걸 이번 단계에서도 재확인함(예: 남양주는 충북과 URL 파라미터 구조는 같지만
// 스킨이 달라 별도 정규식이 필요했음).

// 강남구청: /board/B_NNNNNN/NNNNNNN/view.do, 날짜는 바로 다음 <td>YYYY-MM-DD</td>.
const GANGNAM_ITEM_RE =
  /<a href="(\/board\/B_\d+\/\d+\/view\.do[^"]*)"[^>]*>\s*([^<]{4,200}?)\s*<\/a>[\s\S]{0,600}?<td>(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractGangnamCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(GANGNAM_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 2026-10-23 신설: 울산쇠부리축제추진위원회(북구청 산하, soeburi.org) 공지사항 —
// XpressEngine 계열 CMS. 목록은 순수 HTTP로 서버 렌더링됨(실측: 북구청 다른 공지
// 게시판과 달리 Playwright 불필요). <td class="title"><a href="/Notice/ID...">제목</a>
// ... <td class="time">YYYY-MM-DD</td> 구조. 실제 "먹거리장터 운영단체 모집 공고",
// "철철철문화장터(프리마켓) 셀러 모집 공고", "생활문화예술제 나눔장터 참여자 모집" 등
// 부스/셀러 모집공고가 실제로 이 게시판에 올라옴을 확인하고 등록함(본문은 포스터
// 이미지뿐이라 날짜·참가비 등 세부항목은 못 뽑을 수 있음 — 그 경우에도 noticeType만
// 확실하면 날짜 미확인 상태로 노출해 셀러가 원문을 직접 확인하게 하는 기존 동작을
// 그대로 따름). 공고 상세 안의 첨부 .hwp(신청서)는 기존 fetchHwpText로 그대로 읽힘.
const SOEBURI_ITEM_RE =
  /<td class="title">\s*<a href="(\/Notice\/\d+)[^"]*">([^<]+)<\/a>\s*<\/td>[\s\S]{0,300}?<td class="time">(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractSoeburiCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(SOEBURI_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(m[1], pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 송파구청: class="p-subject" 안의 selectBbsNttView.do 링크, 날짜는 그 뒤 <span>YYYY.MM.DD.
const SONGPA_ITEM_RE =
  /class="p-subject">[\s\S]{0,300}?<a href="(\.\/selectBbsNttView\.do\?[^"]*nttNo=\d+[^"]*)"[^>]*>[\s\S]{0,50}?([^<]{4,200}?)\s*(?:<span class="p-icon[^>]*>[^<]*<\/span>)?\s*<\/a>[\s\S]{0,900}?<span>\s*(\d{4})\.(\d{2})\.(\d{2})/g;
function extractSongpaCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(SONGPA_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: `${m[3]}-${m[4]}-${m[5]}` });
  }
  return out;
}

// 마포구청: class="s-line2" 링크(/board/press/NNNNNN?...), 날짜는 YYYY.MM.DD(상세 페이지에서
// 재확인 필요 — 목록에서는 날짜 위치가 불안정해 이번엔 postedDate를 비워둠, noticeType 분류는
// fetchAndClassifyDetail이 본문을 다시 받아서 처리하므로 지장 없음).
const MAPO_ITEM_RE =
  /<a href="([^"]*\/board\/press\/\d+\?[^"]*)"[^>]*class="s-line2">\s*([^<]{4,200}?)\s*<\/a>/g;
function extractMapoCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(MAPO_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: null });
  }
  return out;
}

// 용인특례시청: OpenWorks형, BD_selectBbs.do?...q_bbscttSn=, 날짜는 <dd class="binfo"><li>.
const YONGIN_ITEM_RE =
  /<a href="(BD_selectBbs\.do\?[^"]*q_bbscttSn=\d+[^"]*)"[^>]*>([^<]{4,200})<\/a>[\s\S]{0,600}?<dd class="binfo">[\s\S]{0,200}?<li>(\d{4}-\d{2}-\d{2})<\/li>/g;
function extractYonginCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(YONGIN_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 화성특례시청: 용인과 같은 OpenWorks 계열이지만 스킨이 달라 날짜가
// <td data-cell-header="등록일자 : ">에 들어있음.
const HWASEONG_ITEM_RE =
  /<a href="([^"]*BD_selectBbs\.do\?[^"]*q_bbscttSn=\d+[^"]*)">([^<]{4,200})<\/a>[\s\S]{0,300}?<td data-cell-header="등록일자 : ">(\d{4}-\d{2}-\d{2})/g;
function extractHwaseongCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(HWASEONG_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 남양주시청: URL 파라미터는 충북형과 같은 selectBbsNttList/View.do?key=&bbsNo= 계열이지만
// 스킨이 달라 제목은 <em class="p-media__heading-text">, 날짜는 <time class="p-split">.
const NAMYANGJU_ITEM_RE =
  /<a href="(\.\/selectBbsNttView\.do\?[^"]*nttNo=\d+[^"]*)"[^>]*>[\s\S]{0,800}?<em class="p-media__heading-text">\s*([^<]{4,200}?)\s*<\/em>[\s\S]{0,300}?<time class="p-split">(\d{4}-\d{2}-\d{2})<\/time>/g;
function extractNamyangjuCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(NAMYANGJU_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 세종특별자치시청: <a href="/bbs/R0071/view.do?nttId=...">제목</a>, 날짜는 한참 뒤
// <td data-cell-header="등록일">YYYY-MM-DD</td>(제목·작성자·조회수 칸을 지나야 해서
// 탐색 범위를 3200자로 넉넉히 둠 — 실측상 title~date 거리 약 2700자).
const SEJONG_ITEM_RE =
  /<a href="(\/bbs\/R0071\/view\.do\?nttId=[^"]*)"[^>]*>[\s\S]{0,50}?([^<]{4,200}?)<\/a>[\s\S]{0,3200}?<td data-cell-header="등록일">(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractSejongCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(SEJONG_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 충남 보령시청: 울산 동구청과 유사한 전자정부 selectBoardArticle.do?...nttId= 계열,
// 날짜는 <td class="date">.
const BORYEONG_ITEM_RE =
  /<a href="([^"]*selectBoardArticle\.do[^"]*nttId=\d+[^"]*)">([\s\S]{0,300}?)<\/a>[\s\S]{0,400}?<td class="date">(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractBoryeongCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(BORYEONG_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = decodeEntities(m[2].replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 전북 군산시청: /main/m140/view/NNNNNNN? 링크, 날짜는 2자리 연도(YY.MM.DD) — 20XX로 보정.
const GUNSAN_ITEM_RE =
  /<a href="(\/main\/m140\/view\/\d+\?)">([^<]{4,200})<\/a>[\s\S]{0,600}?<td>(\d{2})\.(\d{2})\.(\d{2})<\/td>/g;
function extractGunsanCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(GUNSAN_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: `20${m[3]}-${m[4]}-${m[5]}` });
  }
  return out;
}

// 전남 목포시청: idx=&mode=view 링크, 제목은 <h3>, 날짜는 <dd class="date">.
const MOKPO_ITEM_RE =
  /<a href="([^"]*idx=\d+&amp;mode=view)"[^>]*>[\s\S]{0,400}?<h3>([^<]{4,200})<span[\s\S]{0,800}?<dd class="date">(\d{4}-\d{2}-\d{2})<\/dd>/g;
function extractMokpoCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(MOKPO_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

const NATIONWIDE_PHASE2_BOARDS = [
  {
    org: "서울특별시 강남구청",
    sourceOrg: "강남구청 보도자료",
    url: "https://www.gangnam.go.kr/board/B_000031/list.do?mid=ID01_0313",
    region: "서울",
    city: "강남",
    extractor: extractGangnamCandidates,
  },
  {
    org: "서울특별시 송파구청",
    sourceOrg: "송파구청 보도자료",
    url: "https://www.songpa.go.kr/www/selectBbsNttList.do?bbsNo=96&key=2781",
    region: "서울",
    city: "송파",
    extractor: extractSongpaCandidates,
  },
  {
    org: "서울특별시 마포구청",
    sourceOrg: "마포구청 보도자료",
    url: "https://www.mapo.go.kr/site/main/board/press",
    region: "서울",
    city: "마포",
    extractor: extractMapoCandidates,
  },
  {
    org: "경기도 용인특례시청",
    sourceOrg: "용인특례시청 보도자료",
    url: "https://www.yongin.go.kr/user/bbs/BD_selectBbsList.do?q_bbsCode=1020",
    region: "경기",
    city: "용인",
    extractor: extractYonginCandidates,
  },
  {
    org: "경기도 화성특례시청",
    sourceOrg: "화성특례시청 보도자료",
    url: "https://www.hscity.go.kr/www/user/bbs/BD_selectBbsList.do?q_bbsCode=1051",
    region: "경기",
    city: "화성",
    extractor: extractHwaseongCandidates,
  },
  {
    org: "경기도 남양주시청",
    sourceOrg: "남양주시청 보도자료",
    url: "https://www.nyj.go.kr/www/selectBbsNttList.do?key=2498&bbsNo=68",
    region: "경기",
    city: "남양주",
    extractor: extractNamyangjuCandidates,
  },
  {
    org: "세종특별자치시청",
    sourceOrg: "세종시청 공지사항",
    url: "https://www.sejong.go.kr/bbs/R0071/list.do",
    region: "세종",
    city: "세종",
    extractor: extractSejongCandidates,
  },
  {
    org: "충청남도 보령시청",
    sourceOrg: "보령시청 시정소식",
    url: "https://www.brcn.go.kr/cop/bbs/BBSMSTR_000000000263/selectBoardList.do",
    region: "충남",
    city: "보령",
    extractor: extractBoryeongCandidates,
  },
  {
    org: "전라북도 군산시청",
    sourceOrg: "군산시청 고시공고",
    url: "https://www.gunsan.go.kr/main/m140",
    region: "전북",
    city: "군산",
    extractor: extractGunsanCandidates,
  },
  {
    org: "전라남도 목포시청",
    sourceOrg: "목포시청 보도자료",
    url: "https://www.mokpo.go.kr/www/mokpo_news/press_release/report_material",
    region: "전남",
    city: "목포",
    extractor: extractMokpoCandidates,
  },
];

// ---- 2026-10-19 전국 확대 3단계: 광역시 4곳(부산·대구·광주·대전) 추가 — 이걸로 17개
// 시도 전체(서울·부산·대구·인천·광주·대전·울산·세종·경기·강원·충북·충남·전북·전남·경북·
// 경남·제주) 중 최소 1개 기관 이상을 커버하게 됨. 역시 실제 fetch + 정규식 매치로 직접
// 검증 후 등록(각 6~15건) — 추측 등록 없음.
//   - 대구는 주의가 필요했음: 검색으로 먼저 찾은 "보도자료"(mkey=26) 게시판은 제목이 전부
//     "대구광역시 보도자료(YYYY-MM-DD)" 형태로 통일돼 있고 실제 개별 기사 제목은 첨부
//     .hwp 파일 안에만 있어 정규식으로 못 읽음(김해시청과 같은 유형) — SKIPPED하고, 대신
//     같은 뉴스룸의 "시정소식"(mkey=2) 게시판으로 바꿈. 여긴 기사마다 실제 제목이
//     <p class="title">에 개별로 들어있어 VERIFIED.

// 부산광역시청: /nbtnews/NNNNNNN?... 링크, 제목은 같은 <td class="...title">, 날짜는
// 바로 다음 <td class="pc_Y ta_Y mo_Y nowrap">.
const BUSAN_ITEM_RE =
  /<td class="pc_Y ta_Y mo_Y title">\s*<a href="(\/nbtnews\/\d+\?[^"]*)">\s*([^<]{4,200}?)<\/a>\s*<\/td>[\s\S]{0,300}?<td class="pc_Y ta_Y mo_Y nowrap">(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractBusanCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(BUSAN_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 대구광역시청 뉴스룸 "시정소식"(mkey=2): mtnmain.php?mtnkey=articleview&mkey2=2&aid=...
// 링크, 제목은 <p class="title">, 날짜는 바로 다음 <p class="date">.
const DAEGU_ITEM_RE =
  /<a href="(\.\/mtnmain\.php\?mtnkey=articleview&mkey=scatelist&mkey2=2&aid=\d+[^"]*)"[^>]*>[\s\S]{0,400}?<p class="title">([^<]{4,200}?)<\/p>\s*<p class="date">(\d{4}-\d{2}-\d{2})<\/p>/g;
function extractDaeguCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(DAEGU_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 광주광역시청: /boardView.do?...boardId=BD_0000000027&seq=... 링크, 제목은 목록 텍스트가
// "..."로 잘려 있어 대신 title 속성(전체 제목)에서 추출, 날짜는 <div class="date"><span
// class="blind">작성일</span> 뒤.
const GWANGJU_ITEM_RE =
  /<a href="(\/boardView\.do\?pageId=&amp;boardId=BD_0000000027&amp;seq=\d+[^"]*)" data-view="L" data-seq="\d+" title="([^"]{4,200})"[\s\S]{0,400}?<div class="date">\s*<span class="blind">작성일<\/span>\s*(\d{4}-\d{2}-\d{2})/g;
function extractGwangjuCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(GWANGJU_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 대전광역시청: /drh/board/boardNormalView.do?boardId=normal_0189&... 링크, 날짜는
// <td class="date">.
const DAEJEON_ITEM_RE =
  /<td class="al_left subject"><a href="(\/drh\/board\/boardNormalView\.do\?boardId=normal_0189[^"]*)">\s*([^<]{4,200}?)\s*<\/a>[\s\S]{0,400}?<td class="date">\s*(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractDaejeonCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(DAEJEON_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

const NATIONWIDE_PHASE3_BOARDS = [
  {
    org: "부산광역시청",
    sourceOrg: "부산시청 보도·해명자료",
    url: "https://www.busan.go.kr/nbtnews",
    region: "부산",
    city: "부산",
    extractor: extractBusanCandidates,
  },
  {
    org: "대구광역시청",
    sourceOrg: "대구시청 뉴스룸 시정소식",
    url: "https://info.daegu.go.kr/newshome/mtnmain.php?mtnkey=scatelist&mkey=2",
    region: "대구",
    city: "대구",
    extractor: extractDaeguCandidates,
  },
  {
    org: "광주광역시청",
    sourceOrg: "광주시청 보도자료",
    url: "https://www.gwangju.go.kr/boardList.do?boardId=BD_0000000027",
    region: "광주",
    city: "광주",
    extractor: extractGwangjuCandidates,
  },
  {
    org: "대전광역시청",
    sourceOrg: "대전시청 보도자료",
    url: "https://www.daejeon.go.kr/drh/board/boardNormalList.do?boardId=normal_0189&menuSeq=6825",
    region: "대전",
    city: "대전",
    extractor: extractDaejeonCandidates,
  },
];

// ---- 2026-12-01 신설(요청사항 — "부산쪽 정보도 수집", 부산 구·군 16곳 전체 조사): 부산은
// 부산시청 보도자료 1곳뿐이라 부산 공고가 0건이었음. 실제 fetch로 목록·상세 GET을 직접
// 확인한 게시판만 등록(추측 등록 없음). 첫 쪽만 읽는다(매일 2회 실행으로 새 글을 따라감).
//   - 구청 공통 CMS(중구·서구·동구·부산진·동래·남구·북구·해운대·금정·수영·사상): 글 링크가
//     /board/view.<확장자>?boardId=...&dataSid=N — extractBusanGuCmsCandidates 하나로 처리.
//   - 연제·사하: 링크가 href="#" + onclick(goTo.view / boardView)이지만 /portal/bbs/view.do?
//     bIdx=N&ptIdx=N 상세를 GET으로 바로 열 수 있음(실측).
//   - 영도: ?gcode=...&idx=N&amode=view, 부산관광공사: ?mCode=...&mode=view&board_seq=N.
//   - 고시공고(eminwon)는 EMINWON_PLAYWRIGHT_BOARDS의 BUSAN_EMINWON_BOARDS 참고.
//   - SKIPPED: 부산문화재단(목록을 JS로 그림 — 서버 HTML에 글 없음), 강서·기장 홈페이지
//     게시판(목록이 서버 HTML에 없음 — 두 곳은 eminwon 고시공고로 수집), 사하 주요행사
//     (최신 글이 2025년), 동래 문화행사·남구 행사/교육(서버 HTML에 글 목록 없음).
const BUSAN_GU_CMS_LINK_RE = /<a\s[^>]*href="((?:[^"]*\/)?view\.[a-z]+\?[^"]*dataSid=(\d+)[^"]*)"[^>]*>([\s\S]{1,800}?)<\/a>/g;
function extractBusanGuCmsCandidates(html, pageUrl) {
  const out = [];
  const seenSid = new Set();
  const matches = [...html.matchAll(new RegExp(BUSAN_GU_CMS_LINK_RE.source, "g"))];
  matches.forEach((m, i) => {
    if (seenSid.has(m[2])) return;
    // 서구는 앵커 안에 제목(btxt)·요약(stxt)·날짜가 같이 들어 있어 제목 span만 쓴다.
    const btxt = m[3].match(/<span class="btxt">([\s\S]*?)<\/span>/);
    const raw = (btxt ? btxt[1] : m[3]).replace(/<[^>]*>/g, " ");
    const title = cleanTitle(decodeEntities(raw).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) return;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) return;
    let absUrl;
    try {
      const u = new URL(decodeEntities(m[1]), pageUrl);
      // 2026-12-01 수정(GitHub Actions 첫 실행에서 발견 — 같은 글 5건 중복 수집): 해운대·수영 등은 같은 글
      // 링크 앞에 /reserve/·/tour/·/library/ 같은 하위 사이트 경로가 요청마다 다르게 붙어 중복 판정 키
      // (경로+dataSid)가 바뀌었다. 앞 경로를 떼어 /board/view.<확장자>로 맞춘다(뗀 주소로 같은 글이 열림 — 실측).
      u.pathname = u.pathname.replace(/^\/[^/]+(?=\/board\/view\.)/, "");
      absUrl = u.href;
    } catch {
      return;
    }
    seenSid.add(m[2]);
    // 게시일: 이 글 앵커부터 다음 글 앵커 전까지(같은 행)에서 처음 나오는 날짜.
    const rowEnd = i + 1 < matches.length ? matches[i + 1].index : m.index + m[0].length + 600;
    const d = html.slice(m.index, rowEnd).match(/20\d\d[-.]\d{2}[-.]\d{2}/);
    out.push({ title, url: absUrl, ...(d ? { postedDate: d[0].replace(/\./g, "-") } : {}) });
  });
  return out;
}

// 연제구청(goTo.view + data-action)·사하구청(boardView('listForm', 작성자, 'Y', bIdx, ptIdx, mId, ...)).
const BUSAN_PORTAL_BBS_RE = /<a\s[^>]*onclick="(?:goTo\.view\('list',\s*'(\d+)',\s*'(\d+)',\s*'(\d+)'\)|boardView\('listForm',\s*'[^']*',\s*'[^']*',\s*'(\d+)',\s*'(\d+)',\s*'(\d+)')[^"]*"[^>]*>([\s\S]{1,600}?)<\/a>/g;
function extractBusanPortalBbsCandidates(html, pageUrl) {
  const out = [];
  const matches = [...html.matchAll(new RegExp(BUSAN_PORTAL_BBS_RE.source, "g"))];
  matches.forEach((m, i) => {
    const [bIdx, ptIdx, mId] = m[1] ? [m[1], m[2], m[3]] : [m[4], m[5], m[6]];
    const title = cleanTitle(decodeEntities(m[7].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) return;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) return;
    const absUrl = new URL(`/portal/bbs/view.do?bIdx=${bIdx}&ptIdx=${ptIdx}&mId=${mId}`, pageUrl).href;
    const rowEnd = i + 1 < matches.length ? matches[i + 1].index : m.index + m[0].length + 800;
    const d = html.slice(m.index, rowEnd).match(/20\d\d[-.]\d{2}[-.]\d{2}/);
    out.push({ title, url: absUrl, ...(d ? { postedDate: d[0].replace(/\./g, "-") } : {}) });
  });
  return out;
}

// 영도구청: <a href="?gcode=N&amp;idx=N&amp;amode=view&amp;" class="a1"> 안 <strong class="t1">제목,
// 날짜는 뒤의 <span class="t3">.
const YEONGDO_ITEM_RE =
  /<a href="(\?[^"]*idx=\d+[^"]*amode=view[^"]*)"[^>]*>\s*<span class="wrap1texts">\s*<strong class="t1">\s*([^<]{4,200}?)\s*<[\s\S]{0,1500}?<span class="t3">(\d{4}-\d{2}-\d{2})<\/span>/g;
// 부산관광공사: <a href='?mCode=MN090&mode=view&mgr_seq=N&board_seq=N'>제목</a>, 날짜는 <td class="date">.
const BTO_ITEM_RE =
  /<a href='(\?mCode=MN\d+&(?:amp;)?mode=view&(?:amp;)?mgr_seq=\d+&(?:amp;)?board_seq=\d+)'>\s*([^<]{4,200}?)\s*<\/a>[\s\S]{0,400}?<td class="date">(\d{4}-\d{2}-\d{2})<\/td>/g;
function makeBusanSimpleExtractor(itemRe) {
  return (html, pageUrl) => {
    const out = [];
    const re = new RegExp(itemRe.source, "g");
    let m;
    while ((m = re.exec(html))) {
      const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
      if (title.length < 4 || title.length > 200) continue;
      if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
      let absUrl;
      try {
        absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
      } catch {
        continue;
      }
      out.push({ title, url: absUrl, postedDate: m[3] });
    }
    return out;
  };
}
// 2026-12-03 신설(신규 공식 경로 — 부산시 사회적경제지원센터 모집 게시판): 목록이 서버 HTML로 내려오고
// <a href="/business/recruitment.view?idx=N"> 안에 <h4>제목</h4><p>시작 ~ 마감</p>이 있다(실측). 사업설명회·교육·
// 인턴·일경험 등 판매와 무관한 공고가 대부분이라, 판매·부스 성격의 제목만 후보로 넘긴다(상세는 분석기·수집 기준이 판정).
// 실측 대상 예: "팝업빌리지(오프라인 판매기획전) 기업 모집", "상상하는 마케트 셀러 모집", "부산국제음식박람회 참여 마을기업 모집".
const BSEC_ITEM_RE = /<a href="(\/business\/recruitment\.view\?idx=\d+)">[\s\S]{0,200}?<h4>([^<]{4,200})<\/h4>\s*<p>(\d{4}-\d{2}-\d{2})\s*~\s*(\d{4}-\d{2}-\d{2})?/g;
const BSEC_SALES_TITLE_RE = /판매|셀러|부스|마켓|장터|박람회|기획전|팝업|입점|푸드|먹거리|플리|전시/;
function extractBsecCandidates(html, pageUrl) {
  const out = [];
  // 목록 한 쪽에 2023년 글까지 함께 나온다(실측) — 목록의 모집 마감일이 60일 넘게 지난 글은 상세를 열지 않는다.
  const staleBefore = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  for (const m of html.matchAll(BSEC_ITEM_RE)) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (!BSEC_SALES_TITLE_RE.test(title) || NOISE_RE.test(title)) continue;
    if ((m[4] || m[3]) < staleBefore) continue;
    out.push({ title, url: new URL(m[1], pageUrl).href, postedDate: m[3], listApplyStart: m[3], listApplyEnd: m[4] || null });
  }
  return out;
}
const extractYeongdoCandidates = makeBusanSimpleExtractor(YEONGDO_ITEM_RE);
const extractBtoCandidates = makeBusanSimpleExtractor(BTO_ITEM_RE);
// 2026-12-10 신설(요청사항 — 축제 추진기관 확대): 부산축제조직위원회(bfo.or.kr — 부산바다축제·부산항축제·부산 밀 페스티벌 주관).
// 그누보드 목록: <a href="https://www.bfo.or.kr/{게시판}/N"> 제목 </a> … <div class="date">YYYY-MM-DD</div> (실측 12/10:
// "『제19회 부산항축제』 입점부스(수제맥주) 모집 공고", "「2026 부산 밀 페스티벌」 '푸드트럭 운영단체' 모집 공고").
const BFO_ITEM_RE =
  /<a href="(https:\/\/www\.bfo\.or\.kr\/(?:notice|wheat_notice)\/\d+)">\s*([^<]{4,200}?)\s*<\/a>[\s\S]{0,600}?<div class="date">(\d{4}-\d{2}-\d{2})<\/div>/g;
// 공지 대부분이 티켓·예약 안내라 "모집" + 판매·입점 대상 표현이 있는 제목만 넘긴다("참여 브랜드 공개 모집"처럼
// 부스·셀러 낱말이 없는 판매 모집도 잡는다). 자원봉사·합격자 발표는 제외.
const BFO_SALES_TITLE_RE = /모집/;
const BFO_SALES_TARGET_RE = /부스|입점|브랜드|푸드\s*트럭|셀러|판매|업체|운영\s*단체|음식점|편집샵|마켓|장터/;
function extractBfoCandidates(html, pageUrl) {
  return [...html.matchAll(BFO_ITEM_RE)]
    .map((m) => ({ title: cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim()), url: new URL(m[1], pageUrl).href, postedDate: m[3] }))
    .filter((x) => BFO_SALES_TITLE_RE.test(x.title) && BFO_SALES_TARGET_RE.test(x.title) && !/자원\s*봉사|합격|결과|발표/.test(x.title));
}

const BUSAN_BOARDS = [
  // [기관, 게시판 이름, 시·군·구, 목록 URL, 추출기]
  ["부산광역시 중구청", "중구청 공지사항", "중구", "https://www.bsjunggu.go.kr/index.junggu?menuCd=DOM_000000103001001000", extractBusanGuCmsCandidates],
  ["부산광역시 서구청", "서구청 알림사항", "서구", "https://www.bsseogu.go.kr/board/list.bsseogu?boardId=BBS_0000039&menuCd=DOM_000000103001012000&contentsSid=877&cpath=", extractBusanGuCmsCandidates],
  ["부산광역시 동구청", "동구청 알림마당", "동구", "https://www.bsdonggu.go.kr/index.donggu?menuCd=DOM_000000102002004000", extractBusanGuCmsCandidates],
  ["부산광역시 동구청", "동구청 행사/교육", "동구", "https://www.bsdonggu.go.kr/index.donggu?menuCd=DOM_000000103001007000", extractBusanGuCmsCandidates],
  ["부산광역시 영도구청", "영도구청 공지사항", "영도구", "https://www.yeongdo.go.kr/00000/00007/00008.web", extractYeongdoCandidates],
  ["부산광역시 영도구청", "영도구청 행사/교육", "영도구", "https://www.yeongdo.go.kr/00000/00007/02409.web", extractYeongdoCandidates],
  ["부산광역시 부산진구청", "부산진구청 공지사항", "부산진구", "https://www.busanjin.go.kr/index.busanjin?menuCd=DOM_000000110001001000", extractBusanGuCmsCandidates],
  ["부산광역시 동래구청", "동래구청 구정소식", "동래구", "https://www.dongnae.go.kr/index.dongnae?menuCd=DOM_000000103001001000", extractBusanGuCmsCandidates],
  ["부산광역시 남구청", "남구청 공지사항", "남구", "https://www.bsnamgu.go.kr/board/list.namgu?boardId=BBS_0000001&menuCd=DOM_000000105001001000", extractBusanGuCmsCandidates],
  ["부산광역시 북구청", "북구청 새소식", "북구", "https://www.bsbukgu.go.kr/board/list.bsbukgu?boardId=BBS_0000023&menuCd=DOM_000000105001001000&contentsSid=368", extractBusanGuCmsCandidates],
  ["부산광역시 해운대구청", "해운대구청 공지사항", "해운대구", "https://www.haeundae.go.kr/index.do?menuCd=DOM_000000104001001000", extractBusanGuCmsCandidates],
  ["부산광역시 사하구청", "사하구청 공지사항", "사하구", "https://www.saha.go.kr/portal/contents.do?mId=0301010000", extractBusanPortalBbsCandidates],
  ["부산광역시 금정구청", "금정구청 공지사항", "금정구", "https://www.geumjeong.go.kr/index.geumj?menuCd=DOM_000000124002001000", extractBusanGuCmsCandidates],
  ["부산광역시 연제구청", "연제구청 알림사항", "연제구", "https://www.yeonje.go.kr/portal/bbs/list.do?ptIdx=10&mId=0206010000", extractBusanPortalBbsCandidates],
  ["부산광역시 연제구청", "연제구청 행사/교육", "연제구", "https://www.yeonje.go.kr/portal/contents.do?mId=0206020000", extractBusanPortalBbsCandidates],
  ["부산광역시 수영구청", "수영구청 알림마당", "수영구", "https://www.suyeong.go.kr/index.suyeong?menuCd=DOM_000000103001001000", extractBusanGuCmsCandidates],
  ["부산광역시 수영구청", "수영구청 행사안내", "수영구", "https://www.suyeong.go.kr/index.suyeong?menuCd=DOM_000000103001011000", extractBusanGuCmsCandidates],
  ["부산광역시 사상구청", "사상구청 공지사항", "사상구", "https://www.sasang.go.kr/index.sasang?menuCd=DOM_000000104008001000", extractBusanGuCmsCandidates],
  ["부산광역시 사상구청", "사상구청 공연/전시/행사", "사상구", "https://www.sasang.go.kr/tour/board/list.sasang?boardId=BBS_0000006&menuCd=DOM_000000603004000000&contentsSid=746&cpath=%2Ftour", extractBusanGuCmsCandidates],
  ["부산관광공사", "부산관광공사 공고·행사", "부산", "https://bto.or.kr/kor/CMS/Board/Board.do?mCode=MN090", extractBtoCandidates],
  ["부산관광공사", "부산관광공사 공지사항", "부산", "https://bto.or.kr/kor/CMS/Board/Board.do?mCode=MN045", extractBtoCandidates],
  ["부산광역시 사회적경제지원센터", "부산 사회적경제지원센터 모집공고", "부산", "https://bsec.or.kr/business/recruitment.list", extractBsecCandidates],
  ["부산축제조직위원회", "부산축제조직위원회 공지사항", "부산", "https://www.bfo.or.kr/notice", extractBfoCandidates],
  ["부산축제조직위원회", "부산 밀 페스티벌 공지사항", "부산", "https://www.bfo.or.kr/wheat_notice", extractBfoCandidates],
].map(([org, sourceOrg, city, url, extractor]) => ({
  org,
  // 울산 게시판 이름(예: "북구청 고시공고")과 겹치지 않게 "부산 "을 붙인다.
  sourceOrg: sourceOrg.startsWith("부산") ? sourceOrg : `부산 ${sourceOrg}`,
  url,
  region: "부산",
  city,
  extractor,
}));

// ---- 2026-12-02 신설(요청사항 — "대구 나머지 구·군 게시판도 추가", 대구시청·수성구청 외 8곳 조사): 실제 fetch로
// 목록 추출과 상세 GET(제목이 상세 페이지에 나오는지)을 직접 확인한 게시판만 등록. 첫 쪽만 읽는다.
//   - 남·북·달서·달성: 수성구와 같은 대구 구청 CMS — fn_icms_navi_common('view', 'nttId', ...) + 페이지의
//     hidden input bbsId로 index.do?menu_id=..&menu_link=/icms/bbs/selectBoardArticle.do&bbsId=..&nttId=N 조립.
//   - 서구: /portal/board/post/view.do?bcIdx=..&mid=..&idx=N 링크가 href에 그대로 있음.
//   - 동구 공지/홍보: href="#" + data-req-get-p-idx="N" — viewForm action(/portal/board/post/view.do?bcIdx=500&mid=..)
//     뒤에 &idx=N을 붙인 GET으로 상세가 열림. 동구 공고/고시: data-action="/portal/saeol/gosi/view.do?notAncmtMgtNo=N.."
//     (onclick은 POST지만 같은 주소 GET으로 열림 — 실측).
//   - 북·달서·달성·서구·중구 고시/공고는 eminwon iframe이라 EMINWON_PLAYWRIGHT_BOARDS의 대구 항목으로 수집.
//   - SKIPPED: 중구 홈페이지(봇 차단용 쿠키 검사 페이지만 내려옴 — 우회하지 않음), 군위군 홈페이지 게시판(목록은
//     읽히지만 page.do?..bod_uid=N&cmd=2 상세가 GET으로 글을 보여주지 않음).
function extractDaeguIcmsCandidates(html, pageUrl) {
  const bbsId = (html.match(/(?:name|id)="bbsId"[^>]*value="([^"]+)"/) || [])[1];
  if (!bbsId) return [];
  const page = new URL(pageUrl);
  const menuId = page.searchParams.get("menu_id");
  const re = /fn_icms_navi_common\('view',\s*'(\d+)'[^)]*\);return false;">([^<]{4,200})<\/a>/g;
  return daeguRowsToCandidates(html, re, (m) => ({
    rawTitle: m[2],
    url: `${page.origin}/index.do?menu_id=${menuId}&menu_link=/icms/bbs/selectBoardArticle.do&bbsId=${bbsId}&nttId=${m[1]}`,
  }));
}
function extractDaeguPortalCandidates(html, pageUrl) {
  // 서구: href에 상세 주소. 동구 공지: data-req-get-p-idx + viewForm action. 동구 고시: data-action(saeol).
  const viewAction = (html.match(/id="viewForm"[^>]*action="([^"]+)"/) || [])[1];
  const re = /<a\s[^>]*?(?:href="(\/portal\/board\/post\/view\.do\?[^"]*idx=\d+[^"]*)"|data-req-get-p-idx="(\d+)"|data-action="(\/portal\/saeol\/gosi\/view\.do\?[^"]+)")[^>]*>([\s\S]{1,600}?)<\/a>/g;
  return daeguRowsToCandidates(html, re, (m) => {
    let path = m[1] || m[3];
    if (m[2]) {
      if (!viewAction) return null;
      path = `${decodeEntities(viewAction)}&idx=${m[2]}`;
    }
    return { rawTitle: m[4], url: new URL(decodeEntities(path), pageUrl).href };
  });
}
function daeguRowsToCandidates(html, re, toItem) {
  const out = [];
  const seenUrl = new Set();
  const matches = [...html.matchAll(re)];
  matches.forEach((m, i) => {
    const item = toItem(m);
    if (!item || seenUrl.has(item.url)) return;
    const title = cleanTitle(decodeEntities(item.rawTitle.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) return;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) return;
    seenUrl.add(item.url);
    // 게시일: 이 글 앵커부터 다음 글 앵커 전까지(같은 행)에서 처음 나오는 날짜. 마지막 행은 첨부 아이콘·작성 부서
    // 칸이 길어(서구 실측 600자 초과) 1500자까지 본다.
    const rowEnd = i + 1 < matches.length ? matches[i + 1].index : m.index + m[0].length + 1500;
    const d = html.slice(m.index, rowEnd).match(/20\d\d[-.]\d{2}[-.]\d{2}/);
    out.push({ title, url: item.url, ...(d ? { postedDate: d[0].replace(/\./g, "-") } : {}) });
  });
  return out;
}

const DAEGU_BOARDS = [
  // [기관, 게시판 이름, 구·군, 목록 URL, 추출기]
  ["대구광역시 동구청", "동구청 공지/홍보", "동구", "https://www.dong.daegu.kr/portal/contents.do?mid=0201010000", extractDaeguPortalCandidates],
  ["대구광역시 동구청", "동구청 공고/고시", "동구", "https://www.dong.daegu.kr/portal/contents.do?mid=0201020000", extractDaeguPortalCandidates],
  ["대구광역시 서구청", "서구청 공지사항", "서구", "https://www.dgs.go.kr/portal/contents.do?mid=0601010000", extractDaeguPortalCandidates],
  ["대구광역시 서구청", "서구청 행사강좌", "서구", "https://www.dgs.go.kr/portal/contents.do?mid=0601060000", extractDaeguPortalCandidates],
  ["대구광역시 남구청", "남구청 공지사항", "남구", "https://www.nam.daegu.kr/index.do?menu_id=00000848", extractDaeguIcmsCandidates],
  ["대구광역시 북구청", "북구청 공지사항", "북구", "https://www.buk.daegu.kr/index.do?menu_id=00000195", extractDaeguIcmsCandidates],
  ["대구광역시 북구청", "북구청 홍보/행사", "북구", "https://www.buk.daegu.kr/index.do?menu_id=00000196", extractDaeguIcmsCandidates],
  ["대구광역시 달서구청", "달서구청 공지사항", "달서구", "https://www.dalseo.daegu.kr/index.do?menu_id=10000102", extractDaeguIcmsCandidates],
  ["대구광역시 달서구청", "달서구청 행사/강좌", "달서구", "https://www.dalseo.daegu.kr/index.do?menu_id=00001851", extractDaeguIcmsCandidates],
  ["대구광역시 달성군청", "달성군청 공지사항", "달성군", "https://www.dalseong.daegu.kr/index.do?menu_id=00000193", extractDaeguIcmsCandidates],
].map(([org, sourceOrg, city, url, extractor]) => ({
  org,
  // 울산·부산 게시판 이름(예: "북구청 공지사항")과 겹치지 않게 "대구 "를 붙인다.
  sourceOrg: `대구 ${sourceOrg}`,
  url,
  region: "대구",
  city,
  extractor,
}));

// ---- 2026-10-19 전국 확대 4단계: 기관 1개뿐이던 지역(강원·충북·전남)에 기초단체를
// 하나씩 더 추가 — 실제 fetch + 정규식 매치로 직접 검증(각 8~15건) 후 등록.
//   - 부산 해운대구청/대구 구청/대전 유성구청/전북 전주시청/인천 연수구청도 조사했지만,
//     전부 실제 서버 HTML에 개별 기사 목록이 없거나(전주 index.9is, 연수 report.asp는
//     JS로 그려지는 페이지였음) 엉뚱한 과거 아카이브 게시판으로 연결돼(해운대
//     BBS_0000039는 "2019년 이전자료" 전용 게시판이었음) — 전부 SKIPPED(추측 등록
//     금지 원칙에 따라 제외). 유성구청(BBSMSTR_000000000103)은 JS 네비게이션만 있고
//     목록 자체가 서버 HTML에 없어 제외.

// 춘천시청: /mayor/newsroom/press-release/?bbsId=...&nttId=...&flag=view 링크, 제목은
// <p>, 날짜는 <ul class="news-box-info"> 안 4번째 <li>.
const CHUNCHEON_ITEM_RE =
  /<a href="(\/mayor\/newsroom\/press-release\/\?bbsId=BBSMSTR_000000000335&nttId=\d+&flag=view)"[^>]*>\s*<p>([^<]{4,200}?)<\/p>[\s\S]{0,300}?<li>(\d{4}-\d{2}-\d{2})<\/li>/g;
function extractChuncheonCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(CHUNCHEON_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 청주시청: ./selectBbsNttView.do?key=23485&bbsNo=40&nttNo=... 링크, 날짜는 YYYY.MM.DD
// 형식의 <td>(점 구분자라 대시로 변환).
const CHEONGJU_ITEM_RE =
  /<a href="(\.\/selectBbsNttView\.do\?key=23485&amp;bbsNo=40&amp;nttNo=\d+[^"]*)"\s*>\s*([^<]{4,200}?)\s*<[\s\S]{0,1200}?<td>(\d{4})\.(\d{2})\.(\d{2})<\/td>/g;
function extractCheongjuCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(CHEONGJU_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: `${m[3]}-${m[4]}-${m[5]}` });
  }
  return out;
}

// 여수시청: /www/govt/news/release/press?idx=...&mode=view 링크, 제목은 title 속성("...에
// 대한 글내용 보기." 접미사를 잘라냄), 날짜가 당일 작성글은 시:분:초만 나와서(예: "11:08:50")
// 그런 행은 날짜 매치가 안 되어 자연히 건너뛴다(추측하지 않음).
const YEOSU_ITEM_RE =
  /<a href="(\/www\/govt\/news\/release\/press\?idx=\d+&amp;mode=view)" class="basic_cont[^"]*" title="([^"]{4,220}?) 에 대한 글내용 보기\."[\s\S]{0,350}?<td>(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractYeosuCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(YEOSU_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

const NATIONWIDE_PHASE4_BOARDS = [
  {
    org: "강원특별자치도 춘천시청",
    sourceOrg: "춘천시청 보도자료",
    url: "https://www.chuncheon.go.kr/mayor/newsroom/press-release/",
    region: "강원",
    city: "춘천",
    extractor: extractChuncheonCandidates,
  },
  {
    org: "충청북도 청주시청",
    sourceOrg: "청주시청 보도자료",
    url: "https://www.cheongju.go.kr/www/selectBbsNttList.do?bbsNo=40&key=279",
    region: "충북",
    city: "청주",
    extractor: extractCheongjuCandidates,
  },
  {
    org: "전라남도 여수시청",
    sourceOrg: "여수시청 보도자료",
    url: "https://www.yeosu.go.kr/www/govt/news/release/press",
    region: "전남",
    city: "여수",
    extractor: extractYeosuCandidates,
  },
];

// ---- 2026-10-19 전국 확대 5단계: 울산·경남·경북 우선 보강(경남 거제·고성 추가) +
// 나머지 지역 보강(전남 함평) — 전부 실제 fetch + 정규식 매치로 검증 후 등록.
//   - 이번 단계에서 양산시청/포항시청/구미시청은 목록이 전부 JS onclick 네비게이션이라
//     서버 HTML에 상세페이지 링크가 아예 없어 제외(포항은 "portal/board/post" 계열
//     스킨 자체가 JS 전용인 것으로 보임 — 같은 스킨을 쓰는 다른 기관도 주의).
//   - 안동시청 "보도자료" 게시판은 제목이 전부 "10월 19일 보도자료"처럼 날짜만 적힌
//     묶음 공고라 실제 기사 제목이 본문/첨부에만 있어 제외(대구 공보 게시판과 동일 유형).
//   - 남해군청은 pgnews 게시판의 카테고리 필터(pCate1=9)가 2020년 글을 최상단에 반환해
//     실제 "최신 보도자료" 목록이 맞는지 확신할 수 없어 제외.
//   - 청도군청, 경상북도문화관광공사(GTC)도 조사했으나 목록이 JS 폼 제출 방식이라
//     서버 HTML에 상세페이지 링크가 없어 제외.

// 거제시청: /board/view.geoje?boardId=BBS_0000028&...dataSid=... 링크, 제목은
// <span class="tit">, 날짜는 <span class="fr">.
const GEOJE_ITEM_RE =
  /<a href="(\/board\/view\.geoje\?boardId=BBS_0000028&amp;[^"]*dataSid=\d+)">[\s\S]{0,400}?<span class="tit">([^<]{4,200}?)<\/span>[\s\S]{0,600}?<span class="fr">(\d{4}-\d{2}-\d{2})<\/span>/g;
function extractGeojeCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(GEOJE_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 경상남도 고성군청: /board/view.goseong?boardId=BBS_0000196&...dataSid=... 링크, 제목은
// title 속성(목록 끝에 "[부서명]" 꼬리표가 붙어 떼어냄), 날짜는 <td class="date">가
// 2자리 연도 YY.MM.DD. 형식.
const GOSEONG_GN_ITEM_RE =
  /<a href="(\/board\/view\.goseong\?boardId=BBS_0000196&amp;[^"]*dataSid=\d+)" title="([^"]{4,220}?)(?:\s*\[[^\]]*\])?">[^<]*<\/a>[\s\S]{0,500}?<td class="date">(\d{2})\.(\d{2})\.(\d{2})\.<\/td>/g;
function extractGoseongGnCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(GOSEONG_GN_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: `20${m[3]}-${m[4]}-${m[5]}` });
  }
  return out;
}

// 전라남도 함평군청: /boardView.do?pageId=www275&boardId=NEWS&seq=... 링크(광주광역시청과
// 같은 CMS 계열이지만 스킨이 달라 목록 텍스트가 안 잘려있음), 날짜는 <div class="date">.
const HAMPYEONG_ITEM_RE =
  /<a href="(\/boardView\.do\?pageId=www275&amp;boardId=NEWS&amp;seq=\d+[^"]*)"[^>]*>\s*([^<]{4,220}?)<\/a>[\s\S]{0,300}?<div class="date">\s*<div class="blind">작성일<\/div>\s*(\d{4}-\d{2}-\d{2})/g;
function extractHampyeongCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(HAMPYEONG_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

const NATIONWIDE_PHASE5_BOARDS = [
  {
    org: "경상남도 거제시청",
    sourceOrg: "거제시청 보도자료",
    url: "https://www.geoje.go.kr/board/list.geoje?boardId=BBS_0000028&menuCd=DOM_000008902003004000",
    region: "경남",
    city: "거제",
    extractor: extractGeojeCandidates,
  },
  {
    org: "경상남도 고성군청",
    sourceOrg: "고성군청 보도자료",
    url: "https://www.goseong.go.kr/board/list.goseong?boardId=BBS_0000196&menuCd=DOM_000000102002008000",
    region: "경남",
    city: "고성",
    extractor: extractGoseongGnCandidates,
  },
  {
    org: "전라남도 함평군청",
    sourceOrg: "함평군청 보도자료",
    url: "https://www.hampyeong.go.kr/boardList.do?pageId=www275&boardId=NEWS",
    region: "전남",
    city: "함평",
    extractor: extractHampyeongCandidates,
  },
];

// ---- 2026-10-20 울산·경남·경북 6단계 보강: 시/군청이 아닌 재단·진흥원까지 확대 —
// 전부 실제 fetch + 정규식 매치로 검증 후 등록.
//   - 울산문화관광재단(uctf.or.kr)은 id="app" 등 Vue 마커가 있는 SPA라 /board/notice의
//     서버 HTML에 글 목록이 없음(네비게이션 메뉴 텍스트만 반복) — SKIPPED.
//   - 의령군청(uiryeong.go.kr)은 거제·고성과 같은 "board/list.OOO" CMS 계열로 보이지만
//     실제 요청 시 "시스템 점검 중입니다" 에러 페이지만 반환됨 — 추측 등록 금지 원칙에
//     따라 제외(사이트 자체 문제일 수 있어 추후 재확인 가치 있음).
//   - 거창군청(geochang.go.kr)은 뉴스 게시판 링크가
//     "00452.web?...&news_epct_no={{news_epct_no}}" 형태로 Vue 템플릿 placeholder가
//     그대로 노출돼 있어(서버가 값을 채우지 않음) 클라이언트 JS 렌더링으로 판단 — SKIPPED.
//   - 예천군청(ycg.kr, open.content 경로)과 봉화군청(bonghwa.go.kr, portal/board/post)은
//     둘 다 목록 페이지 서버 HTML에 개별 글 링크가 없고(예천) 검색 폼(POST)만 있어(봉화)
//     제외. 김천·영천·상주·문경·군위·의성·청송·영양·영덕·고령·성주·칠곡·울진·울릉은
//     이번 단계에서 시간 관계상 미조사 — 다음 확대 때 이어서 조사할 것.

// 경남문화예술진흥원(gcaf.or.kr): 그누보드 계열, 게시판 URL은 bo_table=sub3_1(공고/공지).
// 제목은 <a href="...bo_table=sub3_1&amp;wr_id=NNNN">TITLE</a>, 날짜는 그 뒤
// <td class="td_datetime">YYYY-MM-DD</td>.
const GCAF_ITEM_RE =
  /<a href="([^"]*bo_table=sub3_1[^"]*wr_id=\d+[^"]*)">\s*([^<]{4,200}?)\s*<\/a>[\s\S]{0,400}?<td class="td_datetime">(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractGcafCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(GCAF_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 경남관광재단(gnto.or.kr): 공지사항(sub04/sub01_01.php)·보도자료(sub04/sub05_01.php) 둘 다
// 같은 마크업 — 제목은 <a href="...mode=view..."><span class="title">TITLE</span></a>, 날짜는
// 같은 <li> 블록 안의 <span class="date">YYYY-MM-DD</span>(제목보다 뒤에 나옴).
const GNTO_ITEM_RE =
  /<a href="([^"]*mode=view[^"]*)">[\s\S]{0,150}?<span class="title">([^<]{4,200})<\/span>[\s\S]{0,300}?<span class="date">(\d{4}-\d{2}-\d{2})<\/span>/g;
function extractGntoCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(GNTO_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 2026-10-22 신설: 울주문화재단(onggi.or.kr, 2026 울산옹기축제 공식 홈페이지) 축제소식
// 게시판. 상세 링크가 "/notice/<번호>?page=<N>" 형태의 REST 경로라 "parm_bod_uid=" 나
// "amode=view" 파라미터가 전혀 없음 — 범용 extractPostCandidates의 POST_LINK_RE 필터에
// 걸려 후보가 통째로 걸러지던 것을 "2026 울산옹기축제 「플리마켓」 모집 공고" 실측
// 테스트로 발견하고, 전용 추출기를 새로 만들어 해결함. 제목은 <div class="subj">, 날짜는
// 그 뒤 <span class="date ...">YYYY-MM-DD</span>.
const ONGGI_ITEM_RE =
  /<a href="(https:\/\/www\.onggi\.or\.kr\/notice\/\d+[^"]*)"[^>]*>[\s\S]{0,250}?<div class="subj">([^<]{4,150})<\/div>[\s\S]{0,450}?<span class="date[^>]*>[\s\S]{0,200}?(\d{4})-(\d{2})-(\d{2})/g;
function extractOnggiCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(ONGGI_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: `${m[3]}-${m[4]}-${m[5]}` });
  }
  return out;
}

// 경상남도 산청군청(sancheong.go.kr) 보도자료: 충북/남양주와 같은 selectBbsNttList/View.do
// 계열이지만 스킨이 또 달라, 제목은 <strong class="news_ti">, 요약문은 <span class="news_txt">
// (창원처럼 제목에 키워드가 없고 요약문에만 있는 경우가 있어 둘을 합쳐서 판정), 날짜는
// <span class="news_date">YYYY.MM.DD</span>.
const SANCHEONG_ITEM_RE =
  /<a href="(\.\/selectBbsNttView\.do\?key=1825&amp;bbsNo=115&amp;nttNo=\d+[^"]*)"\s*>\s*<strong class="news_ti">\s*([\s\S]{0,200}?)\s*(?:<img[^>]*>)?\s*<\/strong>\s*<span class="news_txt">([\s\S]{0,800}?)<\/span>\s*<span class="news_date">(\d{4})\.(\d{2})\.(\d{2})<\/span>/g;
function extractSancheongCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(SANCHEONG_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    const summary = decodeEntities(m[3]).replace(/\s+/g, " ").trim();
    if (title.length < 4 || title.length > 200) continue;
    const combined = `${title} ${summary}`;
    if (!NEW_SITE_KEYWORD_RE.test(combined) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: `${m[4]}-${m[5]}-${m[6]}` });
  }
  return out;
}

const NATIONWIDE_PHASE6_BOARDS = [
  {
    org: "경남문화예술진흥원",
    sourceOrg: "경남문화예술진흥원 공고/공지",
    url: "https://www.gcaf.or.kr/bbs/board.php?bo_table=sub3_1",
    region: "경남",
    city: "경남",
    extractor: extractGcafCandidates,
  },
  {
    org: "경남관광재단",
    sourceOrg: "경남관광재단 공지사항",
    url: "https://www.gnto.or.kr/sub04/sub01_01.php",
    region: "경남",
    city: "경남",
    extractor: extractGntoCandidates,
  },
  {
    org: "경남관광재단",
    sourceOrg: "경남관광재단 보도자료",
    url: "https://www.gnto.or.kr/sub04/sub05_01.php",
    region: "경남",
    city: "경남",
    extractor: extractGntoCandidates,
  },
  {
    org: "경상남도 산청군청",
    sourceOrg: "산청군청 보도자료",
    url: "https://www.sancheong.go.kr/news/selectBbsNttList.do?key=1825&bbsNo=115",
    region: "경남",
    city: "산청",
    extractor: extractSancheongCandidates,
  },
];

// ---- 2026-10-20 경북 7단계 보강: 6단계에서 시간 관계상 미조사였던 경북 시·군 조사.
//   - 김천시(gc.go.kr)·영천시(yc.go.kr)·상주시(sangju.go.kr)·의성군(usc.go.kr)은
//     홈페이지 서버 응답 자체가 비정상(빈 응답/리다이렉트 루프/극히 짧은 응답)이라
//     게시판 URL 자체를 확보하지 못함 — SKIPPED(사이트 문제일 수 있어 재확인 가치 있음).
//   - 문경시(gbmg.go.kr)는 검색으로 찾은 보도자료 후보 URL들이 전부 빈 응답(0바이트)을
//     반환해 제외. 청송군(cs.go.kr)은 사이트 자체는 정상(메타 태그로 확인)이나 이번
//     조사에서 공지/보도자료 게시판의 정확한 URL을 못 찾아 미등록.
//   - 영덕군(yd.go.kr, 워드프레스)·울진군(uljin.go.kr)·고령군(goryeong.go.kr)·
//     성주군(sj.go.kr)·군위군(gunwi.go.kr)·칠곡군(chilgok.go.kr)·울릉군(ulleung.go.kr) 중
//     실제 글 목록이 서버 HTML에 있던 곳만 아래에 등록(영덕·군위·칠곡·울릉은 메뉴/목록이
//     JS·AJAX로 그려져 서버 HTML에 글 링크가 없어 제외).

// 경상북도 성주군청(sj.go.kr): 경주·영주·경산과 같은 "page.do?mnu_uid=" 계열 CMS지만, 이
// 사이트는 title 속성 없이 <td class="list_tit txtL"><a href="...bod_uid=NNNN...">제목</a>
// 구조라 OPEN_CONTENT_ITEM_RE(parm_bod_uid=+title 속성 전용)로는 안 잡힘 — 전용 추출기 필요.
// 날짜는 그 뒤 <td class="list_date">YYYY-MM-DD</td>(실제 고시공고 29건 매치 테스트 완료).
const SEONGJU_ITEM_RE =
  /<a href="(page\.do\?[^"]*bod_uid=\d+[^"]*)">([\s\S]{0,400}?)<\/a>[\s\S]{0,400}?<td class="list_date">(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractSeongjuCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(SEONGJU_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = decodeEntities(m[2].replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 경상북도 울진군청(uljin.go.kr) 보도자료: board/list.uljin 계열(동구청과 같은 구조이나
// 스킨이 다름) — 제목은 <strong>TITLE<img .../></strong>(첨부파일 없으면 img 없음), 그 뒤
// <em class="info">작성일 : YYYY-MM-DD</em>. 실제 "N건 매칭" 테스트로 확인.
const ULJIN_ITEM_RE =
  /<a href="(\/board\/view\.uljin\?[^"]*dataSid=\d+[^"]*)">[\s\S]{0,60}?<strong>\s*([\s\S]{0,200}?)\s*(?:<img[^>]*>)?\s*<\/strong>[\s\S]{0,600}?작성일\s*:\s*(\d{4}-\d{2}-\d{2})/g;
function extractUljinCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(ULJIN_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 경상북도 고령군청(goryeong.go.kr) "고령뉴스"(BRD_ID=1062): 목록 항목의 상세 링크가
// <a href="javascript:;" onclick="fn_articleLink(NNNNN);">라서 겉보기엔 JS 네비게이션이지만,
// onclick 안의 글 번호가 그냥 리터럴 숫자라 정규식으로 바로 뽑을 수 있고, 그 번호로
// boardView.do?BRD_ID=1062&BOARD_IDX=NNNNN&IDX=157 상세 URL을 직접 조립하면 실제 글
// 상세페이지가 뜨는 것을 fetch로 확인했음(포항/구미처럼 글 식별자 자체가 서버 HTML에
// 없어 URL을 못 만드는 경우와 달리, 여기는 식별자가 리터럴로 노출돼 있어 조립 가능).
// 제목은 <p>TITLE</p>, 날짜는 <span class="gL_date">YYYY-MM-DD</span>.
const GORYEONG_ITEM_RE =
  /onclick="fn_articleLink\((\d+)\);"[\s\S]{0,400}?<p>([^<]{4,200})<\/p>[\s\S]{0,200}?<span class="gL_date">(\d{4}-\d{2}-\d{2})<\/span>/g;
function extractGoryeongCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(GORYEONG_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    const absUrl = `https://www.goryeong.go.kr/kor/boardView.do?BRD_ID=1062&BOARD_IDX=${m[1]}&IDX=157`;
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

const NATIONWIDE_PHASE7_BOARDS = [
  {
    org: "경상북도 성주군청",
    sourceOrg: "성주군청 고시공고",
    url: "https://sj.go.kr/page.do?mnu_uid=1044",
    region: "경북",
    city: "성주",
    extractor: extractSeongjuCandidates,
  },
  {
    org: "경상북도 울진군청",
    sourceOrg: "울진군청 보도자료",
    url: "https://www.uljin.go.kr/board/list.uljin?boardId=BBS_0000126&menuCd=DOM_000000103002013000&paging=ok&startPage=1",
    region: "경북",
    city: "울진",
    extractor: extractUljinCandidates,
  },
  {
    org: "경상북도 고령군청",
    sourceOrg: "고령군청 고령뉴스",
    url: "https://www.goryeong.go.kr/kor/boardList.do?BRD_ID=1062&IDX=157",
    region: "경북",
    city: "고령",
    extractor: extractGoryeongCandidates,
  },
];

// ---- 2026-10-21 경북·경남 8단계 보강: 7단계에서 SKIPPED였던 곳을 재조사(사이트가 바뀌었을
// 수 있어서) + 아직 안 본 곳도 확인.
//   - 경북 김천시(gc.go.kr)·영천시(yc.go.kr)·상주시(sangju.go.kr) 재확인 결과:
//     * 김천시는 "통합자료실"(portal/bbs/list.do?ptIdx=1519)은 서버 렌더링되어 실제 글
//       목록을 뽑을 수 있었음(VERIFIED) — 다만 보건소 약품 소모 내역처럼 축제/부스와 무관한
//       글이 대부분이라 매칭 빈도는 낮을 것으로 예상되지만, 등록 자체는 가능해 포함.
//     * 영천시는 사이트가 new.yc.go.kr로 이전 중인 것으로 보이고(기존 yc.go.kr 메인에 메뉴
//       텍스트 자체가 없음), 이전 도메인도 접속이 불안정해 명확한 보도자료 URL을 확보하지
//       못함 — SKIPPED 유지.
//     * 상주시는 보도자료 게시판(page/10330/10640.tc)에 실제 접속은 되지만, 목록 제목이
//       전부 "보도자료(10. 20.)"처럼 날짜만 들어간 묶음형이라(안동시와 같은 문제) 제목
//       키워드 매칭이 원천적으로 불가능 — SKIPPED 유지.
//   - 경북 의성군(usc.go.kr)·청송군(cs.go.kr)·칠곡군(chilgok.go.kr)은 전부 신규 VERIFIED.
//     의성·칠곡은 title 속성 또는 onclick의 리터럴 bIdx로 상세 URL을 조립할 수 있는
//     "portal/bbs" 계열(김천과 같은 CMS, 다만 마크업 변형이 있어 전용 추출기 필요).
//   - 경북 문경(gbmg.go.kr)·영덕(yd.go.kr)·군위(gunwi.go.kr)·울릉(ulleung.go.kr)은 재확인
//     결과 메인 페이지 응답 자체가 수십~수백 바이트짜리 빈 셸이라(JS 리다이렉트 추정)
//     게시판 URL 확보 자체가 불가능 — SKIPPED 유지. 포항·안동·구미·청도·경북문화관광공사는
//     이번 단계에서 재확인하지 않음(기존 SKIPPED 사유가 바뀔 가능성이 낮아 우선순위를 낮춤).
//   - 경남 양산시(yangsan.go.kr)는 재확인 결과 목록 자체는 서버 HTML에 있으나(자료실
//     게시판), 상세보기가 전부 `onclick="yhLib.inline.post(this)"` 식 AJAX 인라인 로딩이라
//     개별 글의 실제 URL을 구성할 방법이 없음 — SKIPPED 유지(기존 조사와 동일 결론).
//   - 경남 남해군(namhae.go.kr)은 재확인 결과, 이전에 과거(2020년) 글만 보이던 건
//     카테고리 필터(pCate1) 문제가 아니라 **정렬 파라미터 누락** 때문이었음 —
//     `orderBy=wdate desc`를 붙이면 최신글이 정상적으로 나옴(실제 2026-10-20일자 글 확인).
//     기존 "카테고리 필터가 과거 글 반환"이라는 원인 진단이 부정확했던 것으로 정정하고
//     VERIFIED 등록.
//   - 경남 거창군(geochang.go.kr)은 7단계 때 "Vue 템플릿 placeholder({{news_epct_no}})
//     노출"로 제외했던 그 사이트가 재확인 결과 정상적인 리터럴 값으로 서버 렌더링되고
//     있어(사이트 쪽에서 임시 오류가 있었던 것으로 추정) VERIFIED로 재등록.
//   - 경남 창녕군(cng.go.kr)은 신규 조사 — 메인 페이지의 "창녕군 뉴스" 위젯은 제목이
//     "..."로 잘려 나와 못 쓰지만, 같은 글이 걸려 있는 전체 목록 페이지
//     (01541/01552.web?gcode=1016)는 제목이 안 잘리고 그대로 나와 이쪽을 VERIFIED 등록.
//   - 경남 의령군(uiryeong.go.kr)은 재확인해도 여전히 "의령군청 에러페이지"만 반환 —
//     SKIPPED 유지(실제 사이트 문제로 추정, 추후 재확인 가치 있음).

// 경상북도 김천시청(gc.go.kr) "통합자료실": onclick="goTo.view('list','BIDX','PTIDX','MID'...)
// 형태의 CMS — title 속성이 있을 때도/없을 때도 있어, 있으면 title을, 없으면 <a> 안쪽
// 텍스트를 쓰는 공용 추출기로 처리(칠곡군청도 같은 CMS라 재사용).
const PORTAL_BBS_ITEM_RE =
  /onclick="goTo\.view\('list','(\d+)','(\d+)','(\d+)'[^)]*\);\s*return false;"(?:\s+title="([^"]*)")?>([\s\S]{0,300}?)<\/a>[\s\S]{0,1500}?<td class="list_date">(\d{4}-\d{2}-\d{2})/g;
function makePortalBbsExtractor(viewPathTemplate) {
  return function extractPortalBbsCandidates(html, pageUrl) {
    const out = [];
    const re = new RegExp(PORTAL_BBS_ITEM_RE.source, "g");
    let m;
    while ((m = re.exec(html))) {
      let title = m[4]
        ? m[4].replace(/\s*게시글\s*바로가기$/, "")
        : m[5].replace(/<[^>]*>/g, "");
      title = decodeEntities(title).replace(/\s+/g, " ").trim();
      if (title.length < 4 || title.length > 200) continue;
      if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
      const [, bIdx, ptIdx, mId] = m;
      let absUrl;
      try {
        absUrl = new URL(viewPathTemplate(bIdx, ptIdx, mId), pageUrl).href;
      } catch {
        continue;
      }
      out.push({ title, url: absUrl, postedDate: m[6] });
    }
    return out;
  };
}
const extractGimcheonCandidates = makePortalBbsExtractor(
  (bIdx, ptIdx, mId) => `view.do?bIdx=${bIdx}&ptIdx=${ptIdx}&mId=${mId}`
);
const extractChilgokCandidates = makePortalBbsExtractor(
  (bIdx, ptIdx, mId) => `view.do?bIdx=${bIdx}&ptIdx=${ptIdx}&mId=${mId}`
);

// 경상북도 의성군청(usc.go.kr) 보도자료: title 속성이 href보다 **앞**에 오는 변형
// (page.do?...&bod_uid=NNN 계열) — 날짜는 <p class="date"><span>YYYY-MM-DD.
const UISEONG_ITEM_RE =
  /<a title=" ?([^"]{4,200})" href="([^"]*bod_uid=\d+[^"]*)">[\s\S]{0,500}?<p class="date"><span>\s*(\d{4}-\d{2}-\d{2})/g;
// 2026-12-10 신설(요청사항 — 접근 제한 기관의 공식 대체 경로): 의성군 eminwon은 인증서 이름 불일치로 수집하지 않는데(우회 안 함),
// 군청 홈페이지(www.usc.go.kr, 인증서 정상)의 "고시/공고"(mnu_uid=157)가 같은 고시공고(not_ancmt_mgt_no)를 자체 표로 보여주고
// 상세(cmd=2)와 첨부(download.do)도 GET으로 열린다(실측 12/10). "공지사항"(mnu_uid=156)도 같은 표 형식이다.
// 행: <a href="?…mnu_uid=157&…&cmd=2" title="제목"> … 그 뒤 칸에 YYYY-MM-DD.
const UISEONG_TABLE_ITEM_RE = /<a href="(\?[^"]*mnu_uid=15[67][^"]*cmd=2)" title="([^"]{4,200})"\s*>[\s\S]{0,700}?(\d{4}-\d{2}-\d{2})/g;
function extractUiseongTableCandidates(html, pageUrl) {
  const out = [];
  for (const m of html.matchAll(UISEONG_TABLE_ITEM_RE)) {
    const title = decodeEntities(m[2]).replace(/\s+/g, " ").trim();
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    // 목록 링크엔 검색 조건 빈 값이 잔뜩 붙는다 — 글 번호와 메뉴만 남겨 같은 글이 다른 키로 저장되지 않게 한다.
    const q = new URLSearchParams(decodeEntities(m[1]).slice(1));
    const id = q.get("not_ancmt_mgt_no") ? `not_ancmt_mgt_no=${q.get("not_ancmt_mgt_no")}` : `bod_uid=${q.get("bod_uid")}`;
    // 공지사항(bod_uid)은 cmd=2가 스크립트로 cmd=258 주소로 넘어가므로 처음부터 cmd=258로 연다(실측). 고시/공고는 cmd=2 그대로.
    const cmd = q.get("not_ancmt_mgt_no") ? 2 : 258;
    out.push({ title, url: `https://www.usc.go.kr/ko/page.do?mnu_uid=${q.get("mnu_uid")}&${id}&cmd=${cmd}`, postedDate: m[3] });
  }
  return out;
}
function extractUiseongCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(UISEONG_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = decodeEntities(m[1]).replace(/\s+/g, " ").trim();
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[2]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 경상북도 청송군청(cs.go.kr) 공지사항: 제목은 <strong class="t1">, 날짜는
// <span class="t3">YYYY-MM-DD(쿼리스트링은 전부 &amp; 로 정상 인코딩됨).
const CHEONGSONG_ITEM_RE =
  /<a href="(\?gcode=\d+&amp;idx=\d+&amp;amode=view[^"]*)" class="a1">[\s\S]{0,60}?<strong class="t1">\s*([^\n<]{4,200})[\s\S]{0,900}?<span class="t3">(\d{4}-\d{2}-\d{2})/g;
function extractCheongsongCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(CHEONGSONG_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 경상남도 남해군청(namhae.go.kr) 보도자료: 목록 URL에 orderBy=wdate+desc를 반드시 붙여야
// 최신글이 나옴(안 붙이면 2020년 글만 나옴 — 과거 "카테고리 필터" 탓으로 오판했던 원인).
const NAMHAE_ITEM_RE =
  /<a href="([^"]*View\.do[^"]*)" class="a1">[\s\S]{0,400}?<strong class="t1">([^<]{4,200})<\/strong>[\s\S]{0,400}?<span class="t3">(\d{4}-\d{2}-\d{2})/g;
function extractNamhaeCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(NAMHAE_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 경상남도 거창군청(geochang.go.kr) 뉴스미디어포털: href의 news_epct_no가 리터럴 숫자로
// 정상 렌더링됨(7단계 때는 {{news_epct_no}} 플레이스홀더였던 것과 달리 이번엔 실측
// 정상값) — 날짜는 "등록일 : YYYY-MM-DD".
const GEOCHANG_ITEM_RE =
  /<a href="(\?amode=view&amp;news_epct_no=\d+&amp;)" class="a1">[\s\S]{0,60}?<strong class="t1">([\s\S]{4,200}?)<\/strong>[\s\S]{0,200}?등록일\s*:\s*(\d{4}-\d{2}-\d{2})/g;
function extractGeochangCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(GEOCHANG_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 경상남도 창녕군청(cng.go.kr) 창녕소식 전체목록: 메인 페이지 위젯은 제목이 "..."로
// 잘려서 못 쓰고, 01541/01552.web?gcode=1016 전체목록 페이지의 제목은 안 잘림.
// href의 두 번째 "&"는 인코딩이 안 돼 있어(&amp;idx=.../&amode=view&) 그대로 매치.
const CHANGNYEONG_ITEM_RE =
  /<a href="(\?gcode=1016&amp;idx=\d+&amode=view&)" class="a1">[\s\S]{0,750}?<strong class="t1">[\s\S]{0,150}?\n\s*([^\n<]{4,200})\n[\s\S]{0,400}?<span class="t2">[\s\S]{0,100}?(\d{4}-\d{2}-\d{2})/g;
function extractChangnyeongCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(CHANGNYEONG_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

const NATIONWIDE_PHASE8_BOARDS = [
  {
    org: "경상북도 김천시청",
    sourceOrg: "김천시청 통합자료실",
    url: "https://www.gc.go.kr/portal/bbs/list.do?ptIdx=1519&mId=1206010000",
    region: "경북",
    city: "김천",
    extractor: extractGimcheonCandidates,
  },
  {
    org: "경상북도 의성군청",
    sourceOrg: "의성군청 보도자료",
    url: "https://www.usc.go.kr/ko/page.do?mnu_uid=186",
    region: "경북",
    city: "의성",
    extractor: extractUiseongCandidates,
  },
  {
    org: "경상북도 의성군청",
    sourceOrg: "의성군청 고시/공고(홈페이지)",
    url: "https://www.usc.go.kr/ko/page.do?mnu_uid=157&boardType=notice",
    region: "경북",
    city: "의성",
    extractor: extractUiseongTableCandidates,
  },
  {
    org: "경상북도 의성군청",
    sourceOrg: "의성군청 공지사항",
    url: "https://www.usc.go.kr/ko/page.do?mnu_uid=156",
    region: "경북",
    city: "의성",
    extractor: extractUiseongTableCandidates,
  },
  {
    org: "경상북도 청송군청",
    sourceOrg: "청송군청 공지사항",
    url: "https://www.cs.go.kr/news/00002679/00002687.web",
    region: "경북",
    city: "청송",
    extractor: extractCheongsongCandidates,
  },
  {
    org: "경상북도 칠곡군청",
    sourceOrg: "칠곡군청 공지사항",
    url: "https://www.chilgok.go.kr/portal/bbs/list.do?ptIdx=111&mId=0201010000",
    region: "경북",
    city: "칠곡",
    extractor: extractChilgokCandidates,
  },
  {
    org: "경상남도 남해군청",
    sourceOrg: "남해군청 보도자료",
    // 2026-12-03: 옛 주소(pageCd=NW0201000000)가 "잘 못된 접근입니다" 화면만 돌려줘(앵커 0개) 소셜뉴스미디어 쪽
    // 새 주소로 교체 — 기본 정렬이 최신순이고 목록 마크업은 같다(실측 10건, 2026-12-03 글부터).
    url: "https://www.namhae.go.kr/news/pgnews/List.do?pCate1=1000&pageCd=SM0102010000&siteGubun=socialm",
    region: "경남",
    city: "남해",
    extractor: extractNamhaeCandidates,
  },
  {
    // 2026-12-03 추가: 군 알림·행사 안내가 올라오는 새소식 게시판(보도자료와 같은 목록 마크업, 실측 8건·최신순).
    org: "경상남도 남해군청",
    sourceOrg: "남해군청 새소식",
    url: "https://www.namhae.go.kr/socialm/board/List.do?gcode=1131&pageCd=SM010101000&siteGubun=socialm",
    region: "경남",
    city: "남해",
    extractor: extractNamhaeCandidates,
  },
  {
    org: "경상남도 거창군청",
    sourceOrg: "거창군청 뉴스미디어포털",
    url: "https://www.geochang.go.kr/00445/00452.web",
    region: "경남",
    city: "거창",
    extractor: extractGeochangCandidates,
  },
  {
    org: "경상남도 창녕군청",
    sourceOrg: "창녕군청 창녕소식",
    url: "https://www.cng.go.kr/01541/01552.web?gcode=1016",
    region: "경남",
    city: "창녕",
    extractor: extractChangnyeongCandidates,
  },
];

// ---- 네이버 카페·밴드·인스타그램 공개 플리마켓 셀러모집 조사 (2026-10-20, 전부 SKIPPED) ----
// 소규모 프리마켓/플리마켓 셀러 모집이 많이 올라오는 세 플랫폼을 "로그인 없이 fetch 가능한
// 공개 글"만 등록한다는 전제로 조사했으나, 셋 다 구조적으로 이 수집기(순수 HTTP+정규식,
// 로그인/쿠키/봇 우회 없음)로는 수집이 불가능해 전부 제외했다. 추측 등록 금지 원칙상 코드는
// 추가하지 않고 조사 결과만 기록한다.
//   - 네이버 카페("문화상점" 등 15만 회원급 플리마켓 정보 카페 포함): PC
//     cafe.naver.com/ArticleList.nhn은 로그인 여부와 무관하게 307로 새 SPA 프런트
//     (/f-e/cafes/{clubid}/menus/0)로 리다이렉트되고, 모바일 m.cafe.naver.com도
//     <meta name="robots" content="noindex, nofollow">가 박힌 빈 앱 셸(app=web-mobile)만
//     돌아옴 — 카페가 전체공개든 아니든 글 목록 자체가 서버 HTML에 없음(임의 클럽ID로 실측
//     확인, 특정 카페 문제가 아니라 네이버 카페 프런트엔드 전체가 이 구조임).
//   - 밴드(band.us): 공개 밴드 페이지(www.band.us/band/{id})도 200 OK로 응답은 오지만
//     제목만 들어간 뼈대 HTML(16KB, generic SPA 템플릿)이고 게시글 목록이 전혀 없음 —
//     게시글은 클라이언트가 별도 API로 받아와 렌더링하는 구조.
//   - 인스타그램: 비로그인 프로필 페이지(www.instagram.com/계정명/)가 og:title/description도
//     없고 게시물 링크(/p/...)도 0개인 로그인 유도 변형 페이지로 응답함 — 비로그인
//     봇/서버요청에는 사실상 콘텐츠를 안 줌.
// 세 플랫폼 다 "로그인 세션 획득·쿠키 유지·내부 API 역공학" 없이는 들어갈 수 없는 구조라
// (이 저장소 원칙상 금지된 방법들) SKIPPED 유지. 플랫폼이 공식 오픈 API를 제공하게 되거나
// 운영자가 직접 RSS/공개 API 키를 주는 경우가 생기면 그때 재검토.
//
// ---- 추가 조사 (2026-10-21): "스크래핑이 아니라 공식 API/공개 피드는 없는지" ----
// 위 결론은 "로그인 없는 단순 fetch(스크래핑)" 기준이었다. 이번엔 세 플랫폼이 공식으로
// 제공하는 API까지 확인했다 — 단, developers.naver.com·developers.band.us는 이 작업
// 환경의 WebFetch 허용 목록에 없어 실시간 문서 재확인은 못 했고, 아래는 공개적으로 널리
// 알려진 API 스펙 기준 정리다(실제 등록 전 사용자가 최신 문서로 한 번 더 확인 필요).
//   - 네이버 검색 오픈API "카페글검색"(openapi.naver.com/v1/search/cafearticle.json):
//     존재함. Client ID/Secret 발급(개발자 계정 무료 등록, 보통 즉시 승인)만 하면 되는
//     단순 REST+JSON 호출이라 이 수집기 철학(순수 HTTP, LLM 없음)에 맞음 — 로그인/쿠키가
//     수집기 실행 시점엔 전혀 필요 없음(앱 등록은 1회성, 그것도 사용자 본인이 해야 함).
//     단, 이 API는 "네이버 검색에 노출된(=완전 공개) 카페글"만 대상이라 비공개·반공개
//     카페 글은 원천적으로 빠지고, 특정 카페의 게시판을 통째로 가져오는 게 아니라
//     "프리마켓 셀러모집" 같은 키워드 검색 결과를 주는 구조라 지금의 "고정 보드 목록"
//     모델과는 다른 "키워드 검색" 코드 경로가 새로 필요함. **Client ID/Secret이 없어 실제
//     응답 스키마를 검증하지 못했으므로, 추측 등록 금지 원칙에 따라 코드는 추가하지
//     않았다** — 사용자가 developers.naver.com에서 무료 앱을 등록해 키를 주면, 그 키로
//     실제 응답을 한 번 확인한 뒤에 전용 수집 함수를 추가할 것.
//   - 밴드 Open API: 봇/파트너 연동용 OAuth2 구조라, 특정 밴드의 글(GET .../posts)을
//     가져오려면 "그 밴드에 가입된 사용자"가 로그인해 앱에 동의해야 access_token이
//     나온다 — 즉 공식 API로 바꿔도 "임의의 공개 밴드를 로그인 없이 가져오는" 길은
//     없음(사람의 1회 로그인·동의가 구조적으로 필수). SKIPPED 유지.
//   - 인스타그램 Graph API(developers.facebook.com, 2026-10-21 문서 직접 확인): 제3자의
//     공개 게시물을 검색/수집하는 공식 방법 없음. 본인이 소유한 Business/Creator
//     계정에만 쓸 수 있고, 일반(개인) 계정은 이 API로 접근 자체가 안 된다고 문서에
//     명시돼 있음("The Instagram API with Facebook Login cannot access Instagram
//     consumer accounts"). SKIPPED 유지.

// ---- 2026-10-21 8단계 보강: 광역단체만 연결돼 있던 부산·대구·광주·대전·세종의
// 하위 구청·재단으로 확대. 실제 fetch로 검증. ----
//   - 부산 해운대구청(board/list.do?boardId=BBS_0000039)은 응답은 오지만 이 특정
//     menuCd 조합이 "2019년 2월 이전 자료" 고정 아카이브 뷰를 가리켜(검색 결과에도
//     그렇게 표시됨) 최신 글이 전혀 없음(실제 글 날짜가 전부 2019년) — 최신 게시판의
//     정확한 menuCd를 못 찾아 SKIPPED. 부산문화재단·부산관광공사는 이번에 시간 관계상
//     미조사.
//   - 대전 유성구청(bbs/BBSMSTR_000000000103/list.do)은 목록 서버 HTML은 정상이나,
//     상세 링크가 `fn_search_detail(nttId)`로 숨겨진 폼을 **POST 제출**하는 구조라
//     (view.do를 GET으로 직접 열면 응답이 멈춤 — 실측 확인) 이 수집기가 지원하는
//     순수 GET fetch로는 상세 URL을 못 만든다 — SKIPPED(POST 세션 필요, 추측 등록 금지).
//   - 대구 중구·광주 동구·서구 등 나머지 구청, 각 시도 문화재단/관광재단은 이번
//     단계에서 시간 관계상 미조사 — 다음 확대 때 이어서 조사할 것.

// 광주 광산구청(gwangsan.go.kr) 보도자료(REPORT_NEW): 제목은
// <a href="/boardView.do?pageId=www3&amp;boardId=REPORT_NEW&amp;seq=NNNNN&amp;movePage=1">TITLE</a>
// (새 글은 그 앞에 <span class="new">새글</span>이 붙지만 앵커 밖이라 무관), 날짜는 그 뒤
// <td>YYYY-MM-DD</td>. 실제 "91억 원 광산사랑상품권 ‘조기 완판’"(2026-10-20) 등으로 검증.
const GWANGSAN_ITEM_RE =
  /<a href="(\/boardView\.do\?pageId=www3&amp;boardId=REPORT_NEW&amp;seq=\d+[^"]*)"[^>]*>\s*([^<]{4,200}?)\s*<\/a>[\s\S]{0,300}?<td>(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractGwangsanCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(GWANGSAN_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

// 대구 수성구청(suseong.kr) 공지사항: 목록 행의 상세 링크가
// onclick="fn_icms_navi_common('view', 'NNNNNN');return false;"라서 겉보기엔 JS
// 네비게이션이지만, 안의 글 번호(nttId)가 리터럴 숫자라 고령군청과 같은 방식으로
// index.do?menu_id=00000063&menu_link=/icms/bbs/selectBoardArticle.do&bbsId=
// BBSMSTR_000000000015&nttId=NNNNNN 상세 URL을 직접 조립할 수 있음(실제 글
// "공동주택 전기자동차 충전시설 설치 현황 자료 제출"로 조립된 URL이 그대로 열리는 것을
// fetch로 확인). 날짜는 그 뒤 <td>YYYY-MM-DD</td>.
const SUSEONG_ITEM_RE =
  /fn_icms_navi_common\('view',\s*'(\d+)'\);return false;">([^<]{4,200})<\/a>[\s\S]{0,250}?<td>(\d{4}-\d{2}-\d{2})<\/td>/g;
function extractSuseongCandidates(html, _pageUrl) {
  const out = [];
  const re = new RegExp(SUSEONG_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    const absUrl = `https://www.suseong.kr/index.do?menu_id=00000063&menu_link=/icms/bbs/selectBoardArticle.do&bbsId=BBSMSTR_000000000015&nttId=${m[1]}`;
    out.push({ title, url: absUrl, postedDate: m[3] });
  }
  return out;
}

const NATIONWIDE_PHASE9_BOARDS = [
  {
    org: "광주광역시 광산구청",
    sourceOrg: "광산구청 보도자료",
    url: "https://www.gwangsan.go.kr/boardList.do?pageId=www3&boardId=REPORT_NEW&movePage=1",
    region: "광주",
    city: "광산",
    extractor: extractGwangsanCandidates,
  },
  {
    org: "대구광역시 수성구청",
    sourceOrg: "수성구청 공지사항",
    url: "https://www.suseong.kr/index.do?menu_id=00000063",
    region: "대구",
    city: "수성",
    extractor: extractSuseongCandidates,
  },
  // 2026-10-22 신설: 울주문화재단(2026 울산옹기축제 공식 홈페이지) — "2026 울산옹기축제
  // 「플리마켓」 모집 공고" 실측 테스트로 발견·등록. 전용 추출기 필요(위 ONGGI_ITEM_RE 설명 참고).
  {
    org: "울주문화재단",
    sourceOrg: "울주문화재단 축제소식(울산옹기축제)",
    url: "https://www.onggi.or.kr/notice",
    region: "울산",
    city: "울주",
    extractor: extractOnggiCandidates,
  },
];

// ---- 2026-10-21 10단계 보강: 광역단체 1곳만 연결돼 있던 인천·전북·제주·충남의 하위
// 시·군·구 조사. 이번엔 충남 공주시청 1곳만 실제로 서버 HTML에서 글 목록+날짜를 뽑아낼
// 수 있었음을 확인해 등록. 나머지는 전부 조사해봤지만 구조적으로 안 돼서 SKIPPED:
//   - 인천 중구청(icjg.go.kr)은 2026-07-01부로 제물포구·영종구로 분리·폐지돼 더 이상
//     존재하지 않는 기관임(검색으로 확인) — 등록 대상 자체가 아님.
//   - 인천 서구(최근 "서해구"로 개칭, seohae.go.kr)·강화군(ganghwa.go.kr)은 둘 다
//     bbsMsgList.do?bcd=report 게시판이 200 OK로 열리고 anchor도 많지만, pgno
//     파라미터가 일반적인 "몇 페이지째"가 아니라 전체 글 수 기준 절대 인덱스라
//     최신글이 있는 올바른 pgno 값을 알아낼 방법이 없었고(기본 호출은 항상 "오늘 올라온
//     글"만 보여줘 키워드 매치 테스트 자체가 불가능), keyword= 검색 파라미터도 결과가
//     0건이라 실제 축제/장터 글이 있는지 확인할 수 없어 보류.
//   - 익산시청(iksan.go.kr/m.iksan.go.kr)의 board/list.iksan 엔드포인트는 검색으로 찾은
//     모든 파라미터 조합이 404/502 — 정확한 엔드포인트를 못 찾음.
//   - 천안시청(cheonan.go.kr)도 cop/bbs/selectBoardList.do가 404 — 동구청과 같은 CMS로
//     보이나 정확한 엔드포인트 미확보.
//   - 전주시청(jeonju.go.kr, "index.9is" 자체 CMS)·제주시청(jejusi.go.kr)은 이번 조사
//     시간 안에 보도자료/공지사항 게시판의 정확한 목록 URL 자체를 못 찾음.
// 전북·제주·인천·천안/익산은 전부 "미완료" — 다음 단계에서 이어서 조사할 것.

// 충남 공주시청(gongju.go.kr) 보도자료: 상세 링크가
// <a href="#view" onclick="javascript: fn_search_detail('ID'); return false;">제목</a>
// 형태라 겉보기엔 JS 네비게이션이지만(폼 POST로 이동), ID 자체가 리터럴 문자열로 서버
// HTML에 노출돼 있어 고령군청과 같은 방식으로 상세 URL(view.do?nttId=ID)을 직접 조립해
// 등록 가능. 날짜는 그 뒤 <td class="regDate">YYYY-MM-DD</td> 계열로, 제목 뒤
// 3000자 이내에 등장함(실측). 실제 5·8페이지에서 "바로마켓 백제금강점 하반기 장터
// 9월 5일 개장", "제2회 공주야(夜)밤 맥주축제 성공 개최 총력" 등 실제 글 매치 확인.
const GONGJU_ITEM_RE =
  /fn_search_detail\('([^']+)'\);\s*return false;"\s*>\s*([\s\S]{4,200}?)<\/a>[\s\S]{0,3000}?(\d{4})-(\d{2})-(\d{2})/g;
function extractGongjuCandidates(html, pageUrl) {
  const out = [];
  const re = new RegExp(GONGJU_ITEM_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    const title = cleanTitle(decodeEntities(m[2]).replace(/\s+/g, " ").trim());
    if (title.length < 4 || title.length > 200) continue;
    if (!NEW_SITE_KEYWORD_RE.test(title) || NOISE_RE.test(title)) continue;
    const absUrl = `https://www.gongju.go.kr/prog/saeolNews/sub04_02_01/view.do?nttId=${encodeURIComponent(m[1])}`;
    out.push({ title, url: absUrl, postedDate: `${m[3]}-${m[4]}-${m[5]}` });
  }
  return out;
}

const NATIONWIDE_PHASE10_BOARDS = [1, 2, 3, 5, 8, 12, 16, 20].map((p) => ({
  org: "충청남도 공주시청",
  sourceOrg: "공주시청 보도자료",
  url: `https://www.gongju.go.kr/prog/saeolNews/sub04_02_01/list.do?pageIndex=${p}`,
  region: "충남",
  city: "공주",
  extractor: extractGongjuCandidates,
}));

const NATIONWIDE_PHASE1_BOARDS = [
  {
    org: "강원특별자치도청",
    sourceOrg: "강원도청 보도자료",
    url: "https://state.gwd.go.kr/portal/briefing/pressRelease",
    region: "강원",
    city: "강원",
    extractor: extractGangwonCandidates,
  },
  {
    org: "충청북도청",
    sourceOrg: "충청북도청 보도자료",
    url: "https://www.chungbuk.go.kr/www/selectBbsNttList.do?key=429&bbsNo=65",
    region: "충북",
    city: "충북",
    extractor: extractChungbukCandidates,
  },
  {
    org: "제주특별자치도 서귀포시청",
    sourceOrg: "서귀포시청 시정뉴스",
    url: "https://www.seogwipo.go.kr/news/seogwiponews/sijungnews.htm",
    region: "제주",
    city: "서귀포",
    extractor: extractSeogwipoCandidates,
  },
  {
    org: "인천광역시청",
    sourceOrg: "인천시청 보도자료",
    url: "https://www.incheon.go.kr/IC010205/list",
    region: "인천",
    city: "인천",
    extractor: extractIncheonCandidates,
  },
];

// 2026-10-22 신설: 목록 배너/위젯 링크의 보이는 텍스트 끝에 "자세히보기" 같은 버튼
// 문구가 실제 제목과 함께 그대로 붙어 캡처되는 경우(김해 진영단감축제 메인 "알림판"
// 배너 사례로 실측 확인)가 있어, 흔한 CTA 꼬리말만 제목 끝에서 제거한다 — 내용 자체는
// 바꾸지 않고 UI 버튼 텍스트만 떼어낸다(여러 번 붙어 있어도 전부 제거).
const TITLE_TRAILING_CTA_RE = /\s*(자세히\s*보기|더\s*보기|바로\s*가기|보러\s*가기)\s*$/;
function cleanTitle(text) {
  let t = text;
  let prev;
  do {
    prev = t;
    t = t.replace(TITLE_TRAILING_CTA_RE, "").trim();
  } while (t !== prev);
  return t;
}

function extractPostCandidates(html, pageUrl, keywordRe) {
  const out = [];
  let m;
  const re = new RegExp(ANCHOR_RE_WIDE.source, "g");
  while ((m = re.exec(html))) {
    const rawText = m[2].replace(/<[^>]*>/g, "");
    let text = decodeEntities(rawText).replace(/\s+/g, " ").trim();
    // 링크 텍스트가 비어있고 이미지(배너형 썸네일)만 있는 경우 — alt= 속성을
    // 제목으로 사용 (예: 김해 진영단감축제 메인 "알림판" 배너가 <img alt="...">만
    // 들어있고 보이는 텍스트가 없는 구조였음, 2026-10-15 실제 확인).
    if (text.length < 4) {
      const altMatch = m[2].match(/alt="([^"]{4,200})"/i);
      if (altMatch) text = decodeEntities(altMatch[1]);
    }
    // 일부 목록 항목은 "잘린 제목...(줄임표) + 전체 제목"을 한 앵커 안에 같이
    // 넣어둠(툴팁/접근성용 span 중복) — 줄임표 뒤의 전체 제목만 남김.
    const ellipsisIdx = text.lastIndexOf("...");
    if (ellipsisIdx !== -1 && text.length - ellipsisIdx - 3 >= 4) {
      text = text.slice(ellipsisIdx + 3).trim();
    }
    text = cleanTitle(text);
    if (text.length < 4 || text.length > 200) continue;
    if (!keywordRe.test(text) || NOISE_RE.test(text)) continue;
    if (!POST_LINK_RE.test(m[1])) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    out.push({ title: text, url: absUrl });
  }
  return out;
}

// 모집 관련 제목 여부 — KEYWORD_RE보다 좁게, "모집" 계열 공고만 1차 후보로 봄.
// 2026-10-22 보강: "부스 참가 신청"처럼 "모집"이라는 글자 없이 "참가 신청"으로만
// 표현하는 경우도 모집 의도로 본다(요청사항 — 자동수집 키워드 개선).
const RECRUIT_TITLE_RE = /(모집|신청자\s*모집|참여자\s*모집|참가업체\s*모집|셀러\s*모집|참가\s*신청)/;
// 실제 판매부스·체험부스·프리마켓·푸드트럭·셀러 등 "부스/상인" 모집인지 — 교육프로그램
// 참가자 모집, 자원봉사 모집, 공연팀/버스킹 모집처럼 부스와 무관한 모집과 구분하기 위한
// 좁은 키워드(2026-10-16 추가: 분류 정확도 개선 요청에 따라 신설).
// 2026-10-22 보강: "부스 운영업체 모집"/"입점업체 모집"/"참여업체 모집"처럼 "업체"가
// 중간에 끼는 표현(요청사항 — 자동수집 키워드 개선)을 놓치고 있던 것을 보강. 기존
// "부스 운영자"/"입점 모집"만으로는 "운영업체"/"입점업체"를 못 잡았음(실측 확인).
// 2026-10-23 보강: 울산쇠부리축제(북구) 실측 — "먹거리장터 운영단체 모집 공고"처럼
// "부스"라는 글자 없이 "먹거리장터"만 쓰는 표현을 놓치고 있었음(기존엔 "먹거리\s*부스"만
// 잡았음). 푸드트럭/먹거리 부스와 같은 의미로 쓰이는 실제 표현이라 추가함.
const BOOTH_KEYWORD_RE =
  /(판매\s*부스|체험\s*부스|먹거리\s*부스|식음료\s*부스|먹거리\s*장터|프리마켓|플리마켓|푸드트럭|나눔장터|주말장터|벼룩시장|셀러\s*모집|셀러모집|부스\s*모집|부스\s*참가|부스\s*운영(?:자|업체)|입점\s*(?:모집|업체)|판매자\s*모집|참여상인\s*모집|참가업체\s*모집|참여업체\s*모집)/;
// 이미 끝난 모집/행사(결과·선정·완료·개최 종료) — 제목만으로 general 처리.
// "성료"가 빠져 있어 "OO축제 성료" 같은 종료 소식이 그대로 섞여 들어오던 문제를
// 2026-10-16에 실제 수집 결과에서 확인하고 추가함(밀양시청 테스트 중 발견).
// 2026-10-23 보강: 울산쇠부리축제 실측 — "먹거리장터 운영단체 모집 결과 공고"처럼
// "선정 결과"가 아니라 "모집 결과"라고만 쓰는 경우도 있어 추가(바로 위 BOOTH_KEYWORD_RE에
// "먹거리장터"를 추가하면서, 이미 끝난 "모집 결과" 공고까지 recruit로 잘못 분류되지
// 않게 짝을 맞춤).
// 2026-11-08 보강(울산고래축제 실측): "플리마켓 모집 최종 결과 공고", "푸드트럭 선정자 공고문",
// "운영자 선정 공고"처럼 "결과 공고"/"선정자 공고"/"선정 공고"로 쓰는 결과 발표가 모집공고로
// 잘못 분류돼 자동 승인될 뻔함 — 결과 발표 표현으로 추가.
// 2026-11-08 보강(요청사항 — 결과 발표가 모집공고로 승인되지 않게): "공모 심사 결과 공고"(울산공업축제
// 실측), "체험부스 선정 안내"(마두희 실측), "합격자 발표", "모집 마감 안내", "행사 종료 안내" 등.
const RESULT_TITLE_RE =
  /(선정\s*결과|모집\s*결과|심사\s*결과|결과\s*안내|결과\s*공고|결과\s*발표|선정자\s*공고|선정\s*공고|선정\s*안내|선정\s*(?:업체|단체|팀|명단)|합격자|당선작|수상자|입상작|모집\s*마감\s*안내|종료\s*안내|마감되었|종료되었|성황리|성료|마무리)/;

// 2026-11-08 신설(요청사항 — 제목에 "부스"가 없어도 판매·체험업체 모집일 수 있는 표현): 이 표현이
// 제목에 있으면 "review"(관리자 검토 대기)로만 올린다 — 자동 승인(recruit)으로는 절대 분류하지 않음.
// 실측 사례: "울산공업축제 먹거리쉼터 모집", "큰애기 청년야시장 운영자 모집", "수암한우야시장 매대 운영자
// 모집", "봄꽃축제 화훼마켓 모집", "예술버스킹데이 참가 마켓 모집", "아트페어 부스 분양안내",
// "고래밥상 참여단체 모집".
// 2026-12-03 보강(부산 사회적경제지원센터 실측 — "팝업빌리지(오프라인 판매기획전) 기업 모집"이 일반소식으로 빠짐):
// 판매기획전·팝업 스토어/빌리지/마켓·오프라인 판매 참여 모집도 후보로 본다.
const BOOTH_CANDIDATE_TITLE_RE =
  /(판매\s*기획전|팝업\s*(?:스토어|빌리지|마켓|부스)|오프라인\s*판매|먹거리\s*(?:쉼터|존|코너)|야시장[^\n]{0,15}(?:운영자|판매대|매대|상인)|(?:매대|판매대)\s*운영(?:자|팀|업체)?|마켓[^\n]{0,10}(?:셀러|참여|참가|입점|모집)|(?:셀러|참여업체|참가업체)[^\n]{0,6}모집|부스\s*(?:분양|임대)|(?:상품|물품|제품)\s*판매[^\n]{0,8}(?:참가|참여|업체|모집)|참여\s*단체\s*모집|참가\s*단체\s*모집|체험\s*프로그램[^\n]{0,8}운영(?:자|단체|팀|업체))/;
// 본문·첨부에서 "판매·체험업체를 모집한다"는 문맥이 있는지(단순히 행사 안내에 "푸드트럭"이 언급된
// 것과 구분하려고 모집/신청/접수 표현이 가까이 함께 있어야 함).
// 부스와 무관한 일반 참가자 모집(첨부 확인 대상에서 제외) — 자원봉사·관람객·교육·공연·공모전·채용 등.
const GENERAL_PARTICIPANT_TITLE_RE =
  /(자원\s*봉사|봉사자|서포터즈|기자단|관람객|수강생|교육생|채용|공연팀|버스킹|가요제|댄스|퍼레이드|경연|공모전|사생대회|아카데미|만남\s*행사|진행요원)/;
const ATTACHMENT_BOOTH_RECRUIT_RE =
  /(부스|셀러|푸드트럭|판매자|판매대|매대|참가업체|참여업체|입점|먹거리)[^\n]{0,30}(모집|신청|접수|공모)|(모집|신청|공모)\s*(?:대상|분야|부문)[^\n]{0,40}(판매|부스|푸드트럭|셀러|체험|먹거리)/;
// 2026-12-01 신설(요청사항 — 본문·첨부 기반 자동 승인, 고래밥상 참여단체 모집 누락): 모집 공고문의
// "참여내용: 축제장 내 먹거리 부스 운영", "입점규모: 20개소"처럼 부스 운영 조건을 적은 표현. 단독으로는
// 행사 안내에도 나올 수 있어, 제목에 모집·공모가 있을 때만 근거로 쓴다(hasBoothRecruitEvidence).
// 실측: 고래밥상 추가모집 첨부는 "먹거리 부스 운영 … 추가모집"이 31자라 위 정규식(30자 이내)에 안 걸렸음.
// 2026-12-03 보강: 오프라인 판매기획전·팝업 스토어/빌리지 참여(실측 "오프라인 판매기획전 … 참여기업 모집 공고").
const BOOTH_OPERATION_EVIDENCE_RE =
  /(먹거리|음식|식음료|판매|체험|홍보|플리마켓|프리마켓)\s*부스\s*(?:운영|참여|참가|입점)|오프라인\s*판매\s*기획전|팝업\s*(?:스토어|빌리지|마켓)[^\n]{0,30}(?:참여|참가|입점)|입점\s*(?:규모|업체|신청|모집)|(?:부스|푸드트럭)\s*(?:배정|규격|사용료|참가비)/;
function hasBoothRecruitEvidence(title, text) {
  if (!text) return false;
  if (ATTACHMENT_BOOTH_RECRUIT_RE.test(text)) return true;
  return /모집|공모/.test(title) && BOOTH_OPERATION_EVIDENCE_RE.test(text);
}
// 본문에서 모집/접수/신청 기간 날짜 범위 추출 (2026-10-17: 날짜 표현 다양화 — 실제
// 수집 데이터에서 "모집기간: YYYY.M.D~YYYY.M.D" 형태 하나만 잡던 기존 정규식이
// "신청마감 YYYY-MM-DD"(마감일만 언급), "O월 O일부터 O월 O일까지"(연도 없는 한글 표현)
// 같은 흔한 표현을 놓쳐서 사람이 직접 원문을 확인해야 했던 사례가 여러 번 있었음.
// 구분자에 "/"도 허용하고, 아래 두 패턴을 추가로 둔다 — 단, 시작일을 확정 못 하는
// 경우(마감일만 언급)는 "마감(closed)" 판정에만 쓰고 "모집중(open)"이라고 단정하지
// 않는다(추측 금지 원칙 유지, extractDateRange() 참고).
// 2026-10-22 수정: "2026. 10. 14.(수) 11:00 ~ 2026. 10. 21.(수) 18:00"처럼 날짜 뒤에
// "(요일) HH:MM"이 붙어 "~" 앞까지 바로 이어지지 않는 경우(영주시 자원재활용 한마당
// 참가자 모집 실측 사례)를 잡기 위해, 날짜와 "~" 사이에 끼는 요일·시간을 선택적으로
// 허용한다. 끝 날짜 뒤에도 같은 꼬리가 붙을 수 있어 동일하게 허용.
const DATE_TAIL_RE_SRC = "\\.?\\s*(?:\\([^)]{1,4}\\))?\\s*(?:\\d{1,2}:\\d{2})?";
// 2026-10-22 수정: "○ (모집기간) 2026. 10. 21.(수) ~ ..." 처럼 라벨을 괄호로 감싸고
// 콜론 없이 바로 값이 오는 정부 공문 양식(세종시 반곡동 플리마켓 모집 실측 사례)을
// 못 잡던 문제 — 라벨 뒤 ")"를 선택적으로 허용한다.
const DATE_RANGE_RE = new RegExp(
  "(?:모집|접수|신청)\\s*(?:기간|기한)?\\s*\\)?\\s*[:：]?\\s*(\\d{4}[.\\-/]\\s?\\d{1,2}[.\\-/]\\s?\\d{1,2})" +
    DATE_TAIL_RE_SRC +
    "\\s*(?:~|-|부터)\\s*(\\d{4}[.\\-/]\\s?\\d{1,2}[.\\-/]\\s?\\d{1,2})" +
    DATE_TAIL_RE_SRC
);
// 연도 없이 "O월 O일부터 O월 O일까지"만 적힌 경우 — 수집 시점(올해)을 연도로 가정
const KOREAN_MONTH_DAY_RANGE_RE =
  /(\d{1,2})\s*월\s*(\d{1,2})\s*일\s*(?:\([^)]{1,4}\))?\s*(?:~|-|부터)\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/;
// 2026-10-22 신설: "공고·접수: 2. 20.(금) ~ 3. 13.(금)"처럼 "월"/"일" 글자 없이 점(.)
// 으로만 구분하고 연도도 없는 표기 — HWP 공문에서 자주 쓰는 축약형(2026 울산옹기축제
// 플리마켓 모집 공고 .hwp 첨부파일 실측 확인). "월"/"일" 글자가 없어 숫자 범위만으로는
// 오탐 위험이 있으므로(전화번호·가격 등과 혼동), KOREAN_MONTH_DAY_RANGE_RE와 달리
// "모집/접수/신청/공고" 라벨이 바로 앞에 있을 때만 인정한다.
const NUMERIC_MONTH_DAY_RANGE_RE =
  /(?:모집|접수|신청|공고)(?:\s*[·∙]\s*(?:모집|접수|신청|공고))?\s*(?:기간|기한)?\s*\)?\s*[:：]?\s*(\d{1,2})\s*\.\s*(\d{1,2})\s*\.?\s*(?:\([^)]{1,4}\))?\s*(?:~|-|부터)\s*(\d{1,2})\s*\.\s*(\d{1,2})\s*\.?\s*(?:\([^)]{1,4}\))?/;
// 마감일만 언급된 경우(시작일 없음). 2026-10-22 수정: "모집기간 : 2026. 8. 30.(일) 까지"
// 처럼 날짜와 "까지" 사이에 요일 괄호가 끼는 표현(덕신온마켓 셀러모집 실측 사례)을
// 날짜 끝의 "."과 "(요일)"을 선택적으로 허용해 잡는다.
const NON_APPLY_PERIOD_BEFORE_RE = /(허가|사용|수익|영업|운영|행사|축제|개최|계약|임대|대부|공사|사업|운행)\s*기간/;
// 2026-12-13 보완(실측 — 울산중소벤처기업청 동행축제 판매전 공고문 2건: "(신청기한) 2026. 4. 10.(금) 18:00까지"는 "기한"이
// 마감 라벨인데 뒤에 "마감"이 없고 날짜와 "까지" 사이에 시각이 끼어 마감일을 못 읽었음): "신청/접수/제출 기한" 바로 뒤의 날짜
// 하나를 마감일로 본다(셋째 묶음). 뒤에 "~"가 이어지는 범위(시작일)는 마감일로 읽지 않는다.
const DATE_DEADLINE_ONLY_RE =
  /(?:신청|접수|모집)\s*(?:기간|기한)?\s*\)?\s*(?:마감|종료)\s*[:：]?\s*(\d{4}[.\-/]\s?\d{1,2}[.\-/]\s?\d{1,2})|(\d{4}[.\-/]\s?\d{1,2}[.\-/]\s?\d{1,2})\.?\s*(?:\([^)]{1,4}\))?\s*까지|(?:신청|접수|제출)\s*기\s*한\s*\)?\s*[:：]?\s*(\d{4}[.\-/]\s?\d{1,2}[.\-/]\s?\d{1,2})(?!\d|\.?\s*(?:\([^)]{1,4}\))?\s*(?:\d{1,2}\s*:\s*\d{2}\s*)?[~∼〜-])/;
// 2026-10-22 신설: "모집기간 : ~5월 31일까지"처럼 연도 없이 한글 월/일로만 마감일을
// 적은 경우(울주군 덕신온마켓 셀러모집 실측 사례) — KOREAN_MONTH_DAY_RANGE_RE와 같은
// 전제(연도 없으면 수집 시점의 연도로 가정)로 마감일만 뽑는다.
const KOREAN_MONTH_DAY_DEADLINE_RE =
  /(?:신청|접수|모집)\s*(?:기간|기한)?\s*\)?\s*[:：]?\s*~?\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일\s*까지/;
const APPLY_UNTIL_FILLED_RE = new RegExp(
  "(?:모집|접수|신청)\\s*(?:기간|기한)?\\s*\\)?\\s*[:：]?\\s*(\\d{4}[.\\-/]\\s?\\d{1,2}[.\\-/]\\s?\\d{1,2})" +
    DATE_TAIL_RE_SRC +
    "\\s*~\\s*(?:모집\\s*)?(?:마감\\s*시|선착순|예산\\s*소진|조기\\s*마감|소진\\s*시)"
);
const ATTACHMENT_RE = /([^\s]+\.(?:hwp|hwpx|pdf|jpg|jpeg|png))\s*다운로드/gi;

// ---- 2026-10-21 신설: 모집공고 상세정보(행사명/장소/기간/모집규모/참가비/신청방법) 자동
// 추출. 정부 공고 양식은 라벨(행사명/기간/장소 등)이 2~3글자라 "행 사 명"처럼 글자마다
// 벌려 쓴 PDF 레이아웃이 실측으로 확인돼(경주 윈터포차라이트 PDF), 라벨 내부에 \s*를
// 끼워 넣어 공백이 있어도/없어도 매치되게 한다. 값은 줄바꿈 전까지만 캡처해 다음 라벨과
// 섞이지 않게 한다. 매치 안 되면 null -> 화면에서 "확인 필요"로 표시(추측 금지 원칙).
// 2026-10-22 수정: "○ (행 사 명) ..." 처럼 라벨을 괄호로 감싸고 콜론 없이 값이 오는
// 양식(세종시 반곡동 플리마켓 모집 실측 사례)도 잡도록, 구분자로 콜론 또는 라벨 뒤
// ")" 중 하나를 허용한다(둘 다 없으면 매치 안 함 — 추측 방지, 구분자 자체는 필수).
const EVENT_NAME_RE = /행\s*사\s*명\s*(?:[:：]|\))\s*([^\n]{2,80})/;
const VENUE_RE = /(?:행\s*사\s*장\s*소|개\s*최\s*장\s*소|장\s*소)\s*(?:[:：]|\))\s*([^\n]{2,60})/;
const BOOTH_COUNT_RE = /(?:모\s*집\s*규\s*모|부스\s*수|참가\s*업체\s*수)\s*(?:[:：]|\))\s*([^\n]{1,40})/;
// 2026-10-22 보강: "입점비: 없음"(참가비 대신 쓰는 표현, 2026 울산옹기축제 플리마켓
// 모집 공고 .hwp 첨부파일 실측 확인)도 참가비 라벨로 인정.
const FEE_RE = /(?:참\s*가\s*비|입\s*점\s*비)\s*(?:[:：]|\))\s*([^\n]{1,40})/;
const APPLY_METHOD_RE = /(?:접수\s*방법|신청\s*방법|제출\s*방법)\s*(?:[:：]|\))\s*([^\n]{1,60})/;
// 2026-10-22 신설: 본문에 "신청링크/접수링크/신청서 작성/바로가기" 같은 라벨과 함께 별도
// 신청 페이지(구글폼·네이버폼 등) URL이 적혀 있는 경우만 뽑는다 — 이메일 접수처럼 URL이
// 아예 없는 경우는 매치되지 않아 null로 남고, 호출 쪽에서 원문 공고 링크로 대체한다.
// 라벨과 URL 사이에 "(구글폼 작성 후 제출)"처럼 부가설명과 "→" 화살표가 끼는 경우가
// 실제로 많아(울주군 덕신온마켓 셀러모집 실측 사례), 괄호 설명과 화살표/콜론을 전부
// 선택적으로 허용한다.
const APPLY_LINK_RE =
  /(?:신청\s*링크|접수\s*링크|신청서?\s*(?:작성|바로가기|링크)|구글\s*폼|신청\s*페이지)\s*(?:\([^)]{0,40}\))?\s*(?:[:：]|→|->)?\s*(https?:\/\/[^\s<>"'\n]+)/i;

// "라벨: YYYY.M.D ~ (YYYY.)(M.)D" 형태를 라벨 종류 무관하게 전부 찾아서, 라벨 텍스트로
// "모집/접수/신청 기간"(기존 extractDateRange가 이미 처리)과 "행사 기간"을 구분한다.
// 레이블 앞에서 글자 단위로 안 벌어지는 경우/벌어지는 경우 둘 다 매치하려고 라벨 자체는
// 넓게(1~4글자, 글자 사이 공백 허용) 잡고 JS 코드에서 내용으로 판정 — 정규식 lookbehind로
// "모집/접수/신청"을 제외하려던 첫 시도보다 훨씬 안전함(실제 "기간"만 단독으로 쓰인 라벨도
// 있어 lookbehind 방식은 오탐 위험이 있었음, 로컬 테스트로 확인하고 이 방식으로 교체).
// 2026-10-22 수정: "○ (일시) 2026. 10. 31.(토) 16:00~20:00"처럼 라벨을 괄호로 감싸고
// 콜론 없이 바로 날짜가 오는 양식(세종시 반곡동 플리마켓 모집 실측 사례)도 잡도록,
// 구분자로 콜론 또는 라벨 뒤 ")" 중 하나를 허용한다.
// 2026-12-01 수정(요청사항 — 부산 연제구 "접수기간: 2026. 12. 1.(화) 09:00~12. 14.(월) 18:00" 미추출): 시작일
// 뒤의 시각(09:00)을 허용한다. 대신 "(토) 16:00~20:00" 같은 같은 날 시간 범위를 날짜 범위로 읽지 않도록,
// 끝 날짜 숫자 바로 뒤에 숫자나 ":"(시각)가 오면 날짜로 인정하지 않는다.
const LABELED_DATE_RANGE_RE =
  /([가-힣](?:\s*[가-힣]){0,3})\s*(?:[:：]|\))\s*(\d{4})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})\.?\s*(?:\([^)]{0,4}\))?\s*(?:\d{1,2}:\d{2}\s*)?(?:~|-|부터)\s*(?:(\d{4})[.\-/]\s*)?(?:(\d{1,2})[.\-/]\s*)?(\d{1,2})(?!\d)\.?\s*(?:\([^)]{0,4}\))?(?!\s*:)/g;
// 마감일을 "공고일 ~ M.D" 형태(연도 없이, 시작일은 "공고일"이라는 말로만 표현)로 쓰는
// 경우가 실제로 많음(경주 사례로 확인) — 이 경우 공고가 이미 게시됐다는 사실 자체가
// "시작됨"의 증거이므로, 기존 "마감일만 있는 경우"(unknown 유지)보다 한 단계 더 확실하게
// open/closed를 판정할 수 있다.
// 2026-11-08 보강(울산고래축제 실측): "접수기간 : 공고일로부터 ~ 2026. 9. 18."처럼 "공고일로부터",
// "모집기간 ⦁공고일 ~ 9월 21일(월)"처럼 글머리 기호와 한글 월/일 표기도 인식한다.
// 그룹: (연도)(월)(일) 또는 한글 표기일 때 (연도4)(월5)(일6).
const APPLY_PERIOD_ANNOUNCE_RE =
  /(?:접수|신청|모집)\s*(?:기간|기한)?\s*\)?\s*[:：⦁·•]?\s*공고일\s*(?:로부터)?\s*(?:~|-|부터)\s*(?:(?:(\d{4})[.\-/]\s*)?(\d{1,2})[.\-/]\s*(\d{1,2})\.?|(?:(\d{4})\s*년\s*)?(\d{1,2})\s*월\s*(\d{1,2})\s*일)\s*(?:\([^)]{0,4}\))?/;
// "OO시/군/구에 사업장을 둔(두고)" 식으로 특정 지자체를 참가 전제조건으로 못박는 표현은
// "만"/"한정" 같은 명시적 단어가 없어도 사실상 관내 한정이다(경주 사례로 실측 확인 —
// 기존 ELIGIBILITY_OUTSIDE_NO_RE는 "만/한정" 트레일링을 요구해 이 표현을 놓쳤음).
// 2026-10-22 추가(둘째·셋째 대안): "OO시 거주자 및 사업자"/"OO 지역 거주자"처럼
// "~에 사업장을 둔" 표현이 아니라 "거주(자)"로만 지역을 못박는 경우도 실제로 흔함
// (울주군 덕신온마켓 셀러모집 실측 사례 2건: "울산광역시 거주자 및 사업자",
// "울산 지역 거주자 및 사업자") — 셋 중 region은 group 1/2/3 중 하나에 잡히므로
// 호출부에서 전부 확인한다. 첫째 대안은 "사업장"뿐 아니라 "사업자"를 둔(영주시
// 자원재활용 한마당 "프리마켓존" 모집 실측 사례: "영주시에 사업자를 둔 친환경
// 공방")도 같은 뜻이라 함께 허용한다.
// 2026-10-22 추가: "세종시 관내 거주 성인 누구나"처럼 지역명과 "거주" 사이에 "관내"가
// 끼는 표현(세종시 반곡동 플리마켓 모집 실측 사례)도 관내 한정으로 인식한다.
// 2026-10-22 추가(넷째 대안): "울산광역시에 판매 대상 품목의 사업자등록이 된 셀러"처럼
// "~시/군/구에 ...사업자등록이 된"으로 표현하는 경우(2026 울산옹기축제 플리마켓 모집
// 공고 .hwp 첨부파일 실측 확인) — "사업장을 둔"과는 다른 phrasing이라 기존 첫째
// 대안이 못 잡았음.
// 2026-12-01 추가(다섯째 대안, 요청사항 — 부산 연제구 먹거리장터 공고 실측): "부산광역시 소재 업체"처럼
// "~시/군/구 소재 업체·사업자"로 참가자격을 한정하는 표현. 둘째 대안("~시 거주자")과 같은 성격.
// 2026-12-01 확대(요청사항 — 內·내·관내·소재 업체·소재 사업자·사업장 소재지 표현): 실측 "※울산광역시 內 사업자
// 소재하고 있는 업체, 단체만"(고래밥상 모집 공고)을 못 읽었음.
//   - 둘째·다섯째 대안: 지역명 뒤 "관내"뿐 아니라 "內"·"내"도 허용, "소재한/소재하는/소재하고 있는 업체·사업자·
//     사업장·기업·단체"까지.
//   - 여섯째 대안: "~시 內(내·관내) 사업자(사업장·업체·단체) 소재하고 있는/등록된/둔".
//   - 일곱째 대안: "사업장 소재지(주소지)가 ~시인/~시 관내인". 지역명 뒤에 "인·이며·관내·내"가 붙어야 해서
//     신청서 서식의 "사업장 소재지: 울산광역시 남구 …" 같은 주소 칸은 걸리지 않는다.
// 앞뒤의 우선·우대·가점 문구는 findLocalBizEligibility가 걸러낸다(불분명하면 판단하지 않음).
// 2026-12-03: "공고일 현재 의령군에 주민등록이 되어있는 자"·"창녕군 관내 주민등록자"(지자체 푸드트럭 공고 실측)도 관내 한정 자격.
// 2026-12-10: "울산광역시 내 영업신고된 푸드트럭"(2027 간절곶 해맞이 푸드트럭 공모 첨부 hwp 실측)도 관내 한정 자격(아홉째 대안).
const ELIGIBILITY_LOCAL_BIZ_RE =
  /([가-힣]{2,6}(?:시|군|구))에\s*사업(?:장|자)[을를]\s*(?:둔|두고|두거나)|([가-힣]{2,6}(?:특별시|광역시|시|군|구))\s*(?:(?:관내|內|내)\s*)?거주(?:자|하는)?\s*(?:및\s*사업자)?|([가-힣]{2,6})\s*지역\s*거주(?:자|하는)?|([가-힣]{2,6}(?:특별시|광역시|시|군|구))에\s*[^.\n]{0,20}?사업자\s*등록이?\s*된|([가-힣]{2,6}(?:특별시|광역시|시|군|구))\s*(?:(?:관내|內|내)\s*)?소재(?:한|하는|하고\s*있는|의)?\s*(?:[가-힣()]{0,10}?)(?:업체|사업자|사업장|기업|단체)|([가-힣]{2,6}(?:특별시|광역시|시|군|구))\s*(?:관내|內|내)\s*(?:에\s*)?(?:사업자|사업장|업체|단체)[을를가이]?\s*(?:소재|등록|두고|둔|있는)|사업장\s*(?:소재지|주소지?)\s*(?:가|이|[:：])?\s*([가-힣]{2,6}(?:특별시|광역시|시|군|구))\s*(?:인|이며|관내|內|내)|([가-힣]{2,6}(?:특별시|광역시|시|군|구))(?:에|\s*(?:관내|內|내))\s*주민등록(?:이|을)?\s*(?:되어\s*있는\s*자|돼\s*있는\s*자|된\s*자|되어|된|돼|두고|둔|자)|([가-힣]{2,6}(?:특별시|광역시|시|군|구))\s*(?:관내|內|내)\s*(?:에\s*)?영업\s*신고(?:가|를)?\s*(?:된|되어\s*있는|돼\s*있는|한)/;
// 2026-12-01 신설(요청사항 — 참가자격 오판정): "연제구 거주 영업자를 우선 선정"처럼 우대 조건에 나오는
// 지역 문구를 참가자격 한정으로 오인했다(실제 자격은 앞 문단의 "부산광역시 소재 업체"). 문구 바로 앞뒤에
// 우선·우대·가점·가산점이 있으면 건너뛰고 다음 후보를 본다.
const ELIGIBILITY_PREFERENCE_RE = /우선|우대|가점|가산점/;
// 2026-12-13 보완(실측 — 진해군항제 한시적 영업시설 공고문 2024~2026: "1) …창원시 내 사업장 소재)에 우선 입점 자격 부여 ※ 단, 식당 업종은
// …1년 이상 창원시 내 사업장 소재 2) 그 외 지역 개인 사업자 및 단체…"): 우선 자격의 단서 줄은 '우선'이 멀어 지역 한정으로 오인됐다.
// 바로 뒤(200자 안)에 "그 외 지역·타 지역 사업자도 신청" 자격 줄이 이어지면 한정이 아니라 우선순위로 보고 건너뛴다.
const ELIGIBILITY_OTHER_REGION_ALLOWED_RE = /(?:그\s*외|그\s*밖의|타|기타)\s*지역\s*(?:의\s*)?(?:개인\s*)?(?:사업자|업체|단체)/;
function findLocalBizEligibility(text) {
  const re = new RegExp(ELIGIBILITY_LOCAL_BIZ_RE.source, "g");
  let m;
  while ((m = re.exec(text))) {
    const around = text.slice(Math.max(0, m.index - 15), m.index + m[0].length + 30);
    if (ELIGIBILITY_PREFERENCE_RE.test(around)) continue;
    // 2026-12-13(실측 — 진해군항제 참가규정 PDF "…우선 입점 자격을 부여(공고일 기준 6개월 이상 … 창원시 내 사업장 소재 시)하며"):
    // 같은 문장 안 앞쪽(80자까지, 마침표·빈 줄에서 끊음)에 우선·우대가 있으면 우선순위 조건으로 본다.
    const backSentence = text.slice(Math.max(0, m.index - 80), m.index).split(/[.。!?]\s|\n\s*\n/).pop();
    if (ELIGIBILITY_PREFERENCE_RE.test(backSentence)) continue;
    if (ELIGIBILITY_OTHER_REGION_ALLOWED_RE.test(text.slice(m.index + m[0].length, m.index + m[0].length + 200))) continue;
    return m;
  }
  return null;
}

function cleanValue(s) {
  return s ? s.replace(/\s+/g, " ").trim() : null;
}

function extractVenue(text) {
  const m = text.match(VENUE_RE);
  return m ? cleanValue(m[1]) : null;
}

// 2026-10-24 신설: "출처(city, 어느 구청·군청 게시판에서 수집했는지)"와 "실제 행사
// 개최지(eventCity)"는 다를 수 있다(예: 울주문화재단이 올린 글이라도 행사 자체는
// 다른 지역일 가능성) — 둘을 구분해 기록하기 위한 최소 추출. 장소(venue) 텍스트에
// 울산 5개 구·군 이름이 "명시적으로" 들어있을 때만 값을 채우고, 없으면 추측하지
// 않고 null로 남긴다(예: "강동몽돌해변"처럼 구·군 이름 없이 지명만 있는 경우는
// 못 잡아도 안전하게 null — 지역 매핑 사전을 만들어 추측하지 않는다는 원칙 유지).
const ULSAN_DISTRICT_RE = /(북구|중구|동구|남구|울주군?)/;
function extractEventCity(venueText) {
  if (!venueText) return null;
  const m = venueText.match(ULSAN_DISTRICT_RE);
  return m ? m[1].replace(/^울주군$/, "울주") : null;
}
function extractBoothCount(text) {
  const m = text.match(BOOTH_COUNT_RE);
  return m ? cleanValue(m[1]) : null;
}
// 2026-11-12 보강(점검에서 발견 — 울산 부스 모집 17건 중 15건 참가비 비어 있음): "입점료 : 무료"(고래축제
// 플리마켓 실측), "출점비", "부스비 :", "참가비 무료"처럼 라벨이 다르거나 콜론 없이 금액·무료가 바로
// 붙는 표현을 추가로 잡는다. "부스 사용료, 가스 사용료 …"(치맥페스티벌 — 부담 항목 나열)처럼 라벨만
// 있고 값이 없는 문장은 잡지 않도록, 콜론 없는 경우엔 값이 무료/없음/금액일 때만 인정한다.
// 플리모아처럼 값 자리에 "-"만 있으면 미확인(null)으로 둔다.
const FEE_LABEL_SRC = "참\\s*가\\s*비(?:\\s*용)?|입\\s*점\\s*(?:비|료)|출\\s*점\\s*(?:비|료)|부\\s*스\\s*(?:비|사\\s*용\\s*료|이\\s*용\\s*료)|참\\s*여\\s*비";
const FEE_LABELED_RE = new RegExp(`(?:${FEE_LABEL_SRC})\\s*(?:[:：]|\\))\\s*([^\\n]{1,40})`);
const FEE_BARE_RE = new RegExp(`(?:${FEE_LABEL_SRC})\\s+((?:무\\s*료|없\\s*음|\\d[\\d,]*\\s*(?:만\\s*)?원)[^\\n]{0,30})`);
function extractFee(text) {
  const m = text.match(FEE_RE) || text.match(FEE_LABELED_RE) || text.match(FEE_BARE_RE);
  const v = m ? cleanValue(m[1]) : null;
  return v && /[0-9가-힣]/.test(v) ? v : null;
}
// 2026-12-03 보강(실측 — 고래축제·마두희·부산 사회적경제지원센터 첨부 공고문): "접수방법"·"참가방법"·"신청방법" 라벨이
// 한 줄에 따로 있고 값이 다음 줄들에 오는 양식(콜론·괄호 없음)을 못 읽었다. 라벨 다음 줄부터 다음 항목 제목·※
// 안내가 나오기 전까지(최대 6줄)를 이어 붙인다.
const APPLY_METHOD_LABEL_LINE_RE = /(?:^|\n)[ \t]*(?:\d+\.\s*|[가-하]\.\s*|[○◦⦁•▶■□\-]\s*)?(?:접수|신청|제출|참가)\s*방\s*법[ \t]*\n/;
const APPLY_METHOD_STOP_RE = /^(?:\d+\.\s|[가-하]\.\s|[■□]|※|제출\s*서류|구비\s*서류|선정|심사|문의|기타|유의)/;
function extractApplyMethod(text) {
  const m = text.match(APPLY_METHOD_RE);
  if (m) return cleanValue(m[1]);
  const label = text.match(APPLY_METHOD_LABEL_LINE_RE);
  if (!label) return null;
  const lines = [];
  for (const raw of text.slice(label.index + label[0].length).split("\n")) {
    const line = raw.replace(/[\t ]+/g, " ").trim();
    if (!line || line === "⇨") continue;
    if (APPLY_METHOD_STOP_RE.test(line) || lines.length >= 6) break;
    lines.push(line.replace(/^[⦁•○◦\-]\s*/, ""));
  }
  const value = lines.join(" ").slice(0, 120).trim();
  // 라벨 뒤가 사이트 메뉴 글자인 경우(실측 "프로그램 프로그램 소개 알림마당 공지사항")를 거르려고, 신청 수단을 가리키는
  // 말이 있을 때만 쓴다.
  return value.length >= 4 && APPLY_MEANS_RE.test(value) ? value : null;
}
const APPLY_MEANS_RE = /메일|@|방문|우편|온라인|홈페이지|누리집|접수|제출|신청서|https?:|폼|팩스|전화|QR/i;
function extractApplyLink(text) {
  const m = text.match(APPLY_LINK_RE);
  if (!m) return null;
  try {
    return new URL(m[1]).href;
  } catch {
    return null;
  }
}
function extractEventName(text) {
  const m = text.match(EVENT_NAME_RE);
  return m ? cleanValue(m[1]) : null;
}

// 행사(개최) 기간 — 모집기간과는 다른 필드(festivalStart/festivalEnd). "모집/접수/신청"
// 라벨은 제외하고, 그 외 날짜범위 라벨(기간/행사기간/행사일/축제기간/개최기간 등)
// 중 처음 나오는 것을 행사 기간으로 본다. 둘 다 없으면 null -> 확인 필요.
// 2026-10-22 신설: 범위("~")가 아니라 "일시 : 2026.6.13.(토) 12:00~20:00"처럼 하루짜리
// 행사 날짜만 적힌 경우(덕신온마켓 셀러모집 실측 사례 — 행사는 6/13 하루뿐이고 그
// 뒤의 "12:00~20:00"은 시간 범위일 뿐 날짜 범위가 아님) festivalStart/End를 모두
// 이 날짜로 본다. 오탐을 줄이기 위해 "모집/접수/신청"과는 무관한, 행사 날짜를
// 가리키는 라벨로만 한정한다.
const EVENT_SINGLE_DATE_RE =
  /(?:행사\s*일시|행사\s*일자|개최\s*일시|개최\s*일자|축제\s*일시|일\s*시)\s*(?:[:：]|\))\s*(\d{4})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})/;
// 끝 날짜가 이어지면("부스운영일시 : 2026년 6월 19일(금) ~ 21일(일)" — 마두희축제 실측) 그것까지 읽는다(그룹 4 월·5 일).
const EVENT_SINGLE_DATE_KO_RE =
  /(?:행사\s*일시|행사\s*일자|개최\s*일시|개최\s*일자|축제\s*일시|일\s*시)\s*(?:[:：]|\))\s*(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일(?:\s*\([^)]{0,4}\))?(?:\s*(?:~|-|부터)\s*(?:(\d{1,2})\s*월\s*)?(\d{1,2})\s*일)?/;
function extractEventPeriod(text) {
  text = normalizeDateSpacing(text);
  const re = new RegExp(LABELED_DATE_RANGE_RE.source, "g");
  let m;
  while ((m = re.exec(text))) {
    const label = m[1].replace(/\s+/g, "");
    // 2026-12-10: "공고 기간"은 공고 게시 기간(모집 쪽)이지 행사 날짜가 아니다(진주남강유등축제 실측).
    if (/모집|접수|신청|제출|공고/.test(label)) continue;
    const [, , y, mo, d, ey, emo, ed] = m;
    const endYear = ey || y;
    const endMonth = emo || mo;
    return {
      festivalStart: `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`,
      festivalEnd: `${endYear}-${endMonth.padStart(2, "0")}-${ed.padStart(2, "0")}`,
    };
  }
  // 2026-12-11: 한글 표기 단일 날짜도 같은 라벨 조건으로 읽는다(실측 — 대구 북구 침산오봉산길장터 "일시: 2026년 6월 13일(토)").
  const single = text.match(EVENT_SINGLE_DATE_RE) || text.match(EVENT_SINGLE_DATE_KO_RE);
  if (single) {
    const d = `${single[1]}-${String(single[2]).padStart(2, "0")}-${String(single[3]).padStart(2, "0")}`;
    if (single[5]) {
      let y = +single[1];
      const em = single[4] ? +single[4] : +single[2];
      if (em < +single[2]) y += 1;
      const e = `${y}-${String(em).padStart(2, "0")}-${String(single[5]).padStart(2, "0")}`;
      if (e >= d) return { festivalStart: d, festivalEnd: e };
    }
    return { festivalStart: d, festivalEnd: d };
  }
  return { festivalStart: null, festivalEnd: null };
}

// 제공시설(부스 크기·전기·테이블 등)은 사이트마다 표현이 너무 다양해 필드별로 쪼개지
// 않고, "지원 사항"/"제공 사항" 블록의 불릿 목록을 하나의 설명 문자열로 그대로 옮긴다
// (추측 조합 없음 — 원문 불릿을 그대로 보여줘서 사람이 바로 판단할 수 있게 함).
function extractFacilities(text) {
  const m = text.match(
    /(?:지원\s*사항|제공\s*사항|지원\s*내용)\s*\n([\s\S]{1,600}?)(?=\n□|\n선정\s*방법|\n접수|\n문의처|$)/
  );
  if (!m) return null;
  const lines = m[1]
    .split("\n")
    .map((l) => cleanValue(l.replace(/^[-◦\s]+/, "")))
    .filter((l) => l && l.length > 0 && l.length < 120);
  if (!lines.length) return null;
  return lines.slice(0, 8).join("; ");
}

// 관외(타지역) 사업자 참가 가능 여부 (2026-10-17 신설) — 반드시 본문에 명시적 근거
// 문구가 있을 때만 yes/no로 판정하고, 그 외에는 전부 "unknown"으로 남긴다. 둘 다
// 매치되거나(모순) 둘 다 안 매치되면(근거 없음) 애매한 것으로 보고 unknown 유지.
const ELIGIBILITY_OUTSIDE_OK_RE =
  // 2026-12-11: "거주지 제한 없음"(포항 중앙상가 야시장 판매대 공고 실측 — 신청서의 "□ 포항시 거주" 우대 체크 항목 때문에
  // 포항 거주 한정으로 잘못 판정됨)과 "소재지 제한 없음/무관"도 지역 무관 근거로 인정한다.
  /(관외.{0,12}(가능|무관|상관없|제한\s*없)|관내외\s*(무관|구분\s*없)|지역\s*제한\s*없|전국\s*(누구나|대상|모집)|거주지\s*(?:무관|제한\s*없)|(?:사업장\s*)?소재지\s*(?:무관|제한\s*없)|개인\s*또는\s*단체\s*누구나|지역\s*무관)/;
// 둘째 그룹(마지막 대안)은 "안동시에 주소를 둔 ...만" 처럼 "관내"라는 단어 없이
// 특정 시·군·구 이름으로 관내 한정을 표현하는, 실제 수집 데이터에서 자주 보이는
// 패턴까지 잡기 위한 것(2026-10-17 보강).
const ELIGIBILITY_OUTSIDE_NO_RE =
  /(관내\s*(거주|소재|주소|업체|사업자|한정)[^.]{0,10}(만|한정)|관외\s*(불가|제외|배제)|지역\s*내\s*(업체|사업자|거주자)만|해당\s*지역\s*거주자?\s*만|[가-힣]{2,6}(시|군|구)에\s*(주소를\s*둔|소재한|거주하는)[^.]{0,20}(만|한정))/;

// 부스 종류 라벨 — BOOTH_KEYWORD_RE가 왜 매치됐는지 사람이 바로 알아볼 수 있도록
// title/본문에서 가장 먼저 매치되는 패턴 하나를 골라 boothType 필드에 남긴다.
const BOOTH_TYPE_PATTERNS = [
  ["프리마켓", /프리마켓/],
  ["플리마켓", /플리마켓/],
  ["푸드트럭", /푸드트럭/],
  ["먹거리부스", /먹거리\s*부스|식음료\s*부스|먹거리\s*장터/],
  ["체험부스", /체험\s*부스/],
  ["판매부스", /판매\s*부스|판매자\s*모집|참여상인\s*모집/],
  ["셀러모집", /셀러\s*모집|셀러모집/],
  ["나눔장터", /나눔장터/],
  ["주말장터", /주말장터/],
  ["벼룩시장", /벼룩시장/],
  ["부스모집", /부스\s*모집|부스\s*참가|부스\s*운영(?:자|업체)|입점\s*(?:모집|업체)|참가업체\s*모집|참여업체\s*모집/],
];
function detectBoothType(text) {
  for (const [label, re] of BOOTH_TYPE_PATTERNS) {
    if (re.test(text)) return label;
  }
  return null;
}

// 제목(+가능하면 본문)을 보고 noticeType을 정하는 공통 분류기 — 기존 기관(울산·경주·김해)과
// 신규 기관(밀양) 모두 이 한 함수를 거치도록 통일해 "같은 기준"으로 분류되게 함
// (2026-10-16, 분류 정확도 개선 요청에 따라 신설).
//   - "recruit" : 판매부스·체험부스·프리마켓·푸드트럭·셀러 등 부스/상인 모집 → 우선 검토 대상
//   - "general" : 축제 개최/종료 소식, 교육 프로그램·자원봉사·공연팀 등 부스와 무관한 모집
//   - "review"  : 제목만으로 부스 모집 여부를 확정할 수 없고 본문도 애매함 → 사람이 원문 확인
function classifyNotice(title, bodyText) {
  const isResult = RESULT_TITLE_RE.test(title);
  const titleHasBooth = BOOTH_KEYWORD_RE.test(title);
  const titleHasRecruit = RECRUIT_TITLE_RE.test(title);
  const bodyHasBooth = !!bodyText && BOOTH_KEYWORD_RE.test(bodyText);

  if (isResult) {
    return {
      noticeType: "general",
      boothType: null,
      reason: "제목에 '성료/마무리/결과 안내' 등 종료성 표현이 있어 이미 끝난 소식으로 분류됨.",
    };
  }
  if (titleHasBooth && titleHasRecruit) {
    return {
      noticeType: "recruit",
      boothType: detectBoothType(title) || detectBoothType(bodyText || ""),
      reason: "제목에 판매부스/체험부스/프리마켓/셀러 등 부스 모집 키워드가 명확히 포함됨 — 우선 검토 대상.",
    };
  }
  // 2026-11-08: 부스 단어는 없지만 판매·체험업체 모집 후보 표현(먹거리쉼터·야시장 운영자·매대·마켓 셀러·
  // 부스 분양·참여단체·체험 프로그램 운영자 등)이 제목에 있으면 사람 확인용 "review"로만 분류.
  if (!titleHasBooth && BOOTH_CANDIDATE_TITLE_RE.test(title)) {
    return {
      noticeType: "review",
      boothType: detectBoothType(title) || detectBoothType(bodyText || "") || null,
      reason: "제목에 판매·체험업체 모집으로 보이는 표현(먹거리쉼터·운영자·매대·마켓 셀러·부스 분양 등)이 있어 사람 확인 필요(자동 승인 안 함).",
    };
  }
  if (titleHasRecruit && !titleHasBooth) {
    if (bodyHasBooth) {
      return {
        noticeType: "review",
        boothType: detectBoothType(bodyText),
        reason: "제목은 일반 참가자·프로그램 모집으로 보이지만 본문에 부스 관련 표현이 있어 사람 확인 필요.",
      };
    }
    return {
      noticeType: "general",
      boothType: null,
      reason: "제목상 부스/셀러 모집이 아니라 일반 참가자·교육프로그램·자원봉사 등 모집으로 분류됨.",
    };
  }
  // 제목에 "모집" 계열 단어 자체가 없는 경우
  if (bodyHasBooth) {
    return {
      noticeType: "review",
      boothType: detectBoothType(bodyText),
      reason: "제목만으로는 모집공고 여부가 불분명하지만 본문에 부스 관련 표현이 있어 사람 확인 필요.",
    };
  }
  return {
    noticeType: "general",
    boothType: null,
    reason: "제목상 모집공고가 아니라 일반 축제 개최/소식으로 분류됨.",
  };
}

// 2026-11-12 신설(점검에서 발견 — 날짜 없는 "확인 필요" 37건): 수집 경로마다(본문의 "부스" 언급, 첨부 검토,
// 예전 규칙으로 저장된 항목 등) 분류가 들쭉날쭉해 결과 공고·행사 소식·인력 모집·지난해 공고가 "확인 필요"로
// 남아 있었다. 저장 직전에 모든 항목(신규·기존)에 제목 기준 재분류를 한 번 더 적용한다. 원칙:
//   - 등급을 내리기만 한다(recruit/review → general, 또는 recruitStatus → closed). 올리지 않는다.
//   - 사람이 승인한 항목(status "approved")은 건드리지 않는다.
//   - 제목에 부스·판매 표현이 있으면(실제 부스일 수 있음) 행사 소식·인력 규칙은 적용하지 않는다.
//   - 이미 적용된 항목은 다시 바꾸지 않는다(titleRefined 표시 — 매 실행 결과가 같게).
const TITLE_EVENT_NEWS_RE = /(개최|임시\s*주차장|주차\s*안내|셔틀\s*버스|교통\s*통제|행사\s*안내|축제\s*안내)/;
const TITLE_STAFF_SERVICE_RE =
  /(채용|행정\s*인력|기간제|사무국장|운영\s*대행|용역|입찰|제안서|슬로건|운영\s*PD|운영자\s*\(관리자\)|공연\s*(?:단체|팀)|콘서트|가요제|진행\s*요원|자원\s*봉사|봉사\s*관리|댄스|퍼레이드|예술인\s*참가자|경연|공모(?:전)?$|공모\s*안내)/;
function refineNoticeByTitle(item, todayIso = new Date().toISOString()) {
  if (item.status === "approved" || item.titleRefined) return item;
  const title = item.name || "";
  if (item.noticeType !== "recruit" && item.noticeType !== "review") return item;
  const boothInTitle = BOOTH_KEYWORD_RE.test(title) || BOOTH_CANDIDATE_TITLE_RE.test(title);
  let rule = null;
  if (RESULT_TITLE_RE.test(title) || /평가\s*결과|본선\s*결과|진출\s*결과/.test(title)) rule = "결과·선정 공고";
  else if (!boothInTitle && !RECRUIT_TITLE_RE.test(title) && TITLE_EVENT_NEWS_RE.test(title)) rule = "행사 소식";
  else if (!boothInTitle && TITLE_STAFF_SERVICE_RE.test(title)) rule = "인력·용역·공연 모집";
  const years = (title.match(/20\d{2}/g) || []).map(Number);
  const thisYear = Number(todayIso.slice(0, 4));
  const pastYearOnly = years.length > 0 && Math.max(...years) < thisYear;
  if (!rule && !pastYearOnly) return item;
  const note = rule ? `제목상 ${rule}(으)로 재분류` : `제목의 연도(${Math.max(...years)})가 지나 마감으로 처리`;
  return {
    ...item,
    ...(rule ? { noticeType: "general" } : {}),
    ...(pastYearOnly ? { recruitStatus: "closed" } : {}),
    titleRefined: note,
    memo: `${item.memo || ""} [${note}]`.trim(),
  };
}

// 2026-12-03 신설(요청사항 — 수집 대상 변경): 셀러·판매부스·입점·먹거리부스·푸드트럭·전시부스·체험부스·
// 플리마켓·장터 판매자 모집만 collected.json에 저장한다. 일자리, 자원봉사·일반 참가자, 공연·경연, 행사 소식·결과
// 보도, 일반 행정공고 등 부스 운영과 무관한 공고는 저장하지 않는다(seen.json에는 남아 다시 처리하지 않음).
// 제목에 "축제·장터·체험" 같은 단어가 있다는 것만으로는 통과시키지 않고, 본문·첨부에서 판매자·부스 운영자를
// 모집하는 문맥(boothEvidence — fetchAndClassifyDetail)이 확인되거나, 제목 자체가 "셀러 모집"·"부스 참가업체
// 모집"처럼 모집 대상(판매자·부스)을 분명히 적은 경우만 통과한다. 반환값: 제외 사유(통과면 null).
const EXCLUDE_JOB_TITLE_RE = /(일자리|공공\s*근로|채용|구인|기간제|일\s*경험|인턴|인력\s*(?:모집|풀|pool))/i;
// 행사 운영 인력·용역(제목에 "플리마켓"이 있어도 판매자 모집이 아님 — 실측 "플리마켓 운영자(관리자) 모집").
const EXCLUDE_SERVICE_TITLE_RE = /(운영\s*PD|운영자\s*\(관리자\)|대행사|용역|입찰|제안서|위탁\s*운영)/;
// 자원봉사·공연·경연 등 — 제목이 판매자·부스 모집을 분명히 적지 않았으면 제외.
const NON_BOOTH_RECRUIT_TITLE_RE = new RegExp(`${GENERAL_PARTICIPANT_TITLE_RE.source}|${TITLE_STAFF_SERVICE_RE.source}|(공연|콘서트)`);
// "참가자·참여자 모집"은 장터 판매 참가자일 수 있어(실측 "자원재활용 한마당 … 참가자 모집") 본문·첨부 근거가 없을 때만 제외.
const GENERAL_ENTRANT_TITLE_RE = /(참가자|참여자)\s*(?:공개\s*)?모집/;
// 온라인 쇼핑몰·복지몰 입점 등 부스·현장 판매가 없는 모집(실측 "우체국 쇼핑몰 입점 기업 모집") — 오프라인 요소가 있으면 제외하지 않는다.
const ONLINE_ONLY_TITLE_RE = /(온라인|쇼핑몰|복지몰|소셜몰|라이브\s*커머스|홈쇼핑)/;
const OFFLINE_SALES_TITLE_RE = /(오프라인|팝업|부스|현장|박람회|장터|마켓|축제|행사)/;
// 2026-12-13 신설(요청사항 — 사업 목적과 무관한 해외 박람회 제외): 해외에서 열리는 박람회·전시회·상담회 참가(한국관·수출 지원)는
// 국내 현장 판매·체험 부스가 아니다(실측: 통영시 "2027 보스턴 국제수산박람회 참가업체 모집 공고"가 '참가업체 모집'으로 통과해 B로 분류됨).
// '국제'만으로는 제외하지 않는다 — 국내에서 열리는 국제 축제·박람회(예: 안동국제탈춤페스티벌 플리마켓)는 그대로 수집한다.
const OVERSEAS_PLACE_RE =
  /(해외|수출|바이어|한국관|보스턴|뉴욕|라스베이거스|로스앤젤레스|시카고|미국|캐나다|중국|상하이|상해|베이징|북경|광저우|홍콩|대만|타이베이|일본|도쿄|동경|오사카|베트남|호치민|하노이|태국|방콕|싱가포르|말레이시아|쿠알라룸푸르|인도네시아|자카르타|필리핀|두바이|UAE|아랍에미리트|사우디|독일|프랑크푸르트|뮌헨|쾰른|프랑스|파리|영국|런던|이탈리아|밀라노|스페인|바르셀로나|네덜란드|암스테르담|호주|시드니|멜버른|러시아|몽골|인도)/;
const OVERSEAS_EXHIBITION_TITLE_RE = new RegExp(`${OVERSEAS_PLACE_RE.source}[^\n]{0,30}(박람회|전시회|엑스포|EXPO|페어|FAIR|쇼|상담회|판촉전)`, "i");
const EXPLICIT_BOOTH_RECRUIT_TITLE_RE =
  // 2026-12-10: "상품 판매 운영자 모집"(진주남강유등축제 — 3m×3m 기념품 판매 부스 3팀) 같은 판매 부스 운영자 모집도 명시 모집으로 본다.
  /(셀러|판매자|상품\s*판매\s*(?:운영자|업체|사업자)|입점\s*(?:업체|자)|참여\s*상인|플리마켓|프리마켓|벼룩시장|푸드\s*트럭|부스|판매\s*기획전|팝업\s*(?:스토어|빌리지|마켓)|(?:장터|마켓|매대|판매대|야시장)[^\n]{0,8}(?:운영|판매|참가|참여|입점)|(?:축제|행사|박람회|전시회?|장터|마켓)[^\n]{0,15}참[가여]\s*업체)[^\n]{0,20}(모집|공모|신청|접수)/;
function checkCollectTarget(item) {
  const title = item.name || "";
  if (EXCLUDE_JOB_TITLE_RE.test(title)) return "일자리 모집";
  if (RESULT_TITLE_RE.test(title)) return "결과·선정 공고";
  if (EXCLUDE_SERVICE_TITLE_RE.test(title)) return "행사 운영 인력·용역 모집";
  if (ONLINE_ONLY_TITLE_RE.test(title) && !OFFLINE_SALES_TITLE_RE.test(title)) return "온라인 입점 모집(부스·현장 판매 아님)";
  if (OVERSEAS_EXHIBITION_TITLE_RE.test(title)) return "해외 박람회·수출 상담회 참가 모집(국내 현장 판매 부스 아님)";
  const explicit = EXPLICIT_BOOTH_RECRUIT_TITLE_RE.test(title);
  if (!explicit && NON_BOOTH_RECRUIT_TITLE_RE.test(title)) return "자원봉사·공연·경연 등 부스 무관 모집";
  // 모음 사이트(플리모아·트럭공고·핀틀 등)는 글 자체가 셀러·푸드트럭 판매자 모집이다.
  if (item.sourceCategory === "aggregator") return null;
  if (!explicit && !item.boothEvidence && GENERAL_ENTRANT_TITLE_RE.test(title)) return "일반 행사 참가자 모집";
  // 제목이 모집 대상(판매자·부스·참가업체)을 분명히 적었으면 분류기가 general이어도 수집한다(예: 기존 분류
  // 키워드에 없는 "전시 참가업체 모집").
  if (explicit) return null;
  if (item.noticeType === "general") return "부스 모집 아님(행사 소식·일반 공고)";
  if (item.boothEvidence) return null;
  return "본문·첨부에서 판매자·부스 운영자 모집 근거를 찾지 못함";
}

// 2026-10-22 신설: "관리자 승인" 없이도 홈페이지에 자동 반영해도 안전한 공고인지 판정.
// 관리자 화면은 공개 배포 사이트에서 보안상 비활성화돼 있어(요청사항, 해제하지 않음),
// 사람이 눌러서 승인하는 경로 자체가 없다 — 그래서 "실제 셀러·푸드트럭·체험부스·
// 프리마켓 모집공고로 확실히 분류된 것"만 자동으로 status:"approved"를 주고, 그 외
// (noticeType이 general/review/미분류)는 전부 "pending"으로 남겨 홈페이지에 노출하지
// 않는다. 신청기간·참가자격 확인 여부는 여기서 보지 않는다 — 그건 홈페이지 쪽
// getStatus()가 "확인 필요" 표시로 이미 안전하게 처리하므로, 날짜가 비어 있어도
// (noticeType이 확실하면) 공고 자체는 노출해 셀러가 원문을 직접 확인할 수 있게 한다.
//   조건: noticeType === "recruit" (제목에 부스/셀러 모집 키워드가 명확히 있어야만
//         classifyNotice가 매기는 값 — "review"/"general"은 절대 대상 아님)
//       AND boothType이 null이 아님(판매부스/체험부스/프리마켓/푸드트럭 등으로 실제
//         분류된 경우만 — 방어적 이중 확인, 이론상 recruit면 항상 채워져 있음)
function decideAutoPublishStatus(cls) {
  // 2026-12-01: 본문·첨부 근거로 확정된 공고도 fetchAndClassifyDetail에서 recruit로 바뀌어 여기서 함께 승인된다.
  if (cls.noticeType === "recruit" && cls.boothType) return "approved";
  return "pending";
}

function parseKoDate(s) {
  const m = s.replace(/\s/g, "").match(/(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return isNaN(d.getTime()) ? null : d;
}

function parseKoMonthDay(monthStr, dayStr, year) {
  const d = new Date(Date.UTC(year, +monthStr - 1, +dayStr));
  return isNaN(d.getTime()) ? null : d;
}

// postedDate는 게시판마다 표기가 다를 수 있어("2026-10-21", "2026.10.13" 등) 항상
// YYYY-MM-DD로 맞춘다. 파싱 실패 시 null(추측하지 않음).
function normalizePostedDate(s) {
  if (!s) return null;
  const m = String(s)
    .replace(/\s/g, "")
    .match(/(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/);
  if (!m) return null;
  return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
}

// 2026-10-22 신설: 게시판 목록에서 postedDate를 못 캡처했을 때, 공고문(PDF/본문) 자체에
// 박힌 "공고일"을 대신 찾는다. 정부 공고문은 관례적으로 본문 끝·서명란(시장/군수 등)
// 바로 위에 "YYYY년 M월 D일" 형태로 공고일을 단독으로 적어둔다(경주 윈터포차라이트
// PDF를 실제로 받아 "2026년 10월 19일" 한 줄을 확인함). 문서에서 가장 먼저 나오는
// 이 형태의 날짜 하나만 쓴다 — 본문 뒷부분의 다른 "YYYY년"(예: "2026년 행사 영업을
// 위한")은 뒤에 "월...일"이 바로 이어지지 않아 매치되지 않으므로 오탐 위험이 낮다.
const NOTICE_SELF_DATE_RE = /(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/;
function extractSelfDeclaredNoticeDate(text) {
  const m = text.match(NOTICE_SELF_DATE_RE);
  if (!m) return null;
  return `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
}

// 2026-10-22 신설: 게시판 목록에서 postedDate를 못 캡처했을 때, 상세페이지 본문 안에
// 흔히 있는 "등록일 : 2026-05-13" 같은 자체 날짜 표기를 대신 찾는다(덕신온마켓
// 셀러모집 실측 사례 — 목록 추출기가 날짜를 못 가져왔지만 본문엔 등록일이 그대로
// 있었음). 연도 없는 "O월 O일" 날짜의 기준점(postedDate)을 넓게 확보하기 위함.
const POSTED_DATE_BODY_RE =
  /(?:등록일|게시일|작성일|등록\s*일자|게시\s*일자)\s*(?:[:：]|\))\s*(\d{4})[.\-/]\s*(\d{1,2})[.\-/]\s*(\d{1,2})/;
function extractPostedDateFromBody(text) {
  const m = text.match(POSTED_DATE_BODY_RE);
  if (!m) return null;
  return `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
}

// 2026-10-22 신설: "O월 O일"처럼 연도 없이 적힌 날짜에 실행 시점(수집 당일)의 연도를
// 그냥 붙이던 기존 방식은, 수집이 연말연초에 걸리면 완전히 다른 연도를 가리킬 수 있어
// 위험함(예: 12월에 수집한 공고가 "1월 5일까지"라면 올해가 아니라 내년을 가리킴).
// 대신 그 공고의 게시일(postedDate — 목록 또는 본문 "등록일"에서 확인된 값)을
// 기준으로 삼는다: 모집기간은 상식적으로 게시일 당일이거나 그 이후에 시작하므로,
// 계산한 날짜가 게시일보다 60일 이상 이전이면 다음 해를 가리키는 것으로 보정한다.
// 기준으로 쓸 게시일 자체가 없으면(목록·본문 모두 못 찾음) 추측할 근거가 전혀
// 없으므로 null을 돌려주고, 호출한 쪽에서 "확인 필요"로 남긴다(추측 금지 원칙).
function resolveYearlessMonthDay(month, day, referenceDateStr) {
  if (!referenceDateStr) return null;
  const ref = parseKoDate(referenceDateStr);
  if (!ref) return null;
  const year = ref.getUTCFullYear();
  let candidate = parseKoMonthDay(month, day, year);
  if (!candidate) return null;
  if (candidate.getTime() < ref.getTime() - 60 * 24 * 60 * 60 * 1000) {
    candidate = parseKoMonthDay(month, day, year + 1);
  }
  return candidate;
}

// ---- 2026-11-08 신설(민간 수집 2차): 모음 사이트(플리모아) 공고 → 수집 항목 변환 ----
// 모음 사이트 공고는 원문(네이버 블로그·카페 등)을 사람이 확인하기 전까지 사실관계를 보장할 수
// 없으므로 항상 status "pending"(관리자 검토 대기), noticeType "review"로 둔다(자동 승인 금지).
// 날짜·부스비는 화면에 적힌 값만 쓰고, "운영자 문의"처럼 값이 없으면 비워 둔다(추측 금지).
const FLEAMOA_BOARD = {
  org: "플리모아",
  sourceOrg: "플리모아 외부마켓소식(울산)",
  region: "울산",
  city: null,
  sourceCategory: "aggregator",
};
// 2026-12-02 추가(요청사항 — 부산·경남·경북 민간 모집처): 같은 화면을 지역 필터만 바꿔 읽는다(실측: 부산 39·경남 26·
// 경북 17건, 원문은 대부분 네이버 블로그·카페; 2026-12-03 대구 추가). 기관 상태(board_status)가 기관 이름 단위라 지역별로 이름을 나눈다.
const FLEAMOA_BOARDS = [
  FLEAMOA_BOARD,
  // 2026-12-10 충남·충북 추가(실측: 지역 필터 "충남"·"충북" 각 17건).
  ...["부산", "경남", "경북", "대구", "충남", "충북"].map((region) => ({
    ...FLEAMOA_BOARD,
    org: `플리모아(${region})`,
    sourceOrg: `플리모아 외부마켓소식(${region})`,
    region,
  })),
];
// 연도 없는 "M/D(요일)"은 요일이 계산 결과와 맞을 때만 채운다 — 실측: "10/21(토)"는 2026년이면
// 수요일이라 다른 해 행사일 가능성이 있어 비워 둠(추측 금지).
const KO_WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];
function parseFleamoaDates(text, todayIso) {
  const none = { festivalStart: null, festivalEnd: null };
  // 2026-12-03: 끝 날짜의 연도 표기(실측 "12/4(금)~2027.1/31(토)")와 일만 적은 끝 날짜(실측 "1/16(토)~17(일)")도
  // 읽는다 — 예전엔 둘 다 끝 날짜를 놓쳐 시작일로 채웠고, 행사 중인 공고가 첫날 다음 날 마감으로 보였다.
  // 2026-12-10: 범위 구분자로 하이픈·대시도 읽는다(실측 "11/20-22(금~일)" — 예전엔 끝 날짜를 놓쳐 행사 종료일이 첫날로 저장됨).
  const m = (text || "").match(/(\d{1,2})\/(\d{1,2})(?:\(([일월화수목금토])\))?(?:\s*[~\-–]\s*(?:(\d{4})\.\s*)?(?:(\d{1,2})\/)?(\d{1,2})(?![\d:]))?/);
  if (!m) return none;
  const start = resolveYearlessMonthDay(m[1], m[2], todayIso);
  if (!start) return none;
  if (m[3] && KO_WEEKDAYS[start.getUTCDay()] !== m[3]) return none;
  const [, , , , endYear, endMonth, endDay] = m;
  let end = start;
  if (endDay && endYear && endMonth) end = parseKoMonthDay(endMonth, endDay, Number(endYear));
  else if (endDay && endMonth) end = resolveYearlessMonthDay(endMonth, endDay, todayIso);
  else if (endDay) end = parseKoMonthDay(String(start.getUTCMonth() + 1), endDay, start.getUTCFullYear());
  if (end && end < start) end = endMonth && !endYear ? parseKoMonthDay(endMonth, endDay, start.getUTCFullYear() + 1) : start;
  const iso = (d) => (d ? d.toISOString().slice(0, 10) : null);
  return { festivalStart: iso(start), festivalEnd: iso(end) };
}
// 2026-11-12: 플리모아 화면에는 모집기간 칸이 없다(실측 — 일시·장소·부스비·규격·모집 부스·선정 방식뿐).
// 화면에 실제로 적힌 두 가지만 모집 상태로 쓴다:
//   - 마감: "마감" 탭 / 부제의 "모집 마감" / "이 공고는 M월 D일에 모집이 끝났어요."(→ applyEnd)
//   - 상시: 일시 칸의 "상시"(실측 "주말 및 평일 상시 · 11:00~19:00") → recruitStatus "open", alwaysOpen
// 마감일은 지난 날짜이므로 오늘 이후로 계산되면 작년으로 본다.
function parseFleamoaRecruitState(m, todayIso) {
  const f = m.fields || {};
  const notice = (m.closedNotice || "").match(/(\d{1,2})월\s*(\d{1,2})일에\s*모집이\s*끝났/);
  if (notice || m.tab === "마감" || /모집\s*마감/.test(m.subtitle || "")) {
    let end = null;
    if (notice) {
      // 2026-12-13 수정: 이 문구의 날짜는 아직 오지 않은 마감일(대개 행사 마지막 날)일 때도 있다(실측 — 12-12 재확인에서
      // "12월 13일에 모집이 끝났어요", 행사 12/11~12/13). 예전엔 오늘 이후면 무조건 작년으로 봐서 2025-12-13으로 저장됐다.
      // 작년·올해·내년 중 오늘+31일을 넘지 않는 가장 늦은 날짜로 본다(연말·연초 경계 포함, 먼 미래는 작년 마감으로 봄).
      const today = parseKoDate(todayIso);
      const y = today.getUTCFullYear();
      const limit = today.getTime() + 31 * 24 * 60 * 60 * 1000;
      for (const cand of [y - 1, y, y + 1].map((yy) => parseKoMonthDay(notice[1], notice[2], yy))) {
        if (cand && cand.getTime() <= limit && (!end || cand > end)) end = cand;
      }
    }
    return { recruitStatus: "closed", applyEnd: end ? end.toISOString().slice(0, 10) : null, alwaysOpen: false };
  }
  if (/상시/.test(f["일시"] || "")) return { recruitStatus: "open", applyEnd: null, alwaysOpen: true };
  // 2026-12-03 신설: 모집 중 카드의 부제에 적힌 마감일(실측 "경남 김해시 · 12/20(일) · 부스 15석 셀러 모집 · 12/8 마감")
  // — 마감일로만 쓰고(시작일은 화면에 없음) 지나면 홈페이지가 마감으로 처리한다.
  const due = (m.subtitle || "").match(/(\d{1,2})\/(\d{1,2})(?:\([일월화수목금토]\))?\s*마감/);
  if (due) {
    const end = resolveYearlessMonthDay(due[1], due[2], todayIso);
    if (end) return { recruitStatus: "unknown", applyEnd: end.toISOString().slice(0, 10), alwaysOpen: false };
  }
  return { recruitStatus: "unknown", applyEnd: null, alwaysOpen: false };
}
// 이미 수집된 플리모아 항목을 다시 읽은 화면 값으로 갱신 — 빈 칸만 채우고 마감/상시 상태만 반영한다.
// 사람이 정한 값(status·noticeType·이름)은 건드리지 않고, 마감된 항목을 다시 열지 않는다.
function refreshFleamoaItem(existing, fresh) {
  const changes = [];
  if (fresh.recruitStatus === "closed" && existing.recruitStatus !== "closed") {
    existing.recruitStatus = "closed";
    existing.alwaysOpen = false;
    changes.push("모집 마감 반영");
  } else if (fresh.recruitStatus === "open" && fresh.alwaysOpen && existing.recruitStatus === "unknown" && !existing.somsatangManual) {
    // 2026-12-10: 사람이 원문을 확인한 공고(somsatangManual)는 자동으로 "모집 중"으로 다시 열지 않는다(빈 칸 채우기·마감 반영만).
    existing.recruitStatus = "open";
    existing.alwaysOpen = true;
    changes.push("상시 모집 표기 반영");
  }
  for (const k of ["applyEnd", "festivalStart", "festivalEnd", "venue", "fee", "facilities", "originalUrl", "city", "boothCount"]) {
    if (existing[k] == null && fresh[k] != null) {
      existing[k] = fresh[k];
      changes.push(k);
    }
  }
  if (changes.length) {
    existing.memo = `${existing.memo || ""} [${fresh.collectedAt.slice(0, 10)} 플리모아 재확인: ${changes.join(", ")}]`.trim();
  }
  return changes;
}
// 2026-12-01 신설(요청사항 — 민간 모집 경로 자동 승인): 플리모아 등 모음 사이트 공고는 "주최 측 모집 원문"에서
// 모집기간과 신청방법이 확인될 때만 자동 승인하고, 확인할 수 없으면 기존처럼 검토 대기로 둔다(새로 수집하는 공고만 —
// 이미 수집된 공고에는 소급하지 않음). 블로그·카페·SNS·모음 사이트 글은 주최 측이 쓴 원문인지 자동으로 확인할 수
// 없어 열지 않는다(실측: 플리모아의 "원문" 네이버 블로그 4건은 제3자가 인스타그램 공지를 소개한 글이었음).
const UNVERIFIABLE_ORIGINAL_HOST_RE =
  /(^|\.)(blog\.naver\.com|cafe\.naver\.com|naver\.me|instagram\.com|facebook\.com|band\.us|tistory\.com|kakao\.com|youtube\.com|twitter\.com|x\.com|fleamoa\.com|truckgonggo\.com)$/i;
async function verifyPrivateOriginal(item) {
  let host = null;
  try {
    host = item.originalUrl ? new URL(item.originalUrl).host : null;
  } catch {
    host = null;
  }
  if (!host) {
    item.memo = `${item.memo} [자동 승인 안 함: 주최 측 원문 링크 없음]`;
    return item;
  }
  if (UNVERIFIABLE_ORIGINAL_HOST_RE.test(host)) {
    item.memo = `${item.memo} [자동 승인 안 함: 원문이 블로그·카페·SNS(${host})라 주최 측 원문인지 확인 불가]`;
    return item;
  }
  let c;
  try {
    c = await fetchAndClassifyDetail(item.originalUrl, item.name, item.region, null, null, { attachmentReview: true });
  } catch (err) {
    item.memo = `${item.memo} [자동 승인 안 함: 원문 확인 실패 — ${describeFetchError(err)}]`;
    return item;
  }
  const ok = c.linkStatus === "ok" && c.noticeType === "recruit" && c.boothType && c.applyEnd && c.applyMethod;
  if (!ok) {
    const missing = [
      c.linkStatus !== "ok" && "원문 접속",
      !(c.noticeType === "recruit" && c.boothType) && "판매·체험부스 모집 근거",
      !c.applyEnd && "모집기간",
      !c.applyMethod && "신청방법",
    ].filter(Boolean);
    item.memo = `${item.memo} [자동 승인 안 함: 주최 측 원문(${host})에서 ${missing.join("·")} 확인 안 됨]`;
    return item;
  }
  Object.assign(item, {
    status: "approved",
    noticeType: "recruit",
    boothType: item.boothType || c.boothType,
    applyStart: c.applyStart,
    applyEnd: c.applyEnd,
    recruitStatus: c.recruitStatus,
    applyMethod: c.applyMethod,
    applyLink: c.applyLink || item.applyLink,
    venue: item.venue || c.venue,
    eligibility: c.eligibility,
    ulsanEligible: c.ulsanEligible,
    eligibilityCategory: c.eligibilityCategory,
    restrictedRegion: c.restrictedRegion,
    attachmentParsed: c.attachmentParsed,
  });
  item.memo = `${item.memo} [주최 측 원문(${host})에서 모집기간(${c.applyStart || "?"}~${c.applyEnd})·신청방법 확인 → 자동 승인]`;
  return item;
}

function buildFleamoaItem(m, nowIso = new Date().toISOString(), board = FLEAMOA_BOARD) {
  const title = cleanTitle((m.title || m.listText || "").replace(/\s+/g, " ").trim());
  const f = m.fields || {};
  const state = parseFleamoaRecruitState(m, nowIso.slice(0, 10));
  const cityRaw = ((m.subtitle || m.listText || "").match(new RegExp(`${board.region}\\s+(\\S+?)(?:\\s|·|$)`)) || [])[1] || null;
  const city = cityRaw ? cityRaw.replace(/^울주군$/, "울주") : null;
  const dates = parseFleamoaDates(f["일시"] || m.subtitle, nowIso.slice(0, 10));
  const fee = f["부스비"] && !/문의|미정|확인|협의/.test(f["부스비"]) ? f["부스비"] : null;
  // 2026-12-03: 화면의 "모집 부스" 칸, 없으면 부제의 "부스 N석"(실측) — 둘 다 없으면 비워 둔다.
  const seats = (m.subtitle || "").match(/부스\s*(\d+)\s*석/);
  const boothCount = f["모집 부스"] || (seats ? `${seats[1]}석` : null);
  const desc = [
    f["일시"] && `일시 ${f["일시"]}`,
    f["장소"] && `장소 ${f["장소"]}`,
    f["부스비"] && `부스비 ${f["부스비"]}`,
    f["모집 부스"] && `모집 부스 ${f["모집 부스"]}`,
    f["선정 방식"] && `선정 ${f["선정 방식"]}`,
  ].filter(Boolean).join(", ");
  return {
    id: `gh-${require("crypto").createHash("sha256").update(m.url).digest("base64url").slice(0, 16)}`,
    name: title,
    region: board.region,
    city,
    sourceOrg: board.sourceOrg,
    sourceCategory: board.sourceCategory,
    sourceUrl: m.url,
    originalUrl: m.originalUrl || null,
    postedDate: null,
    applyStart: null,
    applyEnd: state.applyEnd,
    festivalStart: dates.festivalStart,
    festivalEnd: dates.festivalEnd,
    applyLink: m.originalUrl || m.url,
    venue: f["장소"] || null,
    boothCount,
    fee,
    facilities: f["부스 규격"] && !/문의/.test(f["부스 규격"]) ? f["부스 규격"] : null,
    applyMethod: null,
    boothType: detectBoothType(`${title} ${m.intro || ""}`) || null,
    eligibility: null,
    ulsanEligible: "unknown",
    eligibilityCategory: "unknown",
    restrictedRegion: null,
    attachmentParsed: false,
    linkStatus: "ok",
    linkCheckedAt: nowIso,
    linkCheckDetail: null,
    collectedAt: nowIso,
    status: "pending",
    organizerType: "private", // 홈페이지 isOfficial() 기준값(민간). 모음 사이트 구분은 sourceCategory로.
    noticeType: "review",
    recruitStatus: state.recruitStatus,
    ...(state.alwaysOpen ? { alwaysOpen: true } : {}),
    memo:
      `자동수집(플리모아 외부마켓소식 — 모음 사이트 공고, 원문${m.src ? `: ${m.src}` : ""}). ` +
      `원문을 사람이 확인하기 전이라 자동 승인하지 않고 관리자 검토 대기로 둠. ` +
      `플리모아 표시값: ${desc || "없음"}.${m.originalUrl ? ` 원문 링크: ${m.originalUrl}` : ""}`,
  };
}

// ---- 2026-11-08 신설(민간 수집 3차): 트럭공고(truckgonggo.com) 울산 푸드트럭 모집 ----
// 목록(/region/ulsan/)과 상세(/notice/...)는 서버에서 글자로 내려오고 robots.txt가 허용하는
// 경로라 일반 HTTP로 읽는다. 연락처(로그인해야 보임)와 금지 경로(/api/, /login/ 등)는 쓰지 않는다.
// 단체 대화방 글을 옮긴 "원문 확인 필요" 공고가 대부분이라 항상 관리자 검토 대기로 둔다.
// ---- 2026-11-08 신설(신규 수집처 3단계): "공고문 파일"을 하나의 공고로 보는 수집처 공통 처리 ----
// 게시판 없이 홈페이지에 공고문 HWP/PDF만 걸어 두는 사이트(울산대공원 장미축제 — 팝업에 2026 푸드트럭
// 공개모집 공고문 HWP)를 위해, 파일 본문 첫 줄들로 제목을 만들고 기존 분류·추출 함수를 그대로 쓴다.
// 과거 공고 대량 등록을 막으려고 행사일·신청 마감일 중 늦은 날짜가 최근 RECENT_DOC_DAYS일 이내인 것만 담는다.
const RECENT_DOC_DAYS = 180;
function titleFromDocText(text, fallback) {
  const lines = (text || "").split("\n").map((s) => s.replace(/\s+/g, " ").trim()).filter((l) => l.length >= 4);
  const head = lines.slice(0, 3);
  const i = head.findIndex((l) => RECRUIT_TITLE_RE.test(l));
  if (i === -1) return fallback;
  return (i > 0 ? `${head[i - 1]} ${head[i]}` : head[i]).slice(0, 120);
}
// 공고문 파일 전용 보조 추출(공통 함수는 바꾸지 않음): "신청기간 : 2026. 4. 8.(수) 10:00 부터 4. 22.(수) 18:00 까지",
// "축제일정 : 2026년 5월 20일(수) ~ 5월 25일(월)"처럼 시각이 끼거나 년·월·일로 쓴 라벨형 기간(장미축제 실측).
const DOC_DATE = String.raw`(\d{4})\s*[.년]\s*(\d{1,2})\s*[.월]\s*(\d{1,2})\s*[.일]?\s*(?:\([^)]{1,3}\))?\s*(?:\d{1,2}:\d{2})?`;
const DOC_END = String.raw`(?:(\d{4})\s*[.년]\s*)?(?:(\d{1,2})\s*[.월]\s*)?(\d{1,2})\s*[.일]?\s*(?:\([^)]{1,3}\))?`;
function parseDocLabeledRange(text, labelSrc) {
  const re = new RegExp(`(?:${labelSrc})\\s*[:：]?\\s*${DOC_DATE}\\s*(?:~|-|부터)\\s*${DOC_END}`);
  const m = text.match(re);
  if (!m) return null;
  const [, y, mo, d, ey, emo, ed] = m;
  const pad = (n) => String(n).padStart(2, "0");
  const start = `${y}-${pad(mo)}-${pad(d)}`;
  let end = `${ey || y}-${pad(emo || mo)}-${pad(ed)}`;
  if (end < start && !ey) end = `${+y + 1}-${pad(emo || mo)}-${pad(ed)}`;
  if (isNaN(Date.parse(start)) || isNaN(Date.parse(end))) return null;
  // 끝 날짜가 시작보다 앞서면(울산경제일자리진흥원 2026 공고 실측: "2026. 5. 13.(수) ~ 2025. 6. 10.(수)") 표기 오류 의심.
  if (end < start) return { invalid: true, raw: m[0].trim() };
  return { start, end };
}
const DOC_APPLY_LABEL = String.raw`(?:신청|접수|모집)\s*기\s*간`;
const DOC_EVENT_LABEL = String.raw`(?:축제|행사)\s*(?:일정|기간|일시)|운영\s*(?:일자|기간)`;
const DOC_FEE_RE = /(?:참\s*여\s*비|참\s*가\s*비|부\s*스\s*비|입\s*점\s*비)\s*(?:[:：]|\))\s*([^\n]{1,40})/;
const DOC_QUALIFIED_RE =
  /(?:참가|신청|참여)\s*자격[^가-힣]{0,6}(?=[^]{0,200}?(?:입점|졸업기업|수료기업|수행기업|입주기업|회원사|사회적경제기업|사회적기업|협동조합|마을기업|자활기업))/;
const DOC_RESIDENT_RE =/([가-힣]{2,6}(?:광역시|특별시|시|군|구))에\s*주민등록을\s*두(?:고|고서)?\s*거주/;

// 원문에서 iso 날짜를 "YYYY. M. D(요일)"/"YYYY년 M월 D일(요일)" 형태로 찾아 요일이 실제와 다르면 원문 표기를 돌려준다.
function docWeekdayMismatch(flat, iso) {
  if (!iso) return null;
  const [y, m, d] = iso.split("-").map(Number);
  const re = new RegExp(String.raw`${y}\s*[.년]\s*${m}\s*[.월]\s*${d}\s*[.일]?\s*\(([일월화수목금토])\)`);
  const hit = flat.match(re);
  if (!hit) return null;
  return KO_WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] === hit[1] ? null : hit[0];
}
// 라벨만 한 줄에 있고 값이 다음 줄들에 있는 경우("5. 접수방법" 다음 줄) — 다음 1~2줄을 원문 그대로 잇는다.
function docNextLineAfter(text, labelLineRe) {
  const lines = (text || "").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const i = lines.findIndex((l) => labelLineRe.test(l));
  if (i === -1 || !lines[i + 1]) return null;
  return lines.slice(i + 1, i + 3).join(" ").replace(/^[-•·]\s*/, "").slice(0, 120);
}
function buildDocNoticeItem(board, url, title, text, nowIso = new Date().toISOString(), links = {}) {
  const flat = text.replace(/\s+/g, " ");
  const cls = classifyNotice(title, flat);
  const dates = extractDateRange(flat, null);
  const apply = parseDocLabeledRange(flat, DOC_APPLY_LABEL);
  const preNotes = [];
  if (apply && apply.invalid) {
    // 라벨이 분명한 신청기간인데 날짜 앞뒤가 맞지 않음 — 공통 추출값(행사기간일 수 있음)도 쓰지 않고 미확인으로 둔다.
    preNotes.push(`원문 신청기간 "${apply.raw}"의 끝 날짜가 시작보다 앞서 표기 오류가 의심됨 — 모집기간은 미확인으로 둠.`);
    dates.applyStart = null;
    dates.applyEnd = null;
    dates.recruitStatus = "unknown";
  } else if (apply) {
    // 라벨이 분명한 신청기간이 있으면 공통 추출(행사기간을 모집기간으로 잡을 수 있음)보다 우선한다.
    const today = new Date(nowIso.slice(0, 10));
    dates.applyStart = apply.start;
    dates.applyEnd = apply.end;
    dates.recruitStatus = today < new Date(apply.start) ? "upcoming" : today > new Date(apply.end) ? "closed" : "open";
  }
  const period = extractEventPeriod(text);
  const ev = parseDocLabeledRange(flat, DOC_EVENT_LABEL);
  if (ev && !period.festivalStart) {
    period.festivalStart = ev.start;
    period.festivalEnd = ev.end;
  }
  const elig = detectEligibility(flat, "울산");
  // 특정 자격이 있어야 신청 가능한 공고(입점·졸업·수료·수행기업, 사회적경제기업, 협동조합 등) — 원문 자격 문구를
  // 그대로 보여 주고 eligibilityCategory "qualified_only"로 둔다(홈페이지는 "확인 필요 — 원문 문구"로 표시).
  if (!elig.eligibility) {
    const q = flat.match(DOC_QUALIFIED_RE);
    if (q) {
      Object.assign(elig, {
        eligibility: flat.slice(q.index, q.index + 160).replace(/\s+/g, " ").trim(),
        ulsanEligible: "unknown",
        eligibilityCategory: "qualified_only",
        restrictedRegion: null,
      });
    }
  }
  const resident = !elig.eligibility && flat.match(DOC_RESIDENT_RE);
  if (resident) {
    Object.assign(elig, {
      eligibility: flat.slice(Math.max(0, resident.index - 10), resident.index + resident[0].length + 20).trim(),
      ulsanEligible: /울산/.test(resident[1]) ? "yes" : "no",
      eligibilityCategory: "local_only",
      restrictedRegion: resident[1],
    });
  }
  const feeMatch = text.match(DOC_FEE_RE);
  // 원문 날짜의 요일이 실제 달력과 다르면(울산연극협회 2026 공고 실측: "2025. 8. 14(금)" — 2025-08-14는 목요일)
  // 표기 오류 가능성이 있어 그 날짜를 쓰지 않고 메모로만 남긴다(추측으로 연도를 고치지 않음).
  const dateNotes = [];
  for (const [startKey, endKey, label] of [["festivalStart", "festivalEnd", "행사"], ["applyStart", "applyEnd", "모집"]]) {
    const holder = startKey === "festivalStart" ? period : dates;
    const bad = docWeekdayMismatch(flat, holder[startKey]) || docWeekdayMismatch(flat, holder[endKey]);
    if (bad) {
      dateNotes.push(`원문 ${label} 날짜 "${bad}"의 요일이 달력과 달라 표기 오류가 의심됨 — ${label}기간은 미확인으로 둠.`);
      holder[startKey] = null;
      holder[endKey] = null;
      if (label === "모집") dates.recruitStatus = "unknown";
    }
  }
  const methodFallback = !extractApplyMethod(text) ? docNextLineAfter(text, /^\s*(?:\d+\.\s*)?(?:접수|신청)\s*방법\s*$/) : null;
  const result = {
    noticeType: cls.noticeType,
    boothType: cls.boothType,
    applyStart: dates.applyStart,
    applyEnd: dates.applyEnd,
    recruitStatus: dates.recruitStatus,
  };
  return {
    id: `gh-${require("crypto").createHash("sha256").update(url).digest("base64url").slice(0, 16)}`,
    name: cleanTitle(title),
    region: "울산",
    city: board.city || null,
    sourceOrg: board.sourceOrg,
    sourceCategory: board.sourceCategory,
    sourceUrl: links.sourceUrl || url,
    postedDate: links.postedDate || null,
    applyStart: dates.applyStart,
    applyEnd: dates.applyEnd,
    festivalStart: period.festivalStart,
    festivalEnd: period.festivalEnd,
    applyLink: links.sourceUrl || board.pageUrl,
    venue: extractVenue(text),
    boothCount: extractBoothCount(text),
    fee: extractFee(text) || (feeMatch ? cleanValue(feeMatch[1]) : null),
    facilities: extractFacilities(text),
    applyMethod: extractApplyMethod(text) || methodFallback,
    boothType: cls.boothType,
    eligibility: elig.eligibility,
    ulsanEligible: elig.ulsanEligible,
    eligibilityCategory: elig.eligibilityCategory,
    restrictedRegion: elig.restrictedRegion,
    attachmentParsed: true,
    linkStatus: "ok",
    linkCheckedAt: nowIso,
    linkCheckDetail: null,
    collectedAt: nowIso,
    // 2026-11-08(요청사항): 신규 수집처(장미축제·울산연극협회·울산경제일자리진흥원)의 공고는 모집공고로 확실히
    // 분류돼도 자동 승인하지 않고 관리자 검토 대기로 둔다. 분류 결과(noticeType)는 그대로 남겨 검토에 쓴다.
    status: "pending",
    autoPublishCandidate: decideAutoPublishStatus(result) === "approved",
    organizerType: "official",
    noticeType: cls.noticeType,
    boothEvidence: cls.noticeType !== "general" && hasBoothRecruitEvidence(title, flat), // 공고문 파일 본문 기준
    recruitStatus: dates.recruitStatus,
    memo:
      `자동수집(${board.org} 공식 홈페이지에 게시된 공고문 파일을 직접 분석). ${cls.reason} 신규 수집처라 관리자 승인 전까지 검토 대기.` +
      `${elig.eligibility ? ` 참가자격 근거: "${elig.eligibility}"${elig.restrictedRegion ? ` (제한 지역: ${elig.restrictedRegion})` : ""}.` : ""}` +
      `${[...preNotes, ...dateNotes].length ? ` ${[...preNotes, ...dateNotes].join(" ")}` : ""}` +
      `${elig.eligibilityCategory === "qualified_only" ? " ※ 특정 자격(입점·수료기업 등)이 있어야 신청 가능 — 일반 개인사업자 신청 가능 여부는 원문 확인 필요." : ""}` +
      ` 공고문 파일: ${url}${links.sourceUrl ? ` (원문 게시글: ${links.sourceUrl})` : ""}`,
  };
}
function isRecentDocNotice(item, now = Date.now()) {
  const latest = [item.festivalEnd, item.festivalStart, item.applyEnd].filter(Boolean).sort().pop();
  return !!latest && Date.parse(latest) >= now - RECENT_DOC_DAYS * 86400000;
}

// 울산대공원 장미축제 — 게시판 없는 한 페이지 홈페이지(http만 응답). 공고문 파일 링크(./download/, ./images/pop/)만 읽는다.
const ROSE_FESTIVAL_BOARD = {
  org: "울산대공원 장미축제 준비사무국",
  sourceOrg: "울산대공원 장미축제 홈페이지(남구)",
  region: "울산",
  city: "남구",
  sourceCategory: "organizer",
  pageUrl: "http://www.ulsanrosefestival.com/",
};
function extractDocLinks(html, pageUrl) {
  const out = [];
  for (const m of html.matchAll(/href=["']([^"']+\.(?:hwp|hwpx|pdf))["']/gi)) {
    try {
      const url = new URL(m[1].replace(/ /g, "%20"), pageUrl).href;
      if (!out.some((o) => o.url === url)) out.push({ url, kind: attachmentKindOf(m[1]), fileName: decodeURIComponent(m[1].split("/").pop()) });
    } catch {
      /* ignore */
    }
  }
  return out;
}

// ---- 2026-11-08 신설(신규 수집처 3단계): 울산연극협회 소식통 공지사항(태화강대숲납량축제 체험부스 모집) ----
// EUC-KR 페이지라 공통 fetchText(UTF-8 해석)를 쓰지 않고 이 함수로만 읽는다. 시간 제한·재시도는 공통과 같음.
async function fetchTextEucKr(url) {
  let lastErr;
  for (let attempt = 0; attempt <= FETCH_MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": BROWSER_UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return new TextDecoder("euc-kr").decode(Buffer.from(await res.arrayBuffer()));
    } catch (err) {
      lastErr = err;
      if (/HTTP 4\d\d/.test(err.message)) break; // 403·404 등은 재시도해도 같음
      if (attempt < FETCH_MAX_RETRIES) await sleep(FETCH_RETRY_DELAY_MS);
    }
  }
  throw lastErr;
}
const THEATRE_BOARD = {
  org: "울산연극협회",
  sourceOrg: "울산연극협회 공지사항(태화강대숲납량축제)",
  region: "울산",
  city: "중구",
  sourceCategory: "organizer",
  pages: [1, 2].map((p) => `http://www.ulsantheatre.or.kr/news_01.html?botype=LIS_B01_01&page=${p}`),
};
// 목록 행: <a href="/news_01.html?query=view&...&bid=N">제목</a> … <div ...>YY.MM.DD</div>
const THEATRE_ROW_RE =
  /<a href="(\/news_01\.html\?query=view[^"]*?bid=(\d+))"\s*>([^<]+)<\/a>[\s\S]{0,400}?>(\d{2})\.(\d{2})\.(\d{2})</g;
function extractTheatreRows(html, pageUrl) {
  const out = [];
  for (const m of html.matchAll(new RegExp(THEATRE_ROW_RE.source, "g"))) {
    out.push({
      url: new URL(`/news_01.html?query=view&table=LimBo&botype=LIS_B01_01&bid=${m[2]}`, pageUrl).href,
      title: decodeEntities(m[3]).replace(/\s+/g, " ").trim(),
      postedDate: `20${m[4]}-${m[5]}-${m[6]}`,
    });
  }
  return out;
}
// 첨부: <a href="/nc_board/download.php?table=LimBo&bid=N&num=1"><img …> 파일명.hwp</a> (아이콘이 끼어 있어 공통 규칙이 못 잡음)
const THEATRE_FILE_RE = /<a href="(\/nc_board\/download\.php\?[^"]+)"[^>]*>(?:\s*<img[^>]*>)?\s*([^<]+?\.(?:pdf|hwpx|hwp))\s*<\/a>/gi;
function isBoothRelatedTitle(title) {
  return BOOTH_KEYWORD_RE.test(title) || BOOTH_CANDIDATE_TITLE_RE.test(title) || /부스/.test(title);
}

// ---- 2026-11-08 신설(신규 수집처 3단계): 울산경제일자리진흥원 사업공고(uepa.or.kr → ubpi.or.kr) ----
// 기업 지원사업 공고가 대부분이고 플리마켓·판매전 참가기업 모집은 1년에 몇 번뿐이라, 목록 1쪽 + 제목 검색
// (공개 GET 검색)으로 부스 관련 글만 찾고, 본문 대신 첨부 공고문(HWP)을 분석한다.
const UBPI_BOARD = {
  org: "울산경제일자리진흥원",
  sourceOrg: "울산경제일자리진흥원 사업공고",
  region: "울산",
  city: null,
  sourceCategory: "organizer",
  pages: [
    "https://www.ubpi.or.kr/sub/?mcode=0403010000",
    ...["플리마켓", "마켓", "판매전", "부스", "셀러", "입점"].map(
      (kw) => `https://www.ubpi.or.kr/sub/?mcode=0403010000&kd=title&kw=${encodeURIComponent(kw)}`
    ),
  ],
};
// 목록 행: <a href="...mcode=0403010000...&no=N...">제목</a> … YYYY-MM-DD
function extractUbpiRows(html, pageUrl) {
  const out = [];
  for (const m of html.matchAll(/<a[^>]+href=["']([^"']*mcode=0403010000[^"']*?no=(\d+)[^"']*)["'][^>]*>([\s\S]{0,300}?)<\/a>([\s\S]{0,400}?)(20\d\d-\d\d-\d\d)/g)) {
    const title = decodeEntities(m[3].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    if (title.length < 4) continue;
    out.push({ url: new URL(`/sub/?mcode=0403010000&no=${m[2]}`, pageUrl).href, title, postedDate: m[5] });
  }
  return out;
}
// 첨부: <a href="/_Inc/download.php?gb=supportdata&f_idx=N">파일명.hwp ( Size : …)</a> — 이미지 첨부는 건너뜀
// 파일명 안에 괄호가 있을 수 있어("플리마켓(2회)…hwp" 실측) 크기 표시 "( Size" 앞까지를 파일명으로 본다.
// 실제 마크업: <a href="/_Inc/download.php?…"><span>파일명.hwp (<strong>Size</strong> : …</span></a>
const UBPI_FILE_RE = /<a[^>]+href=["'](\/_Inc\/download\.php\?[^"']+)["'][^>]*>\s*(?:<span>)?\s*([^<]+?\.(?:pdf|hwpx|hwp))\s*\(\s*(?:<strong>)?\s*Size/gi;

const TRUCKGONGGO_BOARD = {
  org: "트럭공고",
  sourceOrg: "트럭공고 울산 푸드트럭 모집",
  region: "울산",
  city: null,
  sourceCategory: "aggregator",
  url: "https://www.truckgonggo.com/region/ulsan/",
};
// 2026-12-02 추가(요청사항 — 부산·경남·경북 민간 모집처): 같은 형식의 지역 페이지(/region/busan/ 등 — 실측 200).
// placeRe: 장소 칸이 이 지역을 가리키는지 판단할 지명(광역 이름 + 시·군). 울산은 기존 판정 그대로.
const TRUCKGONGGO_BOARDS = [
  TRUCKGONGGO_BOARD,
  ...[
    ["부산", "busan", /부산/],
    ["경남", "gyeongnam", /경남|경상남도|창원|진주|통영|사천|김해|밀양|거제|양산|의령|함안|창녕|고성|남해|하동|산청|함양|거창|합천/],
    ["경북", "gyeongbuk", /경북|경상북도|포항|경주|김천|안동|구미|영주|영천|상주|문경|경산|의성|청송|영양|영덕|청도|고령|성주|칠곡|예천|봉화|울진|울릉/],
    ["대구", "daegu", /대구|달성|군위/],
    // 2026-12-10 추가(요청사항 — 충남·충북 수집): /region/chungnam/·/region/chungbuk/ 실측 200.
    ["충남", "chungnam", /충남|충청남도|천안|공주|보령|아산|서산|논산|계룡|당진|금산|부여|서천|청양|홍성|예산|태안/],
    ["충북", "chungbuk", /충북|충청북도|청주|충주|제천|보은|옥천|영동|증평|진천|괴산|음성|단양/],
  ].map(([region, slug, placeRe]) => ({
    ...TRUCKGONGGO_BOARD,
    org: `트럭공고(${region})`,
    sourceOrg: `트럭공고 ${region} 푸드트럭 모집`,
    region,
    url: `https://www.truckgonggo.com/region/${slug}/`,
    placeRe,
  })),
];
// 장소가 이 게시판 지역만 가리키는지 — 다른 시·도 지명이 하나라도 섞이면(예: "부산 · 울산") 불명확으로 본다.
function isTruckgonggoPlaceInRegion(place, board) {
  if (!board.placeRe) return /울산/.test(place) && !OTHER_REGION_RE.test(place);
  if (!board.placeRe.test(place)) return false;
  const others = place.match(new RegExp(OTHER_REGION_RE.source, "g")) || [];
  return others.every((name) => board.placeRe.test(name)) && !/울산/.test(place);
}
const TRUCKGONGGO_ROW_RE =
  /data-region-row="true" href="(\/notice\/[^"]+)"><span[^>]*>([^<]+)<\/span><span[^>]*>([^<]+)<\/span>/g;
function extractTruckgonggoRows(html, pageUrl) {
  const out = [];
  const re = new RegExp(TRUCKGONGGO_ROW_RE.source, "g");
  let m;
  while ((m = re.exec(html))) {
    out.push({ url: new URL(m[1], pageUrl).href, title: decodeEntities(m[2]).trim(), sub: decodeEntities(m[3]).trim() });
  }
  return out;
}
const TRUCKGONGGO_LABELS = ["일시", "장소", "입점비", "수수료(오더자)", "운영비(협회)", "시간", "모집", "참고"];
function parseTruckgonggoDetail(html) {
  const lines = html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, "\n")
    .split("\n")
    .map((s) => decodeEntities(s).trim())
    .filter(Boolean);
  const start = lines.indexOf("핵심 정보");
  const fields = {};
  if (start !== -1) {
    // 2026-12-15 수정(실측 — 부산아파트 장터 등 21건 참가비가 "입점비 전기·가스"로 저장): 화면이 바뀌어 돈 칸 이름이
    // "입점비(주최측)"·"수수료"가 됐고, 옛 이름 "입점비"는 화면 맨 아래 범례("입점비 / 전기·가스")에만 남았다.
    // 핵심 정보 칸("AI 에게 물어보기" 앞)까지만 보고, 새 칸 이름도 같은 항목으로 읽는다.
    const endAt = lines.indexOf("AI 에게 물어보기", start);
    const section = lines.slice(start, endAt === -1 ? undefined : endAt);
    const aliases = { "입점비": ["입점비", "입점비(주최측)"], "수수료(오더자)": ["수수료(오더자)", "수수료"] };
    const isLabel = (s) => TRUCKGONGGO_LABELS.includes(s) || Object.values(aliases).some((names) => names.includes(s));
    for (const label of TRUCKGONGGO_LABELS) {
      for (const name of aliases[label] || [label]) {
        const i = section.indexOf(name);
        if (i !== -1 && section[i + 1] && !isLabel(section[i + 1])) {
          fields[label] = section[i + 1];
          break;
        }
      }
    }
  }
  const og = (html.match(/<meta property="og:description" content="([^"]*)"/) || [])[1] || "";
  const kind = lines.find((l) => /단톡 모집글|관공서|축제 공고/.test(l)) || "";
  return { fields, og: decodeEntities(og), kind };
}
function buildTruckgonggoItem(row, detail, nowIso = new Date().toISOString(), board = TRUCKGONGGO_BOARD) {
  const f = detail.fields;
  // 2026-12-03 수정: 관공서 공고는 목록 부제·설명이 "창녕군 · 마감 12/4 · 원문 확인하고 바로 신청 · 창녕군 관내 주민등록자"
  // 형식(실측 — 창녕·의령·상주)이라 그 날짜는 행사일이 아니라 신청 마감일이다(예전엔 행사일로 저장돼 마감일이 비고,
  // 다음 날 행사 종료로 처리됐음). 마지막 "바로 신청 ·" 뒤 문구는 신청 조건이라 참가자격으로 쓴다.
  const src = detail.og || row.sub || "";
  // 단톡 모집글의 "마감"은 행사 당일 마감(실측: 영덕 케이터링 — 일시 12월18일, 설명 "마감 12/18")이라 그대로 행사일로 둔다.
  const due = /단톡/.test(detail.kind || "") ? null : src.match(/마감\s*(\d{1,2})\/(\d{1,2})/);
  const today = nowIso.slice(0, 10);
  const dueDate = due ? resolveYearlessMonthDay(due[1], due[2], today) : null;
  let applyEnd = dueDate ? dueDate.toISOString().slice(0, 10) : null;
  // 2026-12-10(3시간 작업): 연도 없는 "마감 9/13"을 다음 해로 해석하던 오류(실측: "청주 2026 하반기 육거리야시장" → 2027-09-13).
  // 제목에 연도가 있으면 그 해를 넘기지 않는다(그 해의 날짜로 — 이미 지났으면 마감 공고).
  const titleYear = Number(((row.title || "").match(/(20\d{2})\s*(?:년|하반기|상반기|\b)/) || [])[1]);
  if (applyEnd && titleYear && Number(applyEnd.slice(0, 4)) > titleYear) applyEnd = `${titleYear}${applyEnd.slice(4)}`;
  const conditionRaw = due ? cleanValue((src.match(/바로\s*신청\s*·\s*(.+)$/) || [])[1] || "") : null;
  const condition = conditionRaw && !/못 찾|원문 확인/.test(conditionRaw) ? conditionRaw : null; // 사이트 안내 문구 제외
  const dates = due ? { festivalStart: null, festivalEnd: null } : parseFleamoaDates(src, today); // "11/29(일)" 형식·요일 확인 재사용
  const feeParts = [
    f["입점비"] && `입점비 ${f["입점비"]}`,
    f["수수료(오더자)"] && `수수료 ${f["수수료(오더자)"]}`,
    f["운영비(협회)"] && `운영비 ${f["운영비(협회)"]}`,
  ].filter(Boolean);
  // "울산 · (상세주소 톡방공유)"처럼 지역 이름뿐인 장소는 장소 미상
  const venue = f["장소"] && !new RegExp(`^${board.region}\\s*·?\\s*(\\(.*\\))?$`).test(f["장소"]) ? f["장소"] : null;
  return {
    id: `gh-${require("crypto").createHash("sha256").update(row.url).digest("base64url").slice(0, 16)}`,
    name: cleanTitle(row.title),
    region: board.region,
    city: null,
    sourceOrg: board.sourceOrg,
    sourceCategory: board.sourceCategory,
    sourceUrl: row.url,
    originalUrl: null,
    postedDate: null,
    applyStart: null,
    applyEnd,
    festivalStart: dates.festivalStart,
    festivalEnd: dates.festivalEnd,
    applyLink: row.url,
    venue,
    boothCount: f["모집"] || null,
    fee: feeParts.length ? feeParts.join(" · ") : null,
    facilities: null,
    applyMethod: null,
    boothType: "푸드트럭",
    eligibility: condition || null,
    ulsanEligible: "unknown",
    eligibilityCategory: "unknown",
    restrictedRegion: null,
    attachmentParsed: false,
    linkStatus: "ok",
    linkCheckedAt: nowIso,
    linkCheckDetail: null,
    collectedAt: nowIso,
    status: "pending",
    organizerType: "private", // 홈페이지 isOfficial() 기준값(민간). 모음 사이트 구분은 sourceCategory로.
    noticeType: "review",
    recruitStatus: applyEnd && applyEnd < today ? "closed" : "unknown", // 마감일만 알고 시작일은 몰라 열림을 단정하지 않음
    memo:
      `자동수집(트럭공고 — 푸드트럭 모집 모음 사이트${detail.kind ? `, ${detail.kind}` : ""}). ` +
      `원문(단체 대화방 등)을 사람이 확인하기 전이라 자동 승인하지 않고 관리자 검토 대기로 둠. 연락처는 사이트 로그인 필요(수집 안 함). ` +
      `트럭공고 표시값: ${[f["일시"] && `일시 ${f["일시"]}`, f["장소"] && `장소 ${f["장소"]}`, ...feeParts, f["시간"] && `시간 ${f["시간"]}`, f["모집"] && `모집 ${f["모집"]}`, f["참고"] && `참고 ${f["참고"].slice(0, 80)}`].filter(Boolean).join(", ") || "없음"}.`,
  };
}

// ---- 2026-12-03 신설(요청사항 — 핀틀 자동 수집): 핀틀(pintl.so) 지역별 "모집 중" 셀러 모집 목록 ----
// robots.txt 전체 허용. 화면은 브라우저에서 그려지지만 같은 주소를 Inertia 요청(X-Inertia 헤더)으로 부르면
// 화면에 쓰는 공개 데이터가 JSON으로 온다 — 목록 props.items.data(행사명·일정·마감일), 상세
// props.recruitment.detail.body(본문)·props.sources(주최 측 원문). 원문 대부분이 인스타그램·카페라
// 항상 관리자 검토 대기(review)로 둔다. 2026-12-03 실측: 5개 지역 19건, 그중 15건은 이미 수집돼 있었음.
const PINTL_BOARDS = [
  ["울산", "ulsan"],
  ["부산", "busan"],
  ["경남", "gyeongnam"],
  ["경북", "gyeongbuk"],
  ["대구", "daegu"],
  ["충남", "chungnam"], // 2026-12-10 추가(요청사항 — 충남·충북 수집)
  ["충북", "chungbuk"],
].map(([region, slug]) => ({
  org: region === "울산" ? "핀틀" : `핀틀(${region})`,
  sourceOrg: `핀틀 행사 모집(${region})`, // 2026-12-02~03 수동 등록 항목과 같은 이름
  region,
  city: null,
  sourceCategory: "aggregator",
  url: `https://pintl.so/recruitments/regions/${slug}`,
}));
// Inertia는 화면 버전이 다르면 409를 주므로, 먼저 HTML에서 현재 버전을 읽어 함께 보낸다.
async function fetchPintlPage(url, version) {
  let lastErr;
  for (let attempt = 1; attempt <= FETCH_MAX_RETRIES + 1; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": BROWSER_UA, "X-Inertia": "true", "X-Inertia-Version": version, "X-Requested-With": "XMLHttpRequest" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()).props || {};
    } catch (err) {
      lastErr = err;
      if (/HTTP 4\d\d/.test(err.message)) break;
      if (attempt <= FETCH_MAX_RETRIES) await sleep(FETCH_RETRY_DELAY_MS);
    }
  }
  throw lastErr;
}
function extractPintlVersion(html) {
  return ((html || "").match(/version(?:"|&quot;):(?:"|&quot;)([0-9a-f]{16,})/) || [])[1] || null;
}
// 본문(ProseMirror 문서)을 [제목, 줄] 목록으로 — "참가 자격" 같은 소제목 아래 줄만 골라 쓰기 위해.
function pintlBodyLines(doc) {
  const out = [];
  let heading = "";
  const text = (n) => (n.type === "text" ? n.text : (n.content || []).map(text).join(""));
  const walk = (n) => {
    if (!n) return;
    if (n.type === "heading") heading = text(n).trim();
    else if (n.type === "paragraph") {
      const t = text(n).trim();
      if (t) out.push({ heading, text: t });
    } else (n.content || []).forEach(walk);
  };
  walk(doc);
  return out;
}
// 핀틀은 같은 행사를 다른 이름으로 싣는 경우가 많아 findCrossSourceDuplicate만으로는 못 거른다(2026-12-03 실측):
//   ① 주최자명만 같은 경우: 플리모아 "지니컴퍼니 라이프마켓 (롯데프리미엄아울렛 김해점)" = 핀틀 "롯데프리미엄아울렛 김해점
//      크리스마스 마켓"(주최 지니컴퍼니) → 같은 지역·같은 행사 기간이고 기존 제목에 주최자명이 있으면 같은 행사.
//   ② 표기만 다른 경우: "Christmas Garage Market (크리스마스 개러지 마켓)" = "크리스마스 개러지 마켓"(괄호 안 한글명),
//      "황리단길 마켓이야기 플리마켓" = "황리단길 X 마켓이야기"(협업 표시 X·"플리마켓") → 괄호 안팎을 따로 보고 X와
//      일반 낱말을 뺀 이름이 서로 포함 관계(6글자 이상)이며 행사 시작일이 같거나 한쪽이 비어 있으면 같은 행사.
function pintlNameKeys(s) {
  const base = (s || "").replace(/\s[xX×]\s/g, " ");
  const inner = (base.match(/\(([^)]*)\)/g) || []).map((p) => p.slice(1, -1));
  const outer = base.replace(/\([^)]*\)/g, " ");
  return [base, outer, ...inner]
    .map((k) => k.replace(/20\d\d년?|제\s*\d+\s*회/g, "").replace(/[^가-힣a-zA-Z0-9]/g, "").replace(/플리마켓|프리마켓|셀러|모집|판매부스/g, ""))
    .filter((k) => k.length >= 6);
}
// 매달 열리는 시장은 이름이 같으므로, 이름으로 비교할 때는 마감된 지난 회차를 빼고 본다
// (실측: 핀틀 "동천은행나무길 아트프리마켓"(12월) ≠ 플리모아 "동천은행나무길 아트프리마켓 (9월)", 마감).
function isPintlPastRound(o, item) {
  const today = (item.collectedAt || new Date().toISOString()).slice(0, 10);
  return o.recruitStatus === "closed" || Boolean(o.applyEnd && o.applyEnd < today) || Boolean(o.festivalEnd && o.festivalEnd < today);
}
function findPintlDuplicate(item, hostName, others) {
  const host = (hostName || "").replace(/[^가-힣a-zA-Z0-9]/g, "");
  const keys = pintlNameKeys(item.name);
  return (
    others.find((o) => {
      if (o.id === item.id || o.region !== item.region) return false;
      if (
        host.length >= 3 &&
        item.festivalStart &&
        item.festivalEnd &&
        o.festivalStart === item.festivalStart &&
        o.festivalEnd === item.festivalEnd &&
        (o.name || "").replace(/[^가-힣a-zA-Z0-9]/g, "").includes(host)
      )
        return true;
      if (item.festivalStart && o.festivalStart && item.festivalStart !== o.festivalStart) return false;
      if (isPintlPastRound(o, item)) return false;
      if (hasRoundConflict(item.name, o.name) || hasVenueConflict(item.venue, o.venue)) return false;
      const okeys = pintlNameKeys(o.name);
      return keys.some((k) => okeys.some((ok) => k.includes(ok) || ok.includes(k)));
    }) || null
  );
}
function buildPintlItem(row, detail, nowIso = new Date().toISOString(), board = PINTL_BOARDS[0]) {
  const url = new URL(row.href, "https://pintl.so").href;
  const lines = pintlBodyLines(detail.recruitment && detail.recruitment.detail && detail.recruitment.detail.body);
  const labeled = (re) => {
    const l = lines.find((x) => re.test(x.text));
    return l ? cleanValue(l.text.replace(re, "")) : null;
  };
  const original = (detail.sources && detail.sources[0] && detail.sources[0].url) || null;
  const venueObj = (detail.event && detail.event.venue) || {};
  const venue = [venueObj.name, venueObj.address && `(${venueObj.address})`].filter(Boolean).join(" ") || null;
  const channel = ((row.tags || []).find((t) => t.key === "channel") || {}).label || null;
  const eligibility = lines.filter((l) => l.heading === "참가 자격").map((l) => l.text).join(" / ") || null;
  // 2026-12-15: 참가 자격·"모집 대상" 줄의 지역 한정 문구도 관공서 공고와 같은 판정기로 읽는다
  // (실측 — 기장 크리스마스 팝업 "모집 대상: 부산광역시 소재 사업자등록 업체"가 지역 제한 미확인(B)으로 남았음).
  const elig = detectEligibility([eligibility, labeled(/^모집 대상:\s*/)].filter(Boolean).join("\n"), board.region);
  const today = nowIso.slice(0, 10);
  const applyEnd = row.deadline_on || null;
  const count = (row.seats && row.seats.recruited) || labeled(/^모집 (규모|팀 수):\s*/);
  return {
    id: `gh-${require("crypto").createHash("sha256").update(url).digest("base64url").slice(0, 16)}`,
    name: cleanTitle(row.event_title || row.title),
    region: board.region,
    city: null,
    sourceOrg: board.sourceOrg,
    sourceCategory: board.sourceCategory,
    sourceUrl: url,
    originalUrl: original,
    postedDate: row.registered_at ? row.registered_at.slice(0, 10) : null,
    applyStart: null,
    applyEnd,
    festivalStart: row.starts_on || null,
    festivalEnd: row.ends_on || row.starts_on || null,
    applyLink: original || url,
    venue,
    boothCount: count || null,
    fee: row.fee_label || labeled(/^참가비:\s*/),
    facilities: null,
    applyMethod: labeled(/^(신청|접수) 방법:\s*/) || (channel ? `${channel} 접수(주최 측 안내)` : null),
    boothType: row.kind && row.kind.value === "food_truck" ? "푸드트럭" : null,
    eligibility,
    ulsanEligible: elig.ulsanEligible,
    eligibilityCategory: elig.eligibilityCategory,
    restrictedRegion: elig.restrictedRegion,
    attachmentParsed: false,
    linkStatus: "ok",
    linkCheckedAt: nowIso,
    linkCheckDetail: null,
    collectedAt: nowIso,
    status: "pending",
    organizerType: "private",
    noticeType: "review",
    // 핀틀 "모집 중" 탭에 있는 글만 읽으므로 open — 마감일이 이미 지났으면 closed.
    recruitStatus: applyEnd && applyEnd < today ? "closed" : "open",
    memo:
      `자동수집(핀틀 — 셀러 모집 모음 사이트, 주최 ${row.host_name || "미상"}). 핀틀 "모집 중" 목록에서 확인. ` +
      `주최 측 원문(${original ? new URL(original).hostname : "없음"})을 사람이 확인하기 전이라 관리자 검토 대기로 둠. ` +
      `핀틀 표시값: 일정 ${row.starts_on || "미정"}~${row.ends_on || ""}, 마감 ${applyEnd || (row.until_filled ? "모집 마감시까지" : "미정")}` +
      `${channel ? `, 접수 ${channel}` : ""}.${original ? ` 원문 링크: ${original}` : ""}`,
  };
}

// ---- 2026-12-03 신설(요청사항 — 민간 플리마켓 수집 확대): 플릿(FLIT, app.flitunion.com) ----
// 플리마켓·팝업·푸드트럭 셀러 모집공고 모음 사이트. 지역 화면(/regions/{slug})의 "모집중 공고"에 있는 글만
// 상세(/recruitments/{uuid})로 읽는다. 둘 다 서버에서 글자로 내려오는 공개 화면(robots.txt는 /api/만 막음 — API는
// 쓰지 않음). 상세의 Event JSON-LD(행사명·일정·장소)와 화면 칸(참가비·모집 규모·모집 마감)을 쓴다. 원문 링크를 따로
// 주지 않는 사이트라 항상 관리자 검토 대기(자동 승인 없음).
const FLIT_BOARDS = [
  ["울산", "ulsan"],
  ["부산", "busan"],
  ["경남", "gyeongnam"],
  ["경북", "gyeongbuk"],
  ["대구", "daegu"],
  ["충남", "chungnam"], // 2026-12-10 추가(요청사항 — 충남·충북 수집)
  ["충북", "chungbuk"],
].map(([region, slug]) => ({
  org: `플릿(${region})`,
  sourceOrg: `플릿 셀러 모집(${region})`,
  region,
  city: null,
  sourceCategory: "aggregator",
  url: `https://app.flitunion.com/regions/${slug}`,
}));
// "모집중 공고" 칸의 글 링크만 — 같은 화면 아래의 지난 행사·주최사 목록은 제외.
function extractFlitLinks(html) {
  const start = html.indexOf("모집중 공고");
  const end = html.indexOf("예정 행사 일정", start);
  const part = start < 0 ? "" : html.slice(start, end > start ? end : undefined);
  return [...new Set([...part.matchAll(/href="(\/recruitments\/[0-9a-f-]{36})"/g)].map((m) => `https://app.flitunion.com${m[1]}`))];
}
function parseFlitDetail(html) {
  let event = null;
  for (const m of html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      const j = JSON.parse(m[1]);
      event = (Array.isArray(j) ? j : [j]).find((x) => x && x["@type"] === "Event") || event;
    } catch {
      /* 다른 JSON-LD */
    }
  }
  const lines = html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, "\n")
    .split("\n").map((s) => decodeEntities(s).trim()).filter(Boolean);
  const after = (label) => {
    const i = lines.indexOf(label);
    return i < 0 ? null : lines[i + 1] || null;
  };
  const bodyAt = lines.indexOf("공고 내용");
  const bodyEnd = lines.indexOf("관심 있으면 저장해 두세요", bodyAt);
  const body = bodyAt < 0 ? [] : lines.slice(bodyAt + 1, bodyEnd > bodyAt ? bodyEnd : bodyAt + 30);
  // JSON-LD 설명: "행사명 · 장소: … · 참가비: … · 모집 품목: …" — 화면 칸보다 길게(잘리지 않게) 적혀 있다.
  const desc = (event && event.description) || "";
  // 항목 구분은 " · "(앞뒤 공백) — 값 안의 "금토일·공휴일" 같은 가운뎃점에서 끊지 않는다.
  const part = (label) => ((desc.match(new RegExp(`${label}:\\s*(.+?)(?:\\s·\\s|$)`)) || [])[1] || "").trim() || null;
  return {
    event,
    title: lines[0] ? lines[0].replace(/\s*\|\s*플릿.*$/, "") : null,
    fee: part("참가비") || after("참가비"),
    items: part("모집 품목"),
    boothCount: after("모집 규모"),
    deadline: after("모집 마감"),
    body,
  };
}
// 플릿 제목은 이름이 길고(주최사·"12월 셀러 상시 모집" 등) 끝에 요약 괄호가 붙어 다른 사이트 이름을 포함하지 못한다
// (실측: "엘시티(LCT)몰 마켓이야기 앞 플리마켓 12월 셀러 상시 모집 (매일, 최대 6팀…)" ↔ 플리모아 "해운대 엘시티몰 마켓이야기
// 플리마켓"). 그래서 같은 지역에서 ① 행사 시작·끝 날짜가 같고 이름 핵심어(3자 이상)가 겹치거나 ② 도로명 주소가 같으면
// 같은 행사로 본다(지난 회차는 제외).
function flitAddressKey(venue) {
  const m = (venue || "").match(/([가-힣0-9]+(?:로|길))\s*(\d+(?:번길\s*\d+)?)/);
  return m ? `${m[1]}${m[2]}`.replace(/\s+/g, "") : null;
}
function flitNameTokens(name) {
  return (name || "")
    .replace(/\([^)]*\)/g, "")
    .split(/[^가-힣A-Za-z0-9]+/)
    .map((t) => t.replace(/플리마켓|프리마켓|셀러|모집|상시|참가|판매/g, ""))
    .filter((t) => t.length >= 3 && !/^\d+월$|^20\d\d$/.test(t));
}
// 같은 장소에 운영사가 다른 마켓이 함께 있을 수 있어(실측: 미포정거장 — 문화상점 팝업 프리마켓·마켓이야기) 이름 핵심어가
// 하나 이상 겹쳐야 하고, 후보가 여럿이면 가장 많이 겹치는 쪽을 고른다.
function findFlitDuplicate(item, others) {
  const addr = flitAddressKey(item.venue);
  const tokens = flitNameTokens(item.name);
  let best = null;
  let bestScore = 0;
  for (const o of others) {
    if (o.id === item.id || o.region !== item.region || isPintlPastRound(o, item)) continue;
    const sameAddr = addr && flitAddressKey(o.venue) === addr;
    const sameDates = item.festivalStart && o.festivalStart === item.festivalStart && o.festivalEnd === item.festivalEnd;
    if (!sameAddr && !sameDates) continue;
    const ot = flitNameTokens(o.name);
    const score = tokens.filter((t) => ot.some((x) => x.includes(t) || t.includes(x))).length;
    if (score > bestScore) {
      best = o;
      bestScore = score;
    }
  }
  return best;
}
function buildFlitItem(url, detail, board, nowIso = new Date().toISOString()) {
  const ev = detail.event || {};
  const loc = ev.location || {};
  const addr = (loc.address && loc.address.streetAddress) || null;
  const venue = [loc.name, addr && addr !== loc.name ? `(${addr})` : null].filter(Boolean).join(" ") || null;
  const today = nowIso.slice(0, 10);
  const dl = (detail.deadline || "").match(/^(\d{1,2})\/(\d{1,2})/);
  const dlDate = dl ? resolveYearlessMonthDay(dl[1], dl[2], today) : null;
  const applyEnd = dlDate ? dlDate.toISOString().slice(0, 10) : null;
  const untilFilled = /마감\s*시까지/.test(detail.deadline || "");
  const bodyText = detail.body.join(" ");
  const food = /(디저트|식품|먹거리|음식|푸드)[^.]{0,20}가능/.test(bodyText) ? " 본문에 식품·디저트 판매 가능 안내 있음." : "";
  // 앞의 "[부산 해운대]"·"12/18~27 " 표시와 끝의 요약 괄호("(10일, 50팀, 수수료)")는 이름에서 뺀다(값은 다른 칸에 있음).
  const name = cleanTitle(
    (ev.name || detail.title || "").replace(/^\[[^\]]+\]\s*/, "").replace(/^\d{1,2}\/\d{1,2}~\d{1,2}(?:\/\d{1,2})?\s+/, "").replace(/\s*\([^()]*\)\s*$/, "")
  );
  return {
    id: `gh-${require("crypto").createHash("sha256").update(url).digest("base64url").slice(0, 16)}`,
    name,
    region: board.region,
    city: null,
    sourceOrg: board.sourceOrg,
    sourceCategory: board.sourceCategory,
    sourceUrl: url,
    originalUrl: null,
    postedDate: null,
    applyStart: null,
    applyEnd,
    festivalStart: ev.startDate || null,
    festivalEnd: ev.endDate || ev.startDate || null,
    applyLink: url,
    venue,
    boothCount: detail.boothCount && !/^(다수|미정)$/.test(detail.boothCount) ? detail.boothCount : null,
    fee: detail.fee,
    facilities: null,
    applyMethod: null,
    boothType: /푸드\s*트럭/.test(name) ? "푸드트럭" : null,
    eligibility: null,
    ulsanEligible: "unknown",
    eligibilityCategory: "unknown",
    restrictedRegion: null,
    attachmentParsed: false,
    linkStatus: "ok",
    linkCheckedAt: nowIso,
    linkCheckDetail: null,
    collectedAt: nowIso,
    status: "pending",
    organizerType: "private",
    noticeType: "review",
    // 플릿 "모집중 공고"에 있는 글만 읽으므로 open — 마감일이 이미 지났으면 closed.
    recruitStatus: applyEnd && applyEnd < today ? "closed" : "open",
    memo:
      `자동수집(플릿 — 셀러 모집 모음 사이트). 플릿 "모집중 공고"에서 확인. 원문 링크를 주지 않는 사이트라 관리자 검토 대기. ` +
      `플릿 표시값: 일정 ${ev.startDate || "미정"}~${ev.endDate || ""}, 마감 ${applyEnd || (untilFilled ? "모집 마감시까지" : "미정")}` +
      `${detail.items ? `, 모집 품목 ${detail.items}` : ""}.${food} 공고 요약: ${bodyText.slice(0, 300)}`,
  };
}

// ---- 2026-12-03 신설(요청사항 — 민간 주최자·운영자 채널): 네이버 블로그 공개 RSS ----
// rss.blog.naver.com/{블로그}.xml은 로그인 없이 열리는 공개 피드(최근 글 제목·분류·요약). 셀러 모집을 꾸준히 올리는
// 블로그만 등록하고, 제목(+분류)이 셀러·부스 모집인 글만 담는다. 블로그 글은 주최 측 원문인지 자동 확인이 안 되므로
// 항상 관리자 검토 대기(verifyPrivateOriginal과 같은 원칙).
//   무수비(musubimusuvi): 전국 플리마켓 셀러 모집을 "[지역] 제목"으로 정리 — 제목 앞 [지역]이 5개 지역일 때만 담는다
//     (실측 12/3: "[울산] 2026 그라운드30 플리마켓 셀러모집", "[부산] 부산근현대역사관 플리마켓", "[구미] … 크리스마스 마켓").
//   지니어스진(jinunjin): 울산 웰컴시티상인회 분류에 성남 골목마켓 셀러 모집을 올림 — 지역 표기가 없어 울산으로 고정.
const RSS_REGION_PREFIX = [
  ["울산", /^(울산|울주)/],
  ["부산", /^(부산|기장|해운대)/],
  ["대구", /^(대구|달성|군위)/],
  ["경남", /^(경남|경상남도|창원|진주|통영|사천|김해|밀양|거제|양산|의령|함안|창녕|남해|하동|산청|함양|거창|합천)/], // 고성은 강원과 겹쳐 제외
  ["경북", /^(경북|경상북도|포항|경주|김천|안동|구미|영주|영천|상주|문경|경산|의성|청송|영양|영덕|청도|고령|성주|칠곡|예천|봉화|울진|울릉)/],
];
const NAVER_BLOG_RSS_BOARDS = [
  // region: 기관 상태 표시용(무수비는 부산 기반). 글의 지역은 제목으로 정하고, 실행 범위(COLLECT_SCOPE)에 든 지역 글만 담는다.
  { blogId: "musubimusuvi", org: "무수비 블로그", sourceOrg: "무수비 블로그 플리마켓정보", region: "부산", regionFromTitle: true },
  { blogId: "jinunjin", org: "웰컴시티상인회 블로그", sourceOrg: "웰컴시티상인회(지니어스진) 블로그", region: "울산", categoryRe: /웰컴시티상인회/ },
].map((b) => ({ ...b, city: null, sourceCategory: "aggregator", url: `https://rss.blog.naver.com/${b.blogId}.xml` }));
const RSS_RECRUIT_TITLE_RE = /(셀러|판매자|참여\s*업체|참가자|부스|푸드\s*트럭|상인|입점).{0,12}(모집|구함|신청)|모집.{0,6}(셀러|부스)/;
function rssField(xml, tag) {
  const i = xml.indexOf(`<${tag}>`);
  if (i < 0) return "";
  const j = xml.indexOf(`</${tag}>`, i);
  return xml.slice(i + tag.length + 2, j).replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "").trim();
}
function parseNaverBlogRss(xml) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => ({
    title: decodeEntities(rssField(m[1], "title")),
    category: decodeEntities(rssField(m[1], "category")),
    url: rssField(m[1], "guid") || rssField(m[1], "link").replace(/\?.*$/, ""),
    pubDate: rssField(m[1], "pubDate"),
    summary: decodeEntities(rssField(m[1], "description").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim(),
  }));
}
// 등록할 글이면 { region, name }, 아니면 null(모집글 아님·5개 지역 아님).
function classifyBlogRssPost(post, board) {
  if (board.categoryRe && !board.categoryRe.test(post.category)) return null;
  if (!RSS_RECRUIT_TITLE_RE.test(post.title) || /결과|선정\s*발표|합격/.test(post.title)) return null;
  if (!board.regionFromTitle) return { region: board.region, name: cleanTitle(post.title) };
  const m = post.title.match(/^\s*\[([^\]]+)\]\s*(.+)$/);
  if (!m) return null;
  const hit = RSS_REGION_PREFIX.find(([, re]) => re.test(m[1].trim()));
  return hit ? { region: hit[0], name: cleanTitle(m[2]) } : null;
}
function buildBlogRssItem(post, board, region, name, nowIso = new Date().toISOString()) {
  const posted = post.pubDate ? new Date(post.pubDate) : null;
  return {
    id: `gh-${require("crypto").createHash("sha256").update(post.url).digest("base64url").slice(0, 16)}`,
    name,
    region,
    city: null,
    sourceOrg: board.sourceOrg,
    sourceCategory: board.sourceCategory,
    sourceUrl: post.url,
    originalUrl: post.url,
    postedDate: posted && !isNaN(posted) ? new Date(posted.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10) : null,
    applyStart: null,
    applyEnd: null,
    festivalStart: null,
    festivalEnd: null,
    applyLink: post.url,
    venue: null,
    boothCount: null,
    fee: null,
    facilities: null,
    applyMethod: null,
    boothType: /푸드\s*트럭/.test(name) ? "푸드트럭" : null,
    eligibility: null,
    ulsanEligible: "unknown",
    eligibilityCategory: "unknown",
    restrictedRegion: null,
    attachmentParsed: false,
    linkStatus: "ok",
    linkCheckedAt: nowIso,
    linkCheckDetail: null,
    collectedAt: nowIso,
    status: "pending",
    organizerType: "private",
    noticeType: "review",
    recruitStatus: "unknown",
    memo:
      `자동수집(네이버 블로그 RSS — ${board.org}). 블로그 글이라 주최 측 원문인지 자동 확인이 안 돼 관리자 검토 대기. ` +
      `모집기간·참가비·신청방법은 원문에서 확인하세요. 글 요약: ${post.summary.slice(0, 300)}`,
  };
}

// ---- 2026-12-10 신설(요청사항 — 민간 플리마켓 수집처 확대): 플리마켓 닷컴(플리마켓.com) 셀러 모집 게시판 ----
// 전국 마켓 운영사가 셀러 모집 글을 올리는 공개 게시판(robots.txt: /forum 허용, 로그인 불필요). 첫 화면에 최신 글
// 16개가 이스케이프된 HTML로 들어 있고(목록 다음 쪽은 화면 스크립트로만 열림), 글 화면(/forum/view/N)의 메타 정보
// "description"에 본문 전체가 글자로 있다(실측 12/10: 도담마켓 "경주 황리단길 1월 셀러모집", "경주 크리스마스 페어 2팀
// 추가모집"). 글 대부분이 수도권이라 제목(없으면 본문 "장소")에 5개 지역 지명이 있는 글만 담는다. 운영사가 직접 올린
// 글이지만 원문 자동 확인이 안 되므로 항상 관리자 검토 대기(플릿·핀틀과 같은 원칙).
const FLEAMARKET_COM_BOARD = {
  org: "플리마켓 닷컴",
  sourceOrg: "플리마켓 닷컴 셀러 모집 게시판",
  region: "울산", // 기관 상태 표시용 — 글의 지역은 제목·장소로 정한다
  city: null,
  sourceCategory: "aggregator",
  url: "https://xn--oy2b2b112gxof.com/",
};
// 2026-12-10 확대(요청사항 — 충남·충북 수집): 충남·충북 글도 담는다(실측: 청주 문화제조창 크리스마스 마켓 운영사 원문이
// 이 게시판에 있었음). 일반 단어와 겹치는 지명(공주·예산·음성·보은·부여·영동)은 오판 방지를 위해 넣지 않는다.
const FLEAMARKET_COM_REGION_RE = [
  ...RSS_REGION_PREFIX.map(([region, re]) => [region, new RegExp(re.source.replace(/^\^/, ""))]),
  ["충남", /충남|충청남도|천안|보령|아산|서산|논산|계룡|당진|금산|서천|청양|홍성|태안/],
  ["충북", /충북|충청북도|청주|충주|제천|옥천|증평|진천|괴산|단양/],
];
// 제목에 수집 지역 밖 지명이 함께 있으면(예: "[수원 망포]") 지역 불명확으로 본다.
const FLEAMARKET_COM_OTHER_AREA_RE =
  /서울|경기|인천|수원|화성|부천|일산|고양|성남|용인|파주|김포|평택|안산|안양|송파|관악|강남|건대|홍대|상암|연남|대전|광주|세종|강원|춘천|원주|강릉|제주|전북|전남|전주|여수|순천|목포/;
function decodeFleamarketComHtml(raw) {
  return raw
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, x) => String.fromCharCode(parseInt(x, 16)))
    .replace(/\\\//g, "/")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
// 첫 화면 목록 → [{ id, url, title, ago }] ("5시간 전"·"3일 전"·"2주 전" 같은 상대 시각)
function extractFleamarketComList(rawHtml) {
  const h = decodeFleamarketComHtml(rawHtml);
  const out = new Map();
  for (const m of h.matchAll(/<div class="col-[^"]*item" data-id="(\d+)">([\s\S]*?)tpl-forum-list-hit/g)) {
    const t = m[2].match(/href="\/forum\/view\/\d+"[^>]*>([^<]+)<\/a>/);
    const d = m[2].match(/tpl-forum-list-date[^>]*>([^<]+)</);
    if (t && !out.has(m[1])) {
      out.set(m[1], { id: m[1], url: `https://xn--oy2b2b112gxof.com/forum/view/${m[1]}`, title: decodeEntities(t[1]).trim(), ago: d ? d[1].trim() : "" });
    }
  }
  return [...out.values()];
}
// "N분/시간/일 전"만 날짜로 바꾼다("N주 전"은 범위가 넓어 비워 둠 — 추측 금지).
function fleamarketComPostedDate(ago, now = Date.now()) {
  const m = (ago || "").match(/^(\d+)\s*(분|시간|일)\s*전$/);
  if (!m) return /^\d{4}[.-]\d{2}[.-]\d{2}/.test(ago || "") ? ago.slice(0, 10).replace(/\./g, "-") : null;
  const ms = { 분: 60e3, 시간: 3600e3, 일: 86400e3 }[m[2]] * Number(m[1]);
  return new Date(now - ms + 9 * 3600e3).toISOString().slice(0, 10);
}
function parseFleamarketComBody(rawHtml) {
  const m = rawHtml.match(/"description":"((?:[^"\\]|\\.)*)"/);
  if (!m) return "";
  try {
    return decodeEntities(JSON.parse(`"${m[1]}"`)).replace(/​/g, " ").replace(/\s+/g, " ").trim();
  } catch {
    return "";
  }
}
// 글의 지역: 제목에서 먼저 찾고, 없으면 본문 "장소/위치" 뒤 60자에서 찾는다. 두 지역 이상이거나 지역 밖 지명이 섞이면 null.
function detectFleamarketComRegion(title, body) {
  const hits = (text) => FLEAMARKET_COM_REGION_RE.filter(([, re]) => re.test(text)).map(([r]) => r);
  if (FLEAMARKET_COM_OTHER_AREA_RE.test(title)) return null;
  let found = hits(title);
  if (!found.length) {
    const place = (body.match(/(?:장\s*소|위\s*치|행사\s*장소)\s*[:：]?\s*(.{0,60})/) || [])[1] || "";
    if (FLEAMARKET_COM_OTHER_AREA_RE.test(place)) return null;
    found = hits(place);
  }
  return found.length === 1 ? found[0] : null;
}
// 행사일: "일정/일시/기간" 라벨 바로 뒤의 "12월 24일(목) ~ 27일(일)"·"11/21(토)~11/22(일)"만 읽는다 — 요일이 적혀 있고
// 계산한 요일과 맞을 때만(parseFleamoaDates). 매주 토·일 같은 상시 일정은 비워 둔다(추측 금지).
function fleamarketComDates(body, todayIso) {
  const m = body.match(/(?:일\s*정|일\s*시|기\s*간|운영\s*일|날\s*짜)\s*[:：]?\s*(.{0,40})/);
  if (!m || !/\([일월화수목금토]\)/.test(m[1])) return { festivalStart: null, festivalEnd: null };
  const seg = m[1]
    .replace(/(\d{1,2})월\s*(\d{1,2})일\s*(\([일월화수목금토]\))?/g, "$1/$2$3")
    .replace(/(\d{1,2})일\s*(\([일월화수목금토]\))/g, "$1$2");
  return parseFleamoaDates(seg, todayIso);
}
// 같은 행사가 운영사의 다른 글(추가 모집 등)이나 다른 모음 사이트로 이미 들어와 있는지: 같은 지역 + 행사 시작·끝 날짜가
// 같고 이름에 4자 이상 겹치는 낱말(예: "크리스마스")이 있으면 같은 행사로 본다(실측: 핀틀 "경주 크리스마스페어" 12/24~27 ↔
// 플리마켓 닷컴 "경주 크리스마스마켓! 화백컨벤션센터… 2팀 더모집" 12/24~27).
function findFleamarketComDuplicate(item, others) {
  if (!item.festivalStart) return null;
  const words = (s) => normalizeEventName(s).replace(/플리마켓|프리마켓|마켓|모집|추가|더/g, " ");
  const mine = words(item.name);
  return (
    others.find((o) => {
      if (o.id === item.id || o.region !== item.region || o.festivalStart !== item.festivalStart || o.festivalEnd !== item.festivalEnd) return false;
      const theirs = words(o.name);
      for (let i = 0; i + 4 <= mine.length; i++) if (theirs.includes(mine.slice(i, i + 4))) return true;
      return false;
    }) || null
  );
}
const FLEAMARKET_COM_RECRUIT_RE =/(셀러|판매자|부스|입점|참가\s*팀|대표님).{0,20}(모집|구함|신청)|모집.{0,10}(셀러|부스|팀)|셀러\s*모집|\d+\s*팀.{0,6}모집|(추가|더)\s*모집/;
// 본문이 줄바꿈 없이 이어 붙어 있어(메타 정보) 일반 추출기는 장소·링크 뒤 글자까지 끌고 온다 — 다음 항목 이름 앞에서 끊는다.
const FLEAMARKET_COM_NEXT_LABEL = "(?=운영\\s*(?:일정|시간|기간)|일\\s*정|일\\s*시|모집|참가|신청|문의|행사\\s*(?:시간|기간)|📅|📢|⏰|👇|$)";
function fleamarketComField(body, labelSrc) {
  const m = body.match(new RegExp(`(?:${labelSrc})\\s*[:：]\\s*(.{2,60}?)${FLEAMARKET_COM_NEXT_LABEL}`));
  return m ? cleanValue(m[1]) : null;
}
function buildFleamarketComItem(post, body, region, nowIso = new Date().toISOString()) {
  const name = cleanTitle(post.title.replace(/[!?]{2,}/g, "!").replace(/[\u{1F300}-\u{1FAFF}☀-➿]/gu, "").trim());
  const fee =
    fleamarketComField(body, "참\\s*가\\s*비|부\\s*스\\s*비|입\\s*점\\s*비|출\\s*점\\s*비") ||
    ((body.match(/참\s*가\s*비\s*((?:무료|\d+일에?\s*\d[\d,]*\s*만?\s*원|\d[\d,]*\s*만?\s*원)[^.!,(]{0,20})/) || [])[1] || null);
  const link = (body.match(/https?:\/\/(?:forms\.gle|naver\.me|docs\.google\.com\/forms|form\.naver\.com|tally\.so)[A-Za-z0-9._~:/?#@!$&'*+,;=%-]*/) || [])[0] || null;
  const phone = (body.match(/0\d{1,2}-?\d{3,4}-?\d{4}/) || [])[0] || null;
  const food = /(디저트|식품|먹거리|음식|푸드|간식)[^.!]{0,20}(가능|환영)/.test(body) ? " 본문에 먹거리·디저트 가능 안내 있음." : /먹거리\s*(부스\s*)?(제외|불가)/.test(body) ? " 본문에 먹거리 제외 안내 있음." : "";
  return {
    id: `gh-${require("crypto").createHash("sha256").update(post.url).digest("base64url").slice(0, 16)}`,
    name,
    region,
    city: null,
    sourceOrg: FLEAMARKET_COM_BOARD.sourceOrg,
    sourceCategory: FLEAMARKET_COM_BOARD.sourceCategory,
    sourceUrl: post.url,
    originalUrl: null,
    postedDate: fleamarketComPostedDate(post.ago, Date.parse(nowIso)),
    applyStart: null,
    applyEnd: null,
    ...fleamarketComDates(body, nowIso.slice(0, 10)),
    applyLink: link || post.url,
    venue: fleamarketComField(body, "장\\s*소|위\\s*치|행사\\s*장소"),
    boothCount: null,
    fee: fee ? cleanValue(fee) : null,
    facilities: null,
    applyMethod: link ? `신청서 링크(${link})` : phone ? `문자·전화 신청(${phone}) — 원문 확인` : null,
    boothType: /푸드\s*트럭/.test(name) ? "푸드트럭" : null,
    eligibility: null,
    ulsanEligible: "unknown",
    eligibilityCategory: "unknown",
    restrictedRegion: null,
    attachmentParsed: false,
    linkStatus: "ok",
    linkCheckedAt: nowIso,
    linkCheckDetail: null,
    collectedAt: nowIso,
    status: "pending",
    organizerType: "private",
    noticeType: "review",
    // 날짜가 자유 서식이라 자동으로 모집 중이라 확정하지 않는다(원문 확인 필요).
    recruitStatus: "unknown",
    memo:
      `자동수집(플리마켓 닷컴 — 마켓 운영사들이 셀러 모집 글을 올리는 공개 게시판). 운영사 글이지만 원문 자동 확인이 안 돼 관리자 검토 대기. ` +
      `모집기간·행사일은 본문 자유 서식이라 비워 둠 — 원문에서 확인하세요.${food} 글 요약: ${body.slice(0, 400)}`,
  };
}

// ---- 2026-11-08 신설(민간 수집 4차): 센트럴 플랫폼(ucentral.co.kr, 울산 중구 관광 플랫폼) ----
// 이벤트 목록(find-event.do, 최신순)과 상세(/event/N)는 서버에서 글자로 내려오고 robots.txt가
// 전체 허용이다. 공방 수업·공연·대관 안내가 대부분이라, 제목에 부스·셀러 표현과 "모집"이 함께
// 있는(결과 발표 제외) 이벤트만 담는다. 여러 주최자가 올리는 플랫폼이라 항상 관리자 검토 대기.
const UCENTRAL_BOARD = {
  org: "센트럴 플랫폼",
  sourceOrg: "센트럴 플랫폼 이벤트(울산 중구 관광 플랫폼)",
  region: "울산",
  city: "중구",
  sourceCategory: "aggregator",
  pages: [1, 2, 3].map((p) => `https://www.ucentral.co.kr/find-event.do?sort=latest&page=${p}`),
};
function extractUcentralCards(html, pageUrl) {
  const out = [];
  const seenIds = new Set();
  for (const m of html.matchAll(/href="\/event\/(\d+)"[^>]*>([\s\S]{0,900}?)<\/a>/g)) {
    if (seenIds.has(m[1])) continue;
    const text = decodeEntities(m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    if (!text) continue;
    seenIds.add(m[1]);
    out.push({ url: new URL(`/event/${m[1]}`, pageUrl).href, text });
  }
  return out;
}
function isUcentralSellerRecruit(title) {
  return BOOTH_KEYWORD_RE.test(title) && RECRUIT_TITLE_RE.test(title) && !RESULT_TITLE_RE.test(title);
}
function parseUcentralDetail(html) {
  const lines = html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, "\n")
    .split("\n")
    .map((s) => decodeEntities(s).trim())
    .filter(Boolean);
  const title = (decodeEntities((html.match(/<meta property="og:title" content="([^"]*)"/) || [])[1] || "")).replace(/\s*-\s*센트럴 플랫폼\s*$/, "").trim();
  const after = (label) => {
    const i = lines.indexOf(label);
    return i !== -1 ? lines[i + 1] || null : null;
  };
  const placeIdx = lines.indexOf("장소");
  const place = placeIdx !== -1 ? lines.slice(placeIdx + 1, placeIdx + 6).filter((l) => !/지도보기|^,$/.test(l)).slice(0, 3).join(" ") : null;
  const status = lines.includes("모집 중") ? "모집 중" : lines.includes("종료") ? "종료" : null;
  // 설명 글은 탭 이름(이벤트 정보·공지사항·신청/취소안내)이 두 번 나온 바로 뒤에 있고, 해시태그나
  // "관리자프로필" 앞에서 끝난다(실측: event/694). 뒤쪽의 플랫폼 공통 신청/취소 안내문은 읽지 않음.
  const tabIdx = lines.reduce((acc, l, i) => (l === "신청/취소안내" ? acc.concat(i) : acc), []);
  const descStart = tabIdx.length >= 2 ? tabIdx[1] + 1 : -1;
  let desc = "";
  if (descStart !== -1) {
    const rest = lines.slice(descStart);
    const end = rest.findIndex((l) => /^#|관리자프로필|주최자의 다른 이벤트/.test(l));
    desc = rest.slice(0, end === -1 ? 25 : end).filter((l) => l !== "종료" && l !== "모집 중").join("\n");
  }
  return { title, period: after("이벤트 기간"), place, fee: after("참가비"), status, desc };
}
// "*접수방법\n- 이메일\ntaehwa209@naver.com\n-방문접수: ..."처럼 라벨 뒤 콜론 없이 여러 줄로 적힌
// 신청방법(실측: event/694) — 라벨 다음 줄부터 다음 "*" 소제목 전까지 최대 4줄만 원문 그대로 잇는다.
function ucentralApplyMethod(desc) {
  const lines = (desc || "").split("\n");
  const i = lines.findIndex((l) => /^\*?\s*(접수|신청)\s*방법\s*$/.test(l));
  if (i === -1) return null;
  const body = [];
  for (const l of lines.slice(i + 1)) {
    if (/^\*|제출\s*서류/.test(l) || body.length >= 4) break;
    body.push(l.replace(/^-\s*/, ""));
  }
  return body.length ? body.join(" ").slice(0, 120) : null;
}
function buildUcentralItem(url, d, nowIso = new Date().toISOString()) {
  const dates = parseFleamoaDates((d.period || "").replace(/(\d{1,2})\.(\d{1,2})/g, "$1/$2"), nowIso.slice(0, 10));
  const applyDates = extractDateRange(d.desc.replace(/\s+/g, " "), null);
  const cityRaw = ((d.place || "").match(/울산(?:광역)?시\s+(\S+?(?:구|군))/) || [])[1] || null;
  const city = cityRaw ? cityRaw.replace(/^울주군$/, "울주") : UCENTRAL_BOARD.city;
  return {
    id: `gh-${require("crypto").createHash("sha256").update(url).digest("base64url").slice(0, 16)}`,
    name: cleanTitle(d.title),
    region: "울산",
    city,
    sourceOrg: UCENTRAL_BOARD.sourceOrg,
    sourceCategory: UCENTRAL_BOARD.sourceCategory,
    sourceUrl: url,
    originalUrl: null,
    postedDate: null,
    applyStart: applyDates.applyStart,
    applyEnd: applyDates.applyEnd,
    festivalStart: dates.festivalStart,
    festivalEnd: dates.festivalEnd,
    applyLink: url,
    venue: d.place || null,
    boothCount: extractBoothCount(d.desc) || null,
    fee: d.fee || null,
    facilities: null,
    applyMethod: extractApplyMethod(d.desc) || ucentralApplyMethod(d.desc),
    boothType: detectBoothType(`${d.title} ${d.desc}`) || null,
    eligibility: null,
    ulsanEligible: "unknown",
    eligibilityCategory: "unknown",
    restrictedRegion: null,
    attachmentParsed: false,
    linkStatus: "ok",
    linkCheckedAt: nowIso,
    linkCheckDetail: null,
    collectedAt: nowIso,
    status: "pending",
    organizerType: "private", // 홈페이지 isOfficial() 기준값(민간). 플랫폼 구분은 sourceCategory로.
    noticeType: "review",
    recruitStatus: d.status === "종료" ? "closed" : applyDates.recruitStatus,
    memo:
      `자동수집(센트럴 플랫폼 — 울산 중구 관광 플랫폼 이벤트, 여러 주최자가 올리는 플랫폼). ` +
      `주최 측 원문을 사람이 확인하기 전이라 자동 승인하지 않고 관리자 검토 대기로 둠. ` +
      `플랫폼 표시값: ${[d.status && `상태 ${d.status}`, d.period && `이벤트 기간 ${d.period}`, d.place && `장소 ${d.place}`, d.fee && `참가비 ${d.fee}`].filter(Boolean).join(", ")}. ` +
      `안내 요약: ${d.desc.replace(/\s+/g, " ").slice(0, 200)}`,
  };
}

// 같은 행사가 여러 사이트(관공서·주최기관·모음 사이트)에 올라온 경우를 막는 중복 판정.
// 주소가 서로 달라 기존 canonicalDedupKey로는 못 거르므로, (1) 원문 링크가 기존 항목 주소와
// 같거나 (2) 정리한 행사명이 서로 포함 관계(8글자 이상)이고 행사 시작일이 같거나 한쪽이 비어
// 있을 때 중복으로 본다. 모음 사이트 항목에만 적용(기존 수집 흐름은 그대로).
function normalizeEventName(s) {
  return (s || "")
    .replace(/\[[^\]]*\]|\([^)]*\)|<[^>]*>/g, "")
    .replace(/20\d\d년?|제\s*\d+\s*회/g, "")
    .replace(/[^가-힣a-zA-Z0-9]/g, "")
    .replace(/(모집공고|모집안내|모집|공고|안내|셀러|판매자|참가자|참여자|참가팀|운영자)/g, "");
}
function normalizeLink(u) {
  return (u || "").replace(/^https?:\/\/(m\.|www\.)?/, "").replace(/\/+$/, "");
}
// 2026-12-03 추가(요청사항 — 중복 판정에 회차·장소 비교): 이름이 겹쳐도 회차 표시("5차"/"6차", "(9월)"/"12월",
// "제2회"/"제3회")가 서로 다르거나 두 장소가 전혀 겹치지 않으면 다른 행사다. 이름 비교로 찾은 후보에만 쓴다
// (원문 링크가 같으면 같은 글이므로 그대로 중복).
function eventRoundMarkers(name) {
  const s = name || "";
  const out = {};
  const month = s.match(/(\d{1,2})\s*월(?!\s*\d{1,2}\s*일)/);
  const cha = s.match(/(\d{1,3})\s*차(?![가-힣])/);
  const hoe = s.match(/제\s*(\d{1,3})\s*회/);
  if (month) out.month = +month[1];
  if (cha) out.cha = +cha[1];
  if (hoe) out.hoe = +hoe[1];
  return out;
}
function hasRoundConflict(a, b) {
  const ra = eventRoundMarkers(a);
  const rb = eventRoundMarkers(b);
  return ["month", "cha", "hoe"].some((k) => ra[k] != null && rb[k] != null && ra[k] !== rb[k]);
}
const VENUE_STOPWORD_RE = /^(부산|울산|대구|경남|경북|경상남도|경상북도|광역시|특별시|일원|일대|광장|야외|실내|앞|내|및)$/;
function hasVenueConflict(a, b) {
  if (!a || !b) return false;
  const tokens = (s) =>
    s
      .replace(/\([^)]*\)/g, " ")
      .split(/[^가-힣a-zA-Z0-9]+/)
      .map((t) => t.replace(/(시|군|구|동|읍|면)$/, ""))
      .filter((t) => t.length >= 2 && !VENUE_STOPWORD_RE.test(t) && !/^\d+$/.test(t));
  const ca = a.replace(/[^가-힣a-zA-Z0-9]/g, "");
  const cb = b.replace(/[^가-힣a-zA-Z0-9]/g, "");
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.length || !tb.length) return false;
  return !ta.some((t) => cb.includes(t)) && !tb.some((t) => ca.includes(t));
}
function findCrossSourceDuplicate(item, others) {
  const link = normalizeLink(item.originalUrl);
  const name = normalizeEventName(item.name);
  for (const o of others) {
    if (o.id === item.id) continue;
    if (link && (normalizeLink(o.sourceUrl) === link || normalizeLink(o.applyLink) === link)) return o;
    if (o.region !== item.region) continue;
    const on = normalizeEventName(o.name);
    if (name.length >= 8 && on.length >= 8 && (name.includes(on) || on.includes(name))) {
      if (hasRoundConflict(item.name, o.name) || hasVenueConflict(item.venue, o.venue)) continue;
      if (!item.festivalStart || !o.festivalStart || item.festivalStart === o.festivalStart) return o;
    }
  }
  return null;
}

// 본문에서 신청기간을 뽑아내는 3단계 폴백 — 위에서 아래로 시도하며, 먼저 성공한 패턴을
// 쓴다. 1), 2)는 시작일·마감일이 둘 다 확정될 때만 open/upcoming/closed를 계산하고,
// 3)은 마감일만 있으므로 "이미 지났는지"만 판정하며 그 전이면 "모집중"이라 단정하지
// 않고 unknown으로 남긴다(2026-10-17 신설, 날짜 표현 다양화 개선).
// 날짜 바로 앞(최대 25자, 같은 줄)에 "운영 기간"·"행사기간"·"개최 일시" 같은 행사 날짜 라벨이 있는지 — 연도 앞 "2026년 "도 허용.
// 2026-12-10 수정(요청사항 — 크리스마스 빌리지 부산 실측: "[ 행사 기간 ]" 라벨이 윗줄에 있고 다음 줄에
// "2026년 11월 26일~12월 25일"만 있어 같은 줄만 보던 예전 판정이 라벨 없음 → 모집기간으로 저장했음).
// 날짜 바로 앞(윗줄 포함 최대 60자)에서 가장 가까운 기간 라벨을 찾아 "apply"(모집·접수·신청·제출·공모 기간/기한/일정/마감)
// / "event"(운영·행사·개최·축제·영업·판매·사용·허가 기간, 일시·일정·일자) / null(라벨 없음)로 돌려준다.
// 2026-12-11 보완(실측 — 안동문화원 상가 모집 공고 본문 "「…축제」가 2026년 5월 1일부터 5월 5일(5일간)까지 개최함에 따라
// 상가 모집을…": 윗줄 제목의 "상가 모집"을 모집 라벨로 보고 행사 기간을 모집기간으로 읽었음).
//   - 날짜 범위 바로 뒤(같은 줄 15자 안)에 개최·운영·진행·열리 같은 행사 서술이 오면 행사 날짜로 본다(matchLength를 넘길 때).
//   - 기간·기한·일정·마감이 붙지 않은 "모집/접수/신청" 한 단어는 날짜 바로 앞(사이에 기호·공백만)일 때만 모집 라벨로 인정한다.
const APPLY_PERIOD_LABEL_RE = /(?:모집|접수|신청|제출|공모)\s*(기\s*간|기\s*한|일\s*정|마\s*감)?/g;
const EVENT_PERIOD_LABEL_RE =
  /(?:운영|행사|개최|축제|영업|판매|사용|허가|대회|공연|전시)\s*(?:기\s*간|일\s*시|일\s*정|일\s*자)|(?<!(?:모집|접수|신청|제출|공모)\s*)일\s*[시정자]/g;
const EVENT_VERB_AFTER_RE = /^[^\n]{0,15}?(?:개최|운영|진행|열리|열린|열립|펼쳐)/;
function periodLabelBefore(text, index, matchLength = 0) {
  if (matchLength && EVENT_VERB_AFTER_RE.test(text.slice(index + matchLength, index + matchLength + 30))) return "event";
  const before = text.slice(Math.max(0, index - 60), index).split("\n").slice(-2).join("\n");
  const all = (re) => [...before.matchAll(new RegExp(re.source, "g"))];
  const ap = all(APPLY_PERIOD_LABEL_RE)
    .filter((m) => m[1] || /^[\s:：)\]】>·•\-]*$/.test(before.slice(m.index + m[0].length)))
    .pop();
  const ev = all(EVENT_PERIOD_LABEL_RE).pop();
  if (!ap && !ev) return null;
  if (ap && (!ev || ap.index > ev.index)) return "apply";
  return "event";
}
function isEventPeriodLabeledAt(text, index) {
  return periodLabelBefore(text, index) === "event";
}
// 2026-12-10 신설(요청사항 — 서문야시장 "접수기간: 2026.  4 . 29.(수) ~ 5. 13.(수)" 미추출): 숫자와 "." 사이에 공백이
// 끼거나 "." 뒤 공백이 두 칸 이상인 날짜 표기를 "2026. 4. 29."로 맞춘 뒤 날짜 정규식에 넘긴다. 연도(4자리)로 시작하는
// 날짜와, "~"/"-" 바로 뒤의 "월. 일" 끝 날짜에만 적용해 소수점(3.5m 등) 같은 다른 숫자는 건드리지 않는다.
function normalizeDateSpacing(text) {
  return String(text || "")
    .replace(/(\d{4})[ \t]*\.[ \t]*(\d{1,2})[ \t]*\.[ \t]*(\d{1,2})(?!\d)(?:[ \t]*(\.))?/g, "$1. $2. $3$4")
    .replace(/([~\-][ \t]*)(\d{1,2})[ \t]*\.[ \t]*(\d{1,2})(?!\d)(?:[ \t]*(\.))?/g, "$1$2. $3$4");
}
// 2026-12-10 신설(요청사항 — 행사기간을 모집기간으로 저장 금지, 신규·기존 같은 기준): 저장 직전 전체 공고에 적용.
// 모집 시작·마감이 행사 시작·종료와 완전히 같으면 같은 날짜 범위를 두 칸에 넣은 것으로 보고 모집기간을 비운다
// (모집 상태는 "unknown" → 화면에서 확인 필요). 사람이 원문을 확인한 공고(somsatangManual)는 건드리지 않는다.
function validateApplyVsEventPeriods(items, today) {
  const fixed = [];
  for (const i of items) {
    if (i.somsatangManual || i.duplicateOf) continue;
    if (!i.applyStart || !i.applyEnd || i.applyStart !== i.festivalStart || i.applyEnd !== i.festivalEnd) continue;
    i.memo = `${i.memo || ""} [${today} 날짜 검증: 모집기간 ${i.applyStart}~${i.applyEnd}이 행사기간과 같아 모집기간을 비움 — 원문 확인 필요]`.trim();
    i.applyStart = null;
    i.applyEnd = null;
    if (i.recruitStatus !== "closed") i.recruitStatus = "unknown";
    fixed.push(i);
  }
  return fixed;
}
function extractDateRange(bodyText, postedDate) {
  bodyText = normalizeDateSpacing(bodyText);
  const out = { applyStart: null, applyEnd: null, recruitStatus: "unknown" };
  const today = new Date();
  // 2026-10-22: 연도 없는 "O월 O일" 날짜를 해석할 기준점 — 목록에서 못 가져왔으면
  // 본문의 "등록일" 표기, 그마저 없으면 공고문 자체에 박힌 "YYYY년 M월 D일" 표기까지
  // 순서대로 찾는다. 셋 다 없으면 null — 이 경우 아래 kmd 관련 분기들은 전부
  // 추측하지 않고 그대로 통과한다(최종적으로 "확인 필요"로 남음).
  const referenceDate = postedDate || extractPostedDateFromBody(bodyText) || extractSelfDeclaredNoticeDate(bodyText);

  // 2026-11-08: 라벨이 명확한 "접수기간: 공고일 ~ 마감일"을 가장 먼저 확인(위 applyAnnouncePeriod 참고).
  if (applyAnnouncePeriod(bodyText, postedDate, referenceDate, out, today)) return out;

  const rangeMatch = bodyText.match(DATE_RANGE_RE);
  if (rangeMatch) {
    const start = parseKoDate(rangeMatch[1]);
    const end = parseKoDate(rangeMatch[2]);
    if (start && end) {
      // 2026-10-22 수정: 원문 구분자("." 등)를 그대로 두면 "2026.8.30" 같은 값이 나와
      // 프런트엔드의 new Date(s+"T00:00:00") 파싱이 깨짐(Invalid Date -> 조용히 "확인
      // 필요"로만 보임, 실측으로 발견) — 항상 YYYY-MM-DD로 통일한다.
      out.applyStart = normalizePostedDate(rangeMatch[1]);
      out.applyEnd = normalizePostedDate(rangeMatch[2]);
      out.recruitStatus = today < start ? "upcoming" : today > end ? "closed" : "open";
      return out;
    }
  }

  // 2026-11-03 신설: "서류제출 기간: 2026. 10. 23.(금)~11. 6.(금)"처럼 끝 날짜에 연도가 없는
  // 라벨형 모집기간을 먼저 찾는다. 이게 없으면 아래 "O월 O일~O월 O일" 패턴이 본문에서
  // 먼저 나오는 행사기간을 모집기간으로 잘못 잡는 사례가 있었음(울산 크리스마스 마켓 공고 실측).
  {
    const labeledRe = new RegExp(LABELED_DATE_RANGE_RE.source, "g");
    let lm;
    while ((lm = labeledRe.exec(bodyText))) {
      const label = lm[1].replace(/\s+/g, "");
      if (!/모집|접수|신청|제출/.test(label)) continue;
      const [, , y, mo, d, ey, emo, ed] = lm;
      let endYear = ey ? +ey : +y;
      const endMonth = emo || mo;
      const start = new Date(Date.UTC(+y, +mo - 1, +d));
      let end = new Date(Date.UTC(endYear, +endMonth - 1, +ed));
      if (!ey && end < start) {
        endYear += 1;
        end = new Date(Date.UTC(endYear, +endMonth - 1, +ed));
      }
      if (isNaN(start) || isNaN(end) || end < start) continue;
      out.applyStart = `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
      out.applyEnd = `${endYear}-${String(endMonth).padStart(2, "0")}-${String(ed).padStart(2, "0")}`;
      out.recruitStatus = today < start ? "upcoming" : today > end ? "closed" : "open";
      return out;
    }
  }

  // 2026-12-10 수정(실측 — 진주남강유등축제 "운영 기간 : 2026년 10월 3일 ~ 10월 18일"이 모집기간으로 저장됨): 라벨 없는
  // "O월 O일 ~ O월 O일"은 바로 앞에 운영·행사·개최 기간 라벨이 붙어 있으면 행사 날짜이므로 모집기간 후보에서 뺀다.
  // 2026-12-10 강화(요청사항 — 모집기간 추정 금지): 이 범위는 모집·접수·신청 라벨이 바로 앞(윗줄 포함)에 있을 때만
  // 모집기간으로 인정한다. 라벨이 없거나 행사·운영 라벨이면 건너뛰고, 끝까지 못 찾으면 모집기간을 비워 "확인 필요"로 둔다.
  const kmdMatch = [...bodyText.matchAll(new RegExp(KOREAN_MONTH_DAY_RANGE_RE.source, "g"))].find((m) => periodLabelBefore(bodyText, m.index, m[0].length) === "apply") || null;
  if (kmdMatch) {
    const start = resolveYearlessMonthDay(kmdMatch[1], kmdMatch[2], referenceDate);
    const end = resolveYearlessMonthDay(kmdMatch[3], kmdMatch[4], referenceDate);
    if (start && end && end >= start) {
      out.applyStart = `${start.getUTCFullYear()}-${String(kmdMatch[1]).padStart(2, "0")}-${String(kmdMatch[2]).padStart(2, "0")}`;
      out.applyEnd = `${end.getUTCFullYear()}-${String(kmdMatch[3]).padStart(2, "0")}-${String(kmdMatch[4]).padStart(2, "0")}`;
      out.recruitStatus = today < start ? "upcoming" : today > end ? "closed" : "open";
      return out;
    }
  }

  const numericMdMatch = bodyText.match(NUMERIC_MONTH_DAY_RANGE_RE);
  if (numericMdMatch) {
    const start = resolveYearlessMonthDay(numericMdMatch[1], numericMdMatch[2], referenceDate);
    const end = resolveYearlessMonthDay(numericMdMatch[3], numericMdMatch[4], referenceDate);
    if (start && end && end >= start) {
      out.applyStart = `${start.getUTCFullYear()}-${String(numericMdMatch[1]).padStart(2, "0")}-${String(numericMdMatch[2]).padStart(2, "0")}`;
      out.applyEnd = `${end.getUTCFullYear()}-${String(numericMdMatch[3]).padStart(2, "0")}-${String(numericMdMatch[4]).padStart(2, "0")}`;
      out.recruitStatus = today < start ? "upcoming" : today > end ? "closed" : "open";
      return out;
    }
  }

  // 2026-12-03 신설(부산 사회적경제지원센터 실측 "신청기간 : 2026. 11. 25.(수) ~ 모집마감 시까지"): 마감일 없이
  // 선착순·모집마감·예산 소진 때까지 받는 공고 — 시작일만 기록하고 마감일은 추측하지 않는다(모집 상태도 unknown).
  const untilFilled = bodyText.match(APPLY_UNTIL_FILLED_RE);
  if (untilFilled) {
    out.applyStart = normalizePostedDate(untilFilled[1]);
    return out;
  }

  // 2026-12-03 수정(상주 경천섬 푸드트럭 존 실측 — "사용수익 허가 기간: 2027. 1. 1. ~ 2027. 11. 30.까지"를 신청 마감으로
  // 읽어 내년 11월까지 모집중으로 보였음): 라벨 없이 "날짜+까지"만으로 잡힌 후보는 바로 앞에 신청·접수가 아닌 기간
  // 이름(허가·사용·영업·운영·행사·계약·임대 등 기간)이 있으면 건너뛰고 다음 후보를 본다. 라벨 붙은 "접수 마감"은 그대로.
  // 기간 이름 뒤에 접수·신청 등의 말이 다시 나오면("운영기간 …까지 운영하며 접수는 2026.12.20.까지") 그 날짜는 신청 마감이다.
  const isOtherPeriodDate = (m) => {
    if (!m[2]) return false;
    const before = bodyText.slice(Math.max(0, m.index - 40), m.index);
    const label = [...before.matchAll(new RegExp(NON_APPLY_PERIOD_BEFORE_RE.source, "g"))].pop();
    return Boolean(label) && !/(접수|신청|모집|제출|마감)/.test(before.slice(label.index + label[0].length));
  };
  const deadlineMatch = [...bodyText.matchAll(new RegExp(DATE_DEADLINE_ONLY_RE.source, "g"))].find((m) => !isOtherPeriodDate(m));
  if (deadlineMatch) {
    const raw = deadlineMatch[1] || deadlineMatch[2] || deadlineMatch[3];
    const end = parseKoDate(raw);
    if (end) {
      out.applyEnd = normalizePostedDate(raw); // 형식 통일(위 DATE_RANGE_RE와 같은 이유)
      // 시작일을 모르므로 "이미 마감됐는지"만 확정하고, 안 지났으면 모집중이라 단정하지
      // 않고 unknown 유지.
      out.recruitStatus = today > end ? "closed" : "unknown";
      return out;
    }
  }

  const kmdDeadlineMatch = bodyText.match(KOREAN_MONTH_DAY_DEADLINE_RE);
  if (kmdDeadlineMatch) {
    const end = resolveYearlessMonthDay(kmdDeadlineMatch[1], kmdDeadlineMatch[2], referenceDate);
    if (end) {
      out.applyEnd = `${end.getUTCFullYear()}-${String(kmdDeadlineMatch[1]).padStart(2, "0")}-${String(kmdDeadlineMatch[2]).padStart(2, "0")}`;
      out.recruitStatus = today > end ? "closed" : "unknown";
      return out;
    }
  }

  // 2026-10-21 추가: "접수기간: 공고일 ~ M.D" 형태(경주 사례로 실측) — 시작일을 "공고일"
  // 이라는 말로만 표현해 위 패턴들이 못 잡던 경우. 공고가 이미 게시됐다는 사실 자체가
  // "모집이 시작됐다"는 근거이지만, 그 시작일이 정확히 언제인지는 게시판에서 postedDate를
  // 캡처했을 때만 안다 — postedDate가 없으면 시작일을 비워두고(확인 필요 유지),
  // "이미 마감됐는지"만 판정한다(2026-10-22 수정: postedDate 없이 "open"이라 단정하던
  // 이전 동작은 "신청 시작일을 확인할 수 있는 항목만 모집중으로 분류" 요구사항과
  // 어긋나서 더 엄격하게 고침).
  applyAnnouncePeriod(bodyText, postedDate, referenceDate, out, today);

  return out;
}

// "모집/접수/신청 기간: 공고일 ~ 마감일" 처리(기존 extractDateRange 맨 끝 분기를 함수로 뺌).
// 2026-11-08: extractDateRange 맨 앞에서도 호출한다 — 이 표현은 라벨이 명확한 모집기간인데,
// 기존에는 본문에 먼저 나오는 행사기간 범위(DATE_RANGE_RE)가 모집기간으로 잘못 잡혔음
// (울산고래축제 플리마켓 공고 실측: 모집 2026-10-15~10-18로 잘못 기록될 뻔함).
function applyAnnouncePeriod(bodyText, postedDate, referenceDate, out, today) {
  const announceMatch = bodyText.match(APPLY_PERIOD_ANNOUNCE_RE);
  if (!announceMatch) return false;
  const endYearRaw = announceMatch[1] || announceMatch[4];
  const endMonth = announceMatch[2] || announceMatch[5];
  const endDay = announceMatch[3] || announceMatch[6];
  // 2026-10-22 수정: 연도가 본문에 명시되지 않은 경우, 실행 시점 연도를 쓰던 것을
  // referenceDate(공고 게시일) 기준 보정으로 바꿈 — 위 kmd 분기들과 같은 이유.
  const end = endYearRaw
    ? parseKoMonthDay(endMonth, endDay, +endYearRaw)
    : resolveYearlessMonthDay(endMonth, endDay, referenceDate);
  if (!end) return false;
  out.applyStart = normalizePostedDate(postedDate) || extractSelfDeclaredNoticeDate(bodyText);
  out.applyEnd = `${end.getUTCFullYear()}-${String(endMonth).padStart(2, "0")}-${String(endDay).padStart(2, "0")}`;
  if (today > end) {
    out.recruitStatus = "closed";
  } else if (out.applyStart) {
    out.recruitStatus = "open";
  } else {
    out.recruitStatus = "unknown";
  }
  return true;
}

// 관외(타지역) 사업자 참가 가능 여부 판정 (2026-10-17 신설). boardRegion은 게시판이
// 속한 지역(예: "경북"/"경남") — 그 게시판 자체가 "울산"이면 "관내"가 곧 울산이므로,
// "관내만 가능"이라는 문구가 오히려 울산 사업자에겐 유리하다는 점을 반영한다.
// 2026-10-21: "전국 업체 참가 가능 / 지역 업체 한정(+제한 지역명) / 참가 자격 확인 필요"
// 3분류를 eligibilityCategory/restrictedRegion으로 새로 추가(기존 ulsanEligible은 그대로
// 둬서 울산 우선 확인 기능 등 기존 동작을 깨지 않음). "행사 개최 지역"과 "참가업체 사업장
// 소재지 제한"을 혼동하지 않도록, 지역명은 반드시 "~에 사업장을 둔/관내~" 류 참가자격
// 문구에서만 뽑고, 게시판 자체의 region(개최 지역)에서는 절대 추론하지 않는다.
function detectEligibility(bodyText, boardRegion) {
  if (!bodyText) {
    return { eligibility: null, ulsanEligible: "unknown", eligibilityCategory: "unknown", restrictedRegion: null };
  }
  const outsideOk = ELIGIBILITY_OUTSIDE_OK_RE.exec(bodyText);
  const outsideNo = ELIGIBILITY_OUTSIDE_NO_RE.exec(bodyText);
  const localBiz = findLocalBizEligibility(bodyText);

  if (outsideOk && !outsideNo) {
    return {
      eligibility: outsideOk[0].replace(/\s+/g, " "),
      ulsanEligible: "yes",
      eligibilityCategory: "nationwide",
      restrictedRegion: null,
    };
  }
  if (outsideNo && !outsideOk) {
    const quote = outsideNo[0].replace(/\s+/g, " ");
    const regionMatch = /([가-힣]{2,6}(?:시|군|구))에\s*(?:주소를\s*둔|소재한|거주하는)/.exec(bodyText);
    return {
      eligibility: quote,
      ulsanEligible: boardRegion === "울산" ? "yes" : "no",
      eligibilityCategory: "local_only",
      restrictedRegion: regionMatch ? regionMatch[1] : null,
    };
  }
  // 2026-10-21 추가: "OO시에 사업장을 둔/두고" — "만"/"한정" 같은 명시적 단어는 없지만
  // 특정 지자체를 참가 전제조건으로 못박아 실질적으로 관내 한정인 경우(경주 사례로 실측
  // 확인). outsideOk/outsideNo가 둘 다 안 걸렸을 때만 보는 마지막 폴백.
  if (localBiz && !outsideOk) {
    return {
      eligibility: localBiz[0].replace(/\s+/g, " ").trim(),
      ulsanEligible: boardRegion === "울산" ? "yes" : "no",
      eligibilityCategory: "local_only",
      restrictedRegion: localBiz.slice(1).find(Boolean),
    };
  }
  // 근거 문구가 없거나 모순되게 여러 패턴이 동시에 매치되면 — 추측하지 않고 unknown 유지
  return { eligibility: null, ulsanEligible: "unknown", eligibilityCategory: "unknown", restrictedRegion: null };
}

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

// 2026-12-01 신설: 사이트 공통 메뉴 링크(<a>…</a>) 제거 — 부스 키워드 판정용. 메뉴 항목은 게시판 목록·
// 콘텐츠 페이지(list.do / contents.do / index.xxx?menuCd= / sublink.do / 영도 .web 메뉴)로 가고, 게시글 본문
// 속 링크(첨부파일 다운로드·신청 페이지 등)는 이런 주소가 아니다(사하·연제 실측).
const NAV_LINK_HREF_RE = /\/(?:list|contents)\.do(?:[?#]|$)|\/sublink\.do(?:[?#]|$)|\/index\.[a-z]+\?(?:[^"]*&)?menuCd=|^\/[\d/]+\.web$/i;
function removeNavLinks(html) {
  return html.replace(/<a\s[^>]*href="([^"]*)"[^>]*>[\s\S]*?<\/a>/gi, (whole, href) =>
    NAV_LINK_HREF_RE.test(href.replace(/&amp;/g, "&")) ? " " : whole
  );
}

// 2026-10-21 신설: 위 stripHtml()은 날짜/자격 판정용으로 전부 공백 한 줄로 뭉개는데,
// "행사명 : ... / 행사장소 : ... / 모집규모 : ..." 처럼 한 줄에 한 항목인 공고는 줄바꿈이
// 없어지면 값이 다음 항목까지 전부 삼켜버리는 문제가 실측으로 확인됨(경주 사례). 신규
// 상세필드(행사명/장소/모집규모/참가비/신청방법) 추출에만 쓰는 별도 버전으로, <br>·블록
// 종료태그를 줄바꿈으로 바꿔서 "한 줄 = 한 항목" 구조를 보존한다. 기존 stripHtml()은
// 그대로 둬서(날짜·자격판정 등 기존 50여개 기관에서 이미 검증된 동작) 회귀 위험이 없다.
function stripHtmlPreserveLines(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|dd|dt|tr|td|th|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

// ---- 2026-10-21 신설, 2026-10-22 HWPX·HWP 추가: 공식 첨부파일(PDF·HWPX·HWP) 분석 ----
// 비용 조사 결과(사용자 승인 완료): pdf-parse는 무료 오픈소스라 외부 API 호출/비용이
// 전혀 없음. .hwpx(2014년 이후 신형, ZIP+XML 컨테이너)는 Node 내장 zlib만으로 직접
// 풀어 읽는다. .hwp(구 바이너리, ~2014년 이전)는 "무료 파서가 없다"고 판단해 오랫동안
// 미지원이었으나, 2026-10-22 재검증 요청으로 실제 가능함을 확인 — CFBF(옛 MS
// Office와 같은 복합 바이너리 컨테이너) + HWP5 본문 레코드 구조를 직접 파싱하는
// 전용 코드를 새로 작성해 외부 라이브러리 없이 지원한다(아래 parseCFBF/
// extractHwp5BodyText 참고, 2026 울산옹기축제 플리마켓 모집 공고 실제 .hwp 파일로
// 텍스트 추출 결과가 공식 모집기간·참가비·신청방법과 정확히 일치함을 실측 검증함).
const DIRECT_ATTACHMENT_LINK_RE = /<a[^>]+href="([^"]+\.(pdf|hwpx|hwp))"[^>]*>/gi;
// 2026-10-22 신설: 그누보드5 계열(이 프로젝트에서 이미 여러 재단·소규모 기관 사이트가
// 쓰는 것으로 확인된 CMS)은 다운로드 링크가 "bbs/download.php?...&nonce=..." 형태라
// href에 확장자가 없고, 파일명은 링크 "텍스트"에만 있음(울주문화재단 실측 확인) — 이
// 경우를 위한 보조 패턴. href 기반으로 못 찾았을 때만 보조로 쓴다.
// href가 "#..." 같은 페이지 내 앵커(클릭은 onclick의 JS가 처리)인 경우는 실제
// 다운로드 URL이 아니므로 제외 — 영주시청·경주시청(openDownloadFiles 계열)이 바로
// 이런 구조라, 이 규칙이 없으면 onclick을 무시하고 쓸모없는 "#downFiles_NNN"을
// 다운로드 URL로 잘못 채택해 더 구체적인 OPENDOWNLOADFILES_RE 분기까지 못 갔음
// (영주시청 자원재활용 한마당 모집 공고 실측으로 발견).
// 2026-12-13 보완(실측 — 창원시 누리집 첨부 링크 글자가 "공고문.pdf(561.2 KB)"처럼 파일 크기를 덧붙여 확장자 뒤에서 끝나지 않아 못 읽었음):
// 확장자 뒤 "(숫자 KB/MB)" 크기 표기는 허용한다(이름 묶음에는 넣지 않음).
const ATTACHMENT_TEXT_LINK_RE = /<a[^>]+href="([^"#][^"]*)"[^>]*>\s*([^<]{1,200}?\.(pdf|hwpx|hwp))\s*(?:\(\s*[\d.,]+\s*[KMG]?B\s*\))?\s*<\/a>/gi;
// eminwon(경주 등 NTIS 계열 게시판)의 첨부파일은 onclick="goDownLoad('표시이름','저장이름',
// '경로',파일ID)"로 다운로드되고, 실제 다운로드 URL은 그 사이트의 외부 js(utility.js)에
// 박혀 있는 "eminwon.<도메인>/emwp/jsp/ofr/FileDown.jsp?..." 패턴으로 역추적해 확인함
// (경주 윈터포차라이트 PDF를 실제로 받아 pdf-parse로 100% 정확하게 읽어냄 — 비용 보고
// 단계에서 실측 검증 완료).
// 2026-10-23 수정: 북구청 eminwon(헤드리스 브라우저로 렌더링해 실측)은 같은
// goDownLoad() 함수를 인자 3개(파일ID 없이)로만 호출함 — 기존 4번째 숫자 인자를
// 선택적으로 바꿔 두 형태 모두 잡음(URL 조립에는 원래부터 1~3번째 인자만 씀).
// 2026-12-11: 포항시 누리집 고시공고(www.pohang.go.kr/portal/saeol/gosi)는 같은 eminwon FileDown.jsp를 쓰지만 함수 이름이
// goDownload(소문자 l)라 대소문자를 모두 받는다(실측 — 해병대문화축제 플리마켓 부스 모집 공고 hwpx).
const GODOWNLOAD_RE = /goDown[Ll]oad\('([^']+)'\s*,\s*'([^']+)'\s*,\s*'([^']+)'(?:\s*,\s*\d+)?\)/g;
// 2026-10-22 신설: 영주시청·경주시청이 공유하는 CMS(같은 /design/common/js/utility.js)
// 계열은 onclick="openDownloadFiles(파일ID)"로 다운로드하고, 실제 다운로드 URL은
// utility.js에 박혀 있는 "/programs/board/download.do?parm_file_uid=<파일ID>" 패턴
// (실측 확인 — 쿠키·Referer 불필요, goDownLoad와 달리 훨씬 단순함). 파일명은 같은
// <a> 태그의 title 속성("...파일명.ext 다운로드")에 있음.
const OPENDOWNLOADFILES_RE =
  /<a[^>]*onclick="openDownloadFiles\((\d+)[^)]*\)[^"]*"[^>]*title="([^"]+?\.(hwp|hwpx|pdf))\s*다운로드"/gi;
// 2026-10-23 신설: 울산 중구청(board/view.ulsan 계열) 첨부파일 — href는 바로
// "/board/download.ulsan?...&fileSid=N" 형태라 쿠키·Referer 없이 그대로 받을 수
// 있지만(실측 확인), 파일명이 <a> 안의 <img> 다음 <span>에 있어(사이에 태그가
// 끼어 있음) 기존 ATTACHMENT_TEXT_LINK_RE([^<]+ 로 텍스트만 찾음)가 못 잡음.
const JUNGGU_FILE_RE =
  /<a href="(\/board\/download\.ulsan\?[^"]+)"[^>]*class="file"[^>]*>[\s\S]{0,150}?<span>([^<]+\.(pdf|hwpx|hwp))/gi;
// 2026-10-23 신설: 울산쇠부리축제(soeburi.org, XpressEngine) 첨부파일 — 다운로드
// href가 "...act=procFileDownload..." 형태(확장자로 끝나지 않음)라 DIRECT_ATTACHMENT_
// LINK_RE가 못 잡고, 파일명 뒤에 "<span class=\"fileSize\">...</span>"가 바로 붙어 있어
// (사이에 태그가 끼어 있음) ATTACHMENT_TEXT_LINK_RE([^<]+뒤에 곧장 </a>를 요구)도 못
// 잡는다(실측 확인). 또한 이 사이트는 "첨부"가 아니라 "붙임"이라는 글자를 쓰므로
// 2000자 스코핑도 적용되지 않음(아래 extractAttachmentPdfUrls의 attachIdx 계산에서
// 둘 다 안 걸려 전체 html을 보게 됨 — 의도한 동작).
// 2026-11-08 신설: 울산시청 게시판 첨부 — <a onclick="HHBbs.EncDownFile('/u','게시판ID','파일ID','순번')">
// <img ...>파일명.pdf (크기)</a>. 실제 다운로드 주소는 /u/enc/media/bbsFileDown.do?bbsId=&atchFileId=&fileSn=
// (실측: 2026 울산공업축제 푸드트럭 모집 공고 PDF를 이 주소로 받아 확인, 로그인 불필요).
const ULSAN_CITY_FILE_RE =
  /HHBbs\.EncDownFile\('([^']*)',\s*'([^']+)',\s*'([^']+)',\s*'([^']+)'\)[^>]*>[\s\S]{0,300}?([^<>]+?\.(?:pdf|hwpx|hwp))\s*(?:\([^)]*\))?\s*<\/a>/gi;
const MADUHEE_FILE_RE =/href='(download\.php\?db=notice_2013[^']*?&name=([^']+?\.(?:pdf|hwpx|hwp)))'/gi;
// 2026-11-11 신설: 울산시설공단(uic.or.kr) 첨부파일 — onclick="fn_egov_downFile('암호화ID')" 뒤에
// 파일명이 오는 형식. 실측: /cmm/fms/FileDownNotice.do?atchFileId=ID 를 GET으로 받으면 원본
// .hwpx가 그대로 내려옴(HTTP 200). 다른 사이트 동작이 바뀌지 않도록 uic.or.kr에서만 쓴다.
const UIC_FILE_RE =
  /fn_egov_downFile\('([^']+)'\)[^>]*>\s*(?:\d+\.\s*)?([^<]{1,200}?\.(?:pdf|hwpx|hwp))/gi;
// 2026-12-01 신설: 전자정부프레임워크 2인자 첨부(부산 연제구 실측) — extractAttachmentPdfUrls 참고.
const EGOV_DOWNFILE2_RE =
  /fn_egov_downFile\('([^']+)',\s*'([^']+)'\)[^>]*>\s*(?:<span>)?\s*([^<]{1,200}?\.(?:pdf|hwpx|hwp))/gi;
const SOEBURI_FILE_RE =
  /<a href="([^"]*act=procFileDownload[^"]*)"[^>]*>\s*(?:\[[^\]]*\]\s*)?([^<]{1,200}?\.(pdf|hwpx|hwp))/gi;

function attachmentKindOf(filename) {
  if (/\.hwpx$/i.test(filename)) return "hwpx";
  if (/\.hwp$/i.test(filename)) return "hwp";
  if (/\.pdf$/i.test(filename)) return "pdf";
  return null;
}

// 반환값이 과거엔 URL 문자열 배열이었는데, 이제 형식(pdf/hwpx/hwp)별로 다른 방식으로
// 받아와야 해서 {url, kind} 객체 배열로 바꿈 — 유일한 호출부(fetchAttachmentPdfText)도
// 같이 수정함.
function extractAttachmentPdfUrls(html, pageUrl) {
  const out = [];
  let m;
  // 2026-10-22 수정: 본문과 무관한 사이드바/메뉴의 .pdf 링크(실측 사례: 울주군청
  // 통합검색 게시판에서 "덕신온마켓 셀러모집" 글을 열었는데, 사이드바 메뉴의 "사회
  // 복지시설현황" PDF가 첨부파일로 잘못 잡힘 — 그 글에는 실제로 PDF 첨부가 없고 포스터
  // 이미지(.png)만 있었음)를 막기 위해, "첨부"라는 글자가 있으면 그 지점 이후에서만
  // PDF 링크를 찾는다("첨부파일" 영역은 보통 본문 뒤쪽에 있고, 사이드바/메뉴는 그 앞에
  // 있는 경우가 많음). "첨부" 글자 자체가 없는 페이지(예: eminwon 계열)는 기존처럼
  // 전체 HTML에서 찾아 기존 동작을 그대로 유지한다.
  // "첨부"가 여러 번 나올 수 있어(실측: 울주군청 페이지는 본문 첨부파일 영역과 전혀
  // 무관한 꼬리말/위젯에도 같은 글자가 또 나옴) 첫 등장 지점부터 끝까지가 아니라, 실제
  // 첨부파일 목록이 보통 들어가는 2000자 이내로만 범위를 좁힌다.
  // 2026-10-23 수정: 중구청(junggu.ulsan.kr)은 실제 첨부파일 영역(class="file_wrap")이
  // 본문보다 먼저 나오고, 본문 안의 "첨부파일을 참고하시기 바랍니다" 같은 안내 문구가
  // 오히려 더 나중에 나와 "첨부"의 첫 등장 지점만 보면 실제 첨부 영역을 지나쳐버림
  // (실측 확인). "첨부"와 "file_wrap"(또는 class="file") 중 더 앞쪽에 있는 지점을
  // 기준으로 삼아 이런 순서 역전에도 영역을 놓치지 않게 한다.
  const attachKeywordIdx = html.indexOf("첨부");
  // 2026-12-13 보완(실측 — 사천시청 공지 상세: "첨부" 글자·file 클래스가 없어 전체 HTML에서 찾다가 사이드바 민원서식(.hwp)을
  // 첨부로 읽었고, 실제 첨부 목록(class="attach1")의 공고 안내문은 못 읽었음): attach1 목록 영역도 첨부 영역 표시로 본다.
  const fileWrapIdx = html.search(/class="file(_wrap|_zone|")|class="attach1"/);
  const candidates = [attachKeywordIdx, fileWrapIdx].filter((i) => i !== -1);
  const attachIdx = candidates.length ? Math.min(...candidates) : -1;
  // 2026-12-11 보완(실측 — 비짓부산 별바다부산 나이트마켓 공고: 본문 "첨부된 신청서 작성 후"의 "첨부"가 먼저 나오고, 실제 첨부
  // 목록(class="view_attach")은 카드뉴스 이미지 3개 뒤에 공고문 PDF가 있어 2000자 범위 밖으로 밀렸음): 첨부 목록 영역 표시
  // (view_attach·file_down)가 있으면 그 지점부터 2000자도 함께 본다(기존 범위는 그대로 유지).
  const listIdx = html.search(/class="(?:view_attach|file_down|attach1)"/);
  const extraFrom = listIdx !== -1 ? Math.max(listIdx, attachIdx + 2000) : -1;
  const searchHtml =
    attachIdx !== -1
      ? html.slice(attachIdx, attachIdx + 2000) + (extraFrom !== -1 && extraFrom < listIdx + 4000 ? html.slice(extraFrom, listIdx + 4000) : "")
      : html;
  // 2026-12-11: 2개만 읽으므로 조건이 적힌 공고문·모집요강을 먼저, 신청서·양식·서식은 뒤로 보낸다(같은 순위는 원래 순서 유지).
  const rank = (n) => (/공고|모집\s*요강|안내/.test(n) ? 0 : /신청서|양식|서식|동의서/.test(n) ? 2 : 1);
  const direct = new RegExp(DIRECT_ATTACHMENT_LINK_RE.source, "gi");
  while ((m = direct.exec(searchHtml))) {
    try {
      const href = decodeEntities(m[1]);
      let name = href;
      try {
        name = decodeURIComponent(href.replace(/\+/g, " "));
      } catch {
        /* 잘못된 % 표기 — 원래 문자열로 순위만 매긴다 */
      }
      out.push({ url: new URL(href, pageUrl).href, kind: attachmentKindOf(m[1]), name });
    } catch {
      /* ignore malformed href */
    }
  }
  // 2026-12-13(실측 — 사천시청: [공연·체험·판매 신청서, 참가 안내] 순서라 앞 2개 신청서만 읽힘): 확장자가 href에 있는 링크도
  // 아래 파일 이름 링크와 같은 순위(공고·안내 먼저, 신청서·양식 뒤)로 정렬한다. 같은 순위는 원래 순서 유지.
  if (out.length) return out.sort((a, b) => rank(a.name) - rank(b.name)).slice(0, 2).map(({ url, kind }) => ({ url, kind }));

  const textLink = new RegExp(ATTACHMENT_TEXT_LINK_RE.source, "gi");
  const named = [];
  while ((m = textLink.exec(searchHtml))) {
    try {
      named.push({ url: new URL(decodeEntities(m[1]), pageUrl).href, kind: attachmentKindOf(m[2]), name: m[2] });
    } catch {
      /* ignore malformed href */
    }
  }
  named.sort((a, b) => rank(a.name) - rank(b.name));
  for (const a of named) out.push({ url: a.url, kind: a.kind });
  if (out.length) return out.slice(0, 2);

  const openDl = new RegExp(OPENDOWNLOADFILES_RE.source, "gi");
  while ((m = openDl.exec(searchHtml))) {
    const kind = attachmentKindOf(m[2]);
    if (!kind) continue;
    try {
      const origin = new URL(pageUrl).origin;
      out.push({ url: `${origin}/programs/board/download.do?parm_file_uid=${m[1]}`, kind });
    } catch {
      /* ignore */
    }
  }
  if (out.length) return out.slice(0, 2);

  const jungguFile = new RegExp(JUNGGU_FILE_RE.source, "gi");
  while ((m = jungguFile.exec(searchHtml))) {
    const kind = attachmentKindOf(m[2]);
    if (!kind) continue;
    try {
      out.push({ url: new URL(decodeEntities(m[1]), pageUrl).href, kind });
    } catch {
      /* ignore */
    }
  }
  if (out.length) return out.slice(0, 2);

  const soeburiFile = new RegExp(SOEBURI_FILE_RE.source, "gi");
  while ((m = soeburiFile.exec(searchHtml))) {
    const kind = attachmentKindOf(m[2]);
    if (!kind) continue;
    try {
      out.push({ url: new URL(decodeEntities(m[1]), pageUrl).href, kind });
    } catch {
      /* ignore */
    }
  }
  if (out.length) return out.slice(0, 2);

  // 2026-11-08 신설: 태화강마두희축제(ulsanmaduhee.co.kr) 첨부파일 — href를 작은따옴표로
  // 감싸고 파일명이 링크 글자가 아니라 주소의 name= 값에만 있어 위 패턴들이 못 잡음
  // (실측: 체험부스 모집 .hwp, 치맥페스티벌 음식부스 모집 공고문 .hwpx). 패턴이
  // "download.php?db=notice_2013"로 매우 구체적이라 전체 html에서 찾는다.
  // 2026-11-08 신설: 울산시청 게시판 첨부(위 ULSAN_CITY_FILE_RE 참고) — 호출 형태가 매우 구체적이라 전체 html에서 찾음.
  const cityFile = new RegExp(ULSAN_CITY_FILE_RE.source, "gi");
  while ((m = cityFile.exec(html))) {
    const kind = attachmentKindOf(m[5].trim());
    if (!kind) continue;
    try {
      const origin = new URL(pageUrl).origin;
      const url =
        `${origin}${m[1]}/enc/media/bbsFileDown.do?bbsId=${encodeURIComponent(m[2])}` +
        `&atchFileId=${encodeURIComponent(m[3])}&fileSn=${encodeURIComponent(m[4])}`;
      out.push({ url, kind });
    } catch {
      /* ignore */
    }
  }
  if (out.length) return out.slice(0, 2);

  let pageHost = "";
  try {
    pageHost = new URL(pageUrl).hostname;
  } catch {
    /* ignore */
  }
  if (/(^|\.)uic\.or\.kr$/.test(pageHost)) {
    const uicFile = new RegExp(UIC_FILE_RE.source, "gi");
    while ((m = uicFile.exec(html))) {
      const kind = attachmentKindOf(m[2]);
      if (!kind) continue;
      out.push({ url: `https://www.uic.or.kr/cmm/fms/FileDownNotice.do?atchFileId=${m[1]}`, kind });
    }
    if (out.length) return out.slice(0, 2);
  }

  // 2026-12-01 신설(요청사항 — 부산 연제구 hwpx 첨부 미분석): 표준 전자정부프레임워크 2인자 형식
  // onclick="fn_egov_downFile('ID','순번')" 뒤 <span>파일명</span>. 실측: 같은 사이트의
  // /cmm/fms/FileDown.do?atchFileId=ID&fileSn=순번 을 GET으로 받으면 원본 .hwpx가 그대로 내려옴(HTTP 200).
  // 위 uic.or.kr 1인자 형식과는 겹치지 않는다.
  const egovFile = new RegExp(EGOV_DOWNFILE2_RE.source, "gi");
  while ((m = egovFile.exec(html))) {
    const kind = attachmentKindOf(m[3].trim());
    if (!kind) continue;
    try {
      const origin = new URL(pageUrl).origin;
      out.push({ url: `${origin}/cmm/fms/FileDown.do?atchFileId=${encodeURIComponent(m[1])}&fileSn=${encodeURIComponent(m[2])}`, kind });
    } catch {
      /* ignore */
    }
  }
  if (out.length) return out.slice(0, 2);

  const maduheeFile = new RegExp(MADUHEE_FILE_RE.source, "gi");
  while ((m = maduheeFile.exec(html))) {
    const kind = attachmentKindOf(m[2]);
    if (!kind) continue;
    try {
      out.push({ url: new URL(decodeEntities(m[1]), pageUrl).href, kind });
    } catch {
      /* ignore */
    }
  }
  if (out.length) return out.slice(0, 2);

  // 2026-10-23 수정: eminwon 상세 페이지는 goDownLoad() 함수 "정의"(실제 데이터가
  // 아닌 코드) 안에 "첨부"라는 글자가 먼저 나오고, 실제 호출(실제 파일명)은 그보다
  // 수천 자 뒤에 있어(실측: 북구청 id=45217 — "첨부" 1773번째 글자, 실제 호출은
  // 8041번째 글자) 위 2000자 윈도(searchHtml)로는 못 찾는다. GODOWNLOAD_RE는 이
  // 함수 호출 형태 자체가 매우 구체적(파일명 3~4개 인자)이라 다른 영역에서 우연히
  // 매칭될 위험이 거의 없으므로, 이 패턴만 전체 html에서 찾는다(다른 패턴들의 2000자
  // 스코핑 동작은 그대로 유지 — 회귀 위험 없음).
  const godown = new RegExp(GODOWNLOAD_RE.source, "g");
  while ((m = godown.exec(html))) {
    const [, userFileNm, sysFileNm, filePath] = m;
    const kind = attachmentKindOf(userFileNm);
    if (!kind) continue; // 이미지 등 지원 안 하는 형식 — 확인 필요로 남김
    try {
      // 2026-10-23 수정: pageUrl이 이미 eminwon.* 호스트(이번에 새로 추가한 북구청·
      // 동구청·남구청 고시공고 상세 URL)인 경우 "eminwon."을 또 붙이면
      // "eminwon.eminwon.xxx"가 돼버림 — 이미 eminwon.으로 시작하면 그대로 쓴다.
      const rawHost = new URL(pageUrl).hostname.replace(/^www\./, "");
      const host = rawHost.startsWith("eminwon.") ? rawHost : `eminwon.${rawHost}`;
      const url =
        `https://${host}/emwp/jsp/ofr/FileDown.jsp?` +
        `user_file_nm=${encodeURI(decodeEntities(userFileNm))}` +
        `&sys_file_nm=${encodeURI(decodeEntities(sysFileNm))}` +
        `&file_path=${encodeURI(decodeEntities(filePath))}`;
      out.push({ url, kind });
    } catch {
      /* ignore */
    }
  }
  // 2026-12-10 수정(실측 — 통영 이순신공원 푸드트럭: 첨부가 "위치도·관련법률·모집 공고문" 순이라 앞 2개만 읽고 정작 공고문의
  // 접수기간·자격을 못 읽음): 파일 이름에 공고·모집·공고문이 든 첨부를 먼저 읽는다(같은 우선순위끼리는 페이지 순서 유지).
  const priority = (a) => (/공고|모집|안내문|요강/.test(decodeURIComponent(a.url.replace(/%(?![0-9A-F]{2})/gi, "%25"))) ? 0 : /위치도|약도|관련\s*법|법령|서식|신청서|동의서/.test(decodeURIComponent(a.url.replace(/%(?![0-9A-F]{2})/gi, "%25"))) ? 2 : 1);
  return out
    .map((a, i) => ({ a, i }))
    .sort((x, y) => priority(x.a) - priority(y.a) || x.i - y.i)
    .map((x) => x.a)
    .slice(0, 2);
}

// PDF를 받아 텍스트만 뽑는다 — 실패(네트워크·암호화·손상 등)는 전부 조용히 무시하고
// null을 반환, 호출 쪽에서 "본문만으로 분류"로 안전하게 폴백한다(절대 전체 수집을
// 중단시키지 않음).
async function fetchPdfText(pdfUrl) {
  try {
    const res = await fetch(pdfUrl, {
      headers: { "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 15 * 1024 * 1024) return null; // 비정상적으로 큰 파일은 스킵
    const parser = new PDFParse({ data: buf });
    const { text } = await parser.getText();
    return text || null;
  } catch {
    return null;
  }
}

// 2026-10-22 신설: .hwpx(한글 2014+ 신형 포맷)는 내부적으로 ZIP 컨테이너이고, 본문은
// Contents/section0.xml(여러 섹션이면 section1.xml...) 안에 <hp:p>문단</hp:p>,
// <hp:t>텍스트</hp:t> 구조로 들어있다. 외부 압축 라이브러리 없이 Node 내장
// zlib.inflateRawSync만으로 ZIP의 central directory를 직접 읽어 해당 엔트리만
// 꺼낸다 — 전체 압축을 풀 필요 없이 필요한 XML 파트만 읽어 가볍다.
function readZipCentralDirectory(buf) {
  const EOCD_SIG = 0x06054b50;
  const searchFrom = Math.max(0, buf.length - 22 - 65536);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= searchFrom; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return [];
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < entryCount && p + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const compMethod = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localHeaderOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    entries.push({ name, compMethod, compSize, localHeaderOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
function readZipEntryData(buf, entry) {
  const p = entry.localHeaderOffset;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50) return null;
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const dataStart = p + 30 + nameLen + extraLen;
  const raw = buf.subarray(dataStart, dataStart + entry.compSize);
  if (entry.compMethod === 0) return raw; // 저장만(비압축)
  if (entry.compMethod === 8) {
    try {
      return zlib.inflateRawSync(raw);
    } catch {
      return null;
    }
  }
  return null; // 지원하지 않는 압축 방식(드묾) — 조용히 포기
}
function hwpxXmlToText(xml) {
  return xml
    .replace(/<\/hp:p>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}
// 2026-11-12 수정(점검에서 발견): 한글 공고문은 사진을 넣으면 수십 MB가 된다(청소년활동페스타 공고문
// 57MB 실측) — 15MB 제한에 걸려 자격·기간·참가비를 못 읽었다. HWP/HWPX는 문서 안의 텍스트 레코드만
// 꺼내므로 크기가 커도 파싱 부담이 작아 80MB까지 허용하고, 내려받는 시간을 감안해 제한 시간도 늘린다.
// PDF(fetchPdfText)는 파싱 비용이 커서 기존 15MB 제한을 그대로 둔다.
const HWP_MAX_BYTES = 80 * 1024 * 1024;
const HWP_FETCH_TIMEOUT_MS = 60000;
async function fetchHwpxText(url) {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(HWP_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > HWP_MAX_BYTES) return null;
    const entries = readZipCentralDirectory(buf)
      .filter((e) => /Contents\/section\d+\.xml/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!entries.length) return null;
    const texts = [];
    for (const entry of entries) {
      const data = readZipEntryData(buf, entry);
      if (!data) continue;
      const text = hwpxXmlToText(data.toString("utf8"));
      if (text) texts.push(text);
    }
    return texts.length ? texts.join("\n") : null;
  } catch {
    return null;
  }
}

// 2026-10-22 신설: 그누보드5 계열의 "bbs/download.php?...&nonce=..." 다운로드는 목록/
// 상세 페이지를 받아온 바로 그 요청의 세션 쿠키 + Referer가 없으면 "잘못된 접근입니다"
// 오류 페이지만 돌려줌(울주문화재단 실측 확인 — 쿠키·Referer 없이 보낸 첫 시도는
// 실패했고, 상세페이지를 다시 받아 그 응답의 Set-Cookie를 그대로 넘기자 성공함).
// 본문 분류용 메인 fetchText(detailUrl) 호출은 그대로 두고(기존 재시도 로직 보존,
// 회귀 위험 없음), hwp 첨부파일이 실제로 있을 때만 쿠키 확보용으로 한 번 더 가볍게
// 받아온다.
async function fetchTextWithCookie(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": BROWSER_UA },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { text: await res.text(), cookie: res.headers.get("set-cookie") || null };
}

// ---- 2026-10-22 신설: 구형 .hwp(바이너리) 첨부파일 분석 ----
// .hwp 파일은 옛 MS Office(.doc/.xls)와 같은 CFBF(Compound File Binary Format)
// 컨테이너이고, 본문 텍스트는 그 안의 "BodyText/SectionN" 스트림에 HWP5 전용 레코드
// 구조로 들어있다. 외부 라이브러리 없이 Node 내장 zlib(raw deflate)만으로 직접
// 해석한다 — 2026 울산옹기축제 플리마켓 모집 공고의 실제 .hwp 파일로 전체 흐름을
// 검증했고, 추출된 모집기간·참가비·신청방법이 공식 공고 내용과 정확히 일치함을
// 확인함(추측이 아니라 실제 바이너리 디코딩 결과).
const CFBF_SIG = 0xd0cf11e0a1b11ae1n;
const CFBF_FREESECT = 0xffffffff;
const CFBF_ENDOFCHAIN = 0xfffffffe;

function parseCFBF(buf) {
  if (buf.length < 512 || buf.readBigUInt64BE(0) !== CFBF_SIG) return null;
  const sectorShift = buf.readUInt16LE(30);
  const miniSectorShift = buf.readUInt16LE(32);
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  const firstDirSector = buf.readUInt32LE(48);
  const miniStreamCutoff = buf.readUInt32LE(56);
  const firstMiniFatSector = buf.readUInt32LE(60);
  const numMiniFatSectors = buf.readUInt32LE(64);
  const firstDifatSector = buf.readUInt32LE(68);

  const sectorOffset = (n) => 512 + n * sectorSize;
  const readSector = (n) => buf.subarray(sectorOffset(n), sectorOffset(n) + sectorSize);

  // DIFAT: 헤더 안 109개 + (드물게) 체인으로 이어지는 추가 DIFAT 섹터.
  const difat = [];
  for (let i = 0; i < 109; i++) difat.push(buf.readUInt32LE(76 + i * 4));
  let difatSector = firstDifatSector;
  let guard = 0;
  while (difatSector < 0xfffffffc && guard++ < 10000) {
    const sec = readSector(difatSector);
    const perSector = sectorSize / 4;
    for (let i = 0; i < perSector - 1; i++) difat.push(sec.readUInt32LE(i * 4));
    difatSector = sec.readUInt32LE((perSector - 1) * 4);
  }

  // FAT: DIFAT가 가리키는 섹터들을 이어붙인 것 — 섹터 번호 -> 다음 섹터 번호.
  const fat = [];
  for (const fatSecNum of difat) {
    if (fatSecNum >= 0xfffffffc) continue;
    const sec = readSector(fatSecNum);
    for (let i = 0; i < sectorSize / 4; i++) fat.push(sec.readUInt32LE(i * 4));
  }

  function followChain(startSector, knownSize) {
    const chunks = [];
    let s = startSector;
    let g = 0;
    while (s < 0xfffffffc && g++ < 200000) {
      chunks.push(readSector(s));
      s = fat[s];
    }
    let out = Buffer.concat(chunks);
    if (knownSize !== undefined && knownSize < out.length) out = out.subarray(0, knownSize);
    return out;
  }

  // 디렉터리 스트림 — 128바이트짜리 엔트리가 연이어 있음.
  const dirBuf = followChain(firstDirSector);
  const DIRENT_SIZE = 128;
  const entries = [];
  for (let i = 0; i + DIRENT_SIZE <= dirBuf.length; i += DIRENT_SIZE) {
    const nameLenBytes = dirBuf.readUInt16LE(i + 64);
    const nameLenChars = nameLenBytes > 0 ? nameLenBytes / 2 - 1 : 0;
    const name = nameLenChars > 0 ? dirBuf.toString("utf16le", i, i + nameLenChars * 2) : "";
    entries.push({
      name,
      type: dirBuf.readUInt8(i + 66),
      leftSib: dirBuf.readUInt32LE(i + 68),
      rightSib: dirBuf.readUInt32LE(i + 72),
      childId: dirBuf.readUInt32LE(i + 76),
      startSector: dirBuf.readUInt32LE(i + 116),
      size: dirBuf.readUInt32LE(i + 120),
    });
  }
  if (!entries.length) return null;
  const root = entries[0];

  // 미니스트림(루트 엔트리가 가리키는, 작은 스트림들을 모아둔 영역)과 미니FAT.
  const miniStreamData = root.startSector < 0xfffffffc ? followChain(root.startSector, root.size) : Buffer.alloc(0);
  const miniFat = [];
  if (numMiniFatSectors > 0) {
    const miniFatBuf = followChain(firstMiniFatSector);
    for (let i = 0; i < miniFatBuf.length / 4; i++) miniFat.push(miniFatBuf.readUInt32LE(i * 4));
  }
  function followMiniChain(startSector, knownSize) {
    const chunks = [];
    let s = startSector;
    let g = 0;
    while (s < 0xfffffffc && g++ < 200000) {
      const off = s * miniSectorSize;
      chunks.push(miniStreamData.subarray(off, off + miniSectorSize));
      s = miniFat[s];
    }
    let out = Buffer.concat(chunks);
    if (knownSize !== undefined && knownSize < out.length) out = out.subarray(0, knownSize);
    return out;
  }

  function readStreamData(entry) {
    if (entry.size < miniStreamCutoff) return followMiniChain(entry.startSector, entry.size);
    return followChain(entry.startSector, entry.size);
  }

  // 디렉터리는 평평한 배열이 아니라 트리(이진 트리형 형제 포인터) 구조 — 루트부터
  // 재귀적으로 훑어 "BodyText/Section0" 같은 전체 경로를 복원한다.
  const paths = {};
  function visit(nodeId, prefix) {
    if (nodeId >= 0xfffffffc) return;
    const e = entries[nodeId];
    if (!e) return;
    visit(e.leftSib, prefix);
    const path = prefix ? `${prefix}/${e.name}` : e.name;
    paths[path] = e;
    if (e.type === 1 || e.type === 5) visit(e.childId, path); // storage(1) 또는 root(5)
    visit(e.rightSib, prefix);
  }
  visit(root.childId, "");

  return { paths, readStreamData };
}

const HWPTAG_PARA_TEXT = 0x43; // HWPTAG_BEGIN(0x10) + 51

// PARA_TEXT 레코드 데이터는 UTF-16LE 문자 시퀀스. 코드값 0~31은 표/그림 등 인라인
// 객체나 특수 글자를 뜻하며, 종류별로 추가로 건너뛸 길이가 다르다(HWP5 배포 문서 스펙).
function hwp5ControlCharExtraSkip(code) {
  if (code >= 1 && code <= 9) return code === 9 ? 0 : 7; // 1~8: 인라인 컨트롤(8워드 단위)
  if (code >= 11 && code <= 12) return 7;
  if (code >= 14 && code <= 17) return 7;
  if (code >= 18 && code <= 21) return 3;
  if (code === 22 || code === 23) return 7;
  return 0; // 0, 9(tab), 10(줄바꿈), 13(문단끝) 등은 추가 데이터 없음
}
function extractTextFromHwp5ParaText(data) {
  let out = "";
  for (let i = 0; i + 1 < data.length; i += 2) {
    const code = data.readUInt16LE(i);
    if (code === 0) continue;
    if (code < 32) {
      if (code === 9) out += "\t";
      if (code === 10 || code === 13) out += "\n";
      i += hwp5ControlCharExtraSkip(code) * 2;
      continue;
    }
    out += String.fromCharCode(code);
  }
  return out;
}
function parseHwp5Records(buf) {
  const records = [];
  let pos = 0;
  while (pos + 4 <= buf.length) {
    const header = buf.readUInt32LE(pos);
    const tagId = header & 0x3ff;
    let size = (header >>> 20) & 0xfff;
    pos += 4;
    if (size === 0xfff) {
      if (pos + 4 > buf.length) break;
      size = buf.readUInt32LE(pos);
      pos += 4;
    }
    if (pos + size > buf.length) break; // 손상/오독 방어 — 조용히 중단
    records.push({ tagId, data: buf.subarray(pos, pos + size) });
    pos += size;
  }
  return records;
}
function extractHwp5BodyText(fileBuf) {
  const cfbf = parseCFBF(fileBuf);
  if (!cfbf) return null;
  const { paths, readStreamData } = cfbf;
  const fileHeaderEntry = paths["FileHeader"];
  if (!fileHeaderEntry) return null;
  const fileHeader = readStreamData(fileHeaderEntry);
  if (fileHeader.subarray(0, 17).toString("latin1") !== "HWP Document File") return null; // HWP5 시그니처 확인
  const compressed = !!(fileHeader.readUInt32LE(36) & 1);

  const sectionPaths = Object.keys(paths)
    .filter((p) => /^BodyText\/Section\d+$/i.test(p))
    .sort((a, b) => {
      const na = +a.match(/\d+$/)[0];
      const nb = +b.match(/\d+$/)[0];
      return na - nb;
    });
  if (!sectionPaths.length) return null;

  const texts = [];
  for (const p of sectionPaths) {
    const raw = readStreamData(paths[p]);
    let sectionData;
    try {
      sectionData = compressed ? zlib.inflateRawSync(raw) : raw;
    } catch {
      continue; // 이 섹션만 건너뜀 — 전체를 실패로 처리하지 않음
    }
    const records = parseHwp5Records(sectionData);
    for (const r of records) {
      if (r.tagId === HWPTAG_PARA_TEXT) texts.push(extractTextFromHwp5ParaText(r.data));
    }
  }
  return texts.length ? texts.join("\n") : null;
}
async function fetchHwpText(url, { referer, cookie } = {}) {
  try {
    const headers = { "User-Agent": BROWSER_UA };
    if (referer) headers["Referer"] = referer;
    if (cookie) headers["Cookie"] = cookie;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(HWP_FETCH_TIMEOUT_MS) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > HWP_MAX_BYTES) return null;
    return extractHwp5BodyText(buf);
  } catch {
    return null;
  }
}

async function fetchAttachmentPdfText(html, pageUrl) {
  let attachments = extractAttachmentPdfUrls(html, pageUrl);

  // 2026-10-22 발견: 그누보드5의 nonce는 그걸 발급한 "그 요청"의 세션 쿠키와만
  // 짝이 맞는다 — 서로 다른 요청(fetchText로 받은 html의 세션 vs 여기서 따로 받는
  // 쿠키의 세션)의 PHPSESSID가 서로 다르면 "잘못된 접근입니다" 오류만 돌아옴을
  // 실측으로 확인함. 그래서 hwp 첨부가 있을 때는, 쿠키와 nonce를 "같은 한 번의
  // 요청"에서 함께 다시 받아와 짝을 맞춘다(이미 넘어온 html은 이 용도로 쓰지 않음).
  if (attachments.some((a) => a.kind === "hwp")) {
    try {
      const fresh = await fetchTextWithCookie(pageUrl);
      const freshHwpUrls = extractAttachmentPdfUrls(fresh.text, pageUrl).filter((a) => a.kind === "hwp");
      let next = 0;
      attachments = attachments.map((a) =>
        a.kind === "hwp" && next < freshHwpUrls.length ? { ...freshHwpUrls[next++], _cookie: fresh.cookie } : a
      );
    } catch {
      /* 실패하면 원래 attachments로 계속 — 아래에서 쿠키 없이 시도해 보고 안 되면 null */
    }
  }

  const texts = [];
  for (const att of attachments) {
    let text = null;
    if (att.kind === "pdf") {
      text = await fetchPdfText(att.url);
    } else if (att.kind === "hwpx") {
      text = await fetchHwpxText(att.url);
    } else if (att.kind === "hwp") {
      text = await fetchHwpText(att.url, { referer: pageUrl, cookie: att._cookie || null });
      // 2026-11-08: 쿠키를 붙이면 오히려 파일을 안 주는 사이트(마두희축제 — 실측)가 있어,
      // 쿠키로 실패했을 때만 쿠키 없이 한 번 더 시도한다(성공한 기존 사이트는 동작 동일).
      if (!text && att._cookie) text = await fetchHwpText(att.url, { referer: pageUrl });
    }
    if (text) texts.push(text);
  }
  // 2026-12-11 보완(실측 — 예천문화관광재단: 첨부 [신청서 HWP, 공고문 PDF] 순서라 신청서만으로 8000자가 차 공고문 조건을 못 읽음):
  // 첨부(최대 2개)를 모두 읽은 뒤 공고문(모집 기간·대상·참가 자격 등)을 앞에, 신청서·서약서·동의서 양식을 뒤에 두고 자른다.
  const docRank = (t) =>
    /모집\s*(?:기간|개요|대상|분야)|참가\s*자격|공\s*고\s*문|공고\s*제/.test(t.slice(0, 3000)) ? 0 : /신청서|서약서|동의서|양식/.test(t.slice(0, 300)) ? 2 : 1;
  texts.sort((a, b) => docRank(a) - docRank(b));
  return texts.length ? texts.join("\n").slice(0, 8000) : null; // 과도하게 긴 첨부파일은 앞부분만
}

// 2026-12-11 신설(실측 — 경주시청 공지 상세: 본문 전체가 <script>/*<![CDATA[*/ document.write('…본문 HTML…'); /*]]>*/</script>로
// 그려져 stripHtml이 스크립트와 함께 본문을 지워 모집기간·대상·참가비·신청방법을 하나도 못 읽었음). 이 CDATA + document.write 형태의
// 블록만 안의 HTML 문자열로 바꿔 둔다(다른 스크립트는 기존처럼 제거).
function expandDocumentWriteBlocks(html) {
  if (!html || html.indexOf("document.write(") === -1) return html;
  return html.replace(
    /<script[^>]*>\s*\/\*<!\[CDATA\[\*\/\s*document\.write\('([\s\S]*?)'\);?\s*\/\*\]\]>\*\/\s*<\/script>/g,
    (whole, s) => s.replace(/\\(['"\\\/])/g, "$1").replace(/\\n/g, "\n").replace(/\\r/g, "").replace(/\\t/g, " ")
  );
}
async function fetchAndClassifyDetail(detailUrl, title, region, postedDate, preloadedHtml = null, opts = {}) {
  const result = {
    applyStart: null,
    applyEnd: null,
    applyLink: null,
    festivalStart: null,
    festivalEnd: null,
    venue: null,
    boothCount: null,
    fee: null,
    facilities: null,
    applyMethod: null,
    noticeType: "general",
    boothType: null,
    recruitStatus: "unknown",
    eligibility: null,
    ulsanEligible: "unknown",
    eligibilityCategory: "unknown",
    restrictedRegion: null,
    attachmentParsed: false,
    memo: "",
    linkStatus: "ok",
    linkCheckedAt: new Date().toISOString(),
    linkCheckDetail: null,
  };
  // 2026-10-22: 별도 신청 페이지 링크를 찾지 못하면 공식 공고 원문(detailUrl) 자체를
  // 신청 링크로 쓴다 — "링크 없음"으로 뜨는 대신 항상 누를 수 있는 링크를 보장하기 위함.
  result.applyLink = detailUrl;
  let rawHtml = "";
  let bodyText = "";
  let fetchFailNote = "";
  try {
    // 2026-11-03: preloadedHtml — 상세페이지가 JS로만 그려지는 사이트(울산문화관광재단)는
    // 목록 API가 준 본문·첨부파일 정보를 그대로 넘겨받아 분류한다.
    rawHtml = expandDocumentWriteBlocks(preloadedHtml != null ? preloadedHtml : await fetchText(detailUrl));
    bodyText = stripHtml(rawHtml);
  } catch (err) {
    fetchFailNote = `상세페이지 접속 실패(${err.message}) — 본문은 확인 못 하고 제목만으로 분류함. `;
    const linkErr = classifyLinkError(err);
    result.linkStatus = linkErr.status;
    result.linkCheckDetail = linkErr.detail;
  }

  // 2026-12-01 수정(점검에서 발견 — 부산 사하·연제 글 9건이 '나눔장터'로 오분류): 상세페이지 HTML에는
  // 사이트 공통 메뉴("재활용품 나눔장터" 등)가 통째로 들어 있어, 부스 키워드 판정이 메뉴 글자에 걸렸다.
  // 부스 판정에만 메뉴·목록 페이지로 가는 링크 글자를 뺀 본문을 쓴다(날짜·자격 등 다른 추출은 그대로).
  const boothText = rawHtml ? stripHtml(removeNavLinks(rawHtml)) : bodyText;
  let cls = classifyNotice(title, boothText);
  // 첨부 공고문 글자는 한 번만 받는다(아래 review 승격·부스 근거 확인·상세 추출이 같은 결과를 함께 씀).
  let attTextCache;
  const getAttText = async () => {
    if (attTextCache === undefined) attTextCache = rawHtml ? await fetchAttachmentPdfText(rawHtml, detailUrl) : null;
    return attTextCache;
  };
  // 2026-11-08 신설: 행사 주최기관 게시판(opts.attachmentReview)에서만 — 제목이 "고래밥상 참여단체
  // 모집"처럼 부스 단어 없이 일반 모집으로 보이고 본문은 첨부 공고문뿐인 경우, 첨부에 부스 관련
  // 표현이 있으면 "review"(관리자 검토 대기)로 올린다. 자동 승인 대상(recruit)으로는 절대 바꾸지 않음.
  // 2026-11-08 확대(요청사항): 행사 주최기관뿐 아니라 울산 게시판 전체에 적용하고, 단순히 부스 단어가
  // "언급"된 것이 아니라 판매·체험업체를 "모집·신청·접수"하는 문맥이 본문·첨부에 있을 때만 올린다.
  // 자원봉사·관람객·수강생·공연팀·공모전 등 일반 참가자 모집은 첨부를 열지 않는다(오분류 방지).
  // 2026-12-03 확대(요청사항 — 수집 대상은 본문·첨부로 판매자·부스 운영자 모집을 확인): 모든 지역 게시판에 적용.
  if (
    cls.noticeType === "general" &&
    rawHtml &&
    RECRUIT_TITLE_RE.test(title) &&
    !RESULT_TITLE_RE.test(title) &&
    !GENERAL_PARTICIPANT_TITLE_RE.test(title)
  ) {
    const attText = await getAttText();
    const evidence = [boothText, attText].find((t) => hasBoothRecruitEvidence(title, t));
    if (evidence) {
      cls = {
        noticeType: "review",
        boothType: detectBoothType(evidence),
        reason: `제목은 일반 모집으로 보이지만 ${evidence === attText ? "첨부 공고문" : "본문"}에 판매·체험업체 모집 문맥이 있어 사람 확인 필요(자동 승인 안 함).`,
      };
    }
  }
  result.noticeType = cls.noticeType;
  result.boothType = cls.boothType;

  // 2026-11-08: 울산 게시판(opts.attachmentReview)의 "review"(검토 대기) 공고도 아래에서 모집기간·장소 등을
  // 같은 방식으로 뽑아 관리자가 검토할 때 볼 수 있게 한다. 승인 판정은 decideAutoPublishStatus가 recruit만
  // 승인하므로 review는 그대로 검토 대기(pending)로 남는다.
  // 2026-12-01 확대(요청사항 — 부산 공고 마감일·신청방법 미추출): 부산 게시판의 "review"도 같은 방식으로
  // 추출한다(울산 전용인 첨부 기반 review 승격 — opts.attachmentReview — 은 그대로 울산만).
  // 2026-12-03 확대(요청사항 — 신청기간·방법·자격 확인): 경남·경북·대구 review도 같은 방식으로 추출한다(실측: 문경
  // "가은아자개장터 입점자 모집" 본문에 "접수기간 : 2026. 12. 03.(목) ~ 12. 14.(월)"이 있는데 비어 있었음). 값만 채우고
  // 승인 판정은 그대로(decideAutoPublishStatus는 recruit만 승인, 첨부 기반 review 승격은 울산만).
  // 2026-12-10: 충남·충북도 같은 방식으로 추출.
  const extractReviewFields = opts.attachmentReview || ["부산", "경남", "경북", "대구", "충남", "충북"].includes(region);
  // 2026-12-03 신설(요청사항 — 수집 대상 변경): 본문·첨부에 판매자·부스 운영자를 "모집·신청·접수"하는 문맥이
  // 있는지 — 저장 직전 checkCollectTarget()이 이 값으로 수집 여부를 정한다. general은 본문에 부스 표현조차 없어
  // (classifyNotice) 첨부를 열지 않고 false.
  result.boothEvidence =
    result.noticeType !== "general" &&
    (hasBoothRecruitEvidence(title, boothText) || hasBoothRecruitEvidence(title, await getAttText()));
  if (result.noticeType !== "recruit" && !(extractReviewFields && result.noticeType === "review")) {
    result.recruitStatus = "unknown";
    result.memo = `${fetchFailNote}${cls.reason}`;
    return result;
  }

  // 2026-10-21: "recruit"로 확정된 공고에 한해서만 첨부 PDF를 추가로 받아본다(모든 공고에
  // 다 시도하면 불필요한 네트워크 호출이 늘어나므로, 실제로 검토 대상인 것만). 본문과
  // PDF 텍스트를 합쳐서 하나의 텍스트로 모든 필드를 추출 — PDF만 있거나 본문만 있어도
  // 전부 커버됨. PDF 다운로드/파싱이 실패해도 본문 분석 결과는 그대로 유지(안전한 폴백).
  let pdfText = null;
  if (rawHtml) {
    pdfText = await getAttText();
    result.attachmentParsed = !!pdfText;
  }
  const combinedText = pdfText ? `${bodyText}\n${pdfText}` : bodyText;
  // 행사명/장소/모집규모/참가비/신청방법처럼 "한 줄에 한 항목"인 라벨은 줄바꿈이 살아있는
  // 버전으로 뽑아야 값이 다음 항목까지 삼켜지지 않는다(위 stripHtmlPreserveLines 참고).
  const lineAwareBody = rawHtml ? stripHtmlPreserveLines(rawHtml) : bodyText;
  const lineAwareText = pdfText ? `${lineAwareBody}\n${pdfText}` : lineAwareBody;

  const dateInfo = extractDateRange(combinedText, postedDate || null);
  result.applyStart = dateInfo.applyStart;
  result.applyEnd = dateInfo.applyEnd;
  result.applyEndTime = extractApplyEndTime(combinedText, dateInfo.applyEnd);
  result.recruitStatus = dateInfo.recruitStatus;

  const eventPeriod = extractEventPeriod(lineAwareText);
  result.festivalStart = eventPeriod.festivalStart;
  result.festivalEnd = eventPeriod.festivalEnd;

  result.venue = extractVenue(lineAwareText);
  result.boothCount = extractBoothCount(lineAwareText);
  result.fee = extractFee(lineAwareText);
  result.facilities = extractFacilities(lineAwareText);
  result.applyMethod = extractApplyMethod(lineAwareText);
  result.applyLink = extractApplyLink(combinedText) || result.applyLink;

  const eligInfo = detectEligibility(combinedText, region);
  result.eligibility = eligInfo.eligibility;
  result.ulsanEligible = eligInfo.ulsanEligible;
  result.eligibilityCategory = eligInfo.eligibilityCategory;
  result.restrictedRegion = eligInfo.restrictedRegion;
  // 2026-12-10: 식품·포장식품·현장 조리·솜사탕·전기·지역 무관 근거를 본문+첨부 전체 글에서 찾아 둔다(등급 판정용).
  result.saleTerms = detectSaleTerms(combinedText);

  const attachments = [...bodyText.matchAll(ATTACHMENT_RE)].map((m) => m[1]);
  // 2026-12-11(요청사항 — 안동문화원 등 첨부 공고문 확인 필요 표시): 본문에 "파일명 다운로드" 표기가 없고 첨부 링크에
  // 파일명만 있는 게시판(그누보드 등)도 첨부 공고문을 못 읽었으면 메모에 확인 필요로 남긴다.
  if (!attachments.length && !result.attachmentParsed && rawHtml) {
    // 링크 안에 <strong> 등 태그가 끼는 경우(안동문화원 실측)가 있어 태그 사이 텍스트 중 문서 확장자로 끝나는 파일명을 찾는다.
    for (const m of rawHtml.matchAll(/>\s*([^<>"']{1,150}?\.(?:hwpx|hwp|pdf))\s*</gi)) {
      const name = decodeEntities(m[1]).trim();
      if (!attachments.includes(name)) attachments.push(name);
      if (attachments.length >= 3) break;
    }
  }
  const eligNote = eligInfo.eligibility
    ? ` 참가자격 근거: "${eligInfo.eligibility}"${eligInfo.restrictedRegion ? ` (제한 지역: ${eligInfo.restrictedRegion})` : ""}.`
    : "";
  // 2026-12-11: 읽힌 첨부가 신청서·서약서 양식뿐이고 공고문 내용(모집기간·대상·참가자격 등)이 없으면(예천 실측 — 공고문 PDF가
  // 스캔 이미지라 글자가 없음) "확인함"이라고 쓰지 않고 공고문 원문 확인이 필요하다고 남긴다.
  const pdfHasNotice = pdfText && /모집\s*(?:기간|개요|대상|분야)|참가\s*자격|공\s*고\s*문|공고\s*제|접수\s*기간|신청\s*기간/.test(pdfText);
  const pdfNote = result.attachmentParsed && !pdfHasNotice
    ? " 첨부 중 신청서·서약서 양식만 읽혔고 공고문(스캔 이미지 등)은 자동 분석하지 못함 — 모집기간·참가자격·참가비는 첨부 공고문 원문 확인 필요."
    : result.attachmentParsed
    ? " 첨부 PDF·HWPX·HWP 공고문에서 세부정보를 추가로 확인함."
    : attachments.length
      ? ` 첨부파일(${attachments.join(", ")})이 있으나 자동분석에 실패했거나 지원하지 않는 형식(이미지 등)이라 직접 확인이 필요함.`
      : "";
  // 2026-12-01 신설(요청사항 — 제목에 모집 키워드가 없어도 실제 판매·체험부스 모집이면 자동 승인): "review"
  // 중 ① 본문·첨부에 판매·체험업체 모집 근거가 있고 ② 모집기간(마감일)을 확인했고 ③ 결과·선정 공고, 일반 참가자
  // 모집(자원봉사·수강생 등), 행사 소식·인력/용역 모집(refineNoticeByTitle 기준)이 아닌 것만 자동 승인 대상으로
  // 표시한다(decideAutoPublishStatus). 모집기간을 못 찾은 공고는 행사 소식일 수 있어 계속 검토 대기.
  const evidenceText = pdfText ? `${boothText}\n${pdfText}` : boothText;
  // 2026-12-03: 위 extractReviewFields를 경남·경북·대구로 넓혔지만 본문 기반 자동 승인(승격)은 지금까지처럼 울산·부산만
  // (그 외 지역 review는 신청기간·방법만 채워 검토 대기로 둔다 — 자동 승인 범위는 사용자 결정 사항).
  if (
    (opts.attachmentReview || region === "부산") &&
    result.noticeType === "review" &&
    result.applyEnd &&
    !RESULT_TITLE_RE.test(title) &&
    !GENERAL_PARTICIPANT_TITLE_RE.test(title) &&
    refineNoticeByTitle({ name: title, noticeType: "review", status: "pending" }).noticeType === "review" &&
    hasBoothRecruitEvidence(title, evidenceText)
  ) {
    // 모집공고로 확정(recruit) — 기존 자동 승인 기준(recruit + boothType)을 그대로 타고, 홈페이지에도 "모집"으로 표시된다.
    result.autoApproveByBody = true;
    result.noticeType = "recruit";
    if (!result.boothType) result.boothType = detectBoothType(evidenceText);
  }
  // 자동 승인된 경우 classifyNotice의 "사람 확인 필요(자동 승인 안 함)" 사유 대신 자동 승인 근거를 쓴다(메모가 카드에 보임).
  const reason = result.autoApproveByBody
    ? "제목만으로는 부스 모집 여부가 불분명했지만 본문·첨부에서 판매·체험업체 모집 근거와 모집기간을 확인해 자동 승인함."
    : cls.reason;
  if (result.recruitStatus === "unknown") {
    result.memo = `${fetchFailNote}${reason} 모집기간을 확인하지 못함 — 원문을 직접 확인하세요.${eligNote}${pdfNote}`;
  } else {
    const periodText = result.applyStart ? `${result.applyStart}~${result.applyEnd}` : `~${result.applyEnd}(시작일 미확인)`;
    result.memo = `${reason} 모집기간(${periodText}) 확인됨.${eligNote}${pdfNote}`;
  }
  return result;
}

// 2026-12-10 신설(3시간 작업 — 신청 마감 시간 추출): 마감일(applyEnd) 바로 뒤에 붙은 시각을 읽는다.
// 실측 표기: "12. 15.(화) 18:00까지", "2026.12.21.(월) 17:00까지", "12월 11일(금) 16:00까지", "~ 2027. 2. 5. 18시".
// 날짜가 applyEnd와 같은 경우만 쓴다(행사 시간·접수 시작 시각을 마감 시각으로 오인하지 않게).
function extractApplyEndTime(text, applyEnd) {
  if (!text || !applyEnd) return null;
  const [, mm, dd] = applyEnd.split("-").map(Number);
  const re = /(\d{1,2})\s*(?:[.\/]|월)\s*(\d{1,2})\s*(?:\.|일)?\s*(?:\([^)]{1,4}\))?\s*,?\s*(?:오후\s*)?(\d{1,2})\s*(?::\s*(\d{2})|시(?:\s*(\d{2})\s*분)?)\s*(?:까지|마감|限)/g;
  let m;
  while ((m = re.exec(text))) {
    if (Number(m[1]) !== mm || Number(m[2]) !== dd) continue;
    let h = Number(m[3]);
    if (/오후/.test(m[0]) && h < 12) h += 12;
    const min = m[4] || m[5] || "00";
    if (h > 24 || Number(min) > 59) continue;
    return `${String(h).padStart(2, "0")}:${min.padStart(2, "0")}`;
  }
  return null;
}

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#039;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// 2026-10-16 추가: 울산·밀양·창원 기관에서 GitHub Actions 쪽 네트워크가 일시적으로
// "fetch failed"(연결 자체 실패)를 뱉는 사례가 반복 관측됨 — 같은 코드로 몇 분 뒤
// 재실행하면 정상 복구되는 걸 확인했었음(일시적 장애, 코드/URL 문제 아님). 그래서 모든
// fetchText() 호출(게시판 목록 + 글 상세페이지 전부 이 함수를 통하므로 한 곳만 고치면
// 전체 적용됨)에 "최초 시도 포함 총 3회(최초 1회 + 재시도 2회), 3초 간격" 재시도를 추가.
// 재시도마다 실패 원인(err.message + err.cause, 있으면)을 즉시 콘솔에 남겨 다음에
// FETCH FAILED가 또 나오면 DNS/타임아웃/HTTP 에러 중 무엇이었는지 바로 구분할 수 있게 함.
const FETCH_MAX_RETRIES = 2;
const FETCH_RETRY_DELAY_MS = 3000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeFetchError(err) {
  const cause = err && err.cause ? (err.cause.code || err.cause.message || String(err.cause)) : null;
  return cause ? `${err.message} (원인: ${cause})` : err.message;
}

// 2026-10-17 추가: 공식 신청 링크(원문 URL) 접속 오류를 "일시적 네트워크 문제"와
// "실제로 깨진 링크(HTTPS 인증서 오류 등 — 브라우저에서도 똑같이 막힘)"로 구분하기
// 위한 분류. 사용자가 실제로 ulsanwhale.com에서 NET::ERR_CERT_COMMON_NAME_INVALID를
// 겪은 사례처럼, 인증서 오류는 재시도해도 해결되지 않고 모든 방문자에게 동일하게
// 발생하므로 "linkStatus: needs_review"로 표시해 사람이 확인하게 한다. 링크 자체를
// 임의로 지우거나 바꾸지는 않는다(이 함수는 상태만 분류함).
const CERT_ERROR_CODES = [
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_UNTRUSTED",
  "ERR_TLS_CERT_ALTNAME_FORMAT",
  "HOSTNAME_MISMATCH",
  "ERR_SSL_WRONG_VERSION_NUMBER",
];
function classifyLinkError(err) {
  const cause = err && err.cause ? err.cause : null;
  const code = cause && cause.code ? cause.code : null;
  const message = describeFetchError(err);
  const isCert = (code && CERT_ERROR_CODES.includes(code)) || /certificate|SSL|TLS/i.test(message);
  // fetchText()가 이미 3회(최초 1회 + 재시도 2회) 시도한 뒤에만 여기로 오므로, 단순 일시적
  // 네트워크 지연일 가능성은 낮다고 보고 인증서 오류든 아니든 동일하게 "needs_review"로
  // 둔다 — detail에 원인(인증서 문제인지 등)을 남겨 사람이 구분해서 볼 수 있게 한다.
  return { status: "needs_review", detail: isCert ? `[인증서 오류] ${message}` : message };
}

// 2026-10-18: 전국 34개 기관으로 늘어난 뒤, 응답을 아예 안 보내고 연결만 붙잡고 있는
// 사이트 하나 때문에 전체 수집이 통째로 멈추는(무한 대기) 사고를 실제로 겪었음 — fetch()에
// 기본 타임아웃이 없어서 생긴 문제. AbortSignal.timeout으로 요청당 최대 대기 시간을 둬서
// 이런 사이트 하나가 전체 파이프라인을 막지 못하게 함(재시도 로직과는 별개 — 타임아웃도
// 똑같이 FETCH_MAX_RETRIES만큼 재시도됨).
const FETCH_TIMEOUT_MS = 20000;
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// 2026-10-19: 함안군청 등 일부 사이트가 HTTP 응답 헤더에 HTTP/1.1 스펙에 어긋나는 값(예:
// 헤더값에 들어있으면 안 되는 제어문자)을 그대로 보내는 걸 실측으로 확인 — Node의 기본
// fetch(undici)는 이를 엄격하게 거부해 "Response does not match the HTTP/1.1 protocol
// (Invalid header value char)" 에러로 요청 자체가 실패한다. 브라우저는 이런 응답도 그냥
// 보여주므로(실제로 접속은 된다는 뜻) 실제 접속 불가가 아니라 Node 쪽 파싱이 과하게
// 엄격한 것 — node:https를 insecureHTTPParser 옵션으로 직접 호출해 우회한다(인증서 검증은
// 그대로 유지되고, 느슨해지는 건 헤더 파싱 엄격도뿐).
const MALFORMED_HEADER_RE = /does not match the HTTP\/1\.1 protocol|Parse Error|invalid header/i;

function fetchTextLenient(url) {
  return httpGetText(url, { insecureHTTPParser: true });
}

// 2026-12-02 신설(요청사항 — 칠곡군청 인증서 오류): 칠곡군청 서버가 자기 인증서(*.chilgok.go.kr)만 보내고 중간
// 인증서(Thawte TLS RSA CA G1)를 빼먹어 Node가 UNABLE_TO_VERIFY_LEAF_SIGNATURE로 거부함(브라우저는 중간 인증서를
// 따로 받아와 열림). 발급기관 공식 주소(cacerts.thawte.com, 인증서의 AIA)에서 받은 중간 인증서를 scripts/certs에
// 두고, 이 호스트에만 Node 기본 루트 목록 + 중간 인증서로 접속한다 — 검증은 그대로 켜져 있고 체인은 DigiCert Global
// Root G2까지 확인됨(실측). 중간 인증서 만료: 2027-11-02 — 그 전에 서버가 바뀌지 않으면 새 중간 인증서로 교체.
const EXTRA_INTERMEDIATE_CA = {
  "www.chilgok.go.kr": "thawte-tls-rsa-ca-g1.pem",
  // 2026-12-03: 산청군 eminwon도 같은 중간 인증서를 빼먹음(openssl 실측: 발급자 Thawte TLS RSA CA G1, verify 21).
  "eminwon.sancheong.go.kr": "thawte-tls-rsa-ca-g1.pem",
  // 2026-12-10: 칠곡문화관광재단도 중간 인증서(Sectigo Public Server Authentication CA DV R36)를 빼먹음(openssl verify 21).
  // 인증서 AIA의 발급기관 공식 주소(crt.sectigo.com)에서 받은 것 — 검증은 켠 채 Sectigo Root R46까지 확인(실측). 만료 2036-03-21.
  "www.chilgokctf.or.kr": "sectigo-public-server-authentication-ca-dv-r36.pem",
};
function extraCaFor(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }
  const file = EXTRA_INTERMEDIATE_CA[host];
  if (!file) return null;
  const pem = fs.readFileSync(path.join(__dirname, "certs", file), "utf8");
  return [...require("tls").rootCertificates, pem];
}

function httpGetText(url, extraOptions) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith("http://") ? require("http") : require("https");
    const req = mod.get(
      url,
      { headers: { "User-Agent": BROWSER_UA }, timeout: FETCH_TIMEOUT_MS, ...extraOptions },
      (res) => {
        if (res.statusCode && res.statusCode >= 400) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve(data));
      }
    );
    req.on("timeout", () => req.destroy(new Error("http get timeout")));
    req.on("error", reject);
  });
}

async function fetchText(url) {
  let lastErr;
  const extraCa = extraCaFor(url);
  for (let attempt = 1; attempt <= FETCH_MAX_RETRIES + 1; attempt++) {
    try {
      if (extraCa) return await httpGetText(url, { ca: extraCa });
      const res = await fetch(url, {
        // 2026-10-18: 전국 확대 과정에서 사천·함안·창녕·함양시청 등 일부 기관이 이
        // 식별용 User-Agent를 WAF로 차단(HTTP 400 "Request Blocked")하는 것을 실측으로
        // 확인 — 일반 브라우저 UA로 바꿔서 해결(기존에 정상 응답하던 기관들에는 영향 없음,
        // 더 흔한 UA로 바뀌는 것뿐이라 차단 가능성은 오히려 낮아짐).
        headers: { "User-Agent": BROWSER_UA },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      if (MALFORMED_HEADER_RE.test(describeFetchError(err))) {
        try {
          return await fetchTextLenient(url);
        } catch (lenientErr) {
          lastErr = lenientErr;
        }
      } else {
        lastErr = err;
      }
      const isLast = attempt === FETCH_MAX_RETRIES + 1;
      console.log(
        `  [fetch 실패 ${attempt}/${FETCH_MAX_RETRIES + 1}] ${url} — ${describeFetchError(lastErr)}` +
          (isLast ? " — 재시도 소진, 이 요청은 포기" : ` — ${FETCH_RETRY_DELAY_MS / 1000}초 후 재시도`)
      );
      if (!isLast) await sleep(FETCH_RETRY_DELAY_MS);
    }
  }
  throw lastErr;
}

// Generic anchor extractor: works across differing board markups without
// needing a bespoke <tr> regex per site.
const ANCHOR_RE = /<a\s+[^>]*href="([^"#][^"]*)"[^>]*>([\s\S]{1,200}?)<\/a>/g;

// 2026-10-24 수정: 울산 사이트들의 게시판 목록 페이지에는 사이트 공통 좌측/상단
// 메뉴 전체가 같은 HTML에 통째로 포함돼 있고, 그 메뉴 항목 중 "나눔장터"(북구청 —
// 분리수거 교환장터 서비스 소개 메뉴), "축제/행사"(중구청 — 카테고리 메뉴 라벨)처럼
// KEYWORD_RE에 걸리는 글자가 실제로 있음을 실측으로 확인함. 이런 메뉴 항목은 각
// 사이트마다 고유한 메뉴 전용 URL 패턴("/lay1/.../sublink.do", "index.ulsan?menuCd=")을
// 쓰고, 실제 게시글은 전부 "bbs/.../view.do?article_seq="나 "board/view.ulsan?..."
// 형태라 겹치지 않는다(기존 166건 전수 확인 — 이 두 패턴을 쓰는 레코드는 이 오탐
// 2건뿐이었음). 그래서 메뉴 전용 URL은 게시글 후보에서 원천적으로 제외한다.
const MENU_LINK_RE = /\/sublink\.do(?:[?#]|$)|[?&]menuCd=[^&]*$/;

function extractCandidates(html, pageUrl) {
  const out = [];
  let m;
  ANCHOR_RE.lastIndex = 0;
  while ((m = ANCHOR_RE.exec(html))) {
    const rawText = m[2].replace(/<[^>]*>/g, "");
    const text = decodeEntities(rawText);
    if (text.length < 4 || text.length > 80) continue;
    if (!KEYWORD_RE.test(text) || NOISE_RE.test(text)) continue;
    let absUrl;
    try {
      absUrl = new URL(decodeEntities(m[1]), pageUrl).href;
    } catch {
      continue;
    }
    if (MENU_LINK_RE.test(absUrl)) continue;
    out.push({ title: text, url: absUrl });
  }
  return out;
}

// 2026-10-17: 같은 글이 리스트 페이지 번호가 바뀌거나(밀양 pageIndex 사례) 검색
// 키워드가 달라져서 다른 URL로 다시 수집되는 걸 막기 위한 공용 중복 방지 키.
// seen.json은 "전체 URL"을 키로 쓰지만, 그와 별도로 "진짜 글 식별자"(idx,
// parm_bod_uid, nttId 등 게시판마다 쓰는 고유번호 파라미터)만 뽑아 비교하는 보조
// 인덱스를 같이 두고, 기존에 이미 수집된 seen.json 전체에서도 미리 만들어 둔다 —
// 이러면 과거에 다른 페이지 번호로 저장된 글도 오늘 다른 URL로 다시 안 잡힌다.
// 이전엔 확장 보드(경주/김해 등)에서만 이번 실행 한정으로 썼는데, 이번에 울산
// 보드까지 포함해 seen.json 전체 기준으로 범위를 넓혔다.
// 2026-10-22: main() 바깥 모듈 스코프로 옮겨 module.exports로 테스트 가능하게 함
// (동작은 그대로, require()해서 단독으로 검증할 수 있게 하기 위함).
// 2026-11-12 수정(점검에서 발견 — 같은 글이 매일 새로 추가됨): 중구청 보도자료 링크는 글
// 번호가 dataSid이고 쪽 번호(startPage)가 같이 붙어, 글이 다음 쪽으로 밀릴 때마다 키가
// 바뀌었다(구교마을 문화축제 4건 등). 같은 이유로 경로의 ;jsessionid=…(보성군 6건)와 네이버
// 블로그 RSS 링크의 fromRss 파라미터도 키에서 뺀다.
function canonicalDedupKey(urlStr) {
  try {
    const u = new URL(urlStr);
    const pathname = u.pathname.replace(/;jsessionid=[^/]*/i, "");
    const idParam = ["idx", "parm_bod_uid", "nttId", "bIdx", "article_seq", "dataId", "dataSid"]
      .map((k) => u.searchParams.get(k))
      .find((v) => v);
    u.searchParams.delete("fromRss");
    return idParam ? `${u.origin}${pathname}|${idParam}` : `${u.origin}${pathname}${u.search}`;
  } catch {
    return urlStr;
  }
}

// 2026-10-22 신설: 같은 글이 서로 다른 URL(파라미터만 다름)로 두 번 등록된 경우를
// 최종 저장 직전에 한 번 더 정리한다. seen.json 기반 사전 차단이 이미 있지만, 과거에
// seen.json이 아직 커밋되기 전에 수동으로 두 번 실행했을 때 실제로 뚫린 사례가
// 있었다(2026-10-15, 김해 단감축제 체험부스 모집 공고가 idx=21과
// idx=21&cpage=1&gcode=1002 두 URL로 중복 등록됨) — 그래서 canonicalDedupKey가 같은
// 항목들을 최종적으로 한 번 더 모아 하나만 남긴다. 사람이 이미 승인/거절한 항목이
// 있으면 그 결정을 보존하고(approved/rejected가 섞여 있으면 먼저 수집된 쪽을 기준),
// 전부 pending이면 그중 가장 먼저 수집된 것만 남긴다.
// 데이터를 지우거나 status를 바꾸지 않고 "중복 표시"만 한다 — 전체 건수와 각 항목의
// 승인 상태를 그대로 보존해야 하므로(요청사항), 같은 글의 나머지 항목을 배열에서
// 빼거나 status를 내리는 대신 duplicateOf 필드에 대표 항목의 id만 추가로 적어둔다.
// 홈페이지(web/index.html)는 이 필드가 있는 항목을 공개 목록에서만 건너뛴다 — 데이터
// 자체(건수·status)는 전혀 건드리지 않는다(2026-10-22, "데이터 삭제·초기화 금지"와
// "승인 건수 보존" 요청에 맞춰 삭제/status변경 방식에서 다시 변경).
function dedupeByCanonicalUrl(items) {
  const groups = new Map();
  for (const item of items) {
    const key = canonicalDedupKey(item.sourceUrl);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const out = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      out.push(group[0]);
      continue;
    }
    const sorted = [...group].sort((a, b) => new Date(a.collectedAt) - new Date(b.collectedAt));
    // 이미 승인된 게 있으면 그 결정을 대표로 삼고, 전부 미승인이면 가장 먼저 수집된
    // 것을 대표로 삼는다.
    const canonical = sorted.find((i) => i.status === "approved") || sorted[0];
    for (const item of group) {
      if (item.id === canonical.id || item.duplicateOf) {
        out.push(item); // 대표 항목이거나 이미 중복 표시된 항목 — 그대로 둠.
        continue;
      }
      out.push({ ...item, duplicateOf: canonical.id });
    }
  }
  return out;
}

// 2026-10-24 신설(요청사항): "울산 북구 관련 수집 경로만 우선 실행" — 기본 동작(cron 일정,
// 전체 지역 수집)은 그대로 두고, COLLECT_SCOPE=bukgu 환경변수가 설정됐을 때만 북구 관련
// 게시판(북구청 3종 + 북구 eminwon + 쇠부리축제)만 돌리는 opt-in 모드를 추가한다. 다른
// 지역의 코드·데이터는 전혀 건드리지 않음 — workflow_dispatch 수동 실행에서만 켤 수 있고,
// 매일 자동 실행(cron)은 기존처럼 전체 지역을 그대로 수집한다.
const BUKGU_ONLY = process.env.COLLECT_SCOPE === "bukgu";
// 2026-11-03 신설(요청사항): COLLECT_SCOPE=ulsan — 울산 게시판(region "울산")만 수집.
// 매일 자동 실행(cron)의 기본 범위. 다른 지역의 기존 데이터·기관 상태는 그대로 보존.
const ULSAN_ONLY = process.env.COLLECT_SCOPE === "ulsan";
// 2026-12-01 신설(요청사항 — 부산 수집 추가): COLLECT_SCOPE=ulsan-busan — 울산 + 부산 게시판. 매일 자동
// 실행(cron)의 새 기본 범위. COLLECT_SCOPE=busan은 부산 게시판만(수동 실행·시험용).
const ULSAN_BUSAN = process.env.COLLECT_SCOPE === "ulsan-busan";
const BUSAN_ONLY = process.env.COLLECT_SCOPE === "busan";
// 2026-12-02 신설(요청사항 — 경남 수집): COLLECT_SCOPE=gyeongnam — 경남 게시판만(수동 실행 전용). cron 범위는 그대로.
const GYEONGNAM_ONLY = process.env.COLLECT_SCOPE === "gyeongnam";
// 2026-12-02 신설(요청사항 — 경북 수집): COLLECT_SCOPE=gyeongbuk — 경북 게시판만(수동 실행 전용). cron 범위는 그대로.
const GYEONGBUK_ONLY = process.env.COLLECT_SCOPE === "gyeongbuk";
// 2026-12-02 신설(요청사항 — 대구 수집): COLLECT_SCOPE=daegu — 대구 게시판만(수동 실행 전용). cron 범위는 그대로.
const DAEGU_ONLY = process.env.COLLECT_SCOPE === "daegu";
// 2026-12-10 신설(요청사항 — 충남·충북 수집): COLLECT_SCOPE=chungnam / chungbuk — 해당 지역 게시판만(수동 실행 전용). cron 범위는 그대로.
const CHUNGNAM_ONLY = process.env.COLLECT_SCOPE === "chungnam";
const CHUNGBUK_ONLY = process.env.COLLECT_SCOPE === "chungbuk";
// 2026-11-12 신설(요청사항 — 울산 실패 3곳 복구): 아래 기관들은 해외 IP(GitHub Actions)를
// 호스팅사 방화벽에서 막아 등록 후 한 번도 Actions 수집에 성공한 적이 없음(로컬 한국 IP에서는
// 200 정상 — 2026-11-12 실측). 그래서 사용자 PC에서 COLLECT_SCOPE=kr-local로 이 기관들만
// 따로 수집해 push하고(scripts/collect-kr-local.ps1), Actions에서는 아예 건너뛰어 PC가 기록한
// 마지막 상태를 "실패"로 덮어쓰지 않게 한다.
// 2026-12-01 추가(요청사항 — 부산 실패 3곳): 부산시청·부산 중구청·부산진구청도 Actions에서만 연결 단계 실패
// (연결 시간 초과·소켓 끊김·빈 응답, 3회 재시도 모두), 같은 시각 로컬 한국 IP에서는 200 정상 — 같은 방식으로 PC 수집.
const KR_IP_ONLY_ORGS = new Set([
  "울산쇠부리축제추진위원회", "태화강마두희축제추진위원회", "울산연극협회",
  "부산광역시청", "부산광역시 중구청", "부산광역시 부산진구청",
  // 2026-12-13 추가(실측 — GitHub Actions에서 12-10~12-12 매 실행 공지사항·공연/전시/행사·고시공고(eminwon) 3개 게시판 모두
  // 접속 시간 초과, 같은 날 PC(한국 IP)에서는 정상): 해외 IP 차단으로 보고 PC 수집(kr-local·ulsan-busan)에만 둔다.
  "부산광역시 사상구청",
]);
const KR_LOCAL_ONLY = process.env.COLLECT_SCOPE === "kr-local";
const ON_GITHUB_ACTIONS = process.env.GITHUB_ACTIONS === "true";
// 2026-12-03: 기관 전체가 아니라 게시판 하나만 해외 IP에서 막히는 경우(부산 동구 고시공고)는 board.krIpOnly로 표시한다.
const isKrIpOnly = (board) => KR_IP_ONLY_ORGS.has(board.org) || board.krIpOnly === true;
function inScope(board) {
  if (KR_LOCAL_ONLY) return isKrIpOnly(board);
  if (ON_GITHUB_ACTIONS && isKrIpOnly(board)) return false;
  if (BUKGU_ONLY) return isBukguRelatedBoard(board);
  if (ULSAN_ONLY) return (board.region || "울산") === "울산";
  if (ULSAN_BUSAN) return ["울산", "부산"].includes(board.region || "울산");
  if (BUSAN_ONLY) return board.region === "부산";
  if (GYEONGNAM_ONLY) return board.region === "경남";
  if (GYEONGBUK_ONLY) return board.region === "경북";
  if (DAEGU_ONLY) return board.region === "대구";
  if (CHUNGNAM_ONLY) return board.region === "충남";
  if (CHUNGBUK_ONLY) return board.region === "충북";
  return true;
}
function isBukguRelatedBoard(board) {
  return board.city === "북구" || /북구|쇠부리/.test(board.org);
}

// ---- 2026-12-01 신설(요청사항): 공개하지 않는 "추적 대상" ----
// 연제고분판타지 축제 먹거리장터 운영 사업자 공모(접수 2026-12-01~12-14)의 선정 결과를 확인하기 위한 것.
// 공고문상 먹거리부스·푸드트럭 입점 업체는 선정된 운영 사업자가 따로 모집하므로, 결과(업체명)를 알아야
// 후속 모집 경로를 찾을 수 있다. 결과는 판매부스 모집공고가 아니라 data/tracked.json에만 기록한다
// (홈페이지 배포 대상 아님 — pages.yml은 collected.json·board_status.json만 복사). 일반 수집으로 같은 글이
// 들어와도 결과 공고는 RESULT_TITLE_RE로 general(대기)이 되고 자동 승인 대상에서도 빠진다.
// 확인 방법: ① 연제구청 게시판 2곳 직접(키워드 필터 없이 제목 전체) ② 이번까지 수집된 부산 공고(고시공고 포함) 제목.
const TRACKED_PATH = path.join(DATA_DIR, "tracked.json");
const TRACK_TARGETS = [
  {
    id: "yeonje-gobun-8th-food-operator-result",
    label: "제8회 연제고분판타지 축제 먹거리장터 운영 사업자 선정 결과",
    org: "부산광역시 연제구청",
    region: "부산",
    boards: [
      "https://www.yeonje.go.kr/portal/bbs/list.do?ptIdx=10&mId=0206010000",
      "https://www.yeonje.go.kr/portal/contents.do?mId=0206020000",
    ],
    // 주제(연제고분·먹거리장터)와 결과 표현이 둘 다 있어야 함 — 원래 공모 공고("… 선정 공모 알림")는 제외됨.
    subjectRe: /연제\s*고분|먹거리\s*장터/,
    resultRe: /선정\s*결과|결과\s*(?:공고|안내|알림|발표)|우선\s*협상|선정\s*(?:공고|안내|업체|자)|최종\s*선정/,
    note: "공모 접수 2026-12-01~12-14 이후 선정 결과 게시 예상. 입점 업체(먹거리부스·푸드트럭) 후속 모집 경로 확인용 — 공개 목록에 올리지 않음.",
  },
];
function matchesTrackTarget(target, title) {
  return target.subjectRe.test(title) && target.resultRe.test(title);
}
async function runTrackTargets(collectedItems) {
  const prev = fs.existsSync(TRACKED_PATH) ? JSON.parse(fs.readFileSync(TRACKED_PATH, "utf8")) : [];
  const out = [];
  for (const t of TRACK_TARGETS) {
    const old = prev.find((p) => p.id === t.id);
    if (!inScope({ org: t.org, region: t.region })) {
      if (old) out.push(old); // 이번 수집 범위 밖(울산만·kr-local 등) — 마지막 기록 유지
      continue;
    }
    const matches = [...((old && old.matches) || [])];
    const add = (title, url, source) => {
      if (!matches.some((x) => x.url === url)) matches.push({ title, url, source, foundAt: new Date().toISOString() });
    };
    const boardsChecked = [];
    for (const url of t.boards) {
      try {
        const html = await fetchText(url);
        // 연제구청 목록 링크 형식(extractBusanPortalBbsCandidates와 같음) — 키워드 필터 없이 모든 글 제목을 본다.
        for (const m of html.matchAll(new RegExp(BUSAN_PORTAL_BBS_RE.source, "g"))) {
          const [bIdx, ptIdx, mId] = m[1] ? [m[1], m[2], m[3]] : [m[4], m[5], m[6]];
          const title = cleanTitle(decodeEntities(m[7].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim());
          if (matchesTrackTarget(t, title)) add(title, new URL(`/portal/bbs/view.do?bIdx=${bIdx}&ptIdx=${ptIdx}&mId=${mId}`, url).href, "연제구청 게시판 직접 확인");
        }
        boardsChecked.push({ url, ok: true });
      } catch (err) {
        boardsChecked.push({ url, ok: false, error: describeFetchError(err) });
      }
    }
    for (const it of collectedItems) {
      if (it.region === t.region && matchesTrackTarget(t, it.name || "")) add(it.name, it.sourceUrl, `수집 공고(${it.sourceOrg})`);
    }
    out.push({
      id: t.id,
      label: t.label,
      note: t.note,
      status: matches.length ? "found" : "waiting",
      checkedAt: new Date().toISOString(),
      boardsChecked,
      matches,
    });
    console.log(
      `[추적] ${t.label}: ${matches.length ? `발견 ${matches.length}건 — ${matches.map((x) => x.title).join(" / ")}` : "아직 없음"}` +
        ` (게시판 ${boardsChecked.filter((b) => b.ok).length}/${boardsChecked.length}곳 확인)`
    );
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(TRACKED_PATH, JSON.stringify(out, null, 2));
}

async function main() {
  if (BUKGU_ONLY) {
    console.log("=== COLLECT_SCOPE=bukgu — 울산 북구 관련 게시판만 수집합니다 ===\n");
  }
  if (ULSAN_ONLY) {
    console.log("=== COLLECT_SCOPE=ulsan — 울산 게시판만 수집합니다 ===\n");
  }
  if (ULSAN_BUSAN) {
    console.log("=== COLLECT_SCOPE=ulsan-busan — 울산·부산 게시판을 수집합니다 ===\n");
  }
  if (BUSAN_ONLY) {
    console.log("=== COLLECT_SCOPE=busan — 부산 게시판만 수집합니다 ===\n");
  }
  if (GYEONGNAM_ONLY) {
    console.log("=== COLLECT_SCOPE=gyeongnam — 경남 게시판만 수집합니다 ===\n");
  }
  if (GYEONGBUK_ONLY) {
    console.log("=== COLLECT_SCOPE=gyeongbuk — 경북 게시판만 수집합니다 ===\n");
  }
  if (DAEGU_ONLY) {
    console.log("=== COLLECT_SCOPE=daegu — 대구 게시판만 수집합니다 ===\n");
  }
  if (CHUNGNAM_ONLY) {
    console.log("=== COLLECT_SCOPE=chungnam — 충남 게시판만 수집합니다 ===\n");
  }
  if (CHUNGBUK_ONLY) {
    console.log("=== COLLECT_SCOPE=chungbuk — 충북 게시판만 수집합니다 ===\n");
  }
  if (KR_LOCAL_ONLY) {
    console.log(`=== COLLECT_SCOPE=kr-local — 해외 IP 차단 기관(${[...KR_IP_ONLY_ORGS].join(", ")})만 수집합니다 ===\n`);
  } else if (ON_GITHUB_ACTIONS) {
    console.log(`(해외 IP 차단 기관 ${KR_IP_ONLY_ORGS.size}곳은 Actions에서 건너뜀 — 사용자 PC의 kr-local 수집이 담당)\n`);
  }

  const seen = fs.existsSync(SEEN_PATH) ? JSON.parse(fs.readFileSync(SEEN_PATH, "utf8")) : {};
  const existingCollected = fs.existsSync(OUT_PATH) ? JSON.parse(fs.readFileSync(OUT_PATH, "utf8")) : [];
  const stillPendingUrls = new Set(existingCollected.map((i) => i.url));

  const seenCanonical = new Set(Object.keys(seen).map(canonicalDedupKey));

  const newItems = [];
  const perBoardCounts = [];
  let schoolExcludedTotal = 0;
  let outsideExcludedTotal = 0;

  // 2026-10-19: "실제 수집에 성공한 기관과 실패한 기관을 구분"하기 위한 기관(org) 단위
  // 집계. 같은 기관이 게시판 여러 개(북구청 3개, 울주군청 키워드별 7개 등)로 등록돼 있으니
  // 기관명으로 묶어서, 그중 하나라도 fetch에 성공하면 그 기관은 "ok"로 본다 — 사람이 볼 땐
  // "울주군청이 수집 중이냐"가 궁금한 거지 "울주군청 검색어 3번째 게시판이냐"가 아니기 때문.
  // 전부 실패한 기관만 "fetch_failed"로 남겨 홈페이지에서 바로 구분할 수 있게 한다.
  const orgStatus = new Map();
  function recordBoardResult(board, ok, detail) {
    const key = board.org;
    const prev = orgStatus.get(key) || {
      org: board.org,
      region: board.region || "울산",
      boards: 0,
      okBoards: 0,
      failedBoards: 0,
      lastError: null,
    };
    prev.boards += 1;
    if (ok) {
      prev.okBoards += 1;
    } else {
      prev.failedBoards += 1;
      prev.lastError = detail;
    }
    orgStatus.set(key, prev);
  }

  // 2026-10-24 리팩터(요청사항 — 북구청 간헐적 CONNECT_TIMEOUT에 대해 "같은 방식의
  // 즉시 재시도"가 아니라 다른 전략을 시도하기 위한 준비): 보드 1개 처리 로직을 함수로
  // 뽑아서, 아래 본 루프와 맨 뒤의 "지연 재시도 패스"(processStandardBoard) 양쪽에서
  // 재사용한다. 동작 자체는 그대로이고, 코드만 재사용 가능하게 함수로 옮긴 것.
  async function processStandardBoard(board) {
    const html = await fetchText(board.url);
    const candidates = extractCandidates(html, board.url);
    recordBoardResult(board, true);

      // 2026-10-24 신설: "매칭 N건"만으론 그중 몇 건이 실제로 새로 저장됐고 몇 건이
      // 이미 수집된 글(중복)이라 건너뛰었는지 로그에서 알 수 없었음(요청사항 — GitHub
      // Actions 로그에서 신규/중복/실패를 구분할 수 있게 개선). 보드 1개 처리가 끝난
      // 뒤 한 줄로 합쳐서 출력한다.
      let newCount = 0;
      let dupCount = 0;
      let invalidCount = 0;
      let schoolCount = 0;
      let outsideCount = 0;
      for (const c of candidates) {
        // 2026-10-23 신설: "javascript:;" 같은 실행 불가 href가 그대로 섞여 들어오는
        // 경우(실측 — 울주군청 통합검색 페이지의 "실시간 인기검색어" 위젯이 검색결과
        // 목록처럼 보이는 <a href="javascript:;">를 내보냄)를 걸러낸다. 이런 후보는
        // 원문 URL이 영원히 없는 "확인 불가" 데이터만 쌓이게 되므로, seen 등록 전에
        // 미리 제외해 깨진 레코드가 생기지 않게 한다.
        if (!/^https?:\/\//i.test(c.url)) {
          invalidCount++;
          continue;
        }
        if (SCHOOL_EXCLUDE_RE.test(c.title)) {
          schoolCount++;
          schoolExcludedTotal++;
          continue; // 요청사항 — 학교 주관/대상 모집공고는 수집 대상에서 제외
        }
        // 2026-12-02: 경남·경북·대구 게시판은 제목의 자기 지역 지명(창원·포항·대구 등)이 곧 관할 지역이라 이 필터를 적용하지 않음.
        // 2026-12-03 수정(점검에서 발견): 부산 게시판도 "부산 OO마켓 셀러 모집"처럼 제목에 "부산"이 있으면 울산 외 지역으로
        // 버려지고 있었음 — 다른 두 경로(eminwon·주최기관)처럼 울산 게시판에만 적용한다.
        if ((board.region || "울산") === "울산" && isOutsideUlsanTitle(c.title)) {
          outsideCount++;
          outsideExcludedTotal++;
          continue; // 요청사항 — 울산 외 지역 행사 안내 제외
        }
        if (seen[c.url]) {
          dupCount++;
          continue; // already surfaced in a past run
        }
        const ckey = canonicalDedupKey(c.url);
        if (seenCanonical.has(ckey)) {
          dupCount++;
          continue; // 같은 글이 다른 페이지/파라미터로 재수집되는 것 방지
        }
        seenCanonical.add(ckey);
        seen[c.url] = { firstSeen: new Date().toISOString(), org: board.org };
        newCount++;

        // 2026-10-16: 경주·김해·밀양과 동일한 기준(classifyNotice)을 울산 보드에도 적용해
        // 판매부스·체험부스·프리마켓 등 실제 부스 모집만 noticeType="recruit"(우선 검토)로
        // 남기고, 축제 개최/종료 소식이나 교육·자원봉사 등 부스 무관 모집은 "general"로,
        // 제목만으로 애매하면 "review"로 구분한다. (분류 정확도 개선 요청에 따른 변경)
        const cls = await fetchAndClassifyDetail(c.url, c.title, "울산", null, null, {
          attachmentReview: (board.region || "울산") === "울산", // 2026-11-08: 울산 게시판은 본문·첨부 모집 문맥 확인
        });
        newItems.push({
          // sha256 of the full URL, not a truncated base64 of it — URLs from the
          // same board share a long prefix, so slicing plain base64 collided across
          // different articles (fixed 2026-10-05).
          id: `gh-${require("crypto").createHash("sha256").update(c.url).digest("base64url").slice(0, 16)}`,
          name: c.title,
          region: "울산",
          city: board.city || null,
          eventCity: extractEventCity(cls.venue),
          sourceOrg: board.sourceOrg,
          sourceUrl: c.url,
          applyStart: cls.applyStart,
          applyEnd: cls.applyEnd,
          festivalStart: cls.festivalStart,
          festivalEnd: cls.festivalEnd,
          applyLink: cls.applyLink,
          venue: cls.venue,
          boothCount: cls.boothCount,
          fee: cls.fee,
          facilities: cls.facilities,
          applyMethod: cls.applyMethod,
          boothType: cls.boothType,
          eligibility: cls.eligibility,
          ulsanEligible: cls.ulsanEligible,
          eligibilityCategory: cls.eligibilityCategory,
          restrictedRegion: cls.restrictedRegion,
          attachmentParsed: cls.attachmentParsed,
          linkStatus: cls.linkStatus,
          linkCheckedAt: cls.linkCheckedAt,
          linkCheckDetail: cls.linkCheckDetail,
          collectedAt: new Date().toISOString(),
          status: decideAutoPublishStatus(cls),
          organizerType: "official",
          noticeType: cls.noticeType,
          boothEvidence: cls.boothEvidence,
          recruitStatus: cls.recruitStatus,
          memo: `자동수집(GitHub Actions, ${board.org}). ${cls.memo}`,
        });
      }
      perBoardCounts.push(
        `${board.sourceOrg}: ${candidates.length}건 매칭 (원본 앵커 ${(html.match(/<a\s/g) || []).length}개 중) → 신규 ${newCount}건, 중복 ${dupCount}건${invalidCount ? `, 무효링크 ${invalidCount}건` : ""}${schoolCount ? `, 학교제외 ${schoolCount}건` : ""}${outsideCount ? `, 타지역제외 ${outsideCount}건` : ""}`
      );
      return html;
  }

  // 2026-11-08 변경(요청사항 — 울산 관공서 게시판 수집 범위를 "실제 게시 날짜 기준 최근 7일 이상"으로):
  // pageGroup이 있는 보드는 쪽 번호 순서대로 읽다가, 최소 쪽수(minPages)를 넘겼고 그 쪽의 가장
  // 오래된 게시일이 기준일(오늘-7일) 이전이면 그 게시판의 남은 쪽은 건너뛴다(최대 maxPages까지).
  // 읽은 날짜 범위는 게시판마다 로그와 수집 상태(coverage)에 남기고, 7일을 못 채우면 "범위 부족"으로 표시.
  const COVERAGE_DAYS = 7;
  const coverageCutoff = new Date(Date.now() - COVERAGE_DAYS * 86400000).toISOString().slice(0, 10);
  const pageGroups = new Map(); // pageGroup -> 이번 실행(또는 지연 재시도)에서의 쪽 넘김 상태
  // 2026-11-08 수정(GitHub Actions 실측 — 접속 장애 날 북구청 지연 재시도가 36개 쪽 주소를 하나씩 다시
  // 두드려 약 25분이 걸림): 1차 수집과 지연 재시도가 같은 함수를 쓴다. 게시판마다 1쪽부터 읽고, 접속에
  // 성공한 게시판만 다음 쪽으로 넘어가며, 어느 쪽에서든 접속에 실패하면 그 게시판의 남은 쪽은 요청하지 않는다.
  async function runPagedBoards(boards, logPrefix = "") {
    const started = new Set();
    for (const board of boards) {
      let g = null;
      if (board.pageGroup) {
        if (!started.has(board.pageGroup)) {
          started.add(board.pageGroup); // 이번 호출에서 처음 만난 게시판 — 상태를 새로 시작(재시도 시 1쪽부터)
          pageGroups.set(board.pageGroup, { covered: false, failed: false, failedAt: null, error: null, pagesRead: 0, newest: null, oldest: null, retried: !!logPrefix, board });
        }
        g = pageGroups.get(board.pageGroup);
        if (g.covered) continue; // 7일을 확보했거나 접속에 실패한 게시판의 나머지 쪽
      }
      try {
        const html = await processStandardBoard(board);
        if (g) {
          g.pagesRead = board.page;
          const dates = listPageDates(html);
          if (dates.length) {
            g.newest = !g.newest || dates[dates.length - 1] > g.newest ? dates[dates.length - 1] : g.newest;
            g.oldest = !g.oldest || dates[0] < g.oldest ? dates[0] : g.oldest;
          }
          // 최근 60일 안의 날짜가 3개 미만인 쪽은 대부분 오래된 글이라는 뜻 — 범위 충족으로 본다.
          const reached = dates.length < 3 || dates[0] <= coverageCutoff;
          if (board.page >= board.minPages && reached) g.covered = true;
        }
      } catch (err) {
        perBoardCounts.push(`${logPrefix}${board.sourceOrg}${board.page ? ` ${board.page}쪽` : ""}: FETCH FAILED (재시도 ${FETCH_MAX_RETRIES}회 모두 실패) — ${describeFetchError(err)}`);
        recordBoardResult(board, false, describeFetchError(err));
        if (g) Object.assign(g, { covered: true, failed: true, failedAt: board.page, error: describeFetchError(err) });
      }
    }
  }
  // 수집 범위 기록 — 지연 재시도까지 끝난 뒤 한 번만 쓴다(재시도한 게시판은 재시도 결과 기준).
  function writeCoverageNotes() {
    for (const [groupKey, g] of pageGroups) {
      const tag = g.retried ? " [지연 재시도 결과]" : "";
      let note;
      if (g.failed && g.pagesRead === 0) {
        note = `${groupKey}: 접속 실패로 범위 미확인 (${classifyFailure(g.error)} — 1쪽부터 실패, 추가 쪽 요청 안 함)${tag}`;
      } else if (g.failed) {
        note = `${groupKey}: ${g.pagesRead}쪽까지 읽음(게시일 ${g.oldest || "?"} ~ ${g.newest || "?"}), ${g.failedAt}쪽에서 접속 실패 — 범위 일부 미확인 (${classifyFailure(g.error)})${tag}`;
      } else {
        const enough = !g.oldest || g.oldest <= coverageCutoff || g.pagesRead < g.board.maxPages;
        note = `${groupKey}: ${g.pagesRead}쪽 읽음, 게시일 ${g.oldest || "?"} ~ ${g.newest || "?"}${enough ? "" : ` — 범위 부족(최근 ${COVERAGE_DAYS}일 미만, 최대 ${g.board.maxPages}쪽 도달)`}${tag}`;
      }
      perBoardCounts.push(`[수집 범위] ${note}`);
      const o = orgStatus.get(g.board.org);
      if (o) (o.coverage = o.coverage || []).push(note);
    }
  }
  await runPagedBoards(BOARDS.filter(inScope));

  // ---- 경주·김해·밀양·영주·경산·창원·하동 확대분: 실제 모집 여부까지 분류해서 기록 ----
  // 사이트마다 목록 마크업이 달라 전용 추출기를 쓰는 곳이 있다(밀양/영주·경산/창원) — 그 외
  // 흐름(상세페이지 분류, dedup, 데이터 저장)은 전부 동일하게 재사용한다.
  for (const board of [
    ...BUKGU_FESTIVAL_BOARDS,
    ...JUNGGU_FESTIVAL_BOARDS,
    ...NAMGU_FESTIVAL_BOARDS,
    ...ULSAN_FOUNDATION_BOARDS,
    ...ULSAN_FACILITIES_BOARDS,
    ...ULSAN_YOUTH_BOARDS,
    ...USMBC_BOARDS,
    ...JECHEON_BOARDS,
    ...FOUNDATION_BOARDS,
    ...SCRIPT_LINK_BOARDS,
    ...SEOMUN_BOARDS,
    ...SANGSANG_BOARDS,
    ...ANDONG_CC_BOARDS,
    ...VISITBUSAN_BOARDS,
    ...DGBG_BOARDS,
    ...YCTF_BOARDS,
    ...DNF25_BOARDS,
    ...ULSAN_SME_BOARDS,
    ...POHANG_GOSI_BOARDS,
    ...GYEONGJU_NOTICE_SEARCH_BOARDS,
    ...GIJANG_NOTICE_BOARDS,
    ...CHANGWON_NEWS_BOARDS,
    ...CHANGWON_GUNHANG_BOARDS,
    ...KAKAO_CHANNEL_BOARDS,
    ...DAANGN_PROFILE_BOARDS,
    ...GYEONGJU_GIMHAE_BOARDS,
    ...MIRYANG_BOARDS,
    ...YEONGJU_GYEONGSAN_BOARDS,
    ...CHANGWON_BOARDS,
    ...HADONG_BOARDS,
    ...YUDEUNG_BOARDS,
    ...NATIONWIDE_PHASE1_BOARDS,
    ...NATIONWIDE_PHASE2_BOARDS,
    ...NATIONWIDE_PHASE3_BOARDS,
    ...BUSAN_BOARDS,
    ...DAEGU_BOARDS,
    ...NATIONWIDE_PHASE4_BOARDS,
    ...NATIONWIDE_PHASE5_BOARDS,
    ...NATIONWIDE_PHASE6_BOARDS,
    ...NATIONWIDE_PHASE7_BOARDS,
    ...NATIONWIDE_PHASE8_BOARDS,
    ...NATIONWIDE_PHASE9_BOARDS,
    ...NATIONWIDE_PHASE10_BOARDS,
  ].filter(inScope)) {
    // 2026-12-11(robots 준수 점검): 사이트 robots.txt가 일반 수집기("User-agent: *")에 금지한 게시판은 읽지 않는다.
    if (ROBOTS_DISALLOWED_URL_RE.test(board.url)) {
      perBoardCounts.push(`${board.sourceOrg}: robots.txt 금지 경로라 수집 안 함`);
      continue;
    }
    try {
      // 2026-12-10: 목록을 POST JSON으로만 주는 게시판(상상마당 공모 목록)은 board.listLoader로 받는다(그 외는 기존 GET).
      const html = board.listLoader ? await board.listLoader(board) : await fetchText(board.url);
      const extractFn = board.extractor || ((h, u) => extractPostCandidates(h, u, NEW_SITE_KEYWORD_RE));
      const candidates = extractFn(html, board.url);
      perBoardCounts.push(`${board.sourceOrg}: ${candidates.length}건 매칭 (원본 앵커 ${(html.match(/<a\s/g) || []).length}개 중)`);
      recordBoardResult(board, true);

      for (const c of candidates) {
        if (SCHOOL_EXCLUDE_RE.test(c.title)) {
          schoolExcludedTotal++;
          continue; // 요청사항 — 학교 주관/대상 모집공고는 수집 대상에서 제외
        }
        if (board.region === "울산" && isOutsideUlsanTitle(c.title)) {
          outsideExcludedTotal++;
          continue; // 요청사항 — 울산 게시판에 올라온 타지역 행사 안내 제외
        }
        if (seen[c.url]) continue;
        const ckey = canonicalDedupKey(c.url);
        if (seenCanonical.has(ckey)) continue;
        seenCanonical.add(ckey);
        seen[c.url] = { firstSeen: new Date().toISOString(), org: board.org };

        // 2026-12-10: robots.txt Crawl-delay가 있는 사이트(계룡시문화관광재단 30초)는 상세 요청 사이를 그만큼 띄운다.
        if (board.crawlDelayMs) await sleep(board.crawlDelayMs);
        // 2026-12-10: 목록이 JSON이라 상세 본문도 JSON으로 받아야 하는 게시판(진주남강유등축제)은 board.detailLoader로 본문 HTML을 만든다.
        const detailHtml = c.detailHtml || (board.detailLoader ? await board.detailLoader(c) : null);
        const cls = await fetchAndClassifyDetail(c.url, c.title, board.region, c.postedDate || null, detailHtml, {
          // 2026-11-08: 주최기관 한정 → 울산 게시판 전체로 확대. 2026-12-01: 부산 게시판도(본문·첨부 기반 자동 승인).
          attachmentReview: board.region === "울산" || board.region === "부산",
        });
        // 2026-12-03 신설(부산 사회적경제지원센터 실측 — "상상하는 마케트 11월 셀러 모집" 본문에 날짜가 없음): 본문·첨부에서
        // 모집기간을 전혀 못 찾았고 목록에 공식 모집기간(listApplyEnd)이 적혀 있으면 그 값을 쓴다(마감 처리가 되도록).
        if (!cls.applyStart && !cls.applyEnd && c.listApplyEnd) {
          cls.applyStart = c.listApplyStart || null;
          cls.applyEnd = c.listApplyEnd;
          const t = new Date().toISOString().slice(0, 10);
          cls.recruitStatus = t > c.listApplyEnd ? "closed" : c.listApplyStart && t >= c.listApplyStart ? "open" : "unknown";
          cls.memo = `${cls.memo} [모집기간은 게시판 목록 표기(${cls.applyStart || "?"}~${cls.applyEnd}) 기준]`;
        }
        newItems.push({
          id: `gh-${require("crypto").createHash("sha256").update(c.url).digest("base64url").slice(0, 16)}`,
          name: c.title,
          region: board.region,
          city: board.city,
          sourceOrg: board.sourceOrg,
          // 2026-11-08: 민간·주최기관 수집처만 출처 구분값을 남긴다(기존 보드 항목 형식은 그대로).
          ...(board.sourceCategory ? { sourceCategory: board.sourceCategory } : {}),
          sourceUrl: c.url,
          postedDate: c.postedDate || null,
          applyStart: cls.applyStart,
          applyEnd: cls.applyEnd,
          festivalStart: cls.festivalStart,
          festivalEnd: cls.festivalEnd,
          applyLink: cls.applyLink,
          venue: cls.venue,
          boothCount: cls.boothCount,
          fee: cls.fee,
          facilities: cls.facilities,
          applyMethod: cls.applyMethod,
          boothType: cls.boothType,
          eligibility: cls.eligibility,
          ulsanEligible: cls.ulsanEligible,
          eligibilityCategory: cls.eligibilityCategory,
          restrictedRegion: cls.restrictedRegion,
          attachmentParsed: cls.attachmentParsed,
          linkStatus: cls.linkStatus,
          linkCheckedAt: cls.linkCheckedAt,
          linkCheckDetail: cls.linkCheckDetail,
          collectedAt: new Date().toISOString(),
          status: decideAutoPublishStatus(cls),
          organizerType: "official",
          noticeType: cls.noticeType,
          boothEvidence: cls.boothEvidence,
          recruitStatus: cls.recruitStatus,
          memo: `자동수집(GitHub Actions, ${board.org} — 검증된 공식 URL). ${cls.memo}`,
        });
      }
    } catch (err) {
      // 2026-10-24 신설(요청사항): 대체 경로를 조사했는데도 못 찾은 보드(board.
      // accessUnavailableNote)는 실패할 때 "언젠가 재시도하면 될 것" 같은 일반
      // fetch_failed 문구 대신 "수집 불가"임을 명확히 덧붙인다 — 억지로 성공
      // 처리하지 않고, 사람이 board_status.json/로그만 보고도 바로 알 수 있게.
      const detail = board.accessUnavailableNote
        ? `${describeFetchError(err)} [${board.accessUnavailableNote}]`
        : describeFetchError(err);
      perBoardCounts.push(`${board.sourceOrg}: FETCH FAILED (재시도 ${FETCH_MAX_RETRIES}회 모두 실패) — ${detail}`);
      recordBoardResult(board, false, detail);
    }
  }

  // ---- 북구청·동구청·남구청 eminwon 고시공고: 목록 발견은 Playwright, 그 다음은
  // 전부 기존 순수 HTTP 분류/첨부파일 로직 재사용(collect-playwright.js 상단 주석 참고).
  // Playwright/크로미움이 설치 안 된 환경에서도 이 기관들만 fetch_failed로 분리되고
  // 나머지 수집은 그대로 진행되도록 기관별 try/catch로 감싼다.
  // 2026-10-24 리팩터: 표준 보드와 동일한 이유로 함수화 — 맨 뒤 지연 재시도 패스에서 재사용.
  async function processEminwonBoard(board) {
    const candidates = await fetchEminwonCandidates(board.listUrl, NEW_SITE_KEYWORD_RE, NOISE_RE, { pages: board.pages, abort: board.abort, formSubmit: board.formSubmit, timeoutMs: board.timeoutMs });
    recordBoardResult(board, true);

      // 2026-10-24 신설: 다른 두 반복문과 동일하게 신규/중복 건수를 구분해 로그에 남김.
      let newCount = 0;
      let dupCount = 0;
      for (const c of candidates) {
        if (SCHOOL_EXCLUDE_RE.test(c.title)) {
          schoolExcludedTotal++;
          continue; // 요청사항 — 학교 주관/대상 모집공고는 수집 대상에서 제외
        }
        if (board.region === "울산" && isOutsideUlsanTitle(c.title)) {
          outsideExcludedTotal++;
          continue; // 요청사항 — 울산 외 지역 행사 안내 제외(울산 게시판만 — 2026-12-01 부산 eminwon 추가)
        }
        const detailUrl = buildEminwonDetailUrl(board.host, c.id);
        if (seen[detailUrl]) {
          dupCount++;
          continue;
        }
        const ckey = canonicalDedupKey(detailUrl);
        if (seenCanonical.has(ckey)) {
          dupCount++;
          continue;
        }
        seenCanonical.add(ckey);
        seen[detailUrl] = { firstSeen: new Date().toISOString(), org: board.org };
        newCount++;

        // 2026-10-23 신설: 목록 화면 제목이 길면 "..."로 잘려 있어(실측: 북구청
        // id=45135) 상세페이지를 한 번 더 받아 전체 제목으로 보정한다. 보정에
        // 실패해도(네트워크 오류 등) 목록 제목으로 계속 진행 — 전체 수집을 막지 않음.
        let title = c.title;
        try {
          const detailHtmlForTitle = await fetchText(detailUrl);
          const fullTitle = extractEminwonDetailTitle(detailHtmlForTitle);
          if (fullTitle) title = fullTitle;
        } catch {
          /* 보정 실패 — 목록 제목 그대로 사용 */
        }

        const cls = await fetchAndClassifyDetail(detailUrl, title, board.region, null, null, {
          attachmentReview: board.region === "울산" || board.region === "부산", // 2026-11-08: 고시공고도 본문·첨부 모집 문맥 확인(2026-12-01 부산 추가)
        });
        newItems.push({
          id: `gh-${require("crypto").createHash("sha256").update(detailUrl).digest("base64url").slice(0, 16)}`,
          name: title,
          region: board.region,
          city: board.city || null,
          eventCity: extractEventCity(cls.venue),
          sourceOrg: board.sourceOrg,
          sourceUrl: detailUrl,
          applyStart: cls.applyStart,
          applyEnd: cls.applyEnd,
          festivalStart: cls.festivalStart,
          festivalEnd: cls.festivalEnd,
          applyLink: cls.applyLink,
          venue: cls.venue,
          boothCount: cls.boothCount,
          fee: cls.fee,
          facilities: cls.facilities,
          applyMethod: cls.applyMethod,
          boothType: cls.boothType,
          eligibility: cls.eligibility,
          ulsanEligible: cls.ulsanEligible,
          eligibilityCategory: cls.eligibilityCategory,
          restrictedRegion: cls.restrictedRegion,
          attachmentParsed: cls.attachmentParsed,
          linkStatus: cls.linkStatus,
          linkCheckedAt: cls.linkCheckedAt,
          linkCheckDetail: cls.linkCheckDetail,
          collectedAt: new Date().toISOString(),
          status: decideAutoPublishStatus(cls),
          organizerType: "official",
          noticeType: cls.noticeType,
          boothEvidence: cls.boothEvidence,
          recruitStatus: cls.recruitStatus,
          memo: `자동수집(GitHub Actions, ${board.org} — 헤드리스 브라우저로 목록 발견). ${cls.memo}`,
        });
      }
      perBoardCounts.push(
        `${board.sourceOrg}: ${candidates.length}건 매칭 (헤드리스 브라우저로 목록 발견) → 신규 ${newCount}건, 중복 ${dupCount}건`
      );
  }

  for (const board of EMINWON_PLAYWRIGHT_BOARDS.filter(inScope)) {
    try {
      await processEminwonBoard(board);
    } catch (err) {
      perBoardCounts.push(`${board.sourceOrg}: FETCH FAILED (헤드리스 브라우저 목록 발견 실패) — ${describeFetchError(err)}`);
      recordBoardResult(board, false, describeFetchError(err));
    }
  }

  // ---- 2026-11-08 신설(민간 수집 2차): 플리모아 외부마켓소식 울산 공고(공개 화면만 읽음) ----
  // 전부 관리자 검토 대기로 들어가고, 다른 사이트에 이미 있는 같은 행사는 건너뛴다.
  // 2026-12-02: 지역별(울산·부산·경남·경북) 게시판을 차례로 — 수집 범위(inScope)는 지역으로 판단.
  for (const board of FLEAMOA_BOARDS.filter(inScope)) {
    try {
      const markets = await fetchFleamoaMarkets(board.region);
      let added = 0;
      let dup = 0;
      let refreshed = 0;
      for (const m of markets) {
        if (seen[m.url]) {
          // 2026-11-12: 이미 수집한 공고도 다시 읽은 화면으로 마감·상시·빈 칸을 갱신(전에는 첫 수집 값에 고정됨)
          const prev = existingCollected.find((i) => i.sourceUrl === m.url);
          if (prev) {
            const changes = refreshFleamoaItem(prev, buildFleamoaItem(m, undefined, board));
            if (changes.length) {
              refreshed++;
              console.log(`  [갱신] 플리모아 "${prev.name}": ${changes.join(", ")}`);
            }
          }
          continue;
        }
        const item = buildFleamoaItem(m, undefined, board);
        seen[m.url] = { firstSeen: new Date().toISOString(), org: board.org };
        const d = findCrossSourceDuplicate(item, [...existingCollected, ...newItems]);
        if (d) {
          dup++;
          console.log(`  [중복 건너뜀] 플리모아 "${item.name}" = 기존 "${d.name}" (${d.sourceOrg})`);
          continue;
        }
        await verifyPrivateOriginal(item); // 2026-12-01: 주최 측 원문으로 기간·신청방법 확인되면 자동 승인(새 공고만)
        newItems.push(item);
        added++;
      }
      perBoardCounts.push(`${board.sourceOrg}: ${board.region} ${markets.length}건 (헤드리스 브라우저) → 신규 ${added}건, 기존 갱신 ${refreshed}건, 타사이트 중복 ${dup}건`);
      recordBoardResult(board, true);
    } catch (err) {
      perBoardCounts.push(`${board.sourceOrg}: FETCH FAILED (헤드리스 브라우저) — ${describeFetchError(err)}`);
      recordBoardResult(board, false, describeFetchError(err));
    }
  }

  // ---- 2026-11-08 신설(민간 수집 3차): 트럭공고 울산 푸드트럭 모집(공개 페이지, 일반 HTTP) ----
  // 장소에 울산 외 지역이 함께 적힌 공고(예: "울산 · 포항")는 울산 행사인지 불분명해 제외한다.
  // 2026-12-02: 지역별(울산·부산·경남·경북) 페이지를 차례로. 한 공고가 여러 지역 페이지에 걸려도 seen으로 한 번만 처리.
  for (const board of TRUCKGONGGO_BOARDS.filter(inScope)) {
    try {
      const rows = extractTruckgonggoRows(await fetchText(board.url), board.url);
      let added = 0;
      let dup = 0;
      let outside = 0;
      for (const row of rows) {
        if (seen[row.url]) continue;
        const detail = parseTruckgonggoDetail(await fetchText(row.url));
        const place = detail.fields["장소"] || row.sub;
        if (!isTruckgonggoPlaceInRegion(place, board)) {
          outside++;
          console.log(`  [지역 불명확 제외] 트럭공고 "${row.title}" — 장소: ${place}`);
          seen[row.url] = { firstSeen: new Date().toISOString(), org: board.org };
          continue;
        }
        const item = buildTruckgonggoItem(row, detail, undefined, board);
        seen[row.url] = { firstSeen: new Date().toISOString(), org: board.org };
        const d = findCrossSourceDuplicate(item, [...existingCollected, ...newItems]);
        if (d) {
          dup++;
          console.log(`  [중복 건너뜀] 트럭공고 "${item.name}" = 기존 "${d.name}" (${d.sourceOrg})`);
          continue;
        }
        newItems.push(item);
        added++;
      }
      perBoardCounts.push(
        `${board.sourceOrg}: 목록 ${rows.length}건 → 신규 ${added}건, 중복 ${dup}건, 지역 불명확 제외 ${outside}건`
      );
      recordBoardResult(board, true);
    } catch (err) {
      perBoardCounts.push(`${board.sourceOrg}: FETCH FAILED (재시도 ${FETCH_MAX_RETRIES}회 모두 실패) — ${describeFetchError(err)}`);
      recordBoardResult(board, false, describeFetchError(err));
    }
  }

  // ---- 2026-12-10 신설(3시간 작업 — 민간 누락 확인): 트럭공고 사이트맵(robots 허용)의 전체 공고 ----
  // 지역 페이지는 최신 일부만 보여 준다(실측 12/10: 사이트맵 공고 225건 중 192건이 미확인 — 창원과학체험관·마산 아파트·김천
  // 배구 홈경기 등 수집 지역 공고 포함). 아직 안 본 공고만 상세를 열어 장소로 지역을 정한다.
  //   - 이번 실행 범위의 지역 → 담는다(지역 페이지와 같은 판정·중복 확인)
  //   - 7개 수집 지역이지만 이번 범위 밖 → seen에 pendingRegion으로 남겨 그 지역 실행에서 담는다
  //   - 수집 지역 밖이거나 행사일이 지난 공고 → seen(다시 열지 않음)
  {
    const boards = TRUCKGONGGO_BOARDS.filter(inScope);
    if (boards.length) {
      const counts = { added: 0, dup: 0, outside: 0, past: 0, otherScope: 0, opened: 0 };
      try {
        const xml = await fetchText("https://www.truckgonggo.com/sitemap.xml");
        const urls = [...xml.matchAll(/<loc>(https:\/\/(?:www\.)?truckgonggo\.com\/notice\/[^<]+)<\/loc>/g)].map((m) =>
          m[1].replace("://truckgonggo.com", "://www.truckgonggo.com")
        );
        const known = new Set([...existingCollected, ...newItems].map((i) => i.sourceUrl));
        const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
        for (const url of urls) {
          const prev = seen[url];
          if (known.has(url)) continue;
          if (prev && !(prev.pendingRegion && boards.some((b) => b.region === prev.pendingRegion))) continue;
          const html = await fetchText(url);
          counts.opened++;
          const detail = parseTruckgonggoDetail(html);
          const title = decodeEntities((html.match(/<meta property="og:title" content="([^"]*)"/) || [])[1] || "")
            .replace(/\s*·\s*[^·]*·\s*트럭공고\s*$/, "")
            .replace(/\s*·\s*트럭공고\s*$/, "")
            .trim();
          const place = detail.fields["장소"] || "";
          const board = boards.find((b) => isTruckgonggoPlaceInRegion(place, b));
          if (!board) {
            const pending = TRUCKGONGGO_BOARDS.find((b) => isTruckgonggoPlaceInRegion(place, b));
            if (pending) {
              seen[url] = { firstSeen: (prev && prev.firstSeen) || new Date().toISOString(), org: pending.org, pendingRegion: pending.region, note: "사이트맵 — 해당 지역 수집 때 담음" };
              counts.otherScope++;
            } else {
              seen[url] = { firstSeen: new Date().toISOString(), org: "트럭공고", note: "사이트맵 — 수집 지역 밖·지역 불명확" };
              counts.outside++;
            }
            continue;
          }
          const item = buildTruckgonggoItem({ url, title: title || url.split("/").filter(Boolean).pop(), sub: place }, detail, undefined, board);
          seen[url] = { firstSeen: new Date().toISOString(), org: board.org };
          const lastDay = item.festivalEnd || item.festivalStart;
          // 마감일이 지났거나(지자체 공고는 행사일 없이 마감일만 있음 — 실측 양산·합천·진주) 마감일 없이 행사일이 지난 공고는 담지 않는다.
          if ((item.applyEnd && item.applyEnd < today) || (!item.applyEnd && lastDay && lastDay < today)) {
            seen[url].note = "사이트맵 — 지난 행사·마감 공고";
            counts.past++;
            continue;
          }
          item.memo = `${item.memo} [사이트맵에서 발견 — 지역 페이지 목록에는 없던 공고]`;
          const d = findCrossSourceDuplicate(item, [...existingCollected, ...newItems]);
          if (d) {
            counts.dup++;
            console.log(`  [중복 건너뜀] 트럭공고(사이트맵) "${item.name}" = 기존 "${d.name}" (${d.sourceOrg})`);
            continue;
          }
          newItems.push(item);
          counts.added++;
        }
        perBoardCounts.push(
          `트럭공고 사이트맵: 공고 ${urls.length}건 중 상세 ${counts.opened}건 확인 → 신규 ${counts.added}건, 중복 ${counts.dup}건, 지난 행사 ${counts.past}건, 다른 수집 지역(다음 실행) ${counts.otherScope}건, 수집 지역 밖 ${counts.outside}건`
        );
      } catch (err) {
        perBoardCounts.push(`트럭공고 사이트맵: FETCH FAILED — ${describeFetchError(err)}`);
      }
    }
  }

  // ---- 2026-12-03 신설(요청사항 — 핀틀 자동 수집): 지역별 "모집 중" 목록(공개 JSON) ----
  // 이미 있는 핀틀 항목(수동 등록분은 /events/{slug} 주소)은 비어 있는 마감일만 채운다 — 사람이 정한 값은 그대로.
  for (const board of PINTL_BOARDS.filter(inScope)) {
    try {
      const version = extractPintlVersion(await fetchText(board.url));
      if (!version) throw new Error("화면 버전을 찾지 못함(페이지 구조 변경 의심)");
      const list = await fetchPintlPage(board.url, version);
      const rows = (list.items && list.items.data) || [];
      const regionLabel = board.region;
      let added = 0;
      let dup = 0;
      let refreshed = 0;
      let outside = 0;
      for (const row of rows) {
        const url = new URL(row.href, "https://pintl.so").href;
        const slug = url.split("/").pop();
        const existing = existingCollected.find((i) => /^https:\/\/pintl\.so\/(events|recruitments)\//.test(i.sourceUrl || "") && i.sourceUrl.split("/").pop() === slug);
        if (existing) {
          if (!existing.applyEnd && row.deadline_on) {
            existing.applyEnd = row.deadline_on;
            existing.memo = `${existing.memo || ""} [${new Date().toISOString().slice(0, 10)} 핀틀 재확인: applyEnd]`;
            refreshed++;
          }
          seen[url] = seen[url] || { firstSeen: new Date().toISOString(), org: board.org };
          continue;
        }
        if (seen[url]) continue;
        if (!(row.area_label || "").startsWith(regionLabel)) {
          outside++;
          console.log(`  [지역 불명확 제외] 핀틀 "${row.title}" — 지역: ${row.area_label}`);
          seen[url] = { firstSeen: new Date().toISOString(), org: board.org };
          continue;
        }
        const detail = await fetchPintlPage(url, version);
        const item = buildPintlItem(row, detail, undefined, board);
        seen[url] = { firstSeen: new Date().toISOString(), org: board.org };
        // 원문 링크가 같으면 마감 여부와 관계없이 같은 글. 이름 비교는 지난 회차(마감)를 뺀 목록으로만.
        const pool = [...existingCollected, ...newItems];
        const origLink = normalizeLink(item.originalUrl);
        const d =
          (origLink && pool.find((o) => normalizeLink(o.sourceUrl) === origLink || normalizeLink(o.applyLink) === origLink)) ||
          findCrossSourceDuplicate(item, pool.filter((o) => !isPintlPastRound(o, item))) ||
          findPintlDuplicate(item, row.host_name, pool);
        if (d) {
          dup++;
          console.log(`  [중복 건너뜀] 핀틀 "${item.name}" = 기존 "${d.name}" (${d.sourceOrg})`);
          continue;
        }
        await verifyPrivateOriginal(item); // 플리모아와 같은 규칙: 주최 측 원문으로 기간·신청방법이 확인될 때만 자동 승인
        newItems.push(item);
        added++;
        await sleep(300);
      }
      perBoardCounts.push(`${board.sourceOrg}: 모집 중 ${rows.length}건 → 신규 ${added}건, 기존 갱신 ${refreshed}건, 타사이트 중복 ${dup}건, 지역 불명확 제외 ${outside}건`);
      recordBoardResult(board, true);
    } catch (err) {
      perBoardCounts.push(`${board.sourceOrg}: FETCH FAILED — ${describeFetchError(err)}`);
      recordBoardResult(board, false, describeFetchError(err));
    }
  }

  // ---- 2026-12-03 신설(요청사항 — 민간 플리마켓 수집 확대): 플릿(FLIT) 지역별 "모집중 공고" ----
  // 이미 있는 플릿 항목은 비어 있는 마감일만 채운다. 다른 모음 사이트(플리모아·핀틀)와 겹치는 글은 핀틀과 같은 기준으로 건너뜀.
  for (const board of FLIT_BOARDS.filter(inScope)) {
    try {
      const links = extractFlitLinks(await fetchText(board.url));
      let added = 0;
      let dup = 0;
      let refreshed = 0;
      let outside = 0;
      for (const url of links) {
        const existing = existingCollected.find((i) => i.sourceUrl === url);
        if (existing && existing.applyEnd) continue;
        if (!existing && seen[url]) continue;
        const detail = parseFlitDetail(await fetchText(url));
        const item = buildFlitItem(url, detail, board);
        if (existing) {
          if (item.applyEnd) {
            existing.applyEnd = item.applyEnd;
            existing.memo = `${existing.memo || ""} [${item.collectedAt.slice(0, 10)} 플릿 재확인: applyEnd]`;
            refreshed++;
          }
          continue;
        }
        seen[url] = { firstSeen: new Date().toISOString(), org: board.org };
        // 지역 화면에 다른 지역 글이 섞이면 담지 않는다(제목 앞 "[경북 경주]"·주소의 지역 표기로 확인).
        const regionText = `${detail.title || ""} ${(detail.event && detail.event.location && JSON.stringify(detail.event.location)) || ""}`;
        const regionAlias = { 울산: /울산/, 부산: /부산/, 대구: /대구/, 경남: /경남|경상남도/, 경북: /경북|경상북도/, 충남: /충남|충청남도/, 충북: /충북|충청북도/ }[board.region];
        if (!regionAlias.test(regionText)) {
          outside++;
          console.log(`  [지역 불명확 제외] 플릿 "${item.name}"`);
          continue;
        }
        const pool = [...existingCollected, ...newItems];
        const d =
          findCrossSourceDuplicate(item, pool.filter((o) => !isPintlPastRound(o, item))) || findPintlDuplicate(item, null, pool) || findFlitDuplicate(item, pool);
        if (d) {
          dup++;
          console.log(`  [중복 건너뜀] 플릿 "${item.name}" = 기존 "${d.name}" (${d.sourceOrg})`);
          continue;
        }
        newItems.push(item);
        added++;
        await sleep(300);
      }
      perBoardCounts.push(`${board.sourceOrg}: 모집중 ${links.length}건 → 신규 ${added}건, 기존 갱신 ${refreshed}건, 타사이트 중복 ${dup}건, 지역 불명확 제외 ${outside}건`);
      recordBoardResult(board, true);
    } catch (err) {
      perBoardCounts.push(`${board.sourceOrg}: FETCH FAILED — ${describeFetchError(err)}`);
      recordBoardResult(board, false, describeFetchError(err));
    }
  }

  // ---- 2026-12-03 신설(요청사항 — 민간 주최자·운영자 채널): 네이버 블로그 공개 RSS ----
  // 글의 지역(제목 [지역])이 이번 실행 범위에 들 때만 처리하고 seen에 넣는다 — 다른 범위 실행에서 다시 볼 수 있게.
  // 2026-12-10 중지: rss.blog.naver.com/robots.txt가 모든 수집기에 "Disallow: /"(실측 12/10 — AI 수집기는 명시 차단)라
  // 접근 제한을 우회하지 않는다는 원칙에 따라 자동 수집을 멈춘다. 코드·기존 수집 데이터는 그대로 두고, 네이버가 허용하거나
  // 사용자가 공식 검색 API 키를 주면 그 경로로 다시 연다(환경변수 NAVER_BLOG_RSS=1로 켤 수 있으나 robots 허용 확인 후에만).
  const naverBlogRssEnabled = process.env.NAVER_BLOG_RSS === "1";
  if (!naverBlogRssEnabled) perBoardCounts.push("네이버 블로그 RSS: 중지됨(rss.blog.naver.com robots.txt가 모든 수집기 차단 — 2026-12-10)");
  for (const board of naverBlogRssEnabled ? NAVER_BLOG_RSS_BOARDS : []) {
    const regionsInRun = ["울산", "부산", "대구", "경남", "경북"].filter((r) => inScope({ org: board.org, region: r }));
    if (!(board.regionFromTitle ? regionsInRun.length : regionsInRun.includes(board.region))) continue;
    try {
      const posts = parseNaverBlogRss(await fetchText(board.url));
      if (!posts.length) throw new Error("RSS 글 0건(피드 구조 변경 의심)");
      let added = 0;
      let dup = 0;
      for (const post of posts) {
        if (!post.url || seen[post.url]) continue;
        // 피드에는 최근 50개 글이 다 들어 있다 — 지난 회차가 대량으로 들어오지 않게 게시 30일 이내 글만.
        const postedAt = Date.parse(post.pubDate);
        if (!(postedAt > Date.now() - 30 * 24 * 3600 * 1000)) continue;
        const hit = classifyBlogRssPost(post, board);
        if (!hit || !regionsInRun.includes(hit.region)) continue;
        seen[post.url] = { firstSeen: new Date().toISOString(), org: board.org };
        const item = buildBlogRssItem(post, board, hit.region, hit.name);
        const pool = [...existingCollected, ...newItems];
        const d =
          pool.find((o) => normalizeLink(o.sourceUrl) === normalizeLink(post.url) || normalizeLink(o.originalUrl) === normalizeLink(post.url)) ||
          findCrossSourceDuplicate(item, pool.filter((o) => !isPintlPastRound(o, item))) ||
          findPintlDuplicate(item, null, pool.filter((o) => !isPintlPastRound(o, item)));
        if (d) {
          dup++;
          console.log(`  [중복 건너뜀] ${board.org} "${item.name}" = 기존 "${d.name}" (${d.sourceOrg})`);
          continue;
        }
        newItems.push(item);
        added++;
      }
      perBoardCounts.push(`${board.sourceOrg}: RSS ${posts.length}건 → 신규 ${added}건, 중복 ${dup}건`);
      recordBoardResult(board, true);
    } catch (err) {
      perBoardCounts.push(`${board.sourceOrg}: FETCH FAILED — ${describeFetchError(err)}`);
      recordBoardResult(board, false, describeFetchError(err));
    }
  }

  // ---- 2026-12-10 신설(요청사항 — 민간 수집처 확대): 플리마켓 닷컴 셀러 모집 게시판(전국 글 → 5개 지역 글만) ----
  // 5개 지역 밖 글·모집글 아닌 글은 seen에 넣어 다시 읽지 않고, 이번 실행 범위 밖 지역 글은 다른 범위 실행에서 담도록 남긴다.
  {
    const board = FLEAMARKET_COM_BOARD;
    const regionsInRun = ["울산", "부산", "대구", "경남", "경북", "충남", "충북"].filter((r) => inScope({ org: board.org, region: r }));
    if (regionsInRun.length) {
      try {
        const posts = extractFleamarketComList(await fetchText(board.url));
        if (!posts.length) throw new Error("목록 글 0건(화면 구조 변경 의심)");
        let added = 0;
        let dup = 0;
        let outside = 0;
        for (const post of posts) {
          if (seen[post.url] || existingCollected.some((o) => o.sourceUrl === post.url)) continue;
          if (FLEAMARKET_COM_OTHER_AREA_RE.test(post.title)) {
            seen[post.url] = { firstSeen: new Date().toISOString(), org: board.org, note: "5개 지역 밖" };
            outside++;
            continue;
          }
          const body = parseFleamarketComBody(await fetchText(post.url));
          await sleep(300);
          const region = detectFleamarketComRegion(post.title, body);
          if (!region || !FLEAMARKET_COM_RECRUIT_RE.test(`${post.title} ${body.slice(0, 600)}`) || /결과|선정\s*발표|합격|후기/.test(post.title)) {
            seen[post.url] = { firstSeen: new Date().toISOString(), org: board.org, note: region ? "모집글 아님" : "5개 지역 아님·불명확" };
            outside++;
            continue;
          }
          if (!regionsInRun.includes(region)) continue;
          seen[post.url] = { firstSeen: new Date().toISOString(), org: board.org };
          const item = buildFleamarketComItem(post, body, region);
          const pool = [...existingCollected, ...newItems];
          const d =
            findCrossSourceDuplicate(item, pool.filter((o) => !isPintlPastRound(o, item))) ||
            findPintlDuplicate(item, null, pool.filter((o) => !isPintlPastRound(o, item))) ||
            findFleamarketComDuplicate(item, pool);
          if (d) {
            dup++;
            console.log(`  [중복 건너뜀] 플리마켓 닷컴 "${item.name}" = 기존 "${d.name}" (${d.sourceOrg})`);
            continue;
          }
          newItems.push(item);
          added++;
        }
        perBoardCounts.push(`${board.sourceOrg}: 최신 ${posts.length}건 → 신규 ${added}건, 중복 ${dup}건, 지역 밖·모집글 아님 ${outside}건`);
        recordBoardResult(board, true);
      } catch (err) {
        perBoardCounts.push(`${board.sourceOrg}: FETCH FAILED — ${describeFetchError(err)}`);
        recordBoardResult(board, false, describeFetchError(err));
      }
    }
  }

  // ---- 2026-11-08 신설(신규 수집처 3단계): 울산대공원 장미축제 홈페이지의 공고문 파일 ----
  // 다른 수집처와 독립된 try/catch — 접속 실패해도 실패로 기록만 하고 다음 수집처로 넘어간다.
  if (inScope(ROSE_FESTIVAL_BOARD)) {
    try {
      const docs = extractDocLinks(await fetchText(ROSE_FESTIVAL_BOARD.pageUrl), ROSE_FESTIVAL_BOARD.pageUrl);
      let added = 0;
      let old = 0;
      let unreadable = 0;
      let deadLinks = 0;
      let dup = 0;
      for (const doc of docs) {
        if (seen[doc.url]) continue;
        const text = doc.kind === "pdf" ? await fetchPdfText(doc.url) : doc.kind === "hwpx" ? await fetchHwpxText(doc.url) : await fetchHwpText(doc.url);
        if (!text) {
          // 문서 대신 HTML 화면이 오면 서버에 파일이 없는 깨진 링크(장미축제 2024 파일 실측) — 한 번만 기록하고 다시 시도하지 않음.
          // 그 밖의 실패(일시 장애 등)는 seen에 넣지 않아 다음 실행에서 다시 시도한다.
          const head = await fetch(doc.url, { headers: { "User-Agent": BROWSER_UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
            .then(async (r) => Buffer.from(await r.arrayBuffer()).subarray(0, 64).toString("utf8"))
            .catch(() => "");
          if (/^s*</.test(head)) {
            deadLinks++;
            seen[doc.url] = { firstSeen: new Date().toISOString(), org: ROSE_FESTIVAL_BOARD.org, note: "깨진 링크(파일 없음)" };
          } else unreadable++;
          continue;
        }
        const item = buildDocNoticeItem(ROSE_FESTIVAL_BOARD, doc.url, titleFromDocText(text, doc.fileName.replace(/\.(hwpx?|pdf)$/i, "")), text);
        seen[doc.url] = { firstSeen: new Date().toISOString(), org: ROSE_FESTIVAL_BOARD.org };
        if (!isRecentDocNotice(item)) {
          old++; // 최근 180일보다 오래된 공고문(과거 공고 대량 등록 방지)
          continue;
        }
        const d = findCrossSourceDuplicate(item, [...existingCollected, ...newItems]);
        if (d) {
          dup++;
          console.log(`  [중복 건너뜀] 장미축제 "${item.name}" = 기존 "${d.name}" (${d.sourceOrg})`);
          continue;
        }
        newItems.push(item);
        added++;
      }
      perBoardCounts.push(
        `${ROSE_FESTIVAL_BOARD.sourceOrg}: 공고문 파일 ${docs.length}개 → 신규 ${added}건, 오래된 공고 제외 ${old}건, 중복 ${dup}건${deadLinks ? `, 깨진 링크 ${deadLinks}건` : ""}${unreadable ? `, 파일 분석 실패 ${unreadable}건` : ""}`
      );
      recordBoardResult(ROSE_FESTIVAL_BOARD, true);
    } catch (err) {
      perBoardCounts.push(`${ROSE_FESTIVAL_BOARD.sourceOrg}: FETCH FAILED (재시도 ${FETCH_MAX_RETRIES}회 모두 실패) — ${describeFetchError(err)}`);
      recordBoardResult(ROSE_FESTIVAL_BOARD, false, describeFetchError(err));
    }
  }

  // ---- 2026-11-08 신설(신규 수집처 3단계): 울산연극협회 공지사항(부스 관련 글만, 본문 대신 첨부 공고문 분석) ----
  if (inScope(THEATRE_BOARD)) {
    try {
      let rows = [];
      for (const pageUrl of THEATRE_BOARD.pages) rows = rows.concat(extractTheatreRows(await fetchTextEucKr(pageUrl), pageUrl));
      const unique = [...new Map(rows.map((r) => [r.url, r])).values()];
      let matched = 0;
      let added = 0;
      let old = 0;
      let dup = 0;
      let noDoc = 0;
      for (const row of unique) {
        if (seen[row.url] || !isBoothRelatedTitle(row.title)) continue; // 선거 공보·공연 공지 등은 열지 않음
        matched++;
        const view = await fetchTextEucKr(row.url);
        const file = [...view.matchAll(new RegExp(THEATRE_FILE_RE.source, "gi"))][0];
        let text = null;
        let docUrl = null;
        if (file) {
          docUrl = new URL(decodeEntities(file[1]), row.url).href;
          const kind = attachmentKindOf(file[2]);
          text = kind === "pdf" ? await fetchPdfText(docUrl) : kind === "hwpx" ? await fetchHwpxText(docUrl) : await fetchHwpText(docUrl, { referer: row.url });
        }

        if (!text) noDoc++; // 첨부가 없거나 못 읽으면 목록 제목·본문만으로 분류(기간 등은 미확인)
        const item = buildDocNoticeItem(THEATRE_BOARD, docUrl || row.url, row.title, text || "", undefined, { sourceUrl: row.url, postedDate: row.postedDate });
        if (!text) Object.assign(item, { attachmentParsed: false, memo: `${item.memo} 첨부 공고문을 읽지 못해 본문만으로 분류함 — 원문 확인 필요.` });
        seen[row.url] = { firstSeen: new Date().toISOString(), org: THEATRE_BOARD.org };
        if (!isRecentDocNotice(item) && !(row.postedDate && Date.parse(row.postedDate) >= Date.now() - RECENT_DOC_DAYS * 86400000)) {
          old++; // 최근 180일보다 오래된 글(과거 공고 대량 등록 방지)
          continue;
        }

        const d = findCrossSourceDuplicate(item, [...existingCollected, ...newItems]);
        if (d) {
          dup++;
          console.log(`  [중복 건너뜀] 울산연극협회 "${item.name}" = 기존 "${d.name}" (${d.sourceOrg})`);
          continue;
        }
        newItems.push(item);
        added++;
      }
      perBoardCounts.push(
        `${THEATRE_BOARD.sourceOrg}: 목록 ${unique.length}건 중 부스 관련 ${matched}건 → 신규 ${added}건, 오래된 글 제외 ${old}건, 중복 ${dup}건${noDoc ? `, 첨부 미확인 ${noDoc}건` : ""}`
      );
      recordBoardResult(THEATRE_BOARD, true);
    } catch (err) {
      perBoardCounts.push(`${THEATRE_BOARD.sourceOrg}: FETCH FAILED (재시도 ${FETCH_MAX_RETRIES}회 모두 실패) — ${describeFetchError(err)}`);
      recordBoardResult(THEATRE_BOARD, false, describeFetchError(err));
    }
  }

  // ---- 2026-11-08 신설(신규 수집처 3단계): 울산경제일자리진흥원 사업공고 중 플리마켓·판매전·부스 관련 글 ----
  if (inScope(UBPI_BOARD)) {
    try {
      let rows = [];
      for (const pageUrl of UBPI_BOARD.pages) rows = rows.concat(extractUbpiRows(await fetchText(pageUrl), pageUrl));
      const unique = [...new Map(rows.map((r) => [r.url, r])).values()];
      let matched = 0;
      let added = 0;
      let old = 0;
      let dup = 0;
      let noDoc = 0;
      for (const row of unique) {
        if (seen[row.url] || !isBoothRelatedTitle(row.title)) continue; // 지원사업·교육·채용 공고는 열지 않음
        if (!(row.postedDate && Date.parse(row.postedDate) >= Date.now() - RECENT_DOC_DAYS * 86400000)) {
          old++; // 최근 180일보다 오래된 글은 상세도 열지 않음(과거 공고 대량 등록 방지, seen에도 넣지 않음)
          continue;
        }
        matched++;
        const view = await fetchText(row.url);
        const file = [...view.matchAll(new RegExp(UBPI_FILE_RE.source, "gi"))][0];
        let text = null;
        let docUrl = null;
        if (file) {
          docUrl = new URL(decodeEntities(file[1]), row.url).href;
          const kind = attachmentKindOf(file[2].trim());
          text = kind === "pdf" ? await fetchPdfText(docUrl) : kind === "hwpx" ? await fetchHwpxText(docUrl) : await fetchHwpText(docUrl, { referer: row.url });
        }
        if (!text) {
          noDoc++;
          text = stripHtmlPreserveLines(view); // 첨부를 못 읽으면 본문 요약으로만 분류(기간 등은 미확인일 수 있음)
        }
        const item = buildDocNoticeItem(UBPI_BOARD, docUrl || row.url, row.title, text, undefined, { sourceUrl: row.url, postedDate: row.postedDate });
        seen[row.url] = { firstSeen: new Date().toISOString(), org: UBPI_BOARD.org };
        const d = findCrossSourceDuplicate(item, [...existingCollected, ...newItems]);
        if (d) {
          dup++;
          console.log(`  [중복 건너뜀] 울산경제일자리진흥원 "${item.name}" = 기존 "${d.name}" (${d.sourceOrg})`);
          continue;
        }
        newItems.push(item);
        added++;
      }
      perBoardCounts.push(
        `${UBPI_BOARD.sourceOrg}: 목록·검색 ${unique.length}건 중 부스 관련 최근 글 ${matched}건 → 신규 ${added}건, 오래된 글 제외 ${old}건, 중복 ${dup}건${noDoc ? `, 첨부 미확인 ${noDoc}건` : ""}`
      );
      recordBoardResult(UBPI_BOARD, true);
    } catch (err) {
      perBoardCounts.push(`${UBPI_BOARD.sourceOrg}: FETCH FAILED (재시도 ${FETCH_MAX_RETRIES}회 모두 실패) — ${describeFetchError(err)}`);
      recordBoardResult(UBPI_BOARD, false, describeFetchError(err));
    }
  }

  // ---- 2026-11-08 신설(민간 수집 4차): 센트럴 플랫폼 셀러·판매자 모집 이벤트(공개 페이지) ----
  if (inScope(UCENTRAL_BOARD)) {
    try {
      let cards = [];
      for (const pageUrl of UCENTRAL_BOARD.pages) cards = cards.concat(extractUcentralCards(await fetchText(pageUrl), pageUrl));
      const unique = [...new Map(cards.map((c) => [c.url, c])).values()];
      let matched = 0;
      let added = 0;
      let dup = 0;
      for (const card of unique) {
        if (seen[card.url]) continue;
        if (!isUcentralSellerRecruit(card.text)) continue; // 수업·공연·대관 등은 상세를 열지 않음
        const d = parseUcentralDetail(await fetchText(card.url));
        if (!d.title || !isUcentralSellerRecruit(d.title) || isOutsideUlsanTitle(`${d.title} ${d.place || ""}`)) continue;
        matched++;
        const item = buildUcentralItem(card.url, d);
        seen[card.url] = { firstSeen: new Date().toISOString(), org: UCENTRAL_BOARD.org };
        const o = findCrossSourceDuplicate(item, [...existingCollected, ...newItems]);
        if (o) {
          dup++;
          console.log(`  [중복 건너뜀] 센트럴 플랫폼 "${item.name}" = 기존 "${o.name}" (${o.sourceOrg})`);
          continue;
        }
        newItems.push(item);
        added++;
      }
      perBoardCounts.push(`${UCENTRAL_BOARD.sourceOrg}: 이벤트 ${unique.length}건 중 셀러 모집 ${matched}건 → 신규 ${added}건, 중복 ${dup}건`);
      recordBoardResult(UCENTRAL_BOARD, true);
    } catch (err) {
      perBoardCounts.push(`${UCENTRAL_BOARD.sourceOrg}: FETCH FAILED (재시도 ${FETCH_MAX_RETRIES}회 모두 실패) — ${describeFetchError(err)}`);
      recordBoardResult(UCENTRAL_BOARD, false, describeFetchError(err));
    }
  }

  // 2026-10-24 신설(요청사항 — "같은 방식으로 반복 재시도 말고 다른 방식을 시도"):
  // 북구청(www.bukgu.ulsan.kr + eminwon.bukgu.ulsan.kr) CONNECT_TIMEOUT은 실제
  // GitHub Actions 3회 재검증 결과 지속적 차단이 아니라 간헐적 네트워크 문제로 확인됨
  // (한 번은 전부 성공, 다른 두 번은 전부 실패 — 몇 분 간격으로 상태가 바뀜). RSS·공개
  // API 등 대체 경로는 조사했지만 존재하지 않아(위 BOARDS 주석 참고) 적용할 "다른 공식
  // 경로"가 없으므로, 대신 "같은 경로를 짧은 간격으로 3번 재시도"하던 기존 방식과는
  // 다르게 — 전체 수집이 다 끝난 뒤 충분히 긴 간격을 두고 딱 한 번 더 시도하는 지연
  // 재시도 패스를 추가한다. 북구청 전 보드(4개: 알림사항·북구공보·타기관소식·eminwon)가
  // 이번 실행에서 전부 실패했을 때만 실행 — 평소엔 아무 영향 없음. 쇠부리축제는 여기
  // 포함하지 않음: HTTP 403이 3회 연속 재현된 지속적 차단이라 재시도로 해결될 문제가
  // 아니기 때문(의미 없는 재시도로 CI 시간을 낭비하지 않음).
  const SECOND_PASS_DELAY_MS = 90000;
  const bukguOfficeStatus = orgStatus.get("울산광역시 북구청");
  // recordBoardResult()가 orgStatus 안의 객체를 그 자리에서 변형하므로(같은 참조),
  // 재시도 전 수치를 먼저 변수로 복사해둔다 — 안 그러면 "전/후" 비교 로그가 둘 다
  // 재시도 후 값을 가리키게 된다.
  const beforeRetryBoards = bukguOfficeStatus ? bukguOfficeStatus.boards : 0;
  const beforeRetryOk = bukguOfficeStatus ? bukguOfficeStatus.okBoards : 0;
  if (bukguOfficeStatus && bukguOfficeStatus.okBoards === 0) {
    console.log(
      `\n=== 북구청 전 보드(${beforeRetryBoards}개) 1차 시도 전부 실패 — ${SECOND_PASS_DELAY_MS / 1000}초 대기 후 지연 재시도 (간헐적 네트워크 문제 대응, 쇠부리축제는 지속적 차단이라 제외) ===`
    );
    await sleep(SECOND_PASS_DELAY_MS);
    // 2026-11-08 수정: 쪽 주소 36개를 전부 두드리지 않고, 1차 수집과 같은 규칙(1쪽 실패 시 그 게시판 중단,
    // 성공한 게시판만 날짜 기준으로 다음 쪽)으로 다시 시도한다.
    await runPagedBoards(BOARDS.filter((b) => b.org === "울산광역시 북구청"), "[지연 재시도] ");
    for (const board of EMINWON_PLAYWRIGHT_BOARDS.filter((b) => b.org === "울산광역시 북구청")) {
      try {
        await processEminwonBoard(board);
      } catch (err) {
        perBoardCounts.push(`[지연 재시도] ${board.sourceOrg}: FETCH FAILED (헤드리스 브라우저) — ${describeFetchError(err)}`);
        recordBoardResult(board, false, describeFetchError(err));
      }
    }
    const afterRetry = orgStatus.get("울산광역시 북구청");
    console.log(
      `=== 지연 재시도 결과: 북구청 okBoards ${beforeRetryOk}→${afterRetry.okBoards} (총 ${afterRetry.boards}회 시도, 1차 ${beforeRetryBoards}회+재시도 ${afterRetry.boards - beforeRetryBoards}회) ===\n`
    );
  }
  writeCoverageNotes();

  // 2026-12-03 신설(요청사항 — 수집 대상 변경): 셀러·부스 운영자 모집이 아닌 새 공고는 저장하지 않는다
  // (checkCollectTarget). 기존 항목은 지우지 않는다 — 화면에서 숨기는 표시(outOfScope)는 따로 붙어 있음.
  const excludedByTarget = {};
  const keptNewItems = newItems.filter((item) => {
    const why = checkCollectTarget(item);
    if (!why) return true;
    excludedByTarget[why] = (excludedByTarget[why] || 0) + 1;
    console.log(`  [수집 대상 아님 — 저장 안 함] ${item.sourceOrg} "${item.name}" — ${why}`);
    return false;
  });
  newItems.splice(0, newItems.length, ...keptNewItems);
  const excludedTotal = Object.values(excludedByTarget).reduce((a, b) => a + b, 0);
  if (excludedTotal) {
    console.log(`수집 대상 아님(저장 안 함) ${excludedTotal}건: ${Object.entries(excludedByTarget).map(([k, v]) => `${k} ${v}`).join(", ")}\n`);
  }

  // Prune anything older than 45 days from the public feed — by then it's
  // either been reviewed (localStorage on the reviewer's own browser) or
  // stale enough not to matter. seen.json still remembers the URL forever,
  // so a pruned item never resurfaces as "new".
  const PRUNE_MS = 45 * 24 * 60 * 60 * 1000;
  const cutoff = Date.now() - PRUNE_MS;
  const merged = dedupeByCanonicalUrl(
    // 2026-11-03 수정(요청사항 — 기존 데이터 삭제 금지): 부분 범위(ulsan/bukgu) 실행에서는
    // 45일 정리를 하지 않고, 전체 실행에서도 사람이 승인한(approved) 항목은 지우지 않는다.
    [...existingCollected, ...newItems].filter(
      (i) => ULSAN_ONLY || ULSAN_BUSAN || BUSAN_ONLY || GYEONGNAM_ONLY || GYEONGBUK_ONLY || DAEGU_ONLY || CHUNGNAM_ONLY || CHUNGBUK_ONLY || BUKGU_ONLY || KR_LOCAL_ONLY || i.status === "approved" || new Date(i.collectedAt).getTime() >= cutoff
    ).map((i) => refineNoticeByTitle(i))
  );

  // 2026-10-24 수정(버그 발견 — COLLECT_SCOPE=bukgu로 북구만 돌렸더니 기존 board_status.json
  // 안의 다른 60여개 기관 상태가 전부 사라지는 문제를 실제 GitHub Actions 검증 중 발견함):
  // board_status.json을 이번 실행에서 "실제로 처리한" 기관(orgStatus)만으로 통째로 덮어쓰면
  // 안 되고, 이번에 처리하지 않은 기관은 기존 파일의 마지막 상태를 그대로 보존해야 한다.
  // (전체 범위로 돌릴 때는 매번 전체 기관을 다 처리하므로 기존에는 이 문제가 드러나지
  // 않았음 — 부분 범위 실행을 추가하면서 비로소 드러난 케이스.)
  const existingBoardStatus = fs.existsSync(BOARD_STATUS_PATH)
    ? JSON.parse(fs.readFileSync(BOARD_STATUS_PATH, "utf8"))
    : [];
  const boardStatusByOrg = new Map(existingBoardStatus.map((o) => [o.org, o]));
  for (const o of orgStatus.values()) {
    boardStatusByOrg.set(o.org, {
      org: o.org,
      region: o.region,
      status: o.okBoards > 0 ? "ok" : "fetch_failed",
      boards: o.boards,
      okBoards: o.okBoards,
      failedBoards: o.failedBoards,
      lastError: o.okBoards > 0 ? null : o.lastError,
      // 2026-11-08: 실패 원인 분류(접속 시간 초과 / 접근 차단(403) / 주소 없음(404) / 연결 끊김 / 인증서 / DNS / 기타)
      ...(o.okBoards > 0 ? {} : { failureType: classifyFailure(o.lastError) }),
      checkedAt: new Date().toISOString(),
      // 2026-11-12: 어디서 수집했는지 — PC 테스트 결과가 GitHub 서버 결과처럼 보이던 문제(점검에서 발견) 대응.
      collectedBy: ON_GITHUB_ACTIONS ? "github" : "local",
      // 2026-11-08: 날짜 기준 쪽 넘김 게시판의 실제 수집 범위(게시판별 "N쪽 읽음, 게시일 A ~ B").
      ...(o.coverage ? { coverage: o.coverage } : {}),
    });
  }
  // 기관 목록을 지역별로 보기 좋게 정렬 — 실패(ok=false)부터, 그다음 지역명 순.
  const boardStatusList = [...boardStatusByOrg.values()].sort((a, b) =>
    a.status === b.status ? a.region.localeCompare(b.region, "ko") : a.status === "fetch_failed" ? -1 : 1
  );

  // 2026-12-01: 공개하지 않는 추적 대상(TRACK_TARGETS) 확인 — 실패해도 수집 결과 저장에는 영향 없게 한다.
  try {
    await runTrackTargets(merged);
  } catch (err) {
    console.log(`[추적] 확인 실패 — ${describeFetchError(err)}`);
  }

  // 2026-12-10 신설(요청사항): 저장 직전에 전체 공고(신규+기존)의 솜사탕연구소 참가 등급을 다시 매긴다 —
  // 모집기간·참가자격이 바뀐 공고도 이번 실행에서 등급이 같이 바뀐다(한국 날짜 기준).
  const gradeToday = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  // 모집 중인 A·B 공고의 신청 링크를 먼저 열어 본다(열리지 않음·구글폼 응답 마감은 등급에 반영). 실패해도 저장은 계속.
  try {
    const linkChecked = await checkApplyLinks(merged, gradeToday, { userAgent: BROWSER_UA, keepRecentOk: !!process.env.GITHUB_ACTIONS });
    const linkBad = merged.filter((i) => i.applyLinkCheckedAt === gradeToday && /^(error|form_closed)/.test(i.applyLinkStatus || ""));
    console.log(`신청 링크 확인 ${linkChecked}건 — 열리지 않음·응답 마감 ${linkBad.length}건${linkBad.length ? ": " + linkBad.map((i) => `${i.name.slice(0, 20)}(${i.applyLinkStatus})`).join(", ") : ""}`);
  } catch (err) {
    console.log(`신청 링크 확인 실패 — ${describeFetchError(err)}`);
  }
  const periodFixed = validateApplyVsEventPeriods(merged, gradeToday);
  if (periodFixed.length) console.log(`모집기간=행사기간 의심으로 모집기간 비움(확인 필요) ${periodFixed.length}건: ${periodFixed.map((i) => i.name.slice(0, 24)).join(", ")}`);
  const gradeChanged = gradeAll(merged, gradeToday);
  const gradeCount = {};
  for (const i of merged) if (!i.outOfScope && !i.duplicateOf) gradeCount[i.somsatangGrade] = (gradeCount[i.somsatangGrade] || 0) + 1;
  console.log(`솜사탕연구소 참가 등급(공개 대상): A ${gradeCount.A || 0} · B ${gradeCount.B || 0} · C ${gradeCount.C || 0} · 마감 ${gradeCount.closed || 0} (이번에 바뀐 공고 ${gradeChanged}건)\n`);

  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SEEN_PATH, JSON.stringify(seen, null, 2));
  fs.writeFileSync(OUT_PATH, JSON.stringify(merged, null, 2));
  fs.writeFileSync(BOARD_STATUS_PATH, JSON.stringify(boardStatusList, null, 2));

  // 2026-10-24 신설(요청사항): "수집 성공, 실패, 신규 공고 건수를 각각 구분해서 로그에
  // 표시" — 아래에 이미 기관별/보드별 상세 로그가 있지만, 한눈에 성공·실패·신규만 보고
  // 싶을 때를 위해 맨 위에 요약 한 줄을 둔다.
  const okOrgCountEarly = [...orgStatus.values()].filter((o) => o.okBoards > 0).length;
  const failedOrgCountEarly = [...orgStatus.values()].filter((o) => o.okBoards === 0).length;
  console.log("=== 전체 요약 ===");
  console.log(
    `성공 ${okOrgCountEarly}개 기관, 실패 ${failedOrgCountEarly}개 기관, 신규 공고 ${newItems.length}건` +
      (schoolExcludedTotal ? `, 학교 제외 ${schoolExcludedTotal}건` : "") +
      (outsideExcludedTotal ? `, 울산 외 지역 제외 ${outsideExcludedTotal}건` : "")
  );
  // 2026-11-08 신설(요청사항): GitHub Actions가 "성공"으로 끝나도 실제로 수집에 실패한 기관 수와 원인을
  // 분명히 보이게 한다 — 로그 맨 위 요약과, 실행 페이지의 Summary(GITHUB_STEP_SUMMARY, 있을 때만)에 쓴다.
  const failedNow = [...orgStatus.values()].filter((o) => o.okBoards === 0);
  const byType = {};
  for (const o of failedNow) (byType[classifyFailure(o.lastError)] = byType[classifyFailure(o.lastError)] || []).push(o.org);
  const failureLines = Object.entries(byType).map(([t, orgs]) => `- ${t} ${orgs.length}곳: ${orgs.join(", ")}`);
  if (failedNow.length) {
    console.log(`⚠ 실제 수집 실패 ${failedNow.length}개 기관 (워크플로 자체는 성공으로 끝남)`);
    failureLines.forEach((l) => console.log(`  ${l}`));
  }

  // 2026-11-09 신설(요청사항 — 자동 수집 안정화): 울산 관공서 6곳이 "모두" 실패했는지 판정해 워크플로에
  // 알린다(GITHUB_OUTPUT gov_all_failed). 재실행 여부는 워크플로 단계가 결정하고, 재실행 실행(COLLECT_RETRY_OF가
  // 있는 실행)에서는 결과만 기록한다. 실행마다 data/run_history.json에 결과를 남긴다(최근 60회분).
  const govStatus = ULSAN_GOV_ORGS.map((org) => orgStatus.get(org)).filter(Boolean);
  const govAllFailed = govStatus.length === ULSAN_GOV_ORGS.length && govStatus.every((o) => o.okBoards === 0);
  const govFailedCauses = [...new Set(govStatus.filter((o) => o.okBoards === 0).map((o) => classifyFailure(o.lastError)))];
  const retryOf = process.env.COLLECT_RETRY_OF || null;
  const retryReason = process.env.COLLECT_RETRY_REASON || null;
  const govLine = govAllFailed
    ? `울산 관공서 ${ULSAN_GOV_ORGS.length}곳 모두 실패 (${govFailedCauses.join(", ")})`
    : `울산 관공서 ${govStatus.filter((o) => o.okBoards > 0).length}/${govStatus.length}곳 정상`;
  console.log(`[관공서 상태] ${govLine}${retryOf ? ` — 자동 재실행(원 실행 #${retryOf}, 최초 실패 원인: ${retryReason || "?"}) 결과: ${govAllFailed ? "재실행도 실패" : "재실행 성공"}` : ""}`);
  if (process.env.GITHUB_OUTPUT) {
    try {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `gov_all_failed=${govAllFailed}\ngov_fail_reason=${govFailedCauses.join(", ") || "-"}\n`);
    } catch {
      /* 출력 쓰기 실패 시 재실행만 안 될 뿐 수집 결과에는 영향 없음 */
    }
  }
  try {
    const history = fs.existsSync(RUN_HISTORY_PATH) ? JSON.parse(fs.readFileSync(RUN_HISTORY_PATH, "utf8")) : [];
    history.push({
      at: new Date().toISOString(),
      runId: process.env.GITHUB_RUN_ID || "local",
      event: process.env.GITHUB_EVENT_NAME || "local",
      retryOf,
      retryReason,
      govAllFailed,
      retryResult: retryOf ? (govAllFailed ? "재실행도 실패" : "재실행 성공") : null,
      okOrgs: okOrgCountEarly,
      failedOrgs: failedNow.map((o) => ({ org: o.org, cause: classifyFailure(o.lastError) })),
      newItems: newItems.length,
    });
    fs.writeFileSync(RUN_HISTORY_PATH, JSON.stringify(history.slice(-60), null, 2));
  } catch {
    /* 기록 실패는 수집 결과에 영향 없음 */
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const coverageLines = perBoardCounts.filter((l) => l.startsWith("[수집 범위]")).map((l) => `- ${l.replace("[수집 범위] ", "")}`);
    const md = [
      `## 수집 결과 요약`,
      `- 성공 ${okOrgCountEarly}개 기관, **실패 ${failedOrgCountEarly}개 기관**, 신규 공고 ${newItems.length}건`,
      `- ${govLine}`,
      ...(retryOf
        ? [`- **자동 재실행**: 원 실행 #${retryOf}의 관공서 전체 실패(최초 원인: ${retryReason || "?"})에 따른 1회 재실행 → **${govAllFailed ? "재실행도 실패(추가 재실행 없음)" : "재실행 성공"}**`]
        : govAllFailed
          ? [`- **관공서 전체 실패** — 워크플로가 새 서버에서 1회 자동 재실행을 요청합니다(다른 수집 작업이 대기·실행 중이면 생략).`]
          : []),
      ...(failedNow.length ? [``, `### 수집 실패 기관 (원인별)`, ...failureLines] : []),
      ...(coverageLines.length ? [``, `### 관공서 게시판 수집 범위`, ...coverageLines] : []),
      ``,
    ].join("\n");
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
    } catch {
      /* 요약 쓰기 실패는 수집 결과에 영향 없음 */
    }
  }

  console.log("\n=== 게시판별 결과 ===");
  perBoardCounts.forEach((l) => console.log(l));

  // 2026-10-24 신설: "북구청 3종 + eminwon(북구·동구·남구) 3종"의 성공/신규/중복/실패를
  // 한눈에 볼 수 있게 별도로 모아서 출력(요청사항 — GitHub Actions 로그 가독성 개선).
  // perBoardCounts에 이미 있는 줄들을 그대로 다시 쓰는 것이라 집계 로직은 중복되지 않음.
  const bukguRelatedCounts = perBoardCounts.filter((l) => /^(북구청|동구청|남구청)/.test(l));
  if (bukguRelatedCounts.length) {
    console.log("\n=== 울산 북구청 3종 + eminwon(북구·동구·남구) 요약 ===");
    bukguRelatedCounts.forEach((l) => console.log(l));
  }

  console.log(`\n신규 발견: ${newItems.length}건`);
  newItems.forEach((i) => console.log(` - [${i.sourceOrg}] ${i.name} -> ${i.sourceUrl}`));
  console.log(`\n누적 pending 총 ${merged.length}건 (data/collected.json)`);
  const failedOrgs = boardStatusList.filter((o) => o.status === "fetch_failed");
  console.log(`\n=== 기관별 수집 상태 (${boardStatusList.length}개 기관, 실패 ${failedOrgs.length}개) ===`);
  if (failedOrgs.length > 0) {
    // 2026-12-15: 이 목록은 이번 실행만이 아니라 누적 기관 상태라(실측 — 전날 당진 실패가 오늘 로그에 새 실패처럼 보였음) 기록 시각을 붙인다.
    failedOrgs.forEach((o) => console.log(` - [실패] ${o.region} ${o.org}: ${o.lastError} (기록 ${o.checkedAt ? o.checkedAt.slice(0, 16).replace("T", " ") + " UTC" : "시각 없음"})`));
  }
}

// 2026-10-21: require.main 가드를 추가해 "node scripts/collect.js"로 직접 실행할 때의
// 동작(GitHub Actions 포함)은 그대로 두고, 테스트 스크립트에서 require()로 불러와
// fetchAndClassifyDetail() 등 개별 함수만 검증할 수 있게 함(검증 후 수동 실행 없이
// require만 해도 전체 수집이 돌아가지 않게 하려는 목적 — 실제 동작은 변경 없음).
if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

// 2026-10-22 신설: main() 안에서만 쓰던 보드 목록 전체를 외부에서도 점검할 수 있게
// 하나로 모아 내보낸다(동작 변경 없음 — main()의 두 반복문이 쓰는 것과 동일한 배열).
// "60개 기관 전수 점검" 같은 진단 스크립트가 이 목록을 그대로 재사용해, main()의
// 실제 수집 로직과 분리된 별도 URL 목록을 만들다가 서로 어긋나는 일을 막기 위함.
const ALL_BOARDS = [
  // isUlsanBaseBoard: main()의 첫 반복문(BOARDS, extractCandidates 사용)과 둘째 반복문
  // (아래 나머지 전부, board.extractor || extractPostCandidates 사용)이 서로 다른
  // 추출기를 쓰므로, 외부 점검 스크립트가 어느 쪽을 써야 하는지 구분할 수 있게 표시.
  ...BOARDS.map((b) => ({ ...b, region: b.region || "울산", isUlsanBaseBoard: true })),
  ...BUKGU_FESTIVAL_BOARDS,
  ...JUNGGU_FESTIVAL_BOARDS,
  ...NAMGU_FESTIVAL_BOARDS,
  ...ULSAN_FOUNDATION_BOARDS,
  ...ULSAN_FACILITIES_BOARDS,
  ...ULSAN_YOUTH_BOARDS,
  ...USMBC_BOARDS,
  ...JECHEON_BOARDS,
  ...FOUNDATION_BOARDS,
  ...SCRIPT_LINK_BOARDS,
  ...SEOMUN_BOARDS,
  ...ANDONG_CC_BOARDS,
  ...VISITBUSAN_BOARDS,
  ...DGBG_BOARDS,
  ...YCTF_BOARDS,
  ...DNF25_BOARDS,
  ...ULSAN_SME_BOARDS,
  ...POHANG_GOSI_BOARDS,
  ...GYEONGJU_NOTICE_SEARCH_BOARDS,
  ...GIJANG_NOTICE_BOARDS,
  ...CHANGWON_NEWS_BOARDS,
  ...CHANGWON_GUNHANG_BOARDS,
  ...KAKAO_CHANNEL_BOARDS,
  ...DAANGN_PROFILE_BOARDS,
  ...GYEONGJU_GIMHAE_BOARDS,
  ...MIRYANG_BOARDS,
  ...YEONGJU_GYEONGSAN_BOARDS,
  ...CHANGWON_BOARDS,
  ...HADONG_BOARDS,
  ...YUDEUNG_BOARDS,
  ...NATIONWIDE_PHASE1_BOARDS,
  ...NATIONWIDE_PHASE2_BOARDS,
  ...NATIONWIDE_PHASE3_BOARDS,
  ...BUSAN_BOARDS,
  ...DAEGU_BOARDS,
  ...NATIONWIDE_PHASE4_BOARDS,
  ...NATIONWIDE_PHASE5_BOARDS,
  ...NATIONWIDE_PHASE6_BOARDS,
  ...NATIONWIDE_PHASE7_BOARDS,
  ...NATIONWIDE_PHASE8_BOARDS,
  ...NATIONWIDE_PHASE9_BOARDS,
  ...NATIONWIDE_PHASE10_BOARDS,
];

module.exports = {
  fleamarketComDates,
  findFleamarketComDuplicate,
  extractFleamarketComList,
  parseFleamarketComBody,
  detectFleamarketComRegion,
  buildFleamarketComItem,
  fleamarketComPostedDate,
  FLEAMARKET_COM_RECRUIT_RE,
  extractFlitLinks,
  findFlitDuplicate,
  parseNaverBlogRss,
  classifyBlogRssPost,
  buildBlogRssItem,
  NAVER_BLOG_RSS_BOARDS,
  parseFlitDetail,
  buildFlitItem,
  verifyPrivateOriginal,
  TRACK_TARGETS,
  matchesTrackTarget,
  extractUicCandidates,
  ULSAN_FACILITIES_BOARDS,
  extractYesulsanCandidates,
  ULSAN_YOUTH_BOARDS,
  extractUsmbcCandidates,
  USMBC_BOARDS,
  extractJecheonCandidates,
  JECHEON_BOARDS,
  extractAnchorPatternCandidates,
  FOUNDATION_BOARDS,
  extractScriptLinkCandidates,
  SCRIPT_LINK_BOARDS,
  extractSeomunCandidates,
  SEOMUN_BOARDS,
  extractSangsangCandidates,
  loadSangsangSupportList,
  SANGSANG_BOARDS,
  extractAndongCcCandidates,
  ANDONG_CC_BOARDS,
  extractVisitBusanCandidates,
  VISITBUSAN_BOARDS,
  extractDgbgCandidates,
  DGBG_BOARDS,
  extractYctfCandidates,
  YCTF_BOARDS,
  extractDnf25Candidates,
  DNF25_BOARDS,
  extractUlsanSmeCandidates,
  ULSAN_SME_BOARDS,
  extractPohangGosiCandidates,
  POHANG_GOSI_BOARDS,
  extractGyeongjuNoticeSearchCandidates,
  GYEONGJU_NOTICE_SEARCH_BOARDS,
  extractGijangNoticeCandidates,
  GIJANG_NOTICE_BOARDS,
  extractChangwonNewsCandidates,
  CHANGWON_NEWS_BOARDS,
  extractChangwonGunhangCandidates,
  CHANGWON_GUNHANG_BOARDS,
  extractKakaoChannelCandidates,
  KAKAO_CHANNEL_BOARDS,
  extractDaangnProfileCandidates,
  DAANGN_PROFILE_BOARDS,
  ROBOTS_DISALLOWED_URL_RE,
  expandDocumentWriteBlocks,
  ALL_BOARDS,
  buildFleamoaItem,
  extractDocLinks,
  titleFromDocText,
  buildDocNoticeItem,
  isRecentDocNotice,
  ROSE_FESTIVAL_BOARD,
  THEATRE_BOARD,
  UBPI_BOARD,
  extractUbpiRows,
  fetchTextEucKr,
  extractTheatreRows,
  isBoothRelatedTitle,
  extractTruckgonggoRows,
  parseTruckgonggoDetail,
  buildTruckgonggoItem,
  extractPintlVersion,
  pintlBodyLines,
  buildPintlItem,
  findPintlDuplicate,
  hasRoundConflict,
  hasVenueConflict,
  extractUcentralCards,
  isUcentralSellerRecruit,
  parseUcentralDetail,
  buildUcentralItem,
  findCrossSourceDuplicate,
  parseFleamoaDates,
  parseFleamoaRecruitState,
  refreshFleamoaItem,
  extractCandidates,
  extractPostCandidates,
  NEW_SITE_KEYWORD_RE,
  describeFetchError,
  checkCollectTarget,
  fetchAndClassifyDetail,
  extractApplyEndTime,
  extractDateRange,
  extractEventPeriod,
  normalizeDateSpacing,
  periodLabelBefore,
  validateApplyVsEventPeriods,
  detectEligibility,
  extractVenue,
  extractEventCity,
  isOutsideUlsanTitle,
  extractBoothCount,
  extractFee,
  extractFacilities,
  extractApplyMethod,
  extractApplyLink,
  extractSelfDeclaredNoticeDate,
  extractPostedDateFromBody,
  resolveYearlessMonthDay,
  classifyNotice,
  refineNoticeByTitle,
  decideAutoPublishStatus,
  canonicalDedupKey,
  dedupeByCanonicalUrl,
  cleanTitle,
  extractAttachmentPdfUrls,
  fetchPdfText,
  fetchHwpxText,
  extractOnggiCandidates,
  extractHwp5BodyText,
  fetchHwpText,
  fetchTextWithCookie,
  fetchAttachmentPdfText,
  fetchText,
  stripHtmlPreserveLines,
};
