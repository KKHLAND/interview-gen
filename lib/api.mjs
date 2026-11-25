// 생기부 맞춤 면접 Lab — AI API 처리 (로컬 server.mjs와 Vercel api/[route].js가 공용으로 사용)
// - PDF 원본은 서버로 오지 않는다. 브라우저에서 6개 영역만 추출된 텍스트만 받는다.
// - 요청 본문과 API 키는 저장·로그하지 않는다. 키는 해당 요청에만 쓴다.
// - 서비스 선택(x-ai-provider 헤더): gemini(기본, @google/genai SDK) | oneport(OpenAI 호환 API, 이 서버가 프록시)
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI, ApiError } from "@google/genai";
import { scrub } from "../public/parser.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
try { process.loadEnvFile(path.join(root, ".env")); } catch { /* .env 없음 (Vercel은 환경 변수 사용) */ }

// gemini-flash-latest 별칭은 갓 나온 모델로 바뀌면서 무료 등급에서 5xx·할당량 0이 계속 날 수 있어 안정 버전을 기본으로 둔다.
// 앞 모델이 5xx·429·404로 실패하면 다음 모델로 자동 전환한다.
const FALLBACK_MODELS = ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-flash-latest"];
const MODELS = [...new Set([process.env.GEMINI_MODEL, ...FALLBACK_MODELS].filter(Boolean))];
export const MODEL = MODELS[0];
const API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";

// 원포트(OnePort): OpenAI 호환 API. 브라우저에서 직접 부르면 CORS에 막히므로 이 서버를 거쳐 호출한다.
const ONEPORT_BASE = (process.env.ONEPORT_BASE_URL || "https://oneport.kr/v1").replace(/\/+$/, "");
const ONEPORT_KEY = process.env.ONEPORT_API_KEY || "";
export const ONEPORT_MODEL = process.env.ONEPORT_MODEL || "gemini-4-hydrogen";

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
const cleanModel = (v) => { const m = String(v || "").trim(); return /^[\w.\-:/@]{1,100}$/.test(m) ? m : ""; };
function keyFrom(req) {
  return cleanKey(req.headers["x-gemini-key"]) || API_KEY;
}
const providerName = (req) => (String(req.headers["x-ai-provider"] || "").toLowerCase() === "oneport" ? "oneport" : "gemini");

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
  return `[지원 정보] ${targetLine(body.target)}
[중심 평가요소] ${focus}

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

// ---------------- Gemini 호출 ----------------
function genConfig(schema, extra = {}) {
  return {
    systemInstruction: SYSTEM,
    responseMimeType: "application/json",
    responseJsonSchema: schema,
    maxOutputTokens: 65536,
    ...extra,
  };
}

// 키(클라이언트)별로 마지막에 성공한 모델을 기억해 다음 요청은 그 모델부터 시도한다
const goodModel = new WeakMap();
// 403 'project has been denied access'는 무료 등급에서 일부(주로 최신) 모델에만 걸리는 경우가 있어 다른 모델로 재시도한다
const projectDenied = (e) => e.status === 403 && /denied access/i.test(String(e.message || ""));
const retryable = (e) => e instanceof ApiError && (e.status >= 500 || e.status === 429 || e.status === 404 || projectDenied(e));
// pref: 설정 창에서 고른 모델 — 있으면 가장 먼저 시도하고, 실패하면 기존 후보로 넘어간다
async function withModel(ai, fn, pref) {
  const order = [...new Set([pref, goodModel.get(ai), ...MODELS].filter(Boolean))];
  let last;
  for (const model of order) {
    try {
      const r = await fn(model);
      goodModel.set(ai, model);
      return r;
    } catch (e) {
      last = e;
      if (!retryable(e)) throw e;
    }
  }
  throw last;
}

async function generateJSON(ai, prompt, schema, pref) {
  const res = await withModel(ai, (model) => ai.models.generateContent({ model, contents: prompt, config: genConfig(schema) }), pref);
  return parseJSON(res.text);
}

function parseJSON(text) {
  const t = (text || "").trim();
  try { return JSON.parse(t); } catch { /* 코드펜스 등 제거 후 재시도 */ }
  const m = t.match(/```(?:json)?\s*([\s\S]*?)```/) || t.match(/(\{[\s\S]*\})/);
  if (m) return JSON.parse(m[1]);
  throw new Error("AI 응답을 해석하지 못했습니다.");
}

// ---------------- 원포트(OnePort) 호출 — OpenAI 호환 /chat/completions ----------------
class OnePortError extends Error {
  constructor(status, raw) {
    let msg = raw;
    try { const j = JSON.parse(raw); msg = j.error?.message || j.message || j.detail || raw; } catch {}
    super(String(typeof msg === "string" ? msg : JSON.stringify(msg)).slice(0, 300));
    this.status = status;
  }
}

async function opFetch(key, path, init = {}) {
  let res;
  try {
    res = await fetch(`${ONEPORT_BASE}${path}`, { ...init, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" } });
  } catch (e) {
    throw new OnePortError(502, `원포트 서버(${ONEPORT_BASE})에 연결하지 못했습니다: ${e.cause?.code || e.message}`);
  }
  if (!res.ok) throw new OnePortError(res.status, await res.text().catch(() => ""));
  return res;
}

function opMessages(prompt, schema) {
  const sys = schema
    ? `${SYSTEM}\n\n출력 형식: 아래 JSON 스키마를 따르는 JSON 객체 하나만 출력합니다. 코드블록·설명 없이 JSON만 출력하고, 스키마의 required 항목은 모두 채웁니다.\n${JSON.stringify(schema)}`
    : SYSTEM;
  return [{ role: "system", content: sys }, { role: "user", content: prompt }];
}

// 일부 모델은 response_format·max_tokens를 지원하지 않아 400을 낸다 → 옵션을 하나씩 빼며 재시도
async function opChat(key, model, prompt, schema, { stream = false, maxTokens = 32768 } = {}) {
  const variants = [
    { response_format: schema ? { type: "json_object" } : undefined, max_tokens: maxTokens },
    { max_tokens: maxTokens },
    {},
  ];
  let last;
  for (const v of variants) {
    try {
      return await opFetch(key, "/chat/completions", { method: "POST", body: JSON.stringify({ model, messages: opMessages(prompt, schema), stream, ...v }) });
    } catch (e) {
      last = e;
      if (e.status !== 400) throw e;
    }
  }
  throw last;
}

async function opText(key, model, prompt, schema, opts) {
  const res = await opChat(key, model, prompt, schema, opts);
  const d = await res.json();
  return { text: d.choices?.[0]?.message?.content || "", model: d.model || model };
}

// SSE 스트림(data: {...})에서 글자를 꺼낸다. 스트리밍을 지원하지 않아 JSON으로 오면 한 번에 돌려준다.
async function* opStream(key, model, prompt, schema) {
  const res = await opChat(key, model, prompt, schema, { stream: true });
  if (!/event-stream/i.test(res.headers.get("content-type") || "")) {
    const d = await res.json();
    yield d.choices?.[0]?.message?.content || "";
    return;
  }
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        const j = JSON.parse(data);
        if (j.error) throw new OnePortError(500, JSON.stringify(j));
        const t = j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.message?.content;
        if (t) yield t;
      } catch (e) { if (e instanceof OnePortError) throw e; }
    }
  }
}

// ---------------- 서비스 추상화 (Gemini / 원포트) ----------------
function geminiProvider(ai, pref) {
  return {
    name: "gemini",
    json: (prompt, schema) => generateJSON(ai, prompt, schema, pref),
    async *stream(prompt, schema) {
      const s = await withModel(ai, (m) => ai.models.generateContentStream({ model: m, contents: prompt, config: genConfig(schema) }), pref);
      for await (const chunk of s) yield chunk.text || "";
    },
    async test() {
      let used;
      const res = await withModel(ai, (m) => { used = m; return ai.models.generateContent({ model: m, contents: "연결 테스트입니다. 'OK'라고만 답하세요.", config: { maxOutputTokens: 256 } }); }, pref);
      return { model: used, modelVersion: res.modelVersion || used, reply: (res.text || "").trim().slice(0, 40) };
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

function onePortProvider(key, model) {
  model = model || ONEPORT_MODEL;
  return {
    name: "oneport",
    json: async (prompt, schema) => parseJSON((await opText(key, model, prompt, schema)).text),
    stream: (prompt, schema) => opStream(key, model, prompt, schema),
    async test() {
      const r = await opText(key, model, "연결 테스트입니다. 'OK'라고만 답하세요.", null, { maxTokens: 256 });
      return { model, modelVersion: r.model, reply: r.text.trim().slice(0, 40) };
    },
    // 원포트에는 Google 검색 도구가 없어 모델 지식으로만 정리한다
    async search(prompt) {
      const r = await opText(key, model, prompt, null, { maxTokens: 8192 });
      return { text: r.text, sources: [], notice: "원포트 사용 중에는 웹 검색 없이 모델이 알고 있는 정보로만 정리합니다. 최신 모집요강은 대학 입학처에서 꼭 확인하세요." };
    },
  };
}

// 요청 헤더(또는 연결 테스트 본문)에서 서비스·키·모델을 골라 provider를 만든다. 키가 없으면 null
function providerFrom(req, o = {}) {
  const name = o.provider || providerName(req);
  const model = cleanModel(o.model ?? req.headers["x-ai-model"]);
  if (name === "oneport") {
    const key = cleanKey(o.key) || cleanKey(req.headers["x-oneport-key"]) || ONEPORT_KEY;
    return key ? onePortProvider(key, model) : null;
  }
  const ai = clientFor(cleanKey(o.key) || keyFrom(req));
  return ai ? geminiProvider(ai, model) : null;
}

// ---------------- 라우트 ----------------
const routes = {
  "GET /api/health": async () => ({ ok: true, model: MODEL, models: MODELS, keyConfigured: !!API_KEY, oneport: { keyConfigured: !!ONEPORT_KEY, model: ONEPORT_MODEL } }),

  // 연결 테스트: 아주 짧은 생성 요청으로 키·모델·할당량을 한 번에 확인 (본문의 provider/key/model이 헤더보다 우선)
  "POST /api/test-key": async (b, ai, req) => {
    const name = b.provider === "oneport" || b.provider === "gemini" ? b.provider : providerName(req);
    const key = String(b.key || "").trim();
    const p = providerFrom(req, { provider: name, key, model: b.model });
    if (!p) throw httpError(400, "테스트할 API 키가 없습니다.");
    const t0 = Date.now();
    const r = await p.test();
    const fromServer = !cleanKey(key) && !cleanKey(req.headers[name === "oneport" ? "x-oneport-key" : "x-gemini-key"]);
    return { ok: true, provider: name, ...r, ms: Date.now() - t0, source: fromServer ? "server" : "browser" };
  },

  // 원포트에서 쓸 수 있는 모델 목록 (/v1/models). 실패해도 설정 창은 직접 입력으로 동작한다
  "POST /api/oneport-models": async (b, ai, req) => {
    const key = cleanKey(b.key) || cleanKey(req.headers["x-oneport-key"]) || ONEPORT_KEY;
    if (!key) throw httpError(400, "원포트 API 키가 없습니다.");
    const d = await (await opFetch(key, "/models", { method: "GET" })).json();
    const models = (d.data || d.models || []).map((m) => (typeof m === "string" ? m : m.id)).filter(Boolean);
    return { models: [...new Set(models)].sort() };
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

  "POST /api/university": async (b, ai) => {
    const t = b.target || {};
    if (!t.university && !t.major) throw httpError(400, "대학 또는 학과를 입력하세요.");
    const prompt = `${t.university || ""} ${t.major || ""} 학생부종합전형 면접 준비를 위해 최신 공식 정보를 검색해 정리하세요.
반드시 아래 JSON 형식 하나만 \`\`\`json 코드블록으로 출력합니다. 확인되지 않은 항목은 "확인 필요"라고 적습니다.
{"university":"","major":"","overview":"학과 소개 2~3문장","talent":["인재상/평가 키워드"],"evaluation":["서류·면접 평가요소와 반영 방식"],"interview":["면접 형식(시간, 제시문 여부, 방식 등)"],"curriculum":["주요 전공 교과목"],"related":["고교 권장/연계 과목"],"tips":["이 학과 면접 대비 팁"]}`;
    const r = await ai.search(prompt);
    let data;
    try { data = parseJSON(r.text); } catch { data = { overview: r.text }; }
    data.sources = r.sources;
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

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function errorMessage(e) {
  if (e instanceof OnePortError) {
    const tail = ` [원포트 ${e.status}: ${e.message.slice(0, 200)}]`;
    if (e.status === 401 || e.status === 403) return "원포트 API 키가 올바르지 않거나 권한이 없습니다. sk-so-로 시작하는 키를 다시 복사해 붙여넣으세요." + tail;
    if (e.status === 402 || /credit|balance|잔액|insufficient/i.test(e.message)) return "원포트 계정의 잔액(크레딧)이 부족하거나 사용 한도를 넘었습니다." + tail;
    if (e.status === 404 || (e.status === 400 && /model/i.test(e.message))) return "원포트에서 이 모델을 쓸 수 없습니다. API 설정에서 모델명을 확인하세요." + tail;
    if (e.status === 429) return "원포트 요청 한도를 초과했습니다. 잠시 뒤 다시 시도하세요." + tail;
    if (e.status >= 500) return "원포트 서버 오류입니다. 잠시 뒤 다시 시도하거나 다른 모델을 골라 보세요." + tail;
    return "원포트 요청이 실패했습니다." + tail;
  }
  if (e instanceof ApiError) {
    const m = String(e.message || "");
    // 원인 파악용으로 Google 원문 메시지를 짧게 붙인다 (키 값은 들어 있지 않음)
    const raw = m.match(/"message"\s*:\s*"([^"]{1,200})/)?.[1] || m.slice(0, 200);
    const tail = ` [${e.status}: ${raw}]`;
    // 상태 코드를 먼저 본다 — 429·5xx 원문에 'API key'·'billing'이 섞여 있어 키 오류로 잘못 안내되던 문제 수정
    if (e.status === 429) return (/limit:\s*0\b/.test(m)
      ? `이 키의 무료 등급에는 사용 가능한 모델 할당량이 없습니다(limit 0). AI Studio의 Rate limit 화면에서 무료로 쓸 수 있는 모델을 확인해 GEMINI_MODEL로 지정하세요.`
      : "요청 한도를 초과했습니다(무료 등급 분당 한도일 수 있음). 1분쯤 뒤 다시 시도하세요.") + tail;
    if (e.status >= 500) return `Gemini 서버 오류로 모든 후보 모델(${MODELS.join(", ")})이 실패했습니다.` + tail;
    if (e.status === 404) return `사용 가능한 모델을 찾지 못했습니다(${MODELS.join(", ")}). GEMINI_MODEL 설정을 확인하세요.` + tail;
    if (/API_KEY_INVALID|API key not valid|ACCESS_TOKEN_TYPE_UNSUPPORTED|API key expired/i.test(m)) return "API 키가 올바르지 않습니다. 키를 다시 복사해 붙여넣었는지 확인하세요." + tail;
    if (/location|region/i.test(m)) return "현재 지역에서 이 모델을 사용할 수 없습니다." + tail;
    if (/billing|FAILED_PRECONDITION/i.test(m)) return "이 키의 프로젝트에서 Gemini API를 쓸 수 없습니다. AI Studio에서 결제 또는 프로젝트 설정을 확인하세요." + tail;
    if (projectDenied(e)) return `Google이 이 키의 프로젝트 접근을 차단했습니다(키 형식 문제가 아님). 모든 후보 모델(${MODELS.join(", ")})에서 거부되었습니다. 학교(교육용) 계정의 키라면 학교 계정이 아닌 개인 Google 계정으로 새 키를 만들어 시도해 보세요. 그래도 막히면 결제를 연결해 보세요.` + tail;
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

export const hasServerKey = !!API_KEY || !!ONEPORT_KEY;

export async function handleApi(req, res) {
  const url = new URL(req.url, "http://localhost");
  const key = `${req.method} ${url.pathname}`;
  const json = (status, obj) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(obj));
  };
  try {
    const ai = providerFrom(req);
    const keyless = key === "GET /api/health" || key === "POST /api/test-key" || key === "POST /api/oneport-models";
    if (!keyless && !ai) return json(401, { error: `${providerName(req) === "oneport" ? "원포트" : "Gemini"} API 키가 없습니다. 오른쪽 위 ‘API 설정’에서 키를 등록하세요.`, needKey: true });
    if (key === "POST /api/questions") return await streamQuestions(await readBody(req), res, ai);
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


