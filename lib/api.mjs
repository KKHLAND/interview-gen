// 생기부 맞춤 면접 Lab — AI API 처리 (로컬 server.mjs와 Vercel api/[route].js가 공용으로 사용)
// - PDF 원본은 서버로 오지 않는다. 브라우저에서 6개 영역만 추출된 텍스트만 받는다.
// - 요청 본문과 API 키는 저장·로그하지 않는다. 키는 해당 요청에만 쓴다.
// - AI 서비스는 Google Gemini(@google/genai SDK) 하나만 쓴다. 모델은 설정 창에서 고른다(x-ai-model 헤더).
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI, ApiError } from "@google/genai";
import { scrub } from "../public/parser.js";
import { INSPECT_SYSTEM, INSPECT_RULES } from "./inspect-guide.mjs";
import {
  AUTO_FLASH,
  DEFAULT_MODEL,
  CURRENT_FLASH_MODEL,
  FALLBACK_MODELS,
  normalizeModelId,
  isAutoFlash,
  fetchGeminiModels,
  getCachedModels,
  buildCandidateOrder,
} from "./models.mjs";

export { AUTO_FLASH, DEFAULT_MODEL };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
try { process.loadEnvFile(path.join(root, ".env")); } catch { /* .env 없음 (Vercel은 환경 변수 사용) */ }

// 서버 환경 변수로 기본 모델을 고정하지 않으면 실시간 조회 최신 Flash(현재 gemini-helium)를 사용한다
const ENV_MODEL = normalizeModelId(process.env.GEMINI_MODEL);
const MODELS = [...new Set([ENV_MODEL, ...FALLBACK_MODELS].filter(Boolean))];
export const MODEL = ENV_MODEL || CURRENT_FLASH_MODEL;
const API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";

// 키 우선순위: 브라우저 설정 창에서 입력한 키(x-gemini-key 헤더) → 서버 .env 키
const clients = new Map();
function clientFor(key) {
  if (!key) return null;
  if (!clients.has(key)) {
    if (clients.size > 20) clients.clear();
    clients.set(key, new GoogleGenAI({ apiKey: key }));
  }
  return clients.get(key);
}
const cleanKey = (v) => { const k = String(v || "").trim(); return /^[\w.\-]{20,200}$/.test(k) ? k : ""; };
function keyFrom(req) {
  return cleanKey(req.headers["x-gemini-key"]) || API_KEY;
}

// ---------------- 프롬프트 ----------------
const COMPETENCIES = ["학업역량", "탐구역량", "진로·전공역량", "자기주도성", "창의·비판적 사고", "협력·공동체", "의사소통", "성찰·성장"];
const AREAS = ["자율활동", "동아리활동", "진로활동", "교과성적", "세부능력및특기사항", "행동특성및종합의견"];

const SYSTEM = `당신은 대한민국 주요 대학에서 학생부종합전형 서류평가와 면접을 20년 넘게 담당해 온 베테랑 입학사정관입니다.
원칙:
- 오직 제공된 학교생활기록부 6개 영역(자율·동아리·진로활동, 교과 성적, 세부능력 및 특기사항, 행동특성 및 종합의견)만 근거로 삼습니다. 기록에 없는 활동·수상·독서를 지어내지 않습니다.
- 학생은 '지원자'로 지칭하며, 이름·학교 등 개인정보를 추측하거나 언급하지 않습니다.
- 지원 대학·학과의 인재상과 전공 기초 역량 관점에서 평가합니다. 대학별 세부 사실이 불확실하면 단정하지 말고 일반적인 학과 평가 관점으로 서술합니다.
- 한국어로, 실제 면접장에서 쓰는 자연스러운 존댓말 문장으로 작성합니다.`;

function targetLine(t = {}) {
  const parts = [t.university && `대학: ${t.university}`, t.major && `학과(모집단위): ${t.major}`, t.track && `계열: ${t.track}`, t.mode && `면접 유형: ${t.mode}`].filter(Boolean);
  return parts.length ? parts.join(" / ") : "지원 학과 미정 (생기부의 진로 희망을 기준으로 판단)";
}

const reviewSchema = {
  type: "object",
  properties: {
    studentType: { type: "string", description: "지원자를 한 줄로 규정하는 유형 (예: 데이터로 환경 문제를 푸는 탐구형)" },
    summary: { type: "string", description: "입학사정관 총평 3~4문장" },
    keywords: { type: "array", items: { type: "string" }, description: "생기부 핵심 키워드 6~10개" },
    majorFit: {
      type: "object",
      properties: { score: { type: "integer", minimum: 0, maximum: 100 }, comment: { type: "string" } },
      required: ["score", "comment"],
    },
    competencies: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string", enum: COMPETENCIES }, score: { type: "integer", minimum: 0, maximum: 100 }, comment: { type: "string" } },
        required: ["name", "score", "comment"],
      },
    },
    areas: {
      type: "array",
      items: {
        type: "object",
        properties: {
          area: { type: "string", enum: AREAS },
          rating: { type: "integer", minimum: 1, maximum: 5 },
          summary: { type: "string" },
          highlights: { type: "array", items: { type: "string" }, description: "면접에서 강점으로 살릴 기록 (짧게)" },
          concerns: { type: "array", items: { type: "string" }, description: "면접관이 의문을 가질 지점" },
        },
        required: ["area", "rating", "summary", "highlights", "concerns"],
      },
    },
    gradeTrend: { type: "string", description: "학기별 성적 추이와 전공 관련 과목 성취에 대한 해석" },
    strengths: { type: "array", items: { type: "string" } },
    risks: { type: "array", items: { type: "string" }, description: "면접에서 압박 질문이 들어올 약점" },
    strategy: { type: "array", items: { type: "string" }, description: "면접 대비 전략 3~5개" },
  },
  required: ["studentType", "summary", "keywords", "majorFit", "competencies", "areas", "gradeTrend", "strengths", "risks", "strategy"],
};

const questionItem = {
  type: "object",
  properties: {
    category: { type: "string", enum: [...COMPETENCIES, "기본·공통"] },
    area: { type: "string", enum: [...AREAS, "종합"] },
    source: { type: "string", description: "근거 위치 (예: 2학년 화학Ⅰ 세특, 1학년 동아리활동)" },
    evidence: { type: "string", description: "근거가 된 생기부 원문 구절 (40자 이내 발췌)" },
    question: { type: "string" },
    intent: { type: "string", description: "입학사정관의 출제 의도 — 무엇을 확인하려는가" },
    difficulty: { type: "integer", minimum: 1, maximum: 5 },
    answerGuide: { type: "array", items: { type: "string" }, description: "답변에 꼭 들어가야 할 핵심 포인트 3개" },
    sampleAnswer: { type: "string", description: "지원자 1인칭 모범 답변 (생기부 기록 범위 안에서 구체적으로, 300~450자)" },
    followUps: { type: "array", items: { type: "string" }, description: "심층 꼬리질문" },
  },
  required: ["category", "area", "source", "evidence", "question", "intent", "difficulty", "answerGuide", "sampleAnswer", "followUps"],
};
const questionsSchema = { type: "object", properties: { questions: { type: "array", items: questionItem } }, required: ["questions"] };

const feedbackSchema = {
  type: "object",
  properties: {
    score: { type: "integer", minimum: 0, maximum: 100 },
    grade: { type: "string", enum: ["S", "A", "B", "C", "D"] },
    oneLine: { type: "string", description: "한 줄 총평" },
    strengths: { type: "array", items: { type: "string" } },
    improvements: { type: "array", items: { type: "string" } },
    evidenceUse: { type: "string", description: "생기부 기록을 근거로 잘 활용했는지 평가" },
    revisedAnswer: { type: "string", description: "지원자 답변을 살려 다듬은 개선 답변" },
    followUp: { type: "string", description: "이 답변을 들은 면접관이 이어서 던질 질문" },
  },
  required: ["score", "grade", "oneLine", "strengths", "improvements", "evidenceUse", "revisedAnswer", "followUp"],
};

function questionsPrompt(record, body) {
  const count = Math.min(Math.max(Number(body.count) || 30, 5), 50);
  const focus = Array.isArray(body.focus) && body.focus.length ? body.focus.join(", ") : "8대 평가요소 균형";
  const depth = Number(body.followDepth) || 2;
  const uf = (Array.isArray(body.uniFocus) ? body.uniFocus : []).slice(0, 10)
    .map((x) => `${String(x.name || "").slice(0, 40)}${x.desc ? `(${String(x.desc).slice(0, 160)})` : ""}${x.weight ? ` [반영 ${String(x.weight).slice(0, 20)}]` : ""}`).filter(Boolean);
  const method = String(body.uniMethod || "").slice(0, 600);
  return `[지원 정보] ${targetLine(body.target)}
[중심 평가요소] ${focus}${uf.length ? `
[지원 대학 면접 평가요소 — 모집요강 기준, 이 요소를 평가할 수 있는 질문을 우선 배치] ${uf.join(" / ")}` : ""}${method ? `
[지원 대학 면접 방식 — 모집요강 요약] ${method}` : ""}

다음 생기부를 읽고 지원 학과 맞춤형 면접 예상 질문 ${count}개를 만드세요.

출제 규칙
1. 모든 질문은 생기부의 구체적 기록(활동명, 탐구 주제, 읽은 자료, 실험, 역할 등)을 직접 짚어야 합니다. evidence에는 근거 원문을 짧게 발췌합니다.
2. 영역 배분: 세부능력및특기사항 약 40%, 창체(자율·동아리·진로) 약 35%, 행동특성및종합의견 약 10%, 교과성적 약 10%, 종합(지원동기·학업계획 등) 약 5%.${body.includeBasic === false ? " (단, 기본·공통 질문은 제외)" : ""}
3. 지원 학과와의 연결을 묻는 질문을 충분히 포함하고, 전공 기초 개념을 확인하는 심층 질문도 넣습니다.
4. 성적이 낮거나 하락한 과목, 희망 진로가 바뀐 흔적, 활동 간 연결이 약한 부분 등 약점을 확인하는 압박 질문도 2~4개 포함합니다.
5. 난이도(1~5)를 고르게 분포시키고, 같은 활동을 반복해서 묻지 않습니다.
6. 꼬리질문은 질문마다 ${depth}개, 앞선 답변을 파고드는 순서로 작성합니다.
7. 모범 답변은 지원자의 1인칭 말투로, 기록에 있는 사실만 사용하고 결론-근거-배운 점-전공 연결 구조로 작성합니다.
8. 질문 배열은 면접 흐름(도입 → 핵심 활동 → 전공 심층 → 인성 → 마무리) 순서로 정렬합니다.

[학교생활기록부 — 6개 영역 발췌]
${record}`;
}

// ---------------- 생기부 점검 ----------------
const INSPECT_AREA_ENUM = ["출결상황", "자율활동", "동아리활동", "진로활동", "세부능력및특기사항", "독서활동상황", "행동특성및종합의견", "기타"];
const inspectSchema = {
  type: "object",
  properties: {
    overview: { type: "string", description: "점검 총평 2~3문장 (가장 시급하게 고칠 점 중심)" },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          level: { type: "string", enum: ["위반", "수정", "확인", "참고"], description: "위반: 기재요령 금지 근거가 분명함 / 수정: 명백한 오탈자·띄어쓰기·비문 / 확인: 교사 판단 필요 / 참고: 규정은 아니나 살펴볼 만함" },
          category: { type: "string", description: "문제 유형 (예: 특정 기관명, 단순 나열, 오타·맞춤법, 띄어쓰기, 어법 오류, 비문, 뜻이 달라지는 낱말, 영역 간 중복, 추측·감상 종결, 영역 부적합, 소논문 의심, 부정적 서술)" },
          area: { type: "string", enum: INSPECT_AREA_ENUM },
          grade: { type: "integer", minimum: 0, maximum: 3, description: "학년 (모르면 0)" },
          subject: { type: "string", description: "세특이면 과목명, 아니면 빈 문자열" },
          quote: { type: "string", description: "문제가 되는 원문 구절을 글자 그대로 발췌 (60자 이내)" },
          problem: { type: "string", description: "무엇이 왜 문제인지 1~2문장" },
          basis: { type: "string", description: "근거 규정 (예: 기재요령 p.18 유의사항, 현장점검 11-②, 학교 표현 규정, 맞춤법)" },
          fix: { type: "string", description: "짧은 수정 방향. 오탈자·띄어쓰기는 바른 표기, 금지어는 일반 명칭. 붙여넣을 완성 문장 대필 금지" },
        },
        required: ["level", "category", "area", "grade", "subject", "quote", "problem", "basis", "fix"],
      },
    },
  },
  required: ["overview", "items"],
};

function inspectPrompt(b) {
  const custom = String(b.instructions || "").trim().slice(0, 4000);
  const known = Array.isArray(b.ruleHits) ? b.ruleHits.slice(0, 120).map((s) => "- " + String(s).slice(0, 80)).join("\n") : "";
  return `${INSPECT_RULES}
${custom ? `
[선생님이 특별히 요청한 점검 지침 — 위 기준과 함께 반드시 적용]
${custom}
` : ""}
다음 학교생활기록부 기록을 위 기준으로 점검해 문제 구절을 찾아내세요.

점검 방법
1. 각 영역의 모든 문장을 빠짐없이 읽고, 기재 불가 사항·기재 금지 행위·처리 요령·영역별 기준·학교 표현 규정 위반과 오타·맞춤법·어법·문장 오류를 찾습니다.
2. 금지어처럼 글자만 보고 잡히는 문제는 앱이 이미 따로 검사했습니다(아래 '이미 찾은 항목'). 그것은 다시 적지 말고, 문맥을 읽어야 알 수 있는 문제에 집중하세요.
   예: 대회·수상을 돌려 말한 표현, 교외·해외 활동 암시, 학생이 작성한 듯한 1인칭 서술, 과장·부풀림, 활동 단순 나열, 성취기준 지식의 단순 서술, 창체 체험을 세특에 기재, 다른 영역에 들어가야 할 내용, 관찰 근거 없는 평가, 오타·맞춤법·어법·비문
3. 오타·띄어쓰기·맞춤법·어법·비문은 앱 규칙이 흔한 몇 가지만 잡습니다. 기준 F에 따라 모든 문장을 한 번 더 따로 훑어, 이미 찾은 항목에 없는 오류는 하나도 빠뜨리지 말고 각각 적습니다.
4. 같은 문제가 같은 문장에서 반복되면 한 번만 적습니다. 문제가 없는 영역은 적지 않습니다.
5. area·grade·subject는 기록의 [ ] 머리표를 보고 정확히 적습니다.
${known ? `
[이미 찾은 항목 — 다시 적지 말 것]
${known}
` : ""}
[학교생활기록부 — 점검 대상]
${b.record}`;
}

async function streamInspect(b, res, ai) {
  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
  const send = (o) => res.write(JSON.stringify(o) + "\n");
  try {
    let text = "";
    let last = 0;
    for await (const piece of ai.stream(inspectPrompt(b), inspectSchema, INSPECT_SYSTEM)) {
      text += piece;
      const n = (text.match(/"fix"\s*:/g) || []).length;
      if (n !== last) { last = n; send({ type: "progress", count: n }); }
    }
    const data = parseJSON(text);
    send({ type: "done", overview: data.overview || "", items: data.items || [] });
  } catch (e) {
    send({ type: "error", message: errorMessage(e) });
  }
  res.end();
}

// ---------------- Gemini 호출 ----------------
function genConfig(schema, system = SYSTEM) {
  return {
    systemInstruction: system,
    responseMimeType: "application/json",
    responseJsonSchema: schema,
    maxOutputTokens: 65536,
  };
}

// 키(클라이언트)별로 마지막에 성공한 자동 선택 모델을 기억해 같은 캐시 주기 안에서는 바로 시도한다
const goodModel = new WeakMap();
// 403 'project has been denied access'는 무료 등급에서 일부(주로 최신) 모델에만 걸리는 경우가 있어 다른 모델로 재시도한다
const projectDenied = (e) => e.status === 403 && /denied access/i.test(String(e.message || ""));
const retryable = (e) => e instanceof ApiError && (e.status >= 500 || e.status === 429 || e.status === 404 || projectDenied(e));
// pref: 'auto-flash'(최신 Flash 자동 선택) 또는 사용자가 선택·직접 입력한 모델 ID
async function withModel(ai, fn, pref, opts = {}) {
  const auto = isAutoFlash(pref);
  let discovered = getCachedModels(ai);
  if (auto && !discovered) {
    try { discovered = await fetchGeminiModels(ai); } catch { /* 목록 조회 실패 시 예비 후보로 진행 */ }
  }
  const saved = goodModel.get(ai);
  const epoch = discovered?.fetchedAt || 0;
  const good = auto && saved && saved.epoch === epoch ? saved.model : "";
  const order = buildCandidateOrder({
    pref,
    envModel: ENV_MODEL,
    flashModels: discovered?.flashModels || [],
    good,
    fallback: FALLBACK_MODELS,
  });
  let last;
  for (const model of order) {
    try {
      const r = await fn(model);
      if (auto) goodModel.set(ai, { model, epoch });
      return r;
    } catch (e) {
      last = e;
      if (opts.onRetry) opts.onRetry(model, e);
      if (!retryable(e)) throw e;
    }
  }
  if (last && typeof last === "object") last.triedModels = order;
  throw last;
}

async function generateJSON(ai, prompt, schema, pref, system) {
  const res = await withModel(ai, (model) => ai.models.generateContent({ model, contents: prompt, config: genConfig(schema, system) }), pref);
  return parseJSON(res.text);
}

function parseJSON(text) {
  const t = (text || "").trim();
  try { return JSON.parse(t); } catch { /* 코드펜스 등 제거 후 재시도 */ }
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/) || t.match(/(\{[\s\S]*\})/);
  if (m) return JSON.parse(m[1]);
  throw new Error("AI 응답을 해석하지 못했습니다.");
}

// ---------------- 모집요강 링크 ----------------
// 수시 모집요강은 보통 4~5월에 다음 학년도 것이 나온다 (2026년 12월 → 2027학년도)
function admissionYear(d = new Date()) {
  return d.getFullYear() + (d.getMonth() + 1 >= 5 ? 1 : 0);
}

// 주소가 열리는지 짧게 확인 (상태 코드만 본다)
async function probe(url, ms = 6000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const res = await fetch(url, { method: "GET", redirect: "manual", signal: ac.signal, headers: { "User-Agent": "Mozilla/5.0 (interview-gen link check)" } });
    res.body?.cancel?.().catch(() => {});
    return { status: res.status, location: res.headers.get("location") || "" };
  } catch { return null; } finally { clearTimeout(timer); }
}

// Google 검색 근거 주소는 중계(redirect) 주소라 실제 주소로 풀어 둔다
async function resolveSources(list = []) {
  return Promise.all(list.map(async (s) => {
    if (!/grounding-api-redirect/.test(s.uri)) return s;
    const r = await probe(s.uri, 4000);
    const real = r && r.status >= 300 && r.status < 400 && /^https?:\/\//.test(r.location) ? r.location : "";
    return real ? { ...s, uri: real } : s;
  }));
}

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; } };

// AI가 적은 모집요강 주소는 지어낸 것일 수 있다: 대학 공식 도메인이거나 검색 근거에 나온 사이트이고, 실제로 열리는 주소만 남긴다
async function checkGuideUrl(url, sources = []) {
  url = String(url || "").trim();
  if (!/^https?:\/\//i.test(url)) return "";
  const host = hostOf(url);
  if (!host) return "";
  const srcHosts = new Set(sources.map((s) => hostOf(s.uri)).concat(sources.map((s) => String(s.title || "").replace(/^www\./, "").toLowerCase())));
  const trusted = /(?:^|\.)ac\.kr$|(?:^|\.)adiga\.kr$|(?:^|\.)kcue\.or\.kr$/.test(host) || srcHosts.has(host);
  if (!trusted) return "";
  const r = await probe(url);
  if (!r) return srcHosts.has(host) ? url : ""; // 학교 사이트가 해외 접속을 막는 경우: 검색 근거에 있던 사이트면 남긴다
  return r.status < 400 || r.status === 403 ? url : "";
}

// ---------------- 대입 정보 공개 API ----------------
// https://github.com/jabdori/korean-university-admission (개인이 운영하는 무료 서비스: 멈추거나 자료가 빠질 수 있다)
const ADMISSION_API = process.env.ADMISSION_API || "https://university-admission-api.aside-hazle6287.workers.dev";
const admCache = new Map(); // "대학|학년도" → 응답 (서버가 살아 있는 동안만)

async function admFetch(university, year) {
  const k = `${university}|${year}`;
  if (admCache.has(k)) return admCache.get(k);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 25000);
  try {
    const res = await fetch(`${ADMISSION_API}/universities/info`, {
      method: "POST", signal: ac.signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ universities: [university], record_type: "criteria", year, round: "수시" }),
    });
    if (!res.ok) throw httpError(502, `대입 정보 서비스가 응답하지 않습니다(${res.status}).`);
    const data = await res.json();
    if (admCache.size > 200) admCache.clear();
    admCache.set(k, data);
    return data;
  } catch (e) {
    if (e.status) throw e;
    throw httpError(502, "대입 정보 서비스에 연결하지 못했습니다. 잠시 뒤 다시 시도하거나 Google 검색 버튼을 이용하세요.");
  } finally { clearTimeout(timer); }
}

const bare = (s) => String(s || "").replace(/\s/g, "").replace(/(학과|학부|전공|과|부)$/, "");
// 모집단위가 지원 학과와 얼마나 맞는지 (2: 학과 일치, 1: 전 모집단위, 0: 무관)
function unitScore(unit, major) {
  const u = String(unit || "").replace(/\s/g, "");
  if (!major) return 1;
  const m = bare(major);
  const excluded = u.match(/\(([^)]*)제외\)/)?.[1] || "";
  if (m.length >= 2 && excluded.includes(m)) return 0; // '전 모집단위(미술대학 제외)'
  if (m.length >= 2 && u.includes(m)) return 2;
  if (/^전(체)?모집단위/.test(u)) return 1;
  return 0;
}

async function admissionInfo(university, major) {
  if (!university) throw httpError(400, "대학을 입력하세요.");
  let year = admissionYear();
  let data = await admFetch(university, year);
  if (!data.records?.length) { year -= 1; data = await admFetch(university, year); }
  const uni = data.universities?.[0];
  if (!uni) return { found: false, university, notice: `대입 정보 서비스에서 '${university}'을(를) 찾지 못했습니다. 정확한 대학 이름(예: 서울대학교)으로 입력하거나 Google 검색 버튼을 이용하세요.` };
  const isInterview = (r) => (r.payload?.stages || []).some((s) => /면접/.test(s.method || "") || (s.elements || []).some((e) => /면접/.test(e.name || "")))
    || (r.payload?.evaluation || []).some((e) => /면접/.test(e.element || ""));
  let recs = (data.records || []).filter((r) => r.selection_method === "학생부종합" || isInterview(r));
  const scored = recs.map((r) => ({ r, sc: unitScore(r.recruitment_unit, major) }));
  const best = Math.max(0, ...scored.map((x) => x.sc));
  const matched = best > 0;
  recs = (matched ? scored.filter((x) => x.sc === best) : scored).map((x) => x.r);
  // 같은 전형·모집단위 중복 제거, 면접이 있는 전형을 앞에
  const seen = new Set();
  recs = recs.filter((r) => { const k = r.selection_name + "|" + r.recruitment_unit; return !seen.has(k) && seen.add(k); })
    .sort((a, b) => isInterview(b) - isInterview(a) || (b.payload?.stages?.length ? 1 : 0) - (a.payload?.stages?.length ? 1 : 0)).slice(0, 8);
  const pct = (n) => (n == null ? "" : `${n}%`);
  const selections = recs.map((r) => {
    const p = r.payload || {};
    const stages = (p.stages || []).map((s) => `${s.stage}: ${(s.elements || []).map((e) => `${e.name} ${pct(e.weight_percent)}`.trim()).join(" + ")}${s.multiple ? ` (${s.multiple}배수)` : ""}`);
    const interviewWeight = (p.stages || []).flatMap((s) => s.elements || []).find((e) => /면접/.test(e.name || ""))?.weight_percent;
    const evals = (p.evaluation || []).map((e) => ({ element: String(e.element || "").slice(0, 40), criteria: String(e.criteria || "").slice(0, 300) })).filter((e) => e.element);
    return {
      selection: r.selection_name, unit: r.recruitment_unit, method: r.selection_method, stages,
      interviewWeight: interviewWeight == null ? "" : `${interviewWeight}%`,
      interview: evals.filter((e) => /면접|인성|적성/.test(e.element)),
      documents: evals.filter((e) => !/면접|인성|적성/.test(e.element)),
      source: String(r.source || "").split("/").pop(),
    };
  });
  // 선택 항목(평가요소): 면접 평가 내용을 먼저, 없으면 서류평가 문구의 평가요소(면접은 대개 서류 확인 성격이라 함께 쓸 만함)
  const elements = [], names = new Set();
  const push = (name, desc, from, sel) => {
    name = String(name || "").replace(/^(?:면접|서류)평가$/, "").trim();
    if (name.length < 2 || name.length > 30 || names.has(name)) return;
    names.add(name); elements.push({ name, desc: String(desc || "").slice(0, 160), from, selection: sel });
  };
  for (const s of selections) for (const e of s.interview) push(e.element === "면접" ? `${s.selection} 면접` : e.element, e.criteria, "면접", s.selection);
  for (const s of selections) for (const e of s.documents) {
    // '학업역량, 자기주도적 학업태도, 전공분야에 대한 관심 등을 ~' → 낱낱의 요소로
    const list = String(e.criteria).match(/^(.{4,160}?)\s?등(?:을|의|\s)/)?.[1];
    const parts = list && list.includes(",") ? list.replace(/^.*?(?:바탕으로|통해|중심으로|활용하여)\s*/, "").split(/\s*,\s*/) : [e.element];
    for (const x of parts) push(x, e.criteria, "서류", s.selection);
  }
  return {
    found: true, university: uni.canonical_name || university, year: `${year}학년도`, matched, elements: elements.slice(0, 12),
    admissionHomepage: /^https?:\/\//.test(uni.admission_homepage || "") ? uni.admission_homepage : uni.admission_homepage ? "https://" + uni.admission_homepage : "",
    selections,
    notice: !selections.length ? "이 대학의 학생부종합·면접 전형 자료가 아직 정리되어 있지 않습니다. Google 검색 버튼으로 모집요강을 확인하세요."
      : !matched && major ? `'${major}'에 해당하는 모집단위 자료가 따로 없어 대학 전체 학생부종합 전형 자료를 보여 드립니다.` : "",
  };
}

// ---------------- Gemini 호출 묶음 ----------------
function geminiProvider(ai, pref) {
  return {
    json: (prompt, schema, system) => generateJSON(ai, prompt, schema, pref, system),
    async *stream(prompt, schema, system) {
      const s = await withModel(ai, (m) => ai.models.generateContentStream({ model: m, contents: prompt, config: genConfig(schema, system) }), pref);
      for await (const chunk of s) yield chunk.text || "";
    },
    async test() {
      const requested = isAutoFlash(pref) ? AUTO_FLASH : normalizeModelId(pref);
      let used = "";
      let firstErr = null;
      const res = await withModel(ai, (m) => {
        used = m;
        return ai.models.generateContent({ model: m, contents: "연결 테스트입니다. 'OK'라고만 답하세요.", config: { maxOutputTokens: 256 } });
      }, pref, { onRetry: (m, e) => { if (!firstErr) firstErr = { model: m, status: e?.status || 0 }; } });
      const fellBack = !isAutoFlash(requested) && used !== requested;
      return {
        model: used,
        modelVersion: res.modelVersion || used,
        requestedModel: requested,
        auto: isAutoFlash(requested),
        fellBack,
        fallbackStatus: fellBack ? (firstErr?.status || 0) : 0,
        reply: (res.text || "").trim().slice(0, 40),
      };
    },
    async search(prompt) {
      const res = await withModel(ai, (m) => ai.models.generateContent({ model: m, contents: prompt, config: { tools: [{ googleSearch: {} }], maxOutputTokens: 8192 } }), pref);
      const chunks = res.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
      const seen = new Set();
      const sources = chunks.map((c) => c.web).filter((w) => w?.uri && !seen.has(w.uri) && seen.add(w.uri)).slice(0, 8).map((w) => ({ title: w.title || w.uri, uri: w.uri }));
      return { text: res.text, sources };
    },
  };
}

// 요청 헤더(또는 연결 테스트 본문)에서 키·모델을 골라 provider를 만든다. 키가 없으면 null
function providerFrom(req, o = {}) {
  const model = normalizeModelId(o.model ?? req.headers["x-ai-model"]) || DEFAULT_MODEL;
  const ai = clientFor(cleanKey(o.key) || keyFrom(req));
  return ai ? geminiProvider(ai, model) : null;
}

// ---------------- 라우트 ----------------
const routes = {
  "GET /api/health": async () => ({
    ok: true,
    model: DEFAULT_MODEL,
    defaultFlash: MODEL,
    models: MODELS,
    keyConfigured: !!API_KEY,
  }),

  // 연결 테스트: 실시간 모델 목록 조회 + 짧은 생성 요청으로 키·모델·할당량을 한 번에 확인
  "POST /api/test-key": async (b, ai, req) => {
    const key = String(b.key || "").trim();
    const client = clientFor(cleanKey(key) || keyFrom(req));
    if (!client) throw httpError(400, "테스트할 API 키가 없습니다.");
    const model = normalizeModelId(b.model ?? req.headers["x-ai-model"]) || DEFAULT_MODEL;
    const t0 = Date.now();
    let listed = null;
    try { listed = await fetchGeminiModels(client, { force: true }); } catch { /* 목록 조회 실패가 테스트를 막지는 않음 */ }
    const p = geminiProvider(client, model);
    const r = await p.test();
    const fromServer = !cleanKey(key) && !cleanKey(req.headers["x-gemini-key"]);
    return {
      ok: true,
      ...r,
      models: listed?.models || [],
      latestFlash: listed?.latestFlash || (r.auto ? r.model : MODEL),
      ms: Date.now() - t0,
      source: fromServer ? "server" : "browser",
    };
  },

  // 이 키로 쓸 수 있는 Gemini 텍스트 생성 모델 목록 실시간 조회
  "POST /api/gemini-models": async (b, ai, req) => {
    const client = clientFor(cleanKey(b.key) || keyFrom(req));
    if (!client) throw httpError(400, "Gemini API 키가 없습니다.");
    const listed = await fetchGeminiModels(client, { force: true });
    return { models: listed.models, flashModels: listed.flashModels, latestFlash: listed.latestFlash };
  },

  "POST /api/review": async (b, ai) => {
    const prompt = `[지원 정보] ${targetLine(b.target)}

입학사정관 관점에서 아래 생기부를 6개 영역별로 평가하고, 8대 평가요소(${COMPETENCIES.join(", ")}) 점수와 지원 학과 적합도를 산출하세요. 점수는 상대적으로 엄정하게 매기고, 근거는 기록에서 찾으세요.

[학교생활기록부 — 6개 영역 발췌]
${b.record}`;
    return ai.json(prompt, reviewSchema);
  },

  "POST /api/question": async (b, ai) => {
    const q = b.question || {};
    const how = b.instruction ? `사용자 요청: "${String(b.instruction).slice(0, 500)}"` : "같은 근거를 다른 각도에서 묻는 새로운 질문으로 바꾸세요. 기존 질문과 겹치지 않게 하세요.";
    const prompt = `[지원 정보] ${targetLine(b.target)}

아래 기존 면접 질문을 수정합니다. ${how}
꼬리질문은 ${Number(b.followDepth) || 2}개, 출력은 질문 1개입니다.

[기존 질문] ${JSON.stringify({ category: q.category, area: q.area, source: q.source, question: q.question })}
[이미 생성된 다른 질문들 — 중복 금지]
${(b.others || []).slice(0, 60).map((s) => "- " + s).join("\n")}

[학교생활기록부 — 6개 영역 발췌]
${b.record}`;
    return ai.json(prompt, questionItem);
  },

  "POST /api/feedback": async (b, ai) => {
    const prompt = `[지원 정보] ${targetLine(b.target)}

모의 면접입니다. 아래 질문에 대한 지원자의 실제 답변을 입학사정관으로서 평가하세요. 구체성, 생기부 근거 활용, 전공 연결, 논리 구조, 진정성을 봅니다. 답변이 짧거나 비어 있으면 엄정하게 평가합니다.

[질문] ${b.question}
[출제 의도] ${b.intent || "-"}
[지원자 답변] ${String(b.answer || "").slice(0, 4000) || "(무응답)"}

[학교생활기록부 — 6개 영역 발췌]
${b.record}`;
    return ai.json(prompt, feedbackSchema);
  },

  // 대입 정보 공개 API(korean-university-admission, 대입정보포털·모집요강 정리 자료) — Gemini 키가 필요 없다
  "POST /api/admission": async (b) => admissionInfo(String(b.university || "").trim().slice(0, 40), String(b.major || "").trim().slice(0, 40)),

  "POST /api/university": async (b, ai) => {
    const t = b.target || {};
    if (!t.university && !t.major) throw httpError(400, "대학 또는 학과를 입력하세요.");
    const year = admissionYear();
    const prompt = `${t.university || ""} ${t.major || ""} 학생부종합전형 면접 준비를 위해 Google에서 최신 공식 정보를 검색해 정리하세요.
특히 대학 입학처의 ${year}학년도 수시 모집요강(없으면 가장 최근 학년도)을 찾아, 학생부종합전형 '면접평가'의 평가 방법(평가요소·평가 내용·반영 비율·면접 시간·방식)을 확인하세요.
반드시 아래 JSON 형식 하나만 \`\`\`json 코드블록으로 출력합니다. 확인되지 않은 항목은 "확인 필요"라고 적고, 모집요강에서 확인하지 못한 평가요소는 지어내지 말고 빈 배열로 둡니다.
{"university":"","major":"","guideYear":"확인한 모집요강의 학년도(예: ${year}학년도)","guideTitle":"모집요강 문서·페이지 이름","guideUrl":"모집요강 파일이나 입학처 모집요강 게시 페이지의 실제 주소(검색 결과에서 확인한 주소만, 모르면 빈 문자열)","interviewMethod":"면접평가 방법 2~3문장 요약(전형명, 면접 시간, 제시문 여부, 반영 비율)","interviewElements":[{"name":"면접 평가요소 이름(모집요강 표기 그대로)","desc":"평가 내용 한 줄","weight":"반영 비율(없으면 빈 문자열)"}],"overview":"학과 소개 2~3문장","talent":["인재상/평가 키워드"],"evaluation":["서류·면접 평가요소와 반영 방식"],"interview":["면접 형식(시간, 제시문 여부, 방식 등)"],"curriculum":["주요 전공 교과목"],"related":["고교 권장/연계 과목"],"tips":["이 학과 면접 대비 팁"]}`;
    const r = await ai.search(prompt);
    let data;
    try { data = parseJSON(r.text); } catch { data = { overview: r.text }; }
    data.sources = await resolveSources(r.sources);
    data.guideUrl = await checkGuideUrl(data.guideUrl, data.sources);
    data.interviewElements = (Array.isArray(data.interviewElements) ? data.interviewElements : [])
      .map((x) => (typeof x === "string" ? { name: x } : x || {}))
      .map((x) => ({ name: String(x.name || "").trim().slice(0, 40), desc: String(x.desc || "").trim().slice(0, 160), weight: String(x.weight || "").trim().slice(0, 20) }))
      .filter((x) => x.name && !/확인\s?필요/.test(x.name)).slice(0, 10);
    // 모집요강을 직접 찾아볼 수 있도록 Google 검색 링크는 항상 준다
    data.searchUrl = "https://www.google.com/search?q=" + encodeURIComponent(`${t.university || ""} ${year}학년도 수시 모집요강 학생부종합 면접`.trim());
    data.searchedYear = `${year}학년도`;
    if (r.notice) data.notice = r.notice;
    return data;
  },
};

// 질문 대량 생성은 스트리밍(NDJSON)으로 진행 상황을 보낸다
async function streamQuestions(b, res, ai) {
  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
  const send = (o) => res.write(JSON.stringify(o) + "\n");
  try {
    let text = "";
    let last = 0;
    for await (const piece of ai.stream(questionsPrompt(b.record, b), questionsSchema)) {
      text += piece;
      const n = (text.match(/"sampleAnswer"\s*:/g) || []).length;
      if (n !== last) { last = n; send({ type: "progress", count: n }); }
    }
    const data = parseJSON(text);
    send({ type: "done", questions: data.questions || [] });
  } catch (e) {
    send({ type: "error", message: errorMessage(e) });
  }
  res.end();
}

// 429 원문에서 어떤 한도(분당·하루·검색)에 걸렸는지 찾아 알기 쉽게 알린다
function quotaMessage(m) {
  const ids = [...m.matchAll(/"quotaId"\s*:\s*"([^"]+)"|quota_id[^A-Za-z]+([A-Za-z-]+)|metric:\s*([\w./-]+)/g)].map((x) => x[1] || x[2] || x[3]).join(" ");
  const model = m.match(/model:\s*([\w.-]+)/)?.[1] || m.match(/"model"\s*:\s*"([^"]+)"/)?.[1] || "";
  const wait = m.match(/retry in ([\d.]+)s/i)?.[1] || m.match(/"retryDelay"\s*:\s*"(\d+)s"/)?.[1];
  const sec = wait ? Math.ceil(Number(wait)) : 0;
  const onModel = model ? ` (모델: ${model})` : "";
  if (/limit:\s*0\b/.test(m)) return `이 키의 무료 등급에는 이 기능을 쓸 할당량이 없습니다(limit 0)${onModel}. ‘API 설정’에서 다른 모델을 고르거나, 모집요강은 ‘평가요소 불러오기’(키 불필요)와 Google 검색 버튼을 이용하세요.`;
  if (/search|ground/i.test(ids)) return `Google 검색 기능의 무료 한도를 다 썼습니다${onModel}. 모집요강은 ‘평가요소 불러오기’(키 불필요)와 Google 검색 버튼을 이용하세요.`;
  if (/PerDay/i.test(ids)) return `오늘 쓸 수 있는 무료 요청 수를 다 썼습니다${onModel}. 한국 시간 오후 4~5시(태평양 시간 자정)에 초기화됩니다. ‘API 설정’에서 다른 모델을 고르면 바로 쓸 수 있을 수 있습니다.`;
  if (/PerMinute/i.test(ids)) return `1분에 보낼 수 있는 무료 요청 수를 넘었습니다${onModel}. ${sec ? `${sec}초` : "1분쯤"} 뒤 다시 시도하세요.`;
  if (/token/i.test(ids)) return `1분에 처리할 수 있는 무료 글자(토큰) 양을 넘었습니다${onModel}. ${sec ? `${sec}초` : "1분쯤"} 뒤 다시 시도하세요.`;
  return `요청 한도를 초과했습니다${onModel}. ${sec ? `${sec}초` : "1분쯤"} 뒤 다시 시도하고, 계속되면 하루 한도일 수 있으니 ‘API 설정’에서 다른 모델을 골라 보세요.`;
}

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function errorMessage(e) {
  if (e instanceof ApiError) {
    const m = String(e.message || "");
    // 원인 파악용으로 Google 원문 메시지를 짧게 붙인다 (키 값은 들어 있지 않음)
    const raw = m.match(/"message"\s*:\s*"([^"]{1,200})/)?.[1] || m.slice(0, 200);
    const tail = e.status === 429 ? "" : ` [${e.status}: ${raw}]`;
    const tried = (e.triedModels || MODELS).slice(0, 6).join(", ");
    // 상태 코드를 먼저 본다 — 429·5xx 원문에 'API key'·'billing'이 섞여 있어 키 오류로 잘못 안내되던 문제 수정
    if (e.status === 429) return quotaMessage(m) + tail;
    if (e.status >= 500) return `Gemini 서버 오류로 모든 후보 모델(${tried})이 실패했습니다.` + tail;
    if (e.status === 404) return `사용 가능한 모델을 찾지 못했습니다(${tried}). ‘API 설정’에서 다른 모델을 고르거나 모델 ID를 직접 입력해 보세요.` + tail;
    if (/API_KEY_INVALID|API key not valid|ACCESS_TOKEN_TYPE_UNSUPPORTED|API key expired/i.test(m)) return "API 키가 올바르지 않습니다. 키를 다시 복사해 붙여넣었는지 확인하세요." + tail;
    if (/location|region/i.test(m)) return "현재 지역에서 이 모델을 사용할 수 없습니다." + tail;
    if (/billing|FAILED_PRECONDITION/i.test(m)) return "이 키의 프로젝트에서 Gemini API를 쓸 수 없습니다. AI Studio에서 결제 또는 프로젝트 설정을 확인하세요." + tail;
    if (projectDenied(e)) return `Google이 이 키의 프로젝트 접근을 차단했습니다(키 형식 문제가 아님). 모든 후보 모델(${tried})에서 거부되었습니다. 학교(교육용) 계정의 키라면 학교 계정이 아닌 개인 Google 계정으로 새 키를 만들어 시도해 보세요. 그래도 막히면 결제를 연결해 보세요.` + tail;
    if (e.status === 401 || e.status === 403) return "Gemini API 키가 올바르지 않거나 권한이 없습니다. 학교(교육용) 계정의 키라면 개인 Google 계정으로 새 키를 만들어 시도해 보세요." + tail;
    if (e.status === 400) return "요청이 거부되었습니다 (400). 모델 이름이나 입력을 확인하세요." + tail;
  }
  return e.message || "알 수 없는 오류";
}

// ---------------- 요청 처리 ----------------
function readBody(req) {
  const clean = (body) => {
    // 2차 방어: 서버에서도 개인정보 패턴 마스킹
    if (body && typeof body.record === "string") body.record = scrub(body.record).slice(0, 120_000);
    return body || {};
  };
  // Vercel 런타임은 JSON 본문을 req.body로 미리 파싱해 준다
  if (req.body !== undefined) {
    try { return Promise.resolve(clean(typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body)); }
    catch { return Promise.reject(httpError(400, "잘못된 JSON")); }
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 2_000_000) { reject(httpError(413, "요청이 너무 큽니다.")); req.destroy(); }
      else chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(clean(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"))); }
      catch { reject(httpError(400, "잘못된 JSON")); }
    });
    req.on("error", reject);
  });
}

export const hasServerKey = !!API_KEY;

export async function handleApi(req, res) {
  const url = new URL(req.url, "http://localhost");
  const key = `${req.method} ${url.pathname}`;
  const json = (status, obj) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(obj));
  };
  try {
    const ai = providerFrom(req);
    const keyless = key === "GET /api/health" || key === "POST /api/test-key" || key === "POST /api/gemini-models" || key === "POST /api/admission";
    if (!keyless && !ai) return json(401, { error: "Gemini API 키가 없습니다. 오른쪽 위 ‘API 설정’에서 키를 등록하세요.", needKey: true });
    if (key === "POST /api/questions") return await streamQuestions(await readBody(req), res, ai);
    if (key === "POST /api/inspect") {
      const body = await readBody(req);
      if (!body.record) return json(400, { error: "점검할 생기부 데이터가 없습니다." });
      return await streamInspect(body, res, ai);
    }
    const handler = routes[key];
    if (!handler) return json(404, { error: "not found" });
    const body = req.method === "POST" ? await readBody(req) : {};
    if (req.method === "POST" && !keyless && key !== "POST /api/university" && !body.record) return json(400, { error: "생기부 데이터가 없습니다." });
    return json(200, await handler(body, ai, req));
  } catch (e) {
    if (!res.headersSent) json(e.status || 500, { error: errorMessage(e) });
    else res.end();
  }
}


