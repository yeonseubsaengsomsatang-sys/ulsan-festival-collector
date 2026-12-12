// 첨부 공고문 선택 시험(2026-12-13). 실행: node scripts/test-attachments.js
const c = require("./collect.js");

let fail = 0;
const check = (name, ok, detail = "") => {
  if (!ok) fail++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${ok ? "" : " — " + detail}`);
};
const names = (list) => list.map((a) => decodeURIComponent(a.url.replace(/\+/g, " ")).split("/").pop().replace(/^.*name=/, ""));
const PAGE = "https://www.example.go.kr/news/view.web?idx=1";

// 1) 사천시청 형태: "첨부" 글자가 없고 사이드바에 민원서식 .hwp, 실제 첨부는 class="attach1" 목록 — 안내문 먼저
{
  const li = (n) =>
    `<li><a href="/board/download.do;jsessionid=X?gcode=2187&amp;name=${encodeURIComponent(n).replace(/%20/g, "+")}" class="filename">${n}</a>` +
    `<a href="/sn3hcv_convert.jsp?gcode=2187&amp;name=${encodeURIComponent(n)}" target="_blank" title="바로보기">바로보기</a>` +
    `<a href="#" class="listen">바로듣기</a>${" ".repeat(300)}</li>`;
  const html =
    `<nav><a href="/portal/data/hwp/minwon/06_09_2026.hwpx">민원서식</a><a href="/portal/data/hwp/life/life_00633_20.hwp">생활서식</a></nav>` +
    `<div class="substance">참가 신청: 붙임 안내문 참조</div>` +
    `<div class="attach1"><ul>${li("공연 참가신청서.hwpx")}${li("체험부스 참가신청서.hwpx")}${li("판매부스 참가신청서.hwpx")}${li("제8회 선진리성 벚꽃축제 공연, 판매, 체험 부스 참가 안내.hwpx")}</ul></div>`;
  const got = names(c.extractAttachmentPdfUrls(html, PAGE));
  check("사천형: 사이드바 서식 대신 attach1 목록에서 읽음", got.every((n) => !/minwon|life_/.test(n)), got.join(", "));
  check("사천형: 참가 안내문을 먼저 고름", /참가 안내/.test(got[0] || ""), got.join(", "));
  check("사천형: 2개까지만", got.length === 2, String(got.length));
}

// 2) 기존 동작 유지: "첨부" 영역에 [공고문, 신청서, 기타] — 공고문·기타 순(신청서 뒤로)
{
  const html =
    `<p>본문</p><div>첨부파일</div>` +
    `<a href="/files/2026_모집공고.pdf">공고</a><a href="/files/참가신청서.hwp">신청서</a><a href="/files/배치도.pdf">배치도</a>`;
  const got = names(c.extractAttachmentPdfUrls(html, PAGE));
  check("공고문 먼저, 신청서는 뒤로", got[0] === "2026_모집공고.pdf" && got[1] === "배치도.pdf", got.join(", "));
}

// 3) 기존 동작 유지: 첨부가 1~2개면 순서·개수 그대로
{
  const html = `<div class="file_wrap clearfix"><a href="/a/공고문.hwpx">공고문</a><a href="/a/신청서.hwp">신청서</a></div>`;
  const got = names(c.extractAttachmentPdfUrls(html, PAGE));
  check("file_wrap(클래스 여러 개) 영역 그대로 인식", got.join(", ") === "공고문.hwpx, 신청서.hwp", got.join(", "));
}

// 4) 파일 이름 링크(그누보드형) 정렬은 그대로
{
  const html = `<section>첨부파일 <a href="/bbs/download.php?no=1">참가신청서.hwp</a> <a href="/bbs/download.php?no=2">셀러 모집 공고.pdf</a></section>`;
  const got = c.extractAttachmentPdfUrls(html, PAGE).map((a) => a.url.split("no=")[1]);
  check("이름 링크: 공고 먼저", got.join(",") === "2,1", got.join(","));
}

// 5) 창원시 누리집: 링크 글자 끝에 파일 크기 "(561.2 KB)"가 붙는 형식(2026-12-13 실측) — 공고문 먼저, 크기 표기는 이름에서 뺌
{
  const a = (idx, n) =>
    `<a href="/cwportal/cmsfile/download.do?idx=${idx}&amp;&amp;fsiz=1" onclick="return confirm('x');" class="filename">\n\t\t${n}\n\t</a>`;
  const html = `<div>첨부파일</div>${a(1, "제64회 한시적영업시설 신청서.hwp(63.0 KB)")}${a(2, "제64회 진해군항제 한시적영업시설 입점 모집 공고문(추가).pdf(561.2 KB)")}`;
  const got = c.extractAttachmentPdfUrls(html, PAGE);
  check("크기 표기 붙은 링크 인식", got.length === 2, String(got.length));
  check("크기 표기 링크도 공고문 먼저", /idx=2/.test((got[0] || {}).url || "") && (got[0] || {}).kind === "pdf", JSON.stringify(got));
}

console.log(fail ? `실패 ${fail}건` : "전부 통과");
process.exit(fail ? 1 : 0);
