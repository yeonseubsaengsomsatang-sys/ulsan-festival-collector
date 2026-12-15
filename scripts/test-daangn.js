// 당근 비즈프로필 소식 추출 시험(2026-12-15). 실행: node scripts/test-daangn.js
const c = require("./collect.js");

let fail = 0;
const check = (name, ok, detail = "") => {
  if (!ok) fail++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${ok ? "" : " — " + detail}`);
};
const post = (title, createdAt, text) => ({ id: `/kr/business-post/${encodeURIComponent(title)}-abc/`, title, createdAt, updatedAt: createdAt, content: [{ type: "TEXT", value: text, __typename: "ContentText" }], __typename: "BizPost" });
const page = (posts) => `<html><body>당근 동네업체<script>window.__x={"profile":{"bizPosts":${JSON.stringify(posts)},"reviews":[]}}</script></body></html>`;
const NOW = Date.parse("2026-12-15T00:00:00Z");
const url = "https://www.daangn.com/kr/local-profile/x/";

// 1) 최근 셀러 모집 글만 담는다 — 120일 넘은 옛 모집 글·모집 아닌 안내 글은 뺀다
{
  const html = page([
    post("2027 봄 플리마켓 셀러모집", "2026-12-01T01:00:00Z", "먹거리 셀러 모집합니다. 참가비 3만원"),
    post("11월 마켓 열려요", "2026-11-20T01:00:00Z", "놀러오세요"),
    post("10월 신규 셀러 모집", "2024-09-07T05:09:49Z", "음료 및 먹거리"),
  ]);
  const got = c.extractDaangnProfileCandidates(html, url, NOW);
  check("최근 모집 글 1건만", got.length === 1 && got[0].title === "2027 봄 플리마켓 셀러모집", JSON.stringify(got.map((g) => g.title)));
  check("글 주소는 당근 소식 주소", got[0] && got[0].url.startsWith("https://www.daangn.com/kr/business-post/"), got[0] && got[0].url);
  check("게시일 한국 날짜", got[0] && got[0].postedDate === "2026-12-01", got[0] && got[0].postedDate);
  check("본문 HTML 포함", got[0] && /참가비 3만원/.test(got[0].detailHtml), got[0] && got[0].detailHtml);
}

// 2) 본문 안의 대괄호·따옴표가 있어도 목록 끝을 찾는다
{
  const html = page([post("[공지] 셀러 모집 \"선착순\"", "2026-12-10T00:00:00Z", "모집 [마감 임박] \"꼭\" 확인")]);
  check("대괄호·따옴표 포함 글", c.extractDaangnProfileCandidates(html, url, NOW).length === 1);
}

// 3) 소식이 없는 프로필은 0건, 형식이 바뀐 화면은 오류
check("소식 없는 프로필", c.extractDaangnProfileCandidates("<html>당근 동네업체</html>", url, NOW).length === 0);
let threw = false;
try {
  c.extractDaangnProfileCandidates("<html>other site</html>", url, NOW);
} catch {
  threw = true;
}
check("형식 변경 감지", threw);

console.log(fail ? `실패 ${fail}건` : "전부 통과");
process.exit(fail ? 1 : 0);
