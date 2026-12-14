// 2026-12-14 신설(사용자 승인 — 당진시청·울산 중구청에 한정): 기존 TLS 키 교환 방식으로 연결한다.
// 원인(실측 2026-12-14): 이 PC의 Node 24(OpenSSL 3.5)·Chromium이 TLS 인사말에 양자내성 혼합 키(X25519MLKEM768)를 보내면 두 서버가
// 응답하지 않는다(TCP 연결은 정상, TLS 단계에서 멈춤). 고전 키 교환(X25519·P-256·P-384)만 쓰면 0.1초 만에 연결된다.
// - 적용 대상은 CLASSIC_TLS_HOSTS 두 곳뿐이다. 다른 기관·전역 TLS 설정은 바꾸지 않는다.
// - 인증서 검증(rejectUnauthorized)·호스트명 검증(checkServerIdentity)은 Node 기본값 그대로 켜 둔다 — 여기서 끄지 않는다.
const https = require("https");

// 울산 중구청은 고시공고(eminwon)와 누리집(www — 게시판 3개·목록 화면의 꾸밈 파일) 두 주소 모두 같은 문제(실측).
const CLASSIC_TLS_HOSTS = new Set(["eminwon.dangjin.go.kr", "eminwon.junggu.ulsan.kr", "www.junggu.ulsan.kr"]);
const CLASSIC_ECDH_CURVE = "X25519:P-256:P-384";

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
const isClassicTlsHost = (url) => CLASSIC_TLS_HOSTS.has(hostOf(url));

// 한 번의 요청(리다이렉트는 따라가지 않음). 반환: { status, headers(이름→값 또는 배열), body: Buffer }
function classicTlsRequest(url, { method = "GET", headers = {}, body = null, timeoutMs = 30000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (!CLASSIC_TLS_HOSTS.has(u.hostname)) return reject(new Error(`classic TLS 대상 아님: ${u.hostname}`));
    const req = https.request(
      {
        protocol: "https:",
        hostname: u.hostname,
        port: u.port || 443,
        path: `${u.pathname}${u.search}`,
        method,
        headers,
        servername: u.hostname,
        ecdhCurve: CLASSIC_ECDH_CURVE,
        rejectUnauthorized: true,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      }
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("classic TLS 응답 시간 초과"), { name: "TimeoutError" })));
    req.on("error", reject);
    if (signal) {
      if (signal.aborted) return req.destroy(signal.reason || new Error("aborted"));
      signal.addEventListener("abort", () => req.destroy(signal.reason || new Error("aborted")), { once: true });
    }
    if (body != null) req.write(body);
    req.end();
  });
}

// fetch()와 같은 모양으로 쓰는 함수 — 리다이렉트(최대 5번)를 따라가고 Response를 돌려준다.
async function classicTlsFetch(input, init = {}) {
  let url = typeof input === "string" ? input : input.url;
  let method = (init.method || "GET").toUpperCase();
  let body = init.body ?? null;
  const headers = {};
  new Headers(init.headers || {}).forEach((v, k) => (headers[k] = v));
  for (let hop = 0; hop <= 5; hop++) {
    if (!isClassicTlsHost(url)) return globalThis.__nativeFetch(url, { ...init, method, body });
    const r = await classicTlsRequest(url, { method, headers, body, signal: init.signal });
    if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.location && init.redirect !== "manual") {
      url = new URL(r.headers.location, url).href;
      if (r.status === 303 || ((r.status === 301 || r.status === 302) && method === "POST")) {
        method = "GET";
        body = null;
      }
      continue;
    }
    const h = new Headers();
    for (const [k, v] of Object.entries(r.headers)) for (const one of [].concat(v)) h.append(k, one);
    const res = new Response([204, 304].includes(r.status) ? null : r.body, { status: r.status, headers: h });
    Object.defineProperty(res, "url", { value: url });
    return res;
  }
  throw new Error("classic TLS 리다이렉트가 너무 많음");
}

// 이 프로세스의 fetch에서 두 기관 주소만 classicTlsFetch로 보낸다(다른 주소는 원래 fetch 그대로).
function installClassicTlsFetch() {
  if (globalThis.__nativeFetch) return;
  globalThis.__nativeFetch = globalThis.fetch;
  globalThis.fetch = (input, init) =>
    isClassicTlsHost(typeof input === "string" ? input : input && input.url) ? classicTlsFetch(input, init) : globalThis.__nativeFetch(input, init);
}

// Playwright 화면에서 두 기관 주소로 가는 요청만 가로채 classicTlsRequest로 받아 돌려준다(브라우저 자체 TLS 설정은 그대로).
async function routeClassicTls(page) {
  for (const host of CLASSIC_TLS_HOSTS) {
    await page.route(`https://${host}/**`, async (route) => {
      const req = route.request();
      try {
        const headers = await req.allHeaders();
        for (const k of Object.keys(headers)) if (k.startsWith(":")) delete headers[k];
        const r = await classicTlsRequest(req.url(), { method: req.method(), headers, body: req.postDataBuffer() });
        const out = {};
        for (const [k, v] of Object.entries(r.headers)) out[k] = Array.isArray(v) ? v.join(k === "set-cookie" ? "\n" : ", ") : String(v);
        await route.fulfill({ status: r.status, headers: out, body: r.body });
      } catch {
        await route.abort("failed");
      }
    });
  }
}

module.exports = { CLASSIC_TLS_HOSTS, isClassicTlsHost, classicTlsRequest, classicTlsFetch, installClassicTlsFetch, routeClassicTls };
