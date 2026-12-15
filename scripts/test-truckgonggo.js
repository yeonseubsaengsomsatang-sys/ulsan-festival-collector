// 트럭공고 상세 참가비 칸 시험(2026-12-15). 실행: node scripts/test-truckgonggo.js
const c = require("./collect.js");

let fail = 0;
const check = (name, ok, detail = "") => {
  if (!ok) fail++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${ok ? "" : " — " + detail}`);
};
const page = (cells) => `<html><body>${cells.map((t) => `<div>${t}</div>`).join("\n")}</body></html>`;
const feeOf = (html) => c.buildTruckgonggoItem({ url: "https://www.truckgonggo.com/notice/x/", title: "t", sub: "" }, c.parseTruckgonggoDetail(html)).fee;

// 1) 바뀐 화면(실측 — 부산아파트 장터 푸드트럭 12/19): 돈 칸 이름이 "입점비(주최측)"·"수수료", 맨 아래 범례에 "입점비 / 전기·가스"
{
  const html = page([
    "핵심 정보", "일시", "12월19일 (토)", "장소", "부산 · 부산아파트", "돈", "이 행사에 드는 것", "내는 돈",
    "입점비(주최측)", "4만원", "수수료", "없음", "지원", "전기", "지원", "원문: 「", "입점비 4만원 · 수수료 없음 · 전기지원", "」",
    "시간", "입차 11시", "모집", "7대", "참고", "장터 푸드트럭", "AI 에게 물어보기", "입점비", "전기·가스",
  ]);
  const fee = feeOf(html);
  check("새 화면 — 입점비·수수료 칸", fee === "입점비 4만원 · 수수료 없음", fee);
  check("새 화면 — 범례 '전기·가스'를 참가비로 읽지 않음", !/전기·가스/.test(fee || ""), fee);
}

// 2) 예전 화면: "입점비"·"수수료(오더자)"·"운영비(협회)" 칸
{
  const html = page(["핵심 정보", "일시", "11월29일 (일)", "입점비", "5만원", "수수료(오더자)", "매출 5%", "운영비(협회)", "1일 / 1만원", "모집", "3대"]);
  const fee = feeOf(html);
  check("예전 화면 — 칸 이름 그대로", fee === "입점비 5만원 · 수수료 매출 5% · 운영비 1일 / 1만원", fee);
}

// 3) 핵심 정보 칸에 돈 항목이 없으면 비워 둔다(범례만 있는 경우)
{
  const html = page(["핵심 정보", "일시", "12월18일 (금)", "모집", "1대", "AI 에게 물어보기", "입점비", "전기·가스"]);
  check("돈 칸 없음 — 참가비 null", feeOf(html) === null, feeOf(html));
}

console.log(fail ? `실패 ${fail}건` : "전부 통과");
process.exit(fail ? 1 : 0);
