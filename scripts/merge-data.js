// 2026-12-03 신설(요청사항 — GitHub Actions와 PC 예약작업이 같은 날 각각 수집해 push해도 중복·덮어쓰기·충돌이
// 없도록): `git merge origin/main`이 data/*.json에서 충돌하면, 글자 단위가 아니라 JSON 구조 단위로 3-way 병합한다.
// 충돌 중인 파일의 공통 조상(:1)·이쪽(:2)·저쪽(:3) 버전을 git 인덱스에서 읽어 병합 결과를 쓰고 git add 한다.
//   collected.json   — 공고 id별. 한쪽만 바꾼 공고는 바꾼 쪽, 양쪽이 바꾼 공고는 필드별로(조상과 달라진 쪽 값, 둘 다면 이쪽).
//                      어느 쪽에만 있는 공고는 그대로 추가(삭제하지 않음 — 기존 데이터 보존 원칙).
//   seen.json        — 키 합집합(같은 키면 firstSeen이 이른 쪽).
//   board_status.json·tracked.json — 기관(org)/id별로 checkedAt이 늦은 쪽.
//   run_history.json — 두 쪽 실행 기록 합집합을 시간순 정렬 후 최근 60회(collect.js와 같은 개수).
// data/*.json 밖의 충돌이 남아 있으면 실패(exit 1)로 끝내 호출한 쪽이 merge를 취소하게 한다.
// 사용: node scripts/merge-data.js            (충돌 중인 data 파일 자동 처리)
//       node scripts/merge-data.js --self-test (병합 규칙 자체 점검)
const { execFileSync } = require("child_process");
const fs = require("fs");

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function mergeRecord(base, ours, theirs) {
  if (same(ours, theirs)) return ours;
  if (base === undefined) return ours; // 양쪽에서 따로 새로 생긴 같은 id — 이쪽 결과
  if (same(ours, base)) return theirs;
  if (same(theirs, base)) return ours;
  const out = {};
  for (const k of new Set([...Object.keys(theirs), ...Object.keys(ours)])) {
    if (!(k in ours)) out[k] = theirs[k];
    else if (!(k in theirs)) out[k] = ours[k];
    else out[k] = same(ours[k], base[k]) ? theirs[k] : ours[k];
  }
  return out;
}

function mergeById(base, ours, theirs, keyOf, pick) {
  const b = new Map((base || []).map((x) => [keyOf(x), x]));
  const o = new Map(ours.map((x) => [keyOf(x), x]));
  const out = theirs.map((t) => {
    const k = keyOf(t);
    return o.has(k) ? pick(b.get(k), o.get(k), t) : t;
  });
  const seenKeys = new Set(theirs.map(keyOf));
  for (const x of ours) if (!seenKeys.has(keyOf(x))) out.push(x);
  return out;
}

const later = (_b, o, t) => ((o.checkedAt || "") >= (t.checkedAt || "") ? o : t);

const MERGERS = {
  "data/collected.json": (b, o, t) => mergeById(b, o, t, (x) => x.id, mergeRecord),
  "data/board_status.json": (b, o, t) => mergeById(b, o, t, (x) => x.org, later),
  "data/tracked.json": (b, o, t) => mergeById(b, o, t, (x) => x.id, later),
  "data/run_history.json": (_b, o, t) => {
    const key = (x) => `${x.at}|${x.runId}|${x.event}`;
    const all = new Map([...t, ...o].map((x) => [key(x), x]));
    return [...all.values()].sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0)).slice(-60);
  },
  "data/seen.json": (_b, o, t) => {
    const out = { ...t };
    for (const [k, v] of Object.entries(o)) {
      if (!(k in out) || ((v && v.firstSeen) || "") < ((out[k] && out[k].firstSeen) || "")) out[k] = v;
    }
    return out;
  },
};

function gitShow(stage, file) {
  try {
    return JSON.parse(execFileSync("git", ["show", `:${stage}:${file}`], { encoding: "utf8", maxBuffer: 1 << 28 }));
  } catch {
    return undefined;
  }
}

function resolveConflicts() {
  const conflicted = execFileSync("git", ["diff", "--name-only", "--diff-filter=U"], { encoding: "utf8" })
    .split("\n").map((s) => s.trim()).filter(Boolean);
  const other = conflicted.filter((f) => !MERGERS[f]);
  for (const file of conflicted.filter((f) => MERGERS[f])) {
    const ours = gitShow(2, file);
    const theirs = gitShow(3, file);
    if (ours === undefined || theirs === undefined) {
      other.push(file);
      continue;
    }
    const merged = MERGERS[file](gitShow(1, file), ours, theirs);
    fs.writeFileSync(file, JSON.stringify(merged, null, 2));
    execFileSync("git", ["add", file]);
    console.log(`[merge-data] ${file} 구조 병합 완료`);
  }
  if (other.length) {
    console.error(`[merge-data] 자동 병합 못 한 충돌: ${other.join(", ")}`);
    process.exit(1);
  }
}

function selfTest() {
  const assert = require("assert");
  const base = [{ id: "a", status: "pending", memo: "x" }, { id: "b", status: "pending" }];
  const ours = [{ id: "a", status: "approved", memo: "x" }, { id: "b", status: "pending" }, { id: "c", n: 1 }];
  const theirs = [{ id: "a", status: "pending", memo: "y" }, { id: "b", status: "pending", applyEnd: "2026-12-04" }, { id: "d", n: 2 }];
  const m = MERGERS["data/collected.json"](base, ours, theirs);
  assert.deepStrictEqual(m.map((x) => x.id), ["a", "b", "d", "c"]);
  assert.deepStrictEqual(m[0], { id: "a", status: "approved", memo: "y" }); // 양쪽 수정 → 필드별
  assert.strictEqual(m[1].applyEnd, "2026-12-04"); // 저쪽만 수정
  const bs = MERGERS["data/board_status.json"]([], [{ org: "p", checkedAt: "2026-12-03T05" }, { org: "q", checkedAt: "1" }], [{ org: "p", checkedAt: "2026-12-03T06" }]);
  assert.deepStrictEqual(bs, [{ org: "p", checkedAt: "2026-12-03T06" }, { org: "q", checkedAt: "1" }]);
  const rh = MERGERS["data/run_history.json"]([], [{ at: "2", runId: "local", event: "local" }], [{ at: "1", runId: "9", event: "schedule" }, { at: "3", runId: "10", event: "schedule" }]);
  assert.deepStrictEqual(rh.map((x) => x.at), ["1", "2", "3"]);
  const seen = MERGERS["data/seen.json"]({}, { u1: { firstSeen: "2" }, u2: { firstSeen: "5" } }, { u1: { firstSeen: "1" }, u3: { firstSeen: "3" } });
  assert.deepStrictEqual(Object.keys(seen).sort(), ["u1", "u2", "u3"]);
  assert.strictEqual(seen.u1.firstSeen, "1");
  console.log("merge-data self-test OK");
}

if (require.main === module) {
  if (process.argv.includes("--self-test")) selfTest();
  else resolveConflicts();
}

module.exports = { MERGERS, mergeRecord };
