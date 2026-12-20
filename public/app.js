import * as pdfjsLib from "/vendor/pdf.min.mjs";
import { parseSaenggibu, recordToText, inspectText } from "/parser.js";
import { runRules, inspectEntries, parseCustomTerms, parseSchoolWords, DEFAULT_TERMS, LEVELS, INSPECT_AREAS } from "/inspect-rules.js";
import { makeOcr } from "/ocr.js";
import { toPrintHtml, toText, toDocx, toHwpx } from "/exporters.js";
import { recordCount, recordToJSON, jsonToRecord, recordToMarkdown, markdownToRecord, recordToWorkbook, workbookToRecord } from "/formats.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = "/vendor/pdf.worker.min.mjs";

// 엑셀 처리(SheetJS)는 엑셀 파일을 다룰 때만 불러온다
const XLSX_URLS = ["https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs", "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/xlsx.mjs"];
let xlsxLib = null;
async function loadXLSX() {
  if (xlsxLib) return xlsxLib;
  for (const u of XLSX_URLS) {
    try { xlsxLib = await import(u); return xlsxLib; } catch (e) { console.warn("SheetJS load failed", u, e); }
  }
  throw new Error("엑셀 처리 모듈을 불러오지 못했습니다. 인터넷 연결을 확인하세요.");
}

// 스캔 PDF 글자 인식(tesseract.js)도 스캔 페이지가 있을 때만 불러온다. 프로그램·한국어 모델만 내려받고, PDF 이미지는 이 브라우저 밖으로 나가지 않는다.
const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/tesseract.esm.min.js";
function pdfOcr() {
  let worker = null;
  const getWorker = async () => {
    if (worker) return worker;
    let T;
    try { T = await import(TESSERACT_URL); } catch { throw new Error("스캔 PDF 글자 인식 모듈을 불러오지 못했습니다. 인터넷 연결을 확인하세요."); }
    worker = await (T.default || T).createWorker("kor");
    return worker;
  };
  const createCanvas = (w, h) => Object.assign(document.createElement("canvas"), { width: w, height: h });
  return { ocr: makeOcr(getWorker, { createCanvas }), done: () => worker?.terminate() };
}

const FILE_KINDS = {
  pdf: { re: /\.pdf$/i, label: "PDF" },
  xlsx: { re: /\.(xlsx|xlsm|xls)$/i, label: "엑셀" },
  csv: { re: /\.csv$/i, label: "CSV" },
  md: { re: /\.(md|markdown|txt)$/i, label: "MD" },
  json: { re: /\.json$/i, label: "JSON" },
};
function fileKind(file) {
  for (const [k, v] of Object.entries(FILE_KINDS)) if (v.re.test(file.name)) return k;
  if (file.type === "application/pdf") return "pdf";
  if (file.type === "application/json") return "json";
  if (/spreadsheet|excel/.test(file.type)) return "xlsx";
  if (file.type === "text/markdown") return "md";
  return null;
}
// UTF-8이 아니면(엑셀에서 저장한 CSV 등) EUC-KR로 다시 읽는다
function decodeText(buf) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^﻿/, ""); }
  catch { return new TextDecoder("euc-kr").decode(buf); }
}

// ---------------- 상수 ----------------
const COMPETENCIES = ["학업역량", "탐구역량", "진로·전공역량", "자기주도성", "창의·비판적 사고", "협력·공동체", "의사소통", "성찰·성장"];
const CAT_COLOR = { 학업역량: "var(--c1)", 탐구역량: "var(--c2)", "진로·전공역량": "var(--c3)", 자기주도성: "var(--c4)", "창의·비판적 사고": "var(--c5)", "협력·공동체": "var(--c6)", 의사소통: "var(--c7)", "성찰·성장": "var(--c8)", "기본·공통": "var(--c9)" };
const AREA_LABEL = { 자율활동: "자율활동", 동아리활동: "동아리활동", 진로활동: "진로활동", 교과성적: "교과 성적", 세부능력및특기사항: "세특", 행동특성및종합의견: "행특", 종합: "종합" };
const EDIT_PRESETS = ["더 어렵게", "전공 개념 심화", "압박 질문으로", "더 짧고 명확하게", "인성·가치관 관점으로"];

// ---------------- 상태 (메모리에만 존재) ----------------
const S = {
  record: null,
  recordText: "",
  opts: { count: 30, depth: 2, focus: new Set(), basic: true },
  review: null, reviewState: "idle", reviewError: "",
  questions: [], qState: "idle", qProgress: 0, qError: "",
  filter: { cat: "all", area: "all", kept: false, q: "" },
  openAll: false,
  uni: null, uniState: "idle", uniError: "",
  uniFor: "", uniFocus: new Set(), // uniFor: AI 검색 때의 대학·학과, uniFocus: 고른 평가요소 이름
  adm: null, admState: "idle", admError: "", admFor: "", myEls: [], // adm: 대입 정보 서비스 자료, myEls: 직접 추가한 평가요소
  practice: null,
  tab: "data",
  edit: { fmt: "md", draft: null }, // 파일로 저장·편집 카드 (draft: 사용자가 고친 내용, null이면 레코드에서 새로 생성)
  mode: null, // "inspect"(생기부 점검) | "interview"(면접 준비)
  inspectText: "", // 점검용 AI 전송 텍스트 (서술형 + 출결 특기사항 + 독서)
  inspect: null, // 점검 결과 (newInspect 참고)
};
const newInspect = () => ({ rule: [], ai: [], overview: "", state: "idle", progress: 0, error: "", ranAt: null, filter: { level: "all", area: "all", source: "all", q: "", hideDone: false } });
S.inspect = newInspect();

// ---------------- 유틸 ----------------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));

const ICONS = {
  shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6l8-3z"/><path d="M9 12l2 2 4-4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><path d="M21 3v5h-5"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>',
  sparkle: '<path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
  chev: '<path d="M9 6l6 6-6 6"/>',
  star: '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/>',
  quote: '<path d="M7 7h4v4H7zM7 11c0 3-1 5-3 6M15 7h4v4h-4zM15 11c0 3-1 5-3 6"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>',
  msg: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.4A8 8 0 1 1 21 12z"/>',
  corner: '<path d="M9 10l-5 5 5 5"/><path d="M20 4v7a4 4 0 0 1-4 4H4"/>',
  wand: '<path d="M15 4V2M15 16v-2M8 9h2M20 9h2M17.8 11.8l1.4 1.4M17.8 6.2l1.4-1.4M12.2 6.2l-1.4-1.4"/><path d="M3 21l9-9"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  play: '<path d="M6 4l14 8-14 8z"/>',
  mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v4"/>',
  print: '<path d="M6 9V2h12v7"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M6 14h12v8H6z"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
  download: '<path d="M12 4v12M7 11l5 5 5-5"/><path d="M4 20h16"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  book: '<path d="M4 4h6a3 3 0 0 1 3 3v13a2 2 0 0 0-2-2H4z"/><path d="M20 4h-6a3 3 0 0 0-3 3v13a2 2 0 0 1 2-2h7z"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18.5 20a6.5 6.5 0 0 0-3-5.5"/>',
  next: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  check: '<path d="M5 12l5 5L20 7"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.7 12.3L21 2M16 7l3 3M18.5 4.5l2 2"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  zap: '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5v.5"/>',
};
const icon = (n) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[n] || ""}</svg>`;
const hydrateIcons = (root = document) => $$("[data-icon]", root).forEach((el) => { el.innerHTML = icon(el.dataset.icon); el.removeAttribute("data-icon"); });

let toastTimer;
function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast show" + (err ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = "toast"), err ? 4200 : 2200);
}

function target() {
  return { university: $("#univ").value.trim(), major: $("#major").value.trim(), track: $("#track").value, mode: $("#mode").value };
}

async function api(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json", ...authHeaders() }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data.needKey) openKeyDialog();
    else if (res.status === 401 || /API 키/.test(data.error || "")) setKeyState("bad");
    throw new Error(data.error || `요청 실패 (${res.status})`);
  }
  return data;
}

// ---------------- API 설정 (Google Gemini) ----------------
// Gemini 키를 이 브라우저(localStorage 또는 sessionStorage)에 저장하고,
// 요청마다 키·모델을 헤더로 이 앱의 서버에 보낸다. (서버는 키를 저장하지 않는다)
const STORE = { key: "gemini_api_key", model: "gemini_model", migrated: "gemini_model_default_helium_v1" };
const AUTO_FLASH = "auto-flash";
const CUSTOM_OPT = "__custom__";
const DEFAULT_MODEL = "gemini-helium";
const LEGACY_DEFAULT_MODELS = new Set(["gemini-4-hydrogen", AUTO_FLASH]);
const server = {
  key: false,
  model: DEFAULT_MODEL,
  defaultFlash: "gemini-helium",
  models: [],
  liveModels: [],
  latestFlash: "",
  modelsLoaded: false,
};
let keyState = "none"; // none | unknown | ok | bad
let modelsReqSeq = 0;
const lget = (k) => { try { return localStorage.getItem(k) || ""; } catch { return ""; } };
const lset = (k, v) => { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch {} };
// 예전에 쓰던 원포트 설정은 지우고, 이전 기본값(gemini-4-hydrogen·auto-flash)을 기본 모델(gemini-helium)로 1회 전환
try { ["ai_provider", "oneport_api_key", "oneport_model"].forEach((k) => { localStorage.removeItem(k); sessionStorage.removeItem(k); }); } catch {}
try {
  if (!lget(STORE.migrated)) {
    const saved = lget(STORE.model);
    if (!saved || LEGACY_DEFAULT_MODELS.has(saved)) lset(STORE.model, DEFAULT_MODEL);
    lset(STORE.migrated, "1");
  }
} catch {}

const cleanModelId = (v) => String(v || "").trim().replace(/^models\//i, "");
const isValidModelId = (v) => /^[\w.\-:/@]{1,100}$/.test(v);

function getKey() {
  try { return sessionStorage.getItem(STORE.key) || localStorage.getItem(STORE.key) || ""; } catch { return ""; }
}
function getModel() { return lget(STORE.model) || DEFAULT_MODEL; }
function saveModel(m) {
  const clean = cleanModelId(m);
  lset(STORE.model, clean || DEFAULT_MODEL);
}
function resolvedFlashName() { return server.latestFlash || server.defaultFlash || DEFAULT_MODEL; }
function modelLabel(m = getModel()) {
  return m === AUTO_FLASH ? `최신 Flash 자동 (${resolvedFlashName()})` : m;
}
function storeKey(k, keep) {
  try {
    localStorage.removeItem(STORE.key); sessionStorage.removeItem(STORE.key);
    if (k) (keep === "session" ? sessionStorage : localStorage).setItem(STORE.key, k);
  } catch {}
}
function authHeaders() {
  const h = { "x-ai-model": getModel() };
  const k = getKey();
  if (k) h["x-gemini-key"] = k;
  return h;
}
function hasAnyKey() { return !!getKey() || server.key; }
const maskKey = (k) => (k.length > 12 ? `${k.slice(0, 5)}…${k.slice(-4)}` : "••••");

function setKeyState(s) {
  keyState = s;
  const dot = $("#keyDot"), label = $("#keyLabel");
  dot.className = "kdot" + (s === "ok" ? " ok" : s === "unknown" ? " wait" : "");
  label.textContent = s === "none" ? "API 설정" : s === "bad" ? "Gemini 키 확인 필요" : "Gemini 사용 중";
  $("#keyBtn").dataset.prov = s === "none" ? "" : "gemini";
  const m = modelLabel();
  $("#keyBtn").title = s === "ok" ? `Gemini 연결 정상 · 모델 ${m} · 클릭해서 API 설정 변경` : "API 설정 (Google Gemini)";
  const hint = $("#runHint");
  if (hint) hint.innerHTML = hasAnyKey() ? `생기부 리뷰와 맞춤 면접 질문을 동시에 만듭니다. <span style="color:var(--text-3)">(Gemini · ${esc(m)})</span>` : `먼저 <a href="#" id="hintKey">API 키를 설정</a>하세요.`;
  $("#hintKey")?.addEventListener("click", (e) => { e.preventDefault(); openKeyDialog(); });
  syncInspectBtn();
}

function keyFormat(k) {
  if (!k) return ["", ""];
  if (/\s/.test(k)) return ["warn", "키 중간에 공백이나 줄바꿈이 있습니다. 다시 복사해 보세요."];
  if (k.startsWith("AQ.")) return ["ok", "✓ 새 형식(AQ.) Gemini API 키입니다."];
  if (k.startsWith("AIza")) return ["ok", "✓ 이전 형식(AIza) API 키입니다. 그대로 사용할 수 있습니다."];
  return ["warn", "Gemini 키는 보통 <code>AQ.</code> 또는 <code>AIza</code>로 시작합니다. 맞는 키인지 확인하세요."];
}

function showTest(kind, title, sub) {
  const box = $("#testBox");
  box.hidden = false;
  box.className = "test-box " + kind;
  box.innerHTML = `${kind === "run" ? '<span class="spin"></span>' : icon(kind === "ok" ? "check" : "alert")}<div><b>${title}</b>${sub ? `<p>${sub}</p>` : ""}</div>`;
}

function syncCustomRow(focus = false) {
  const isCustom = $("#geminiModel").value === CUSTOM_OPT;
  $("#customModelRow").hidden = !isCustom;
  if (isCustom && focus) setTimeout(() => $("#customModelInput").focus(), 0);
}

function modelInput() {
  if ($("#geminiModel").value === CUSTOM_OPT) return cleanModelId($("#customModelInput").value);
  return $("#geminiModel").value || DEFAULT_MODEL;
}

function validateModelSelection() {
  if ($("#geminiModel").value !== CUSTOM_OPT) return { ok: true, model: $("#geminiModel").value || DEFAULT_MODEL };
  const raw = cleanModelId($("#customModelInput").value);
  if (!raw) {
    showTest("bad", "직접 입력할 모델 ID를 입력하세요.", "예: gemini-helium, gemini-3.8-flash, gemini-2.5-pro");
    $("#customModelInput").focus();
    return { ok: false, model: "" };
  }
  if (!isValidModelId(raw)) {
    showTest("bad", "모델 ID 형식이 올바르지 않습니다.", "공백 없이 영문·숫자·하이픈(-)·점(.) 등으로 입력하세요. (예: gemini-helium)");
    $("#customModelInput").focus();
    return { ok: false, model: "" };
  }
  $("#customModelInput").value = raw;
  return { ok: true, model: raw };
}

// 모델 선택 목록을 채운다. 저장된 모델이 목록에 없으면 '직접 입력' 칸에 유지한다
function fillModels(list, opts = {}) {
  const sel = $("#geminiModel");
  const curCustom = opts.preserveCustom && sel.value === CUSTOM_OPT;
  const target = opts.selected ?? (curCustom ? CUSTOM_OPT : (sel.value || getModel()));
  const base = list?.length ? list : (server.liveModels.length ? server.liveModels : server.models);
  const items = [...new Set(base.filter((m) => m && m !== DEFAULT_MODEL && m !== AUTO_FLASH && m !== CUSTOM_OPT))];
  const groupLabel = server.modelsLoaded
    ? `실시간 조회된 Gemini 모델 (${items.length}개)`
    : "기본 예비 모델 (키 입력 시 실시간 조회)";
  const autoText = `최신 Flash 자동 선택 — 현재 ${resolvedFlashName()}`;
  sel.innerHTML = [
    `<option value="${DEFAULT_MODEL}">${esc(DEFAULT_MODEL)} (기본)</option>`,
    `<option value="${AUTO_FLASH}">${esc(autoText)}</option>`,
    `<option value="${CUSTOM_OPT}">직접 입력 (모델 ID 직접 지정)…</option>`,
    items.length ? `<optgroup label="${esc(groupLabel)}">${items.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join("")}</optgroup>` : "",
  ].join("");

  if (target === CUSTOM_OPT) {
    sel.value = CUSTOM_OPT;
  } else if (target === DEFAULT_MODEL || target === AUTO_FLASH || items.includes(target)) {
    sel.value = target;
  } else if (target) {
    sel.value = CUSTOM_OPT;
    $("#customModelInput").value = target;
  } else {
    sel.value = DEFAULT_MODEL;
  }
  syncCustomRow(false);
}

function applyLiveModels(models, latestFlash, opts = {}) {
  if (latestFlash) server.latestFlash = latestFlash;
  if (Array.isArray(models) && models.length) {
    server.liveModels = models;
    server.modelsLoaded = true;
  }
  fillModels(server.liveModels, opts);
}

async function testKey(k, model) {
  showTest("run", "연결 테스트 중…", "실시간 모델 목록 조회 및 Gemini 연결을 확인합니다.");
  try {
    const res = await fetch("/api/test-key", { method: "POST", headers: { "Content-Type": "application/json", ...(k ? {} : authHeaders()) }, body: JSON.stringify({ key: k, model }) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || `연결 실패 (${res.status})`);
    const hasLive = Array.isArray(d.models) && d.models.length > 0;
    applyLiveModels(d.models, d.latestFlash || (d.auto ? d.model : ""), { preserveCustom: true });
    if (hasLive) {
      const fmt = $("#modelFmt");
      fmt.className = "key-fmt ok";
      fmt.textContent = `✓ 이 키로 쓸 수 있는 최신 Gemini 모델 ${d.models.length}개를 실시간 불러왔습니다. (최신 Flash: ${resolvedFlashName()})`;
    }
    const usedText = d.auto || model === AUTO_FLASH
      ? `최신 Flash 자동 선택 → <b style="display:inline">${esc(d.modelVersion || d.model)}</b>`
      : `모델 <b style="display:inline">${esc(d.modelVersion || d.model)}</b>${d.fellBack ? ` · <span style="color:var(--warn,#b45309)">${esc(model)} 대신 사용${d.fallbackStatus ? ` (${d.fallbackStatus})` : ""}</span>` : ""}`;
    showTest("ok", "연결 성공! 바로 사용할 수 있습니다.", `Gemini · ${usedText} · 응답 ${(d.ms / 1000).toFixed(1)}초${d.source === "server" ? " · 서버(.env) 키 사용" : ""}`);
    return true;
  } catch (e) {
    const tip = /한도/.test(e.message) ? "무료 등급 한도일 수 있습니다. 1분 뒤 다시 시도하거나 결제를 연결하세요."
      : /모델을 찾지 못했/.test(e.message) ? "‘목록’ 버튼으로 실시간 모델을 불러오거나, ‘직접 입력’에서 모델 ID를 확인해 보세요."
      : /접근을 차단/.test(e.message) ? "키를 다시 붙여넣어도 해결되지 않습니다. 학교 계정이 아닌 개인 Google 계정(시크릿 창에서 로그인 권장)으로 새 키를 만들어 시도해 보세요."
      : /권한이 없습니다/.test(e.message) ? "키를 제대로 붙여넣었는데도 이 오류가 나면, 학교 계정이 아닌 개인 Google 계정으로 새 키를 만들어 시도해 보세요."
      : /키가 올바르지/.test(e.message) ? "AI Studio에서 키를 다시 복사해 붙여넣어 보세요. 삭제된 키는 사용할 수 없습니다. 학교 계정 키라면 개인 계정 키로도 시도해 보세요."
      : /Failed to fetch|NetworkError/i.test(e.message) ? "앱 서버(npm start)가 실행 중인지 확인하세요." : "";
    showTest("bad", esc(e.message), tip);
    return false;
  }
}

function openKeyDialog() {
  const dlg = $("#keyDlg");
  $("#keyInput").value = getKey();
  $("#keyInput").type = "password";
  fillModels([], { selected: getModel() });
  $("#geminiGuide").open = !getKey() && !server.key;
  $("#testBox").hidden = true;
  let keep = "local";
  try { if (sessionStorage.getItem(STORE.key)) keep = "session"; } catch {}
  $$('input[name="keep"]', dlg).forEach((r) => (r.checked = r.value === keep));
  if (keyState === "ok") showTest("ok", "현재 Gemini로 연결되어 있습니다.", getKey() ? `저장된 키 ${esc(maskKey(getKey()))} · 모델 ${esc(modelLabel())}` : `서버(.env) 키 사용 중 · 모델 ${esc(modelLabel())}`);
  else if (!getKey() && server.key) showTest("ok", "서버(.env)에 키가 설정되어 있습니다.", "따로 입력하지 않아도 됩니다. 다른 키를 쓰려면 아래에 입력하세요.");
  updateFmt();
  if (!dlg.open) dlg.showModal();
  if (getKey() || server.key) {
    loadGeminiModels({ auto: true });
  } else {
    const fmt = $("#modelFmt");
    fmt.className = "key-fmt";
    fmt.textContent = "기본 모델은 gemini-helium입니다. 키를 입력하고 연결 테스트를 하면 최신 모델 목록을 실시간 조회합니다.";
  }
  setTimeout(() => $("#keyInput").focus(), 50);
}
function updateFmt() {
  const [cls, msg] = keyFormat($("#keyInput").value.trim());
  const el = $("#keyFmt");
  el.className = "key-fmt " + cls;
  el.innerHTML = msg;
}

// 이 키로 쓸 수 있는 최신 Gemini 모델 목록을 실시간으로 불러온다
async function loadGeminiModels({ auto = false } = {}) {
  const k = $("#keyInput").value.trim();
  const fmt = $("#modelFmt");
  if (!k && !server.key) {
    if (!auto) { fmt.className = "key-fmt warn"; fmt.textContent = "Gemini 키를 먼저 붙여넣으세요."; }
    return;
  }
  const seq = ++modelsReqSeq;
  fmt.className = "key-fmt";
  fmt.textContent = "최신 Gemini 모델 목록을 실시간 조회하는 중…";
  try {
    const res = await fetch("/api/gemini-models", { method: "POST", headers: { "Content-Type": "application/json", ...(k ? {} : authHeaders()) }, body: JSON.stringify({ key: k }) });
    const d = await res.json().catch(() => ({}));
    if (seq !== modelsReqSeq) return;
    if (!res.ok) throw new Error(d.error || `불러오기 실패 (${res.status})`);
    applyLiveModels(d.models || [], d.latestFlash || "", { preserveCustom: true });
    setKeyState(keyState);
    fmt.className = "key-fmt ok";
    fmt.textContent = `✓ 이 키로 쓸 수 있는 최신 Gemini 모델 ${d.models?.length || 0}개를 불러왔습니다. (최신 Flash: ${resolvedFlashName()})`;
  } catch (e) {
    if (seq !== modelsReqSeq) return;
    fmt.className = "key-fmt warn";
    fmt.textContent = auto
      ? `실시간 목록을 불러오지 못했습니다. 기본 자동 선택 또는 ‘직접 입력’을 사용할 수 있습니다.`
      : `목록을 불러오지 못했습니다. 기본 자동 선택 또는 ‘직접 입력’을 사용하세요. (${e.message.slice(0, 120)})`;
  }
}

function initKeyDialog() {
  $("#keyBtn").onclick = () => openKeyDialog();
  const input = $("#keyInput");
  const customInput = $("#customModelInput");
  input.oninput = updateFmt;
  input.addEventListener("paste", () => setTimeout(() => { input.value = input.value.trim(); updateFmt(); }, 0));
  input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); $("#keySave").click(); } };
  $$("#keyDlg .key-eye").forEach((btn) => (btn.onclick = () => {
    const el = $("#" + btn.dataset.eye);
    el.type = el.type === "password" ? "text" : "password";
    btn.innerHTML = icon(el.type === "password" ? "eye" : "lock");
  }));
  // 키가 이미 있으면 모델만 바꿔도 바로 적용한다
  $("#geminiModel").onchange = () => {
    const val = $("#geminiModel").value;
    syncCustomRow(true);
    if (val === CUSTOM_OPT) {
      const fmt = $("#modelFmt");
      fmt.className = "key-fmt";
      fmt.textContent = "Google에서 새로 공개된 모델 ID를 바로 입력해 연결 테스트·사용할 수 있습니다.";
      return;
    }
    if (hasAnyKey()) { saveModel(val); setKeyState(keyState); }
  };
  customInput.oninput = () => {
    const raw = cleanModelId(customInput.value);
    const fmt = $("#modelFmt");
    if (!raw) {
      fmt.className = "key-fmt";
      fmt.textContent = "모델 ID를 입력하세요. (예: gemini-helium, gemini-3.8-flash)";
    } else if (!isValidModelId(raw)) {
      fmt.className = "key-fmt warn";
      fmt.textContent = "공백 없이 영문·숫자·하이픈(-)·점(.) 등으로 입력하세요.";
    } else {
      fmt.className = "key-fmt ok";
      fmt.textContent = `✓ 직접 입력 모델: ${raw} (연결 테스트로 바로 확인할 수 있습니다.)`;
    }
  };
  customInput.onchange = () => {
    const raw = cleanModelId(customInput.value);
    if (raw && isValidModelId(raw)) {
      customInput.value = raw;
      if (hasAnyKey()) { saveModel(raw); setKeyState(keyState); }
    }
  };
  customInput.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); $("#keySave").click(); } };
  $("#geminiModelsBtn").onclick = () => loadGeminiModels({ auto: false });
  $("#keyTest").onclick = async () => {
    const k = input.value.trim();
    if (!k && !server.key) { showTest("bad", "키를 먼저 붙여넣으세요.", "‘Gemini 키 발급 방법’을 따라 AI Studio에서 키를 만들 수 있습니다."); return input.focus(); }
    const sel = validateModelSelection();
    if (!sel.ok) return;
    $("#keyTest").disabled = true;
    await testKey(k, sel.model);
    $("#keyTest").disabled = false;
  };
  $("#keySave").onclick = async () => {
    const k = input.value.trim();
    const sel = validateModelSelection();
    if (!sel.ok) return;
    const model = sel.model;
    if (!k) {
      if (server.key) { storeKey(""); saveModel(model); $("#keyDlg").close(); setKeyState("unknown"); silentKeyCheck(); return toast("서버(.env)의 Gemini 키를 사용합니다."); }
      showTest("bad", "키를 먼저 붙여넣으세요.", "");
      return input.focus();
    }
    const btn = $("#keySave");
    btn.disabled = true; btn.textContent = "확인 중…";
    const ok = await testKey(k, model);
    btn.disabled = false; btn.textContent = "테스트 후 저장";
    if (!ok) return;
    storeKey(k, $('input[name="keep"]:checked').value);
    saveModel(model);
    setKeyState("ok");
    setTimeout(() => $("#keyDlg").close(), 700);
    toast(`Gemini 키를 저장했습니다. 이제 ${modelLabel(model)}(으)로 AI 분석을 시작할 수 있어요.`);
  };
  $("#keyClear").onclick = () => {
    if (!getKey() && !input.value) return toast("저장된 키가 없습니다.");
    if (!confirm("이 브라우저에 저장된 Gemini API 키를 삭제할까요?")) return;
    storeKey("");
    input.value = "";
    server.liveModels = [];
    server.latestFlash = "";
    server.modelsLoaded = false;
    fillModels([], { selected: getModel() });
    updateFmt();
    $("#testBox").hidden = true;
    setKeyState(hasAnyKey() ? "unknown" : "none");
    toast("저장된 API 키를 삭제했습니다.");
  };
}

// 페이지를 열 때 조용히 연결 상태 확인
async function silentKeyCheck() {
  if (!hasAnyKey()) return setKeyState("none");
  setKeyState("unknown");
  try {
    const res = await fetch("/api/test-key", { method: "POST", headers: { "Content-Type": "application/json", ...authHeaders() }, body: "{}" });
    const d = await res.json().catch(() => ({}));
    if (res.ok) {
      applyLiveModels(d.models, d.latestFlash || (d.auto ? d.model : ""), { preserveCustom: true });
      setKeyState("ok");
    } else {
      setKeyState("bad");
    }
  } catch { setKeyState("unknown"); }
}
// ---------------- 테마 ----------------
function initTheme() {
  const btn = $("#themeBtn");
  const apply = (t) => {
    if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
    const dark = t ? t === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
    btn.innerHTML = icon(dark ? "sun" : "moon");
  };
  let saved = null;
  try { saved = localStorage.getItem("theme"); } catch {}
  apply(saved);
  btn.onclick = () => {
    const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
    const next = dark ? "light" : "dark";
    try { localStorage.setItem("theme", next); } catch {}
    apply(next);
  };
}

// ---------------- 업로드 & 파싱 ----------------
function initUpload() {
  const dz = $("#dropzone"), input = $("#fileInput");
  dz.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } });
  input.onchange = () => input.files[0] && handleFile(input.files[0]);
  ["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("over"); }));
  dz.addEventListener("drop", (e) => { const f = e.dataTransfer.files[0]; if (f) handleFile(f); });
}

async function handleFile(file) {
  const st = $("#dzStatus");
  st.hidden = false; st.className = "dz-status";
  const kind = fileKind(file);
  if (!kind) { st.textContent = "PDF, 엑셀(xlsx·xls·csv), MD, JSON 파일만 올릴 수 있습니다."; st.classList.add("err"); return; }
  if (file.size > 30 * 1024 * 1024) { st.textContent = "30MB 이하 파일만 올릴 수 있습니다."; st.classList.add("err"); return; }
  st.textContent = kind === "pdf" ? "브라우저에서 6개 영역만 추출하는 중…" : `${FILE_KINDS[kind].label} 파일을 읽는 중…`;
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    let record;
    if (kind === "pdf") {
      const { ocr, done } = pdfOcr();
      try {
        record = await parseSaenggibu(pdfjsLib, buf, {
          ocr,
          onProgress: (p) => { if (p.ocr) st.textContent = `스캔 PDF 글자 인식 중… ${p.page}/${p.pages}쪽 (처음에는 한국어 인식 모델을 내려받느라 더 걸립니다)`; },
        });
      } finally { await done(); }
      record.meta.source = "pdf";
      if (!recordCount(record) && !record.rawText?.trim()) throw new Error("생기부 형식을 인식하지 못했습니다. NEIS에서 출력한 학교생활기록부 또는 개인별 대입전형자료 PDF인지 확인하세요.");
    } else if (kind === "json") {
      record = jsonToRecord(decodeText(buf), "json");
    } else if (kind === "md") {
      record = markdownToRecord(decodeText(buf), "md");
    } else {
      const XLSX = await loadXLSX();
      const wb = kind === "csv" ? XLSX.read(decodeText(buf), { type: "string" }) : XLSX.read(buf, { type: "array" });
      record = workbookToRecord(XLSX, wb, kind);
    }
    if (!recordCount(record) && !record.rawText?.trim()) throw new Error("파일에서 읽을 내용이 없습니다.");
    loadRecord(record);
    $("#fileInput").value = "";
    guessMajor(record);
    // 업로드 후에는 점검/면접 중 무엇을 할지 먼저 고른다
    S.mode = null;
    $("#landing").hidden = true;
    $("#workspace").hidden = true;
    $("#modePick").hidden = false;
    const extra = [record.attendance?.length ? "출결 특기사항" : "", record.reading?.length ? "독서" : ""].filter(Boolean);
    $("#modeFileMeta").textContent = `${$("#fileMeta").textContent}${extra.length ? ` · ${extra.join("·")} 포함` : ""}`;
    window.scrollTo({ top: 0 });
  } catch (e) {
    console.error(e);
    st.textContent = e.message || "파일을 읽지 못했습니다.";
    st.classList.add("err");
  }
}

const SOURCE_LABEL = { pdf: "PDF", json: "JSON", md: "MD", xlsx: "엑셀", csv: "CSV", text: "텍스트" };
// 새 레코드를 상태에 반영 (업로드·편집 적용 공용)
function loadRecord(record, { keepResults = false } = {}) {
  S.record = record;
  S.recordText = recordToText(record);
  S.inspectText = inspectText(record);
  S.edit = { fmt: S.edit?.fmt || "md", draft: null };
  if (!keepResults) Object.assign(S, { review: null, reviewState: "idle", questions: [], qState: "idle", uni: null, uniState: "idle", practice: null, inspect: newInspect() });
  renderGuide();
  // 파일명에는 학생 이름이 들어가는 경우가 많아 표시하지 않는다
  const src = SOURCE_LABEL[record.meta.source] || "파일";
  $("#fileMeta").textContent = recordCount(record)
    ? `${src}${record.meta.pages ? ` ${record.meta.pages}쪽` : ""} · 6개 영역 ${record.meta.source === "pdf" ? "추출" : "불러오기"} 완료`
    : `${src} · 자유 텍스트로 불러옴`;
}

function guessMajor(record) {
  const hope = [...record.creative].reverse().find((c) => c.hope)?.hope;
  if (hope && !$("#major").value) $("#major").placeholder = `예: ${hope} 관련 학과`;
}

// ---------------- 사이드바 ----------------
function initSide() {
  const pick = $("#focusPick");
  pick.innerHTML = COMPETENCIES.map((c) => `<button type="button" data-v="${esc(c)}">${esc(c)}</button>`).join("");
  pick.onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    const v = b.dataset.v;
    S.opts.focus.has(v) ? S.opts.focus.delete(v) : S.opts.focus.add(v);
    b.classList.toggle("on");
  };
  $$(".seg").forEach((seg) => (seg.onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    $$("button", seg).forEach((x) => x.classList.toggle("on", x === b));
    if (seg.dataset.name === "count") S.opts.count = Number(b.dataset.v);
    if (seg.dataset.name === "depth") S.opts.depth = Number(b.dataset.v);
  }));
  $("#basicChk").onchange = (e) => (S.opts.basic = e.target.checked);
  $("#runBtn").onclick = runAll;
  const goLanding = () => {
    if ((S.questions.length || S.inspect.rule.length || S.inspect.ai.length) && !confirm("현재 결과가 모두 사라집니다. 다른 파일을 올릴까요?")) return;
    S.record = null; S.recordText = ""; S.inspectText = ""; S.mode = null; S.inspect = newInspect();
    $("#workspace").hidden = true; $("#modePick").hidden = true; $("#landing").hidden = false; $("#dzStatus").hidden = true;
  };
  $("#resetBtn").onclick = goLanding;
  $("#modeBack").onclick = (e) => { e.preventDefault(); goLanding(); };
  $$("#modePick [data-mode]").forEach((b) => (b.onclick = () => enterMode(b.dataset.mode)));
  $("#modeSeg").onclick = (e) => { const b = e.target.closest("button"); if (b && b.dataset.v !== S.mode) enterMode(b.dataset.v); };

  // 점검 설정: 추가 지침·학교 고유 명칭은 이 브라우저에 저장한다
  const guide = $("#inspectGuide"), terms = $("#customTerms"), school = $("#schoolWords");
  guide.value = lget("inspect_guide");
  school.value = lget("inspect_school");
  terms.value = lget("inspect_terms") || DEFAULT_TERMS;
  guide.oninput = () => lset("inspect_guide", guide.value);
  let termTimer;
  const rerun = () => { clearTimeout(termTimer); termTimer = setTimeout(() => { if (S.record && S.mode === "inspect") { runRuleCheck(); renderInspect(); renderTabs(); } }, 600); };
  terms.oninput = () => { lset("inspect_terms", terms.value === DEFAULT_TERMS ? "" : terms.value); rerun(); };
  school.oninput = () => { lset("inspect_school", school.value); rerun(); };
  $("#inspectBtn").onclick = runInspectAI;
}

// 기능(모드) 전환: 점검 ↔ 면접. 같은 파일·추출 데이터를 그대로 쓴다
function enterMode(m) {
  S.mode = m;
  $("#modePick").hidden = true; $("#landing").hidden = true; $("#workspace").hidden = false;
  $$("#modeSeg button").forEach((b) => b.classList.toggle("on", b.dataset.v === m));
  $("#sideInspect").hidden = m !== "inspect";
  $("#sideInterview").hidden = m !== "interview";
  $$(".tabs button[data-mode]").forEach((b) => (b.hidden = b.dataset.mode !== m));
  if (m === "inspect" && !S.inspect.ranAt) runRuleCheck();
  renderAll();
  setTab(m === "inspect" ? "inspect" : "data");
  window.scrollTo({ top: 0 });
}

function busy() { return S.reviewState === "loading" || S.qState === "loading"; }
function syncRunBtn() {
  const b = $("#runBtn");
  b.disabled = busy();
  b.innerHTML = busy() ? `${icon("sparkle")}AI가 분석하는 중…` : `${icon("sparkle")}${S.questions.length ? "다시 분석 · 생성" : "AI 분석 · 질문 생성"}`;
}

async function runAll() {
  if (!S.recordText.trim()) return toast("전송할 생기부 데이터가 없습니다.", true);
  if (!hasAnyKey()) { toast("먼저 Gemini API 키를 설정하세요."); return openKeyDialog(); }
  if (S.questions.length && !confirm("기존 질문을 새로 생성한 질문으로 바꿉니다. 계속할까요?")) return;
  runReview();
  runQuestions();
  setTab("questions");
}

async function runReview() {
  S.reviewState = "loading"; S.reviewError = ""; renderReview(); syncRunBtn(); renderTabs();
  try {
    S.review = await api("/api/review", { record: S.recordText, target: target() });
    S.reviewState = "done";
  } catch (e) {
    S.reviewState = "error"; S.reviewError = e.message;
  }
  renderReview(); syncRunBtn(); renderTabs();
}

async function runQuestions() {
  S.qState = "loading"; S.qProgress = 0; S.qError = ""; renderQuestions(); syncRunBtn(); renderTabs();
  try {
    const res = await fetch("/api/questions", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify({ record: S.recordText, target: target(), count: S.opts.count, focus: [...S.opts.focus], followDepth: S.opts.depth, includeBasic: S.opts.basic, ...uniForQuestions() }),
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); if (d.needKey) openKeyDialog(); throw new Error(d.error || `요청 실패 (${res.status})`); }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", done = false;
    while (!done) {
      const r = await reader.read();
      if (r.done) break;
      buf += dec.decode(r.value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (ev.type === "progress") { S.qProgress = ev.count; updateProgress(); }
        else if (ev.type === "done") { S.questions = ev.questions.map((q) => ({ ...q, id: uid(), kept: false })); done = true; }
        else if (ev.type === "error") throw new Error(ev.message);
      }
    }
    if (!S.questions.length) throw new Error("생성된 질문이 없습니다. 다시 시도해 주세요.");
    S.qState = "done";
    S.filter = { cat: "all", area: "all", kept: false, q: "" };
    toast(`면접 질문 ${S.questions.length}개를 만들었습니다.`);
  } catch (e) {
    S.qState = "error"; S.qError = e.message;
  }
  renderQuestions(); syncRunBtn(); renderTabs(); renderPractice();
}

// ---------------- 탭 ----------------
function setTab(t) {
  S.tab = t;
  $$(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === t));
  $$(".panel").forEach((p) => (p.hidden = p.id !== `panel-${t}`));
  const tabs = $(".tabs");
  if (tabs && tabs.getBoundingClientRect().top < 0) window.scrollTo({ top: window.scrollY + tabs.getBoundingClientRect().top - 80 });
}
function renderTabs() {
  $("#qCount").textContent = S.questions.length;
  const dot = (tab, on) => {
    const b = $(`.tabs [data-tab="${tab}"]`);
    let d = $(".dot", b);
    if (on && !d) { d = document.createElement("span"); d.className = "dot"; b.appendChild(d); }
    if (!on && d) d.remove();
  };
  dot("review", S.reviewState === "loading");
  dot("questions", S.qState === "loading");
  dot("univ", S.uniState === "loading");
  dot("inspect", S.inspect.state === "loading");
  $("#iCount").textContent = allInspectItems().filter((x) => !x.ignored).length;
}
function renderAll() { renderData(); renderInspect(); renderReview(); renderQuestions(); renderPractice(); renderUniv(); renderTabs(); syncRunBtn(); syncInspectBtn(); }

// ---------------- 패널: 추출 데이터 ----------------
function rankColor(r) {
  if (r == null) return "";
  const h = r <= 2 ? "var(--ok)" : r <= 4 ? "var(--c4)" : r <= 6 ? "var(--warn)" : "var(--bad)";
  return `style="color:${h};background:color-mix(in srgb, ${h} 12%, transparent)"`;
}

function renderData() {
  const r = S.record; if (!r) return;
  const p = $("#panel-data");
  const avgRank = weightedRank(r.grades);
  const stats = [
    ["자율활동", r.creative.filter((c) => c.area === "자율활동" && c.text).length, "개 학년"],
    ["동아리활동", r.creative.filter((c) => c.area === "동아리활동" && c.text).length, "개 학년"],
    ["진로활동", r.creative.filter((c) => c.area === "진로활동" && c.text).length, "개 학년"],
    ["교과 성적", r.grades.length, `과목 · ${avgRank ? avgRank.toFixed(2) + "등급" : "-"}`],
    ["세특", r.seteuk.length, "개 과목"],
    ["행특", r.behavior.length, "개 학년"],
  ];
  const creativeHtml = r.creative.filter((c) => c.text || c.hope).map((c) => `
    <div class="entry"><div class="entry-h"><span class="badge accent">${c.grade}학년</span>${esc(c.area)}${c.hours != null ? `<span class="badge">${c.hours}시간</span>` : ""}${c.hope ? `<span class="badge ok">희망분야 · ${esc(c.hope)}</span>` : ""}</div>
    <p class="${c.text ? "" : "muted"}">${esc(c.text || "기록 없음")}</p></div>`).join("") || `<p class="hint">기록이 없습니다.</p>`;
  const gradeRows = r.grades.map((g) => `<tr>
    <td>${g.grade}-${g.semester ?? "?"}</td><td>${esc(g.kind)}</td><td>${esc(g.group)}</td><td><b>${esc(g.subject)}</b></td>
    <td class="num">${g.credits}</td><td class="num">${g.score != null ? `${g.score} / ${g.avg}${g.sd != null ? ` (${g.sd})` : ""}` : "-"}</td>
    <td>${g.achievement ?? "-"}${g.students ? ` <small>(${g.students})</small>` : ""}</td>
    <td>${g.rank ? `<span class="rank" ${rankColor(g.rank)}>${g.rank}</span>` : g.distribution ? `<small>${esc(g.distribution)}</small>` : "-"}</td></tr>`).join("");
  const seteukHtml = r.seteuk.map((s) => `<div class="entry"><div class="entry-h"><span class="badge accent">${s.grade}학년</span>${esc(s.subject)}${s.kind !== "일반" ? `<span class="badge">${esc(s.kind)}</span>` : ""}</div><p>${esc(s.text)}</p></div>`).join("");
  const behHtml = r.behavior.map((b) => `<div class="entry"><div class="entry-h"><span class="badge accent">${b.grade}학년</span>행동특성 및 종합의견</div><p>${esc(b.text)}</p></div>`).join("");
  const inspecting = S.mode === "inspect";
  const gradeEntries = (arr, label) => arr.map((b) => `<div class="entry"><div class="entry-h">${b.grade ? `<span class="badge accent">${b.grade}학년</span>` : ""}${label}</div><p>${esc(b.text)}</p></div>`).join("") || `<p class="hint">찾은 기록이 없습니다.</p>`;
  const sendText = inspecting ? S.inspectText : S.recordText;
  const acc = (title, n, body, open = false) => `<details class="acc" ${open ? "open" : ""}><summary>${title}<span class="badge">${n}</span><span class="chev">${icon("chev")}</span></summary><div class="acc-body">${body}</div></details>`;

  const structured = recordCount(r) > 0;
  const fromPdf = r.meta.source === "pdf";
  p.innerHTML = `
    ${r.meta.warnings.length ? `<div class="warnbox">${r.meta.warnings.map(esc).join("<br>")}${structured ? " 일부 영역은 아래 전송 텍스트에서 직접 보완할 수 있습니다." : ""}</div>` : ""}
    ${structured ? `
    <div class="stat-row">${stats.map(([k, v, u]) => `<div class="stat"><small>${k}</small><b>${v}<em>${u}</em></b></div>`).join("")}</div>
    <div class="card sec">
      <div class="sec-head"><h3>${fromPdf ? "추출된" : "불러온"} 6개 영역</h3><span class="sub">${fromPdf ? "성명·학교·반·번호 등 개인정보는 읽지 않았습니다" : `${esc(SOURCE_LABEL[r.meta.source] || "")} 파일에서 불러왔습니다`}${r.meta.masked ? ` · 개인정보 의심 패턴 ${r.meta.masked}건 마스킹` : ""}</span></div>
      ${acc("창의적 체험활동 — 자율 · 동아리 · 진로", r.creative.filter((c) => c.text).length, creativeHtml, true)}
      ${acc("교과 성적", r.grades.length, `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>학년-학기</th><th>구분</th><th>교과</th><th>과목</th><th>학점</th><th>원점수/평균(표준편차)</th><th>성취도(수강자)</th><th>등급/분포</th></tr></thead><tbody>${gradeRows}</tbody></table></div>`)}
      ${acc("세부능력 및 특기사항", r.seteuk.length, seteukHtml)}
      ${acc("행동특성 및 종합의견", r.behavior.length, behHtml)}
      ${inspecting ? acc("출결상황 특기사항 <small class='muted'>점검 전용</small>", (r.attendance || []).length, gradeEntries(r.attendance || [], "출결 특기사항")) : ""}
      ${inspecting ? acc("독서활동상황 <small class='muted'>점검 전용</small>", (r.reading || []).length, gradeEntries(r.reading || [], "독서활동상황")) : ""}
    </div>
    ${editCardHtml()}` : ""}
    <div class="card sec send-box">
      <div class="sec-head"><h3>${inspecting ? "AI 정밀 점검에 전송될 텍스트" : "AI로 전송될 텍스트"}</h3><span class="sub" id="sendLen">${sendText.length.toLocaleString()}자</span>
        <div class="right"><button class="btn-ghost sm" id="restoreText" type="button">${icon("refresh")}원래대로</button></div></div>
      <p class="hint" style="text-align:left;margin:-6px 0 10px">${inspecting ? "점검에는 성적표 숫자를 빼고 서술형 영역과 출결 특기사항·독서만 보냅니다. 규칙 점검은 위 추출 데이터로 하고, 이 텍스트는 AI 정밀 점검에만 쓰입니다." : "전송 전에 확인하고, 빼고 싶은 내용은 직접 지우거나 고칠 수 있습니다. 이 텍스트만 Gemini로 전송됩니다."}</p>
      <textarea class="input mono" id="sendText" spellcheck="false">${esc(sendText)}</textarea>
    </div>`;
  const key = inspecting ? "inspectText" : "recordText";
  $("#sendText").oninput = (e) => { S[key] = e.target.value; $("#sendLen").textContent = `${S[key].length.toLocaleString()}자`; };
  $("#restoreText").onclick = () => { S[key] = (inspecting ? inspectText : recordToText)(S.record); $("#sendText").value = S[key]; $("#sendLen").textContent = `${S[key].length.toLocaleString()}자`; toast("추출 원본으로 되돌렸습니다."); };
  if (structured) bindEditCard();
}

// ---------------- 파일로 저장 · 편집 (MD / JSON / 엑셀) ----------------
const EDIT_FMT = {
  md: { label: "Markdown", ext: "md", mime: "text/markdown", make: recordToMarkdown, parse: (t) => markdownToRecord(t, "md") },
  json: { label: "JSON", ext: "json", mime: "application/json", make: recordToJSON, parse: (t) => jsonToRecord(t, "json") },
};
function editDraft() {
  return S.edit.draft ?? EDIT_FMT[S.edit.fmt].make(S.record);
}
function editCardHtml() {
  const f = S.edit.fmt;
  return `<div class="card sec edit-card">
    <div class="sec-head"><h3>파일로 저장 · 편집</h3><span class="sub">${S.record.meta.source === "pdf" ? "PDF에서 추출한 6개 영역" : "불러온 데이터"}를 MD·JSON으로 고치고 저장합니다. 저장한 파일은 다음에 그대로 다시 올릴 수 있습니다.</span></div>
    <div class="edit-bar">
      <div class="seg fmt-seg" id="editFmt">${Object.entries(EDIT_FMT).map(([k, v]) => `<button type="button" data-v="${k}" class="${k === f ? "on" : ""}">${v.label}</button>`).join("")}</div>
      <span class="edit-state" id="editState">${S.edit.draft != null ? "수정됨 · 아직 적용 안 함" : ""}</span>
      <span class="grow"></span>
      <button class="btn-ghost sm" id="editReset" type="button">${icon("refresh")}되돌리기</button>
      <button class="btn-primary sm" id="editApply" type="button">${icon("check")}편집 내용 적용</button>
    </div>
    <textarea class="input mono" id="editText" spellcheck="false" aria-label="${EDIT_FMT[f].label} 편집">${esc(editDraft())}</textarea>
    <div class="edit-bar">
      <button class="btn-ghost sm" id="editDl" type="button">${icon("download")}.${EDIT_FMT[f].ext}로 저장</button>
      <button class="btn-ghost sm" id="editDlOther" type="button">${icon("download")}.${f === "md" ? "json" : "md"}로 저장</button>
      <button class="btn-ghost sm" id="editXlsx" type="button">${icon("download")}엑셀(.xlsx)로 저장</button>
      <button class="btn-ghost sm" id="editCopy" type="button">${icon("copy")}복사</button>
    </div>
  </div>`;
}

function saveFile(content, ext, mime) {
  const blob = content instanceof Blob ? content : new Blob([content], { type: `${mime};charset=utf-8` });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `생기부_추출데이터_${new Date().toISOString().slice(0, 10)}.${ext}`; // 파일명에 학생 이름을 넣지 않는다
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// 편집 중인 내용을 레코드로 해석 (실패하면 오류)
function parseDraft() {
  const r = EDIT_FMT[S.edit.fmt].parse($("#editText").value);
  if (!recordCount(r)) throw new Error(`${EDIT_FMT[S.edit.fmt].label} 내용에서 6개 영역을 찾지 못했습니다. 영역 제목(##, ###)이나 키 이름을 확인하세요.`);
  r.meta.source = S.record.meta.source;
  r.meta.pages = S.record.meta.pages;
  // MD·JSON 편집 카드에 없는 점검 전용 영역(출결 특기사항·독서)은 그대로 유지
  if (!r.attendance?.length) r.attendance = S.record.attendance || [];
  if (!r.reading?.length) r.reading = S.record.reading || [];
  return r;
}

function bindEditCard() {
  const ta = $("#editText");
  ta.oninput = () => { S.edit.draft = ta.value; $("#editState").textContent = "수정됨 · 아직 적용 안 함"; };
  $("#editFmt").onclick = (e) => {
    const b = e.target.closest("button"); if (!b || b.dataset.v === S.edit.fmt) return;
    if (S.edit.draft != null) {
      // 고친 내용을 버리지 않도록 현재 형식으로 해석한 뒤 새 형식으로 바꿔 보여준다
      try { const r = parseDraft(); S.edit = { fmt: b.dataset.v, draft: EDIT_FMT[b.dataset.v].make(r) }; }
      catch (err) { return toast(err.message, true); }
    } else S.edit = { fmt: b.dataset.v, draft: null };
    renderData();
  };
  $("#editReset").onclick = () => {
    if (S.edit.draft == null) return;
    if (!confirm("적용하지 않은 편집 내용을 버릴까요?")) return;
    S.edit.draft = null; renderData();
  };
  $("#editApply").onclick = () => {
    try {
      const r = parseDraft();
      const fmt = S.edit.fmt;
      const hasResults = S.questions.length || S.review;
      loadRecord(r, { keepResults: true });
      S.edit = { fmt, draft: null };
      if (S.mode === "inspect") { runRuleCheck(); renderInspect(); renderTabs(); }
      renderData();
      toast(hasResults ? "편집 내용을 적용했습니다. 새 내용으로 분석하려면 ‘다시 분석 · 생성’을 누르세요." : "편집 내용을 적용했습니다. AI 전송 텍스트도 새로 만들었습니다.");
    } catch (err) { toast(err.message, true); }
  };
  const current = () => { try { return S.edit.draft != null ? parseDraft() : S.record; } catch (err) { toast(err.message, true); return null; } };
  $("#editDl").onclick = () => { const f = EDIT_FMT[S.edit.fmt]; if (S.edit.fmt === "json" && S.edit.draft != null && !current()) return; saveFile(ta.value, f.ext, f.mime); };
  $("#editDlOther").onclick = () => { const r = current(); if (!r) return; const f = EDIT_FMT[S.edit.fmt === "md" ? "json" : "md"]; saveFile(f.make(r), f.ext, f.mime); };
  $("#editXlsx").onclick = async () => {
    const r = current(); if (!r) return;
    try {
      const XLSX = await loadXLSX();
      const out = XLSX.write(recordToWorkbook(XLSX, r), { bookType: "xlsx", type: "array" });
      saveFile(new Blob([out], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "xlsx");
    } catch (err) { toast(err.message, true); }
  };
  $("#editCopy").onclick = async () => { try { await navigator.clipboard.writeText(ta.value); toast("클립보드에 복사했습니다."); } catch { toast("복사에 실패했습니다.", true); } };
}

function weightedRank(rows) {
  let s = 0, c = 0;
  for (const g of rows) if (g.rank && g.credits) { s += g.rank * g.credits; c += g.credits; }
  return c ? s / c : null;
}

// ---------------- 패널: 생기부 점검 ----------------
const I_AREA_LABEL = { 출결상황: "출결", 자율활동: "자율", 동아리활동: "동아리", 진로활동: "진로", 세부능력및특기사항: "세특", 독서활동상황: "독서", 행동특성및종합의견: "행특", 기타: "기타" };
const LEVEL_CLS = { 위반: "bad", 수정: "warn", 확인: "info", 참고: "note" };
const itemKey = (x) => [x.source, x.area, x.grade, x.subject, x.category, x.quote].join("|");
const allInspectItems = () => [...S.inspect.rule, ...S.inspect.ai];

// 규칙 점검: 추출 데이터로 즉시 실행. 다시 돌려도 '처리 완료'·'제외' 표시는 유지한다
function runRuleCheck() {
  if (!S.record) return;
  const prev = new Map(S.inspect.rule.map((x) => [itemKey(x), x]));
  S.inspect.rule = runRules(S.record, { customTerms: parseCustomTerms($("#customTerms").value), schoolWords: parseSchoolWords($("#schoolWords").value) }).map((x) => {
    const p = prev.get(itemKey(x));
    return p ? { ...x, done: p.done, ignored: p.ignored } : x;
  });
  S.inspect.ranAt = new Date();
}

function syncInspectBtn() {
  const b = $("#inspectBtn"); if (!b) return;
  const loading = S.inspect.state === "loading";
  b.disabled = loading;
  b.innerHTML = loading ? `${icon("sparkle")}AI가 점검하는 중…` : `${icon("sparkle")}${S.inspect.state === "done" ? "AI 정밀 점검 다시" : "AI 정밀 점검"}`;
  const h = $("#inspectHint");
  if (h && !loading) h.innerHTML = hasAnyKey()
    ? `규칙 점검은 바로 끝납니다. AI 정밀 점검은 문맥·오타·어법까지 봅니다. <span style="color:var(--text-3)">(Gemini · ${esc(modelLabel())})</span>`
    : `규칙 점검은 키 없이 됩니다. AI 정밀 점검은 <a href="#" id="hintKey2">API 키 설정</a> 후 사용하세요.`;
  $("#hintKey2")?.addEventListener("click", (e) => { e.preventDefault(); openKeyDialog(); });
}

// AI가 돌려준 항목 중 규칙 점검과 같은 구절을 지적한 것은 뺀다
function dedupeAi(items) {
  const rules = S.inspect.rule;
  const n = (s) => String(s || "").replace(/\s/g, "");
  return items.filter((a) => {
    const q = n(a.quote);
    if (!q) return false;
    return !rules.some((r) => r.area === a.area && (r.grade === a.grade || !a.grade) && r.category !== "영문 표기" && (q.includes(n(r.quote)) || n(r.quote).includes(q)) && n(r.quote).length >= 2);
  });
}

async function runInspectAI() {
  if (!S.inspectText.trim()) return toast("점검할 생기부 데이터가 없습니다.", true);
  if (!hasAnyKey()) { toast("먼저 Gemini API 키를 설정하세요."); return openKeyDialog(); }
  if (S.inspect.ai.length && !confirm("기존 AI 점검 결과를 새 결과로 바꿉니다. 계속할까요?")) return;
  const I = S.inspect;
  I.state = "loading"; I.progress = 0; I.error = "";
  setTab("inspect"); renderInspect(); renderTabs(); syncInspectBtn();
  try {
    const ruleHits = I.rule.filter((x) => !x.ignored).map((x) => `${x.grade || ""}학년 ${I_AREA_LABEL[x.area] || x.area}${x.subject ? " " + x.subject : ""} · ${x.category}: ${x.quote}`);
    const res = await fetch("/api/inspect", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify({ record: S.inspectText, instructions: $("#inspectGuide").value, ruleHits }),
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); if (d.needKey) openKeyDialog(); throw new Error(d.error || `요청 실패 (${res.status})`); }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "", result = null;
    while (!result) {
      const r = await reader.read();
      if (r.done) break;
      buf += dec.decode(r.value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (ev.type === "progress") { I.progress = ev.count; const t = $("#iProgText"); if (t) t.textContent = `문제 구절 ${ev.count}건 정리 중…`; }
        else if (ev.type === "done") result = ev;
        else if (ev.type === "error") throw new Error(ev.message);
      }
    }
    if (!result) throw new Error("AI 응답이 끊겼습니다. 다시 시도해 주세요.");
    const levels = new Set(LEVELS);
    I.ai = dedupeAi(result.items || []).map((x, i) => ({
      ...x, id: `a${i + 1}`, source: "AI", level: levels.has(x.level) ? x.level : "확인",
      grade: Number(x.grade) || 0, subject: x.subject || "", context: "",
    }));
    I.overview = result.overview || "";
    I.state = "done";
    toast(`AI 정밀 점검에서 ${I.ai.length}건을 더 찾았습니다.`);
  } catch (e) {
    I.state = "error"; I.error = e.message;
  }
  renderInspect(); renderTabs(); syncInspectBtn();
}

function inspectFiltered() {
  const f = S.inspect.filter, q = f.q.trim();
  return allInspectItems().filter((x) => (f.level === "all" || x.level === f.level) && (f.area === "all" || x.area === f.area) &&
    (f.source === "all" || x.source === f.source) && (!f.hideDone || (!x.done && !x.ignored)) &&
    (!q || [x.quote, x.category, x.problem, x.subject, x.fix].join(" ").includes(q)))
    .sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || INSPECT_AREAS.indexOf(a.area) - INSPECT_AREAS.indexOf(b.area) || a.grade - b.grade);
}

// 원문에서 지적 구절을 찾아 강조한다 (못 찾으면 그대로)
function highlight(text, quotes) {
  // 원문 위치 구간을 모아 겹치는 구간을 합친 뒤 한 번에 감싼다 (중첩 <mark> 방지)
  const spans = [];
  for (const q of new Set(quotes.filter(Boolean))) {
    let i = text.indexOf(q);
    while (i >= 0) { spans.push([i, i + q.length]); i = text.indexOf(q, i + q.length); }
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const s of spans) { const l = merged[merged.length - 1]; if (l && s[0] <= l[1]) l[1] = Math.max(l[1], s[1]); else merged.push([...s]); }
  let html = "", pos = 0;
  for (const [a, b] of merged) { html += esc(text.slice(pos, a)) + `<mark>${esc(text.slice(a, b))}</mark>`; pos = b; }
  return html + esc(text.slice(pos));
}
function entryOf(x) {
  return inspectEntries(S.record || {}).find((e) => e.area === x.area && (!x.grade || e.grade === x.grade) && (!x.subject || e.subject === x.subject || e.subject.replace(/\s/g, "") === x.subject.replace(/\s/g, "")))
    || inspectEntries(S.record || {}).find((e) => e.area === x.area && e.text.includes(x.quote));
}
const where = (x) => [x.grade ? `${x.grade}학년` : "", I_AREA_LABEL[x.area] || x.area, x.subject].filter(Boolean).join(" · ");

function iCard(x) {
  const ctxHtml = x.context ? highlight(x.context, [x.quote]) : "";
  return `<article class="card icard lv-${LEVEL_CLS[x.level]} ${x.done ? "done" : ""} ${x.ignored ? "ignored" : ""}" data-id="${x.id}">
    <div class="q-meta">
      <span class="lv ${LEVEL_CLS[x.level]}">${esc(x.level)}</span>
      <b class="icat">${esc(x.category)}</b>
      <span class="badge">${esc(where(x))}</span>
      <span class="src-tag ${x.source === "AI" ? "ai" : ""}">${x.source === "AI" ? "AI" : "규칙"}</span>
      <span class="grow"></span>
      <label class="chk"><input type="checkbox" data-act="done" ${x.done ? "checked" : ""}/>처리 완료</label>
    </div>
    <p class="iquote">${ctxHtml || `<mark>${esc(x.quote)}</mark>`}</p>
    <p class="iprob">${esc(x.problem)}</p>
    <div class="ifix"><span>${icon("wand")}수정 방향</span><p>${esc(x.fix)}</p></div>
    <div class="q-actions">
      <small class="basis">${icon("book")}${esc(x.basis)}</small>
      <span class="grow"></span>
      <button class="btn-ghost sm" data-act="orig" type="button">원문 보기</button>
      <button class="btn-ghost sm" data-act="ignore" type="button">${x.ignored ? "제외 취소" : "해당 없음(제외)"}</button>
    </div>
    <div class="iorig" hidden></div>
  </article>`;
}

function renderInspect() {
  const p = $("#panel-inspect"); if (!p) return;
  if (!S.record) { p.innerHTML = ""; return; }
  const I = S.inspect;
  const all = allInspectItems().filter((x) => !x.ignored);
  const cnt = (lv) => all.filter((x) => x.level === lv).length;
  const doneN = all.filter((x) => x.done).length;
  const list = inspectFiltered();
  const areas = INSPECT_AREAS.filter((a) => allInspectItems().some((x) => x.area === a));

  const aiBlock = I.state === "loading"
    ? `<div class="card progress"><b>AI 정밀 점검 중</b><div class="bar indet"><div></div></div><p id="iProgText">${I.progress ? `문제 구절 ${I.progress}건 정리 중…` : "모든 문장을 기재요령·표현 규정·맞춤법 기준으로 읽는 중…"}</p><small>기록 분량에 따라 1~3분 걸릴 수 있습니다. 그동안 아래 규칙 점검 결과를 먼저 확인하세요.</small></div>`
    : I.state === "error" ? `<div class="card warnbox">${icon("alert")} AI 정밀 점검 실패: ${esc(I.error)} <button class="btn-ghost sm" id="iRetry" type="button">${icon("refresh")}다시 시도</button></div>`
    : I.overview ? `<div class="card sec"><div class="sec-head"><h3>${icon("sparkle")}AI 점검 총평</h3><span class="sub">AI 추가 발견 ${I.ai.length}건</span></div><p style="margin:0;color:var(--text-2)">${esc(I.overview)}</p></div>`
    : `<div class="card ai-cta"><div><b>AI 정밀 점검으로 더 찾아보기</b><p>규칙으로는 못 잡는 문맥상 문제(돌려 쓴 대회·수상, 과장·단순 나열, 학생이 쓴 듯한 문장, 영역 부적합)와 <b>오타·맞춤법·어법·비문</b>을 찾습니다. 왼쪽 ‘추가 점검 지침’도 함께 적용됩니다.</p></div><button class="btn-primary" id="iRunAi" type="button">${icon("sparkle")}AI 정밀 점검</button></div>`;

  p.innerHTML = `
    <div class="card i-summary">
      <div class="i-stats">
        <div class="i-stat bad"><small>위반</small><b>${cnt("위반")}</b><em>기재 불가</em></div>
        <div class="i-stat warn"><small>수정</small><b>${cnt("수정")}</b><em>오탈자·비문</em></div>
        <div class="i-stat info"><small>확인</small><b>${cnt("확인")}</b><em>교사 판단</em></div>
        <div class="i-stat note"><small>참고</small><b>${cnt("참고")}</b><em>살펴볼 만함</em></div>
        <div class="i-stat"><small>처리 완료</small><b id="iDoneN">${doneN}<span>/${all.length}</span></b><em>체크한 항목</em></div>
      </div>
      <div class="i-actions">
        <button class="btn-ghost sm" id="iRerun" type="button">${icon("refresh")}규칙 점검 다시</button>
        <button class="btn-ghost sm" id="iXlsx" type="button">${icon("download")}엑셀(.xlsx)로 내보내기</button>
      </div>
      <p class="hint" style="text-align:left;margin:8px 0 0">규칙 점검 ${I.rule.length}건${I.state === "done" ? ` · AI 정밀 점검 ${I.ai.length}건` : ""} · 기준: 2026학년도 기재요령(고등학교)·현장점검 도움자료·포털 기재 문의(Q&A)·학교 표현 규정. 규정에 없는 것은 위반이라 하지 않습니다. 자동 점검은 보조 도구이며, 사실 여부와 최종 판단은 교사와 학교 학업성적관리위원회에 있습니다.</p>
    </div>
    ${aiBlock}
    <div class="card q-toolbar">
      <div class="cat-filter" id="iLevel">
        <button type="button" data-lv="all" class="${I.filter.level === "all" ? "on" : ""}">전체 <i>${all.length}</i></button>
        ${LEVELS.map((lv) => `<button type="button" data-lv="${lv}" class="${I.filter.level === lv ? "on" : ""}"><span class="lv-dot ${LEVEL_CLS[lv]}"></span>${lv} <i>${cnt(lv)}</i></button>`).join("")}
      </div>
      <div class="q-tools">
        <input class="search" id="iSearch" placeholder="구절·유형·과목 검색" value="${esc(I.filter.q)}" />
        <select id="iArea" aria-label="영역 필터"><option value="all">모든 영역</option>${areas.map((a) => `<option value="${esc(a)}" ${I.filter.area === a ? "selected" : ""}>${esc(I_AREA_LABEL[a] || a)}</option>`).join("")}</select>
        <select id="iSource" aria-label="점검 방식"><option value="all">규칙 + AI</option><option value="규칙" ${I.filter.source === "규칙" ? "selected" : ""}>규칙만</option><option value="AI" ${I.filter.source === "AI" ? "selected" : ""}>AI만</option></select>
        <label class="switch"><input type="checkbox" id="iHideDone" ${I.filter.hideDone ? "checked" : ""} /><span></span>처리·제외 숨기기</label>
      </div>
    </div>
    <div id="iList">${list.length ? list.map(iCard).join("") : allInspectItems().length ? emptyBlock("search", "조건에 맞는 항목이 없습니다", "필터를 바꿔 보세요.") : emptyBlock("check", "규칙 점검에서 문제를 찾지 못했습니다", "AI 정밀 점검으로 문맥·오타·어법까지 확인해 보세요.")}</div>`;

  $("#iRunAi")?.addEventListener("click", runInspectAI);
  $("#iRetry")?.addEventListener("click", runInspectAI);
  $("#iRerun").onclick = () => { runRuleCheck(); renderInspect(); renderTabs(); toast(`규칙 점검을 다시 했습니다. ${S.inspect.rule.length}건`); };
  $("#iXlsx").onclick = exportInspectXlsx;
  $("#iLevel").onclick = (e) => { const b = e.target.closest("button"); if (!b) return; I.filter.level = b.dataset.lv; renderInspect(); };
  $("#iSearch").oninput = (e) => { I.filter.q = e.target.value; const pos = e.target.selectionStart; renderInspect(); const s = $("#iSearch"); s.focus(); s.setSelectionRange(pos, pos); };
  $("#iArea").onchange = (e) => { I.filter.area = e.target.value; renderInspect(); };
  $("#iSource").onchange = (e) => { I.filter.source = e.target.value; renderInspect(); };
  $("#iHideDone").onchange = (e) => { I.filter.hideDone = e.target.checked; renderInspect(); };
  $("#iList").onclick = onInspectAction;
  $("#iList").onchange = onInspectAction;
}

function onInspectAction(e) {
  const b = e.target.closest("[data-act]"); if (!b) return;
  if (e.type === "click" && b.tagName === "INPUT") return; // 체크박스는 change에서 처리
  const card = b.closest(".icard");
  const x = allInspectItems().find((i) => i.id === card.dataset.id); if (!x) return;
  const act = b.dataset.act;
  if (act === "done") {
    x.done = b.checked; card.classList.toggle("done", x.done);
    const live = allInspectItems().filter((i) => !i.ignored);
    $("#iDoneN").innerHTML = `${live.filter((i) => i.done).length}<span>/${live.length}</span>`;
  }
  if (act === "ignore") { x.ignored = !x.ignored; renderInspect(); renderTabs(); }
  if (act === "orig") {
    const box = $(".iorig", card);
    if (!box.hidden) { box.hidden = true; b.textContent = "원문 보기"; return; }
    const en = entryOf(x);
    const quotes = allInspectItems().filter((i) => i.area === x.area && i.grade === x.grade && i.subject === x.subject).map((i) => i.quote);
    box.innerHTML = en ? `<small>${esc(where(x))} 원문 · ${en.text.length.toLocaleString()}자</small><p>${highlight(en.text, quotes)}</p>` : `<p class="muted">원문을 찾지 못했습니다.</p>`;
    box.hidden = false; b.textContent = "원문 닫기";
  }
}

// 점검 결과 → 엑셀 (점검결과 · 요약 시트)
async function exportInspectXlsx() {
  const items = allInspectItems().filter((x) => !x.ignored);
  if (!items.length) return toast("내보낼 점검 결과가 없습니다.", true);
  try {
    const XLSX = await loadXLSX();
    const order = { 위반: 0, 수정: 1, 확인: 2, 참고: 3 };
    const ai = (a) => { const i = INSPECT_AREAS.indexOf(a); return i < 0 ? 99 : i; };
    const sorted = [...items].sort((a, b) => order[a.level] - order[b.level] || ai(a.area) - ai(b.area) || a.grade - b.grade);
    const head = ["번호", "수준", "학년", "영역", "과목", "문제 유형", "문제 구절", "앞뒤 문맥", "문제 내용", "근거", "수정 방향", "점검 방식", "처리 여부"];
    const rows = sorted.map((x, i) => [i + 1, x.level, x.grade || "", I_AREA_LABEL[x.area] || x.area, x.subject, x.category, x.quote, x.context || "", x.problem, x.basis, x.fix, x.source, x.done ? "완료" : ""]);
    const ws = XLSX.utils.aoa_to_sheet([head, ...rows]);
    ws["!cols"] = [6, 6, 5, 8, 14, 18, 30, 44, 50, 30, 44, 8, 8].map((wch) => ({ wch }));
    ws["!autofilter"] = { ref: `A1:M${rows.length + 1}` };
    const cnt = (lv) => items.filter((x) => x.level === lv).length;
    const sum = [
      ["생기부 점검 결과"], ["점검일", today()],
      ["기준", "2026학년도 학교생활기록부 기재요령(고등학교)·현장점검 도움자료·학교 표현 규정"],
      [], ["수준", "건수"], ["위반", cnt("위반")], ["수정", cnt("수정")], ["확인", cnt("확인")], ["참고", cnt("참고")], ["합계", items.length],
      [], ["수준 뜻", "위반: 기재요령 금지 근거가 분명함 / 수정: 명백한 오탈자·띄어쓰기·부호·비문 / 확인: 교사 판단 필요 / 참고: 규정은 아니지만 살펴볼 만함"],
      ["처리 완료", items.filter((x) => x.done).length], [],
      ["규칙 점검", items.filter((x) => x.source === "규칙").length], ["AI 정밀 점검", items.filter((x) => x.source === "AI").length],
      ...(S.inspect.overview ? [[], ["AI 점검 총평", S.inspect.overview]] : []),
      ...($("#inspectGuide").value.trim() ? [[], ["추가 점검 지침", $("#inspectGuide").value.trim()]] : []),
      [], ["※ 자동 점검은 보조 도구입니다. 최종 판단과 수정은 NEIS 원본에서 담당 교사가 직접 확인하세요."],
    ];
    const ws2 = XLSX.utils.aoa_to_sheet(sum);
    ws2["!cols"] = [{ wch: 16 }, { wch: 90 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "점검결과");
    XLSX.utils.book_append_sheet(wb, ws2, "요약");
    const out = XLSX.write(wb, { bookType: "xlsx", type: "array" });
    // 파일명에 학생 이름을 넣지 않는다
    saveBlob(new Blob([out], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), `생기부점검_${new Date().toISOString().slice(0, 10)}.xlsx`);
    toast("엑셀 파일을 저장했습니다.");
  } catch (e) { toast(e.message, true); }
}

// ---------------- 패널: 생기부 리뷰 ----------------
function loadingBlock(title, sub, indet = true) {
  return `<div class="card progress"><b>${title}</b><div class="bar ${indet ? "indet" : ""}"><div></div></div><p>${sub}</p></div>`;
}
function errorBlock(msg, retryId) {
  return `<div class="card empty"><div class="big">${icon("refresh")}</div><b>생성에 실패했습니다</b><p>${esc(msg)}</p><button class="btn-ghost" id="${retryId}" type="button">${icon("refresh")}다시 시도</button></div>`;
}
function emptyBlock(ic, title, sub) {
  return `<div class="card empty"><div class="big">${icon(ic)}</div><b>${title}</b><p>${sub}</p></div>`;
}

function renderReview() {
  const p = $("#panel-review");
  if (S.reviewState === "loading") return (p.innerHTML = loadingBlock("입학사정관이 생기부를 읽고 있습니다", "6개 영역 평가와 8대 역량 점수를 산출하는 중…"));
  if (S.reviewState === "error") { p.innerHTML = errorBlock(S.reviewError, "retryReview"); $("#retryReview").onclick = runReview; return; }
  if (!S.review) return (p.innerHTML = emptyBlock("chart", "아직 리뷰가 없습니다", "왼쪽에서 지원 정보를 입력하고 ‘AI 분석 · 질문 생성’을 누르세요.") + gradeTrendCard());
  const v = S.review;
  const fit = Math.max(0, Math.min(100, v.majorFit?.score ?? 0));
  const C = 2 * Math.PI * 70;
  const comps = COMPETENCIES.map((n) => v.competencies?.find((c) => c.name === n) || { name: n, score: 0, comment: "" });
  const areaOrder = ["자율활동", "동아리활동", "진로활동", "교과성적", "세부능력및특기사항", "행동특성및종합의견"];
  const areas = areaOrder.map((a) => v.areas?.find((x) => x.area === a)).filter(Boolean);
  const stars = (n) => "★".repeat(n) + `<i>${"★".repeat(5 - n)}</i>`;
  p.innerHTML = `
    <div class="card export-bar"><b>${icon("download")}생기부 리뷰 내보내기</b><span class="grow"></span>${exportBtns("review", true)}</div>
    <div class="card sec review-hero">
      <div><span class="type-tag">${esc(v.studentType)}</span><h2>${esc(target().major || "지원 학과")} 관점 총평</h2><p>${esc(v.summary)}</p>
        <div class="kw">${(v.keywords || []).map((k) => `<span>#${esc(k)}</span>`).join("")}</div></div>
      <div class="gauge" title="${esc(v.majorFit?.comment)}">
        <svg viewBox="0 0 160 160"><circle cx="80" cy="80" r="70" fill="none" stroke="var(--surface-3)" stroke-width="12"/><circle cx="80" cy="80" r="70" fill="none" stroke="url(#gg)" stroke-width="12" stroke-linecap="round" stroke-dasharray="${(C * fit) / 100} ${C}"/><defs><linearGradient id="gg"><stop offset="0" stop-color="var(--accent)"/><stop offset="1" stop-color="var(--accent-2)"/></linearGradient></defs></svg>
        <div class="num"><div><b>${fit}</b><small>전공 적합도</small></div></div>
      </div>
    </div>
    <div class="card sec"><div class="sec-head"><h3>전공 적합도 근거</h3></div><p style="margin:0;color:var(--text-2)">${esc(v.majorFit?.comment)}</p></div>
    <div class="card sec">
      <div class="sec-head"><h3>8대 평가요소</h3><span class="sub">입학사정관 관점 상대 평가</span></div>
      <div class="radar-wrap">${radarSvg(comps)}<div class="bars">${comps.map((c) => `
        <div class="bar-row" title="${esc(c.comment)}"><span>${esc(c.name)}</span><div class="track"><div class="fill" style="width:${c.score}%;background:${CAT_COLOR[c.name]}"></div></div><b>${c.score}</b><span class="cmt">${esc(c.comment)}</span></div>`).join("")}</div></div>
    </div>
    <div class="card sec"><div class="sec-head"><h3>영역별 평가</h3></div>
      <div class="area-grid">${areas.map((a) => `<div class="area-card"><h4>${esc(AREA_LABEL[a.area] || a.area)}<span class="stars">${stars(Math.max(0, Math.min(5, a.rating)))}</span></h4><p>${esc(a.summary)}</p>
        ${a.highlights?.length ? `<ul class="dots">${a.highlights.map((h) => `<li>${esc(h)}</li>`).join("")}</ul>` : ""}
        ${a.concerns?.length ? `<ul class="dots bad" style="margin-top:8px">${a.concerns.map((h) => `<li>${esc(h)}</li>`).join("")}</ul>` : ""}</div>`).join("")}</div>
    </div>
    <div class="grid-2">
      <div class="card sec"><div class="sec-head"><h3>면접에서 살릴 강점</h3></div><ul class="dots">${(v.strengths || []).map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>
      <div class="card sec"><div class="sec-head"><h3>압박 질문이 올 약점</h3></div><ul class="dots bad">${(v.risks || []).map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>
    </div>
    ${gradeTrendCard(v.gradeTrend)}
    <div class="card sec"><div class="sec-head"><h3>면접 대비 전략</h3></div><ul class="dots num">${(v.strategy || []).map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>`;
}

function radarSvg(comps) {
  const cx = 140, cy = 140, R = 100, n = comps.length;
  const pt = (i, r) => { const a = -Math.PI / 2 + (2 * Math.PI * i) / n; return [cx + r * Math.cos(a), cy + r * Math.sin(a)]; };
  const rings = [0.25, 0.5, 0.75, 1].map((k) => `<polygon points="${comps.map((_, i) => pt(i, R * k).join(",")).join(" ")}" fill="none" stroke="var(--line)"/>`).join("");
  const axes = comps.map((_, i) => `<line x1="${cx}" y1="${cy}" x2="${pt(i, R)[0]}" y2="${pt(i, R)[1]}" stroke="var(--line)"/>`).join("");
  const poly = comps.map((c, i) => pt(i, (R * c.score) / 100).join(",")).join(" ");
  const labels = comps.map((c, i) => { const [x, y] = pt(i, R + 22); return `<text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="middle" font-size="11" font-weight="600" fill="var(--text-2)">${esc(c.name.replace("창의·비판적 사고", "창의·비판"))}</text>`; }).join("");
  return `<svg class="radar" viewBox="-34 0 348 280" role="img" aria-label="8대 평가요소 레이더 차트">${rings}${axes}<polygon points="${poly}" fill="color-mix(in srgb, var(--accent) 22%, transparent)" stroke="var(--accent)" stroke-width="2"/>${comps.map((c, i) => { const [x, y] = pt(i, (R * c.score) / 100); return `<circle cx="${x}" cy="${y}" r="3.5" fill="var(--accent)"/>`; }).join("")}${labels}</svg>`;
}

function gradeTrendCard(comment) {
  const r = S.record; if (!r) return "";
  const keys = [...new Set(r.grades.filter((g) => g.rank).map((g) => `${g.grade}-${g.semester}`))];
  if (keys.length < 1) return "";
  const pts = keys.map((k) => ({ k, v: weightedRank(r.grades.filter((g) => `${g.grade}-${g.semester}` === k)) }));
  const W = 560, H = 170, pad = 34, xs = (i) => pad + (keys.length === 1 ? (W - 2 * pad) / 2 : (i * (W - 2 * pad)) / (keys.length - 1)), ys = (v) => 18 + ((v - 1) / 8) * (H - 44);
  const path = pts.map((p, i) => `${i ? "L" : "M"}${xs(i)},${ys(p.v)}`).join(" ");
  return `<div class="card sec trend"><div class="sec-head"><h3>학기별 평균 등급 추이</h3><span class="sub">석차등급 과목 · 학점 가중 평균 (낮을수록 우수)</span></div>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="학기별 평균 등급">
      ${[1, 3, 5, 7, 9].map((g) => `<line x1="${pad}" x2="${W - pad}" y1="${ys(g)}" y2="${ys(g)}" stroke="var(--line)" stroke-dasharray="3 4"/><text x="${pad - 10}" y="${ys(g)}" font-size="10.5" fill="var(--text-3)" text-anchor="end" dominant-baseline="middle">${g}</text>`).join("")}
      <path d="${path}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round"/>
      ${pts.map((p, i) => `<circle cx="${xs(i)}" cy="${ys(p.v)}" r="5" fill="var(--surface)" stroke="var(--accent)" stroke-width="2.5"/><text x="${xs(i)}" y="${ys(p.v) - 12}" text-anchor="middle" font-size="12" font-weight="700" fill="var(--text)">${p.v.toFixed(2)}</text><text x="${xs(i)}" y="${H - 6}" text-anchor="middle" font-size="11.5" fill="var(--text-3)">${p.k.replace("-", "학년 ")}학기</text>`).join("")}
    </svg>${comment ? `<p style="margin:6px 0 0;color:var(--text-2);font-size:14px">${esc(comment)}</p>` : ""}</div>`;
}

// ---------------- 패널: 면접 질문 ----------------
function updateProgress() {
  const bar = $("#qBar"); if (!bar) return;
  const pct = Math.min(100, (S.qProgress / S.opts.count) * 100);
  bar.parentElement.classList.toggle("indet", S.qProgress === 0);
  bar.style.width = pct + "%";
  $("#qProgText").textContent = S.qProgress ? `${S.qProgress} / ${S.opts.count}개 작성 중…` : "생기부의 근거 문장을 찾는 중…";
}

function filtered() {
  const f = S.filter, q = f.q.trim();
  return S.questions.filter((x) => (f.cat === "all" || x.category === f.cat) && (f.area === "all" || x.area === f.area) && (!f.kept || x.kept) &&
    (!q || [x.question, x.source, x.evidence, x.intent].join(" ").includes(q)));
}

function qCard(x, i) {
  const open = S.openAll;
  return `<article class="card qcard ${x.kept ? "kept" : ""}" data-id="${x.id}">
    <div class="q-meta">
      <span class="q-no">Q${i + 1}</span>
      <span class="cat" style="--cc:${CAT_COLOR[x.category] || "var(--c9)"}">${esc(x.category)}</span>
      <span class="badge">${esc(AREA_LABEL[x.area] || x.area)}</span>
      <span class="diff" title="난이도 ${x.difficulty}/5">${[1, 2, 3, 4, 5].map((n) => `<span class="${n <= x.difficulty ? "on" : ""}"></span>`).join("")}</span>
      <button class="keep ${x.kept ? "on" : ""}" data-act="keep" type="button" aria-label="보관" title="보관 — 내보내기·연습에 사용">${icon("star")}</button>
    </div>
    <p class="q-text">${esc(x.question)}</p>
    <p class="q-src">${icon("quote")}<span><b>${esc(x.source)}</b>${x.evidence ? ` · <q>${esc(x.evidence)}</q>` : ""}</span></p>
    <div class="q-body" ${open ? "" : "hidden"}>
      <div class="q-block"><h5>${icon("target")}출제 의도</h5><p>${esc(x.intent)}</p></div>
      ${x.answerGuide?.length ? `<div class="q-block"><h5>${icon("list")}답변 핵심 포인트</h5><ol>${x.answerGuide.map((a) => `<li>${esc(a)}</li>`).join("")}</ol></div>` : ""}
      <div class="q-block answer"><h5>${icon("msg")}모범 답변</h5><p>${esc(x.sampleAnswer)}</p></div>
      ${x.followUps?.length ? `<div class="q-block"><h5>${icon("corner")}꼬리질문</h5><ol class="follow">${x.followUps.map((a) => `<li>${esc(a)}</li>`).join("")}</ol></div>` : ""}
    </div>
    <div class="q-actions">
      <button class="btn-ghost sm" data-act="toggle" type="button">${open ? "접기" : "의도 · 답변 · 꼬리질문 보기"}</button>
      <span class="grow"></span>
      <button class="btn-ghost sm" data-act="regen" type="button">${icon("refresh")}재생성</button>
      <button class="btn-ghost sm" data-act="edit" type="button">${icon("wand")}수정</button>
      <button class="btn-ghost sm" data-act="practice" type="button">${icon("play")}연습</button>
    </div>
  </article>`;
}

function renderQuestions() {
  const p = $("#panel-questions");
  if (S.qState === "loading") {
    p.innerHTML = `<div class="card progress"><b>입학사정관 맞춤 면접 질문 생성 중</b><div class="bar indet"><div id="qBar"></div></div><p id="qProgText">생기부의 근거 문장을 찾는 중…</p><small>문항 ${S.opts.count}개 · 모범 답변과 꼬리질문까지 작성하므로 1~2분 정도 걸릴 수 있습니다.</small></div>
      ${[0, 1, 2].map(() => `<div class="card qcard"><div class="skel" style="height:18px;width:40%"></div><div class="skel" style="height:22px;margin-top:14px"></div><div class="skel" style="height:22px;width:70%;margin-top:8px"></div></div>`).join("")}`;
    updateProgress();
    return;
  }
  if (S.qState === "error") { p.innerHTML = errorBlock(S.qError, "retryQ"); $("#retryQ").onclick = runQuestions; return; }
  if (!S.questions.length) return (p.innerHTML = emptyBlock("sparkle", "아직 면접 질문이 없습니다", "지원 대학·학과를 입력하고 ‘AI 분석 · 질문 생성’을 누르면 맞춤 질문이 만들어집니다."));

  const counts = {};
  S.questions.forEach((q) => (counts[q.category] = (counts[q.category] || 0) + 1));
  const cats = [...COMPETENCIES, "기본·공통"].filter((c) => counts[c]);
  const areas = [...new Set(S.questions.map((q) => q.area))];
  const list = filtered();
  const keptN = S.questions.filter((q) => q.kept).length;
  p.innerHTML = `
    <div class="card q-toolbar">
      <div class="cat-filter">
        <button type="button" data-cat="all" class="${S.filter.cat === "all" ? "on" : ""}">전체 <i>${S.questions.length}</i></button>
        ${cats.map((c) => `<button type="button" data-cat="${esc(c)}" class="${S.filter.cat === c ? "on" : ""}"><span class="cat" style="--cc:${CAT_COLOR[c]};height:auto;padding:0;background:none">●</span>${esc(c)} <i>${counts[c]}</i></button>`).join("")}
      </div>
      <div class="q-tools">
        <input class="search" id="qSearch" placeholder="질문·근거 검색" value="${esc(S.filter.q)}" />
        <select id="qArea" aria-label="영역 필터"><option value="all">모든 영역</option>${areas.map((a) => `<option value="${esc(a)}" ${S.filter.area === a ? "selected" : ""}>${esc(AREA_LABEL[a] || a)}</option>`).join("")}</select>
        <button class="btn-ghost ${S.filter.kept ? "on" : ""}" id="qKept" type="button">${icon("star")}보관 ${keptN}</button>
        <button class="btn-ghost" id="qOpen" type="button">${S.openAll ? "모두 접기" : "모두 펼치기"}</button>
        ${exportBtns("questions")}
        <button class="btn-ghost" id="qCopy" type="button">${icon("copy")}복사</button>
      </div>
    </div>
    <div id="qList">${list.length ? list.map((x) => qCard(x, S.questions.indexOf(x))).join("") : emptyBlock("search", "조건에 맞는 질문이 없습니다", "필터를 바꿔 보세요.")}</div>`;

  $(".cat-filter", p).onclick = (e) => { const b = e.target.closest("button"); if (!b) return; S.filter.cat = b.dataset.cat; renderQuestions(); };
  $("#qSearch").oninput = (e) => { S.filter.q = e.target.value; const pos = e.target.selectionStart; renderQuestions(); const s = $("#qSearch"); s.focus(); s.setSelectionRange(pos, pos); };
  $("#qArea").onchange = (e) => { S.filter.area = e.target.value; renderQuestions(); };
  $("#qKept").onclick = () => { S.filter.kept = !S.filter.kept; renderQuestions(); };
  $("#qOpen").onclick = () => { S.openAll = !S.openAll; renderQuestions(); };
  $("#qCopy").onclick = async () => { try { await navigator.clipboard.writeText(toText(questionsDoc().blocks)); toast("클립보드에 복사했습니다."); } catch { toast("복사에 실패했습니다.", true); } };
  $("#qList").onclick = onCardAction;
}

function onCardAction(e) {
  const b = e.target.closest("[data-act]"); if (!b) return;
  const card = b.closest(".qcard"); const q = S.questions.find((x) => x.id === card.dataset.id); if (!q) return;
  const act = b.dataset.act;
  if (act === "keep") { q.kept = !q.kept; card.classList.toggle("kept", q.kept); b.classList.toggle("on", q.kept); const k = $("#qKept"); if (k) k.innerHTML = `${icon("star")}보관 ${S.questions.filter((x) => x.kept).length}`; }
  if (act === "toggle") { const body = $(".q-body", card); body.hidden = !body.hidden; b.textContent = body.hidden ? "의도 · 답변 · 꼬리질문 보기" : "접기"; }
  if (act === "regen") rewriteQuestion(q, card, "");
  if (act === "edit") toggleEditBox(q, card);
  if (act === "practice") { startPractice([q]); setTab("practice"); }
}

function toggleEditBox(q, card) {
  const old = $(".edit-box", card);
  if (old) return old.remove();
  const box = document.createElement("div");
  box.className = "edit-box";
  box.innerHTML = `<div class="presets">${EDIT_PRESETS.map((p) => `<button class="btn-ghost sm" type="button" data-p="${esc(p)}">${esc(p)}</button>`).join("")}</div>
    <div class="row"><input placeholder="원하는 방향을 직접 입력 (예: 탐구 한계와 개선 방안을 묻도록)" maxlength="300" /><button class="btn-primary" type="button" style="height:38px;padding:0 14px;font-size:13.5px">${icon("wand")}적용</button></div>`;
  $(".q-actions", card).after(box);
  const input = $("input", box);
  input.focus();
  box.onclick = (e) => {
    const pb = e.target.closest("[data-p]"); if (pb) return rewriteQuestion(q, card, pb.dataset.p);
    if (e.target.closest(".btn-primary")) { if (!input.value.trim()) return input.focus(); rewriteQuestion(q, card, input.value.trim()); }
  };
  input.onkeydown = (e) => { if (e.key === "Enter" && input.value.trim()) rewriteQuestion(q, card, input.value.trim()); };
}

async function rewriteQuestion(q, card, instruction) {
  card.classList.add("busy");
  try {
    const nq = await api("/api/question", { record: S.recordText, target: target(), question: q, instruction, followDepth: S.opts.depth, others: S.questions.filter((x) => x !== q).map((x) => x.question) });
    Object.assign(q, nq);
    const i = S.questions.indexOf(q);
    card.outerHTML = qCard(q, i);
    const fresh = $(`.qcard[data-id="${q.id}"]`);
    if (fresh) { $(".q-body", fresh).hidden = false; $('[data-act="toggle"]', fresh).textContent = "접기"; }
    toast(instruction ? "요청대로 질문을 수정했습니다." : "새 질문으로 바꿨습니다.");
  } catch (e) {
    card.classList.remove("busy");
    toast(e.message, true);
  }
}

// 내보내기
function exportSet() { const k = S.questions.filter((q) => q.kept); return k.length ? k : S.questions; }
// ---------------- 결과물 내보내기 (PDF 인쇄 · 한글 · Word · TXT) ----------------
const EXPORT_FMTS = [["pdf", "print", "PDF·인쇄"], ["hwpx", "download", "한글"], ["docx", "download", "Word"], ["txt", "download", "TXT"]];
function exportBtns(kind, sm = false) {
  return EXPORT_FMTS.map(([f, ic, l]) => `<button class="btn-ghost${sm ? " sm" : ""}" type="button" data-export="${kind}:${f}" title="${l}로 내보내기">${icon(ic)}${l}</button>`).join("");
}
const today = () => new Date().toLocaleDateString("ko-KR");
const targetLine = (extra = []) => [target().university, target().major, ...extra].filter(Boolean).join(" · ");

function questionsDoc() {
  const set = exportSet();
  if (!set.length) return null;
  const kept = S.questions.some((q) => q.kept);
  return {
    title: "생기부 맞춤 면접 질문", file: "면접질문",
    blocks: [
      { t: "title", text: "생기부 맞춤 면접 질문" },
      { t: "meta", text: `${targetLine([target().mode])} · ${set.length}문항${kept ? "(보관 문항)" : ""} · ${today()}` },
      ...set.map((q, i) => ({ t: "item", blocks: [
        { t: "tag", text: `${q.category} · ${AREA_LABEL[q.area] || q.area || ""} · 난이도 ${q.difficulty}/5` },
        { t: "h2", text: `Q${i + 1}. ${q.question}` },
        { t: "p", label: "근거", text: `${q.source}${q.evidence ? ` "${q.evidence}"` : ""}` },
        { t: "p", label: "출제 의도", text: q.intent },
        ...(q.answerGuide?.length ? [{ t: "p", label: "답변 포인트", text: "" }, ...q.answerGuide.map((a, j) => ({ t: "li", n: j + 1, text: a }))] : []),
        { t: "p", label: "모범 답변", text: q.sampleAnswer },
        ...(q.followUps?.length ? [{ t: "p", label: "꼬리질문", text: "" }, ...q.followUps.map((f, j) => ({ t: "li", n: j + 1, text: f }))] : []),
      ] })),
    ],
  };
}

function reviewDoc() {
  const v = S.review;
  if (!v) return null;
  const list = (arr, n) => (arr || []).map((x, i) => ({ t: "li", text: x, ...(n ? { n: i + 1 } : {}) }));
  const comps = COMPETENCIES.map((n) => v.competencies?.find((c) => c.name === n)).filter(Boolean);
  const areaOrder = ["자율활동", "동아리활동", "진로활동", "교과성적", "세부능력및특기사항", "행동특성및종합의견"];
  const areas = areaOrder.map((a) => v.areas?.find((x) => x.area === a)).filter(Boolean);
  const r = S.record;
  const keys = r ? [...new Set(r.grades.filter((g) => g.rank).map((g) => `${g.grade}-${g.semester}`))] : [];
  const trend = keys.map((k) => `${k.replace("-", "학년 ")}학기 ${weightedRank(r.grades.filter((g) => `${g.grade}-${g.semester}` === k)).toFixed(2)}등급`);
  return {
    title: "생기부 리뷰", file: "생기부리뷰",
    blocks: [
      { t: "title", text: `생기부 리뷰 — ${target().major || "지원 학과"} 관점` },
      { t: "meta", text: `${targetLine()}${targetLine() ? " · " : ""}${today()}` },
      { t: "h1", text: "총평" },
      { t: "p", label: "학생 유형", text: v.studentType },
      { t: "p", text: v.summary },
      ...(v.keywords?.length ? [{ t: "p", label: "키워드", text: v.keywords.map((k) => "#" + k).join(" ") }] : []),
      { t: "h1", text: `전공 적합도 ${Math.max(0, Math.min(100, v.majorFit?.score ?? 0))}점` },
      { t: "p", text: v.majorFit?.comment },
      { t: "h1", text: "8대 평가요소" },
      ...comps.map((c) => ({ t: "li", text: `${c.name} ${c.score}점 — ${c.comment || ""}` })),
      { t: "h1", text: "영역별 평가" },
      ...areas.map((a) => ({ t: "item", blocks: [
        { t: "h2", text: `${AREA_LABEL[a.area] || a.area} (${"★".repeat(Math.max(0, Math.min(5, a.rating)))}${"☆".repeat(5 - Math.max(0, Math.min(5, a.rating)))})` },
        { t: "p", text: a.summary },
        ...(a.highlights?.length ? [{ t: "p", label: "돋보이는 점", text: "" }, ...list(a.highlights)] : []),
        ...(a.concerns?.length ? [{ t: "p", label: "아쉬운 점", text: "" }, ...list(a.concerns)] : []),
      ] })),
      { t: "h1", text: "면접에서 살릴 강점" }, ...list(v.strengths),
      { t: "h1", text: "압박 질문이 올 약점" }, ...list(v.risks),
      ...(trend.length || v.gradeTrend ? [{ t: "h1", text: "학기별 평균 등급 추이" }, ...(trend.length ? [{ t: "p", text: trend.join(" → ") }] : []), ...(v.gradeTrend ? [{ t: "p", text: v.gradeTrend }] : [])] : []),
      { t: "h1", text: "면접 대비 전략" }, ...list(v.strategy, true),
    ],
  };
}

function practiceDoc() {
  const P = S.practice;
  if (!P?.list?.length) return null;
  const done = P.list.filter((x) => x.fb);
  const avg = done.length ? Math.round(done.reduce((s, x) => s + x.fb.score, 0) / done.length) : null;
  return {
    title: "모의 면접 결과", file: "모의면접결과",
    blocks: [
      { t: "title", text: "모의 면접 결과" },
      { t: "meta", text: `${targetLine()}${targetLine() ? " · " : ""}${done.length}/${P.list.length}문항 평가${avg != null ? ` · 평균 ${avg}점` : ""} · 답변 시간 ${P.sec}초 · ${today()}` },
      ...P.list.map((x, i) => ({ t: "item", blocks: [
        { t: "tag", text: `${x.q.category}${x.fb ? ` · ${x.fb.score}점 (${x.fb.grade})` : " · 평가 안 함"}` },
        { t: "h2", text: `Q${i + 1}. ${x.q.question}` },
        { t: "p", label: "내 답변", text: x.answer.trim() || "(답변 없음)" },
        ...(x.fb ? [
          { t: "p", label: "한 줄 평", text: x.fb.oneLine },
          ...(x.fb.evidenceUse ? [{ t: "p", label: "생기부 근거 활용", text: x.fb.evidenceUse }] : []),
          ...(x.fb.strengths?.length ? [{ t: "p", label: "잘한 점", text: "" }, ...x.fb.strengths.map((s) => ({ t: "li", text: s }))] : []),
          ...(x.fb.improvements?.length ? [{ t: "p", label: "보완할 점", text: "" }, ...x.fb.improvements.map((s) => ({ t: "li", text: s }))] : []),
          { t: "p", label: "다듬은 답변", text: x.fb.revisedAnswer },
          ...(x.fb.followUp ? [{ t: "p", label: "면접관의 다음 질문", text: x.fb.followUp }] : []),
        ] : []),
      ] })),
    ],
  };
}

const DOCS = { questions: questionsDoc, review: reviewDoc, practice: practiceDoc };
function exportName(doc, ext) {
  const tag = (target().major || "").replace(/[\\/:*?"<>|]/g, "").trim();
  return `${doc.file}${tag ? "_" + tag : ""}_${new Date().toISOString().slice(0, 10)}.${ext}`;
}
function saveBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}
async function runExport(kind, fmt, btn) {
  const doc = DOCS[kind]?.();
  if (!doc) return toast("내보낼 결과가 없습니다.", true);
  if (fmt === "pdf") {
    $("#printRoot").innerHTML = toPrintHtml(doc.blocks);
    return window.print();
  }
  if (btn) btn.disabled = true;
  try {
    if (fmt === "txt") saveBlob(new Blob(["\uFEFF" + toText(doc.blocks)], { type: "text/plain;charset=utf-8" }), exportName(doc, "txt"));
    if (fmt === "docx") saveBlob(await toDocx(doc.blocks, doc.title), exportName(doc, "docx"));
    if (fmt === "hwpx") saveBlob(await toHwpx(doc.blocks, doc.title), exportName(doc, "hwpx"));
    toast(`${{ txt: "TXT", docx: "Word", hwpx: "한글" }[fmt]} 파일을 저장했습니다.`);
  } catch (e) {
    console.error(e);
    toast("파일을 만들지 못했습니다: " + e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------------- 패널: 실전 연습 ----------------
let timerId = null, recog = null;
function stopTimers() { clearInterval(timerId); timerId = null; try { recog?.stop(); } catch {} recog = null; }

function startPractice(list) {
  stopTimers();
  const sec = Number($("#prTime")?.value || S.practice?.sec || 90);
  S.practice = { list: list.map((q) => ({ q, answer: "", fb: null })), idx: 0, sec, left: sec, started: true };
  renderPractice();
  startTimer();
}
function startTimer() {
  clearInterval(timerId);
  timerId = setInterval(() => {
    const P = S.practice; if (!P) return stopTimers();
    P.left = Math.max(0, P.left - 1);
    const el = $("#prTimer"); if (!el) return;
    const C = 2 * Math.PI * 28;
    $("circle.run", el).setAttribute("stroke-dasharray", `${(C * P.left) / P.sec} ${C}`);
    $("b", el).textContent = fmt(P.left);
    el.classList.toggle("low", P.left <= 10);
    if (P.left === 0) { clearInterval(timerId); toast("답변 시간이 끝났습니다."); }
  }, 1000);
}
const fmt = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

function renderPractice() {
  const p = $("#panel-practice");
  if (!S.questions.length) { p.innerHTML = emptyBlock("play", "연습할 질문이 없습니다", "먼저 면접 질문을 생성하세요. 몬스터T처럼 실제 면접처럼 시간을 재며 답변하고 AI 피드백을 받을 수 있습니다."); return; }
  const P = S.practice;
  if (!P || !P.started) {
    const keptN = S.questions.filter((q) => q.kept).length;
    p.innerHTML = `<div class="card sec">
      <div class="sec-head"><h3>실전 모의 면접</h3><span class="sub">질문을 듣고(읽고) 제한 시간 안에 답한 뒤, 입학사정관 AI의 피드백을 받습니다.</span></div>
      <div class="pr-setup">
        <div class="field"><label for="prSet">문항 세트</label><select id="prSet"><option value="all">전체 ${S.questions.length}문항 (무작위 10)</option><option value="kept" ${keptN ? "" : "disabled"}>보관한 문항 ${keptN}개</option><option value="hard">고난도(4~5) 문항</option><option value="order">순서대로 전체</option></select></div>
        <div class="field"><label for="prTime">답변 시간</label><select id="prTime"><option value="60">60초</option><option value="90" selected>90초</option><option value="120">120초</option><option value="180">180초</option></select></div>
        <button class="btn-primary" id="prStart" type="button">${icon("play")}모의 면접 시작</button>
      </div></div>`;
    $("#prStart").onclick = () => {
      const v = $("#prSet").value;
      let list = [...S.questions];
      if (v === "kept") list = list.filter((q) => q.kept);
      if (v === "hard") list = list.filter((q) => q.difficulty >= 4);
      if (v === "all") list = list.sort(() => Math.random() - 0.5).slice(0, 10);
      if (!list.length) return toast("해당 문항이 없습니다.", true);
      startPractice(list);
    };
    return;
  }
  if (P.idx >= P.list.length) return renderPracticeSummary();
  const cur = P.list[P.idx];
  const C = 2 * Math.PI * 28;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  p.innerHTML = `<div class="card pr-stage">
    <div class="pr-top">
      <span class="badge accent">${P.idx + 1} / ${P.list.length}</span>
      <span class="cat" style="--cc:${CAT_COLOR[cur.q.category] || "var(--c9)"}">${esc(cur.q.category)}</span>
      <div class="prog"><div style="width:${(P.idx / P.list.length) * 100}%"></div></div>
      <div class="timer ${P.left <= 10 ? "low" : ""}" id="prTimer"><svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="none" stroke="var(--surface-3)" stroke-width="5"/><circle class="run" cx="32" cy="32" r="28" fill="none" stroke="var(--accent)" stroke-width="5" stroke-linecap="round" stroke-dasharray="${(C * P.left) / P.sec} ${C}"/></svg><b>${fmt(P.left)}</b></div>
    </div>
    <p class="pr-q">${esc(cur.q.question)}</p>
    <textarea class="pr-answer" id="prAns" placeholder="실제 면접처럼 답변을 말하거나 적어 보세요. (마이크 버튼으로 음성 입력)">${esc(cur.answer)}</textarea>
    <div class="pr-bar">
      ${SR ? `<button class="btn-ghost mic" id="prMic" type="button">${icon("mic")}음성 답변</button>` : ""}
      <button class="btn-ghost" id="prHint" type="button">${icon("list")}답변 포인트</button>
      <span class="grow"></span>
      <button class="btn-ghost" id="prQuit" type="button">그만하기</button>
      <button class="btn-ghost" id="prSkip" type="button">건너뛰기</button>
      <button class="btn-primary" id="prSubmit" type="button" style="height:40px">${icon("check")}${cur.fb ? "다시 평가" : "답변 제출 · 피드백"}</button>
    </div>
    <div id="prHintBox" hidden class="q-block" style="margin-top:12px"><h5>${icon("list")}답변 핵심 포인트</h5><ol>${(cur.q.answerGuide || []).map((a) => `<li>${esc(a)}</li>`).join("")}</ol></div>
    <div id="prFb">${cur.fb ? feedbackHtml(cur.fb) : ""}</div>
  </div>`;
  const ans = $("#prAns");
  ans.oninput = () => (cur.answer = ans.value);
  $("#prHint").onclick = () => ($("#prHintBox").hidden = !$("#prHintBox").hidden);
  $("#prQuit").onclick = () => { stopTimers(); S.practice.idx = S.practice.list.length; renderPractice(); };
  $("#prSkip").onclick = () => nextPractice();
  $("#prSubmit").onclick = () => submitAnswer(cur);
  if (SR) $("#prMic").onclick = () => toggleMic(SR, ans, cur);
}

function toggleMic(SR, ans, cur) {
  const btn = $("#prMic");
  if (recog) { recog.stop(); return; }
  recog = new SR();
  recog.lang = "ko-KR"; recog.continuous = true; recog.interimResults = true;
  const base = ans.value ? ans.value + " " : "";
  let finalText = "";
  recog.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finalText += r[0].transcript; else interim += r[0].transcript;
    }
    ans.value = base + finalText + interim;
    cur.answer = ans.value;
  };
  recog.onend = () => { recog = null; btn?.classList.remove("rec"); if (btn) btn.innerHTML = `${icon("mic")}음성 답변`; };
  recog.onerror = (e) => toast(e.error === "not-allowed" ? "마이크 권한이 필요합니다." : "음성 인식 오류", true);
  recog.start();
  btn.classList.add("rec");
  btn.innerHTML = `${icon("mic")}녹음 중… 멈추기`;
}

async function submitAnswer(cur) {
  if (!cur.answer.trim()) return toast("답변을 입력하거나 말해 주세요.", true);
  try { recog?.stop(); } catch {}
  clearInterval(timerId);
  const btn = $("#prSubmit");
  btn.disabled = true; btn.textContent = "입학사정관이 평가 중…";
  $("#prFb").innerHTML = `<div class="skel" style="height:120px;margin-top:18px"></div>`;
  try {
    cur.fb = await api("/api/feedback", { record: S.recordText, target: target(), question: cur.q.question, intent: cur.q.intent, answer: cur.answer });
    $("#prFb").innerHTML = feedbackHtml(cur.fb);
    btn.disabled = false; btn.innerHTML = `${icon("next")}다음 질문`;
    btn.onclick = () => nextPractice();
  } catch (e) {
    $("#prFb").innerHTML = "";
    btn.disabled = false; btn.innerHTML = `${icon("check")}답변 제출 · 피드백`;
    toast(e.message, true);
  }
}

function feedbackHtml(f) {
  return `<div class="fb">
    <div class="fb-head"><div class="fb-score">${esc(f.grade)}</div><div><b>${f.score}점 · ${esc(f.oneLine)}</b><p>${esc(f.evidenceUse)}</p></div></div>
    <div class="grid-2">
      <div class="q-block"><h5>${icon("check")}잘한 점</h5><ul class="dots">${(f.strengths || []).map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>
      <div class="q-block"><h5>${icon("edit")}보완할 점</h5><ul class="dots bad">${(f.improvements || []).map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>
    </div>
    <div class="q-block answer"><h5>${icon("msg")}다듬은 답변</h5><p>${esc(f.revisedAnswer)}</p></div>
    <div class="q-block"><h5>${icon("corner")}면접관의 다음 질문</h5><p>${esc(f.followUp)}</p></div>
  </div>`;
}

function nextPractice() {
  const P = S.practice;
  stopTimers();
  P.idx++; P.left = P.sec;
  renderPractice();
  if (P.idx < P.list.length) startTimer();
}

function renderPracticeSummary() {
  stopTimers();
  const P = S.practice;
  const done = P.list.filter((x) => x.fb);
  const avg = done.length ? Math.round(done.reduce((s, x) => s + x.fb.score, 0) / done.length) : 0;
  $("#panel-practice").innerHTML = `<div class="card sec">
    <div class="sec-head"><h3>모의 면접 결과</h3><span class="sub">${done.length} / ${P.list.length}문항 평가</span><div class="right"><button class="btn-primary" id="prAgain" type="button" style="height:38px">${icon("refresh")}새 세트로 다시</button></div></div>
    <div class="export-bar inline"><b>${icon("download")}결과 내보내기</b><span class="sub">질문 · 내 답변 · AI 채점 · 다듬은 답변</span><span class="grow"></span>${exportBtns("practice", true)}</div>
    ${done.length ? `<div class="fb-head" style="margin-bottom:14px"><div class="fb-score">${avg}</div><div><b>평균 점수</b><p>낮은 점수 문항의 ‘다듬은 답변’을 다시 읽고 반복 연습하세요.</p></div></div>` : ""}
    <div class="summary-list">${P.list.map((x, i) => `<div><span class="badge">${i + 1}</span><span>${esc(x.q.question)}</span><b>${x.fb ? `${x.fb.score}점` : "건너뜀"}</b></div>`).join("")}</div>
  </div>`;
  $("#prAgain").onclick = () => { S.practice = null; renderPractice(); };
}

// ---------------- 패널: 대학 정보 ----------------
function renderUniv() {
  const p = $("#panel-univ");
  const t = target();
  if (S.uniState === "loading") return (p.innerHTML = loadingBlock("공식 정보를 검색하고 있습니다", "Google 검색으로 인재상·평가요소·면접 방식을 확인하는 중…"));
  const head = `<div class="card sec"><div class="sec-head"><h3>대학 · 학과 정보</h3><span class="sub">Google 검색 기반 요약 · 반드시 대학 모집요강으로 최종 확인하세요</span>
    <div class="right"><button class="btn-primary" id="uniBtn" type="button" style="height:38px">${icon("globe")}${S.uni ? "다시 검색" : "정보 가져오기"}</button></div></div>
    <p class="hint" style="text-align:left;margin:0">${t.university || t.major ? `검색 대상: <b>${esc([t.university, t.major].filter(Boolean).join(" "))}</b>` : "왼쪽에서 대학과 학과를 먼저 입력하세요."} · 이 검색에는 생기부 내용이 전송되지 않습니다.</p></div>`;
  let body = "";
  if (S.uniState === "error") body = errorBlock(S.uniError, "uniRetry");
  else if (S.uni) {
    const u = S.uni;
    const list = (arr) => (Array.isArray(arr) && arr.length ? `<ul class="dots">${arr.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : `<p class="hint" style="text-align:left">정보 없음</p>`);
    body = `${u.notice ? `<p class="key-fmt warn" style="margin:0 0 12px">${esc(u.notice)}</p>` : ""}${u.overview ? `<div class="card sec"><div class="sec-head"><h3>${esc([u.university, u.major].filter(Boolean).join(" ") || "개요")}</h3></div><p style="margin:0;color:var(--text-2)">${esc(u.overview)}</p></div>` : ""}
      <div class="card sec"><div class="sec-head"><h3>모집요강 · 면접평가</h3><span class="sub">${esc(u.guideYear || u.searchedYear || "")}</span></div>
        <div class="guide-box" style="background:transparent;border:0;padding:0">${guideLinks(u)}${CAUTION}
        ${u.interviewMethod ? `<p class="g-method">${esc(u.interviewMethod)}</p>` : ""}
        ${(u.interviewElements || []).length ? `<ul class="dots">${u.interviewElements.map((x) => `<li><b>${esc(x.name)}</b>${x.weight ? ` (${esc(x.weight)})` : ""}${x.desc ? ` — ${esc(x.desc)}` : ""}</li>`).join("")}</ul>` : ""}</div></div>
      <div class="uni-grid">
        <div class="card uni-card"><h4>${icon("users")}인재상</h4>${list(u.talent)}</div>
        <div class="card uni-card"><h4>${icon("target")}평가요소</h4>${list(u.evaluation)}</div>
        <div class="card uni-card"><h4>${icon("msg")}면접 방식</h4>${list(u.interview)}</div>
        <div class="card uni-card"><h4>${icon("book")}주요 전공 교과목</h4>${list(u.curriculum)}</div>
        <div class="card uni-card"><h4>${icon("list")}고교 연계·권장 과목</h4>${list(u.related)}</div>
        <div class="card uni-card"><h4>${icon("sparkle")}면접 대비 팁</h4>${list(u.tips)}</div>
      </div>
      ${u.sources?.length ? `<div class="card sec" style="margin-top:16px"><div class="sec-head"><h3>출처</h3></div><div class="src">${u.sources.map((s) => `<a href="${esc(s.uri)}" target="_blank" rel="noopener noreferrer">${icon("link")}<span>${esc(s.title)}</span></a>`).join("")}</div></div>` : ""}`;
  } else body = emptyBlock("globe", "지원 학과 정보를 확인하세요", "AI Studio 면접 생성기처럼 학과 인재상과 평가 방식을 함께 보면 답변 방향을 잡기 쉽습니다.");
  p.innerHTML = head + body;
  $("#uniBtn").onclick = runUniv;
  $("#uniRetry")?.addEventListener("click", runUniv);
}

async function runUniv() {
  const t = target();
  if (!t.university && !t.major) { toast("대학 또는 학과를 입력하세요.", true); $("#univ").focus(); return; }
  S.uniState = "loading"; renderUniv(); renderTabs(); renderGuide();
  try { S.uni = await api("/api/university", { target: t }); S.uniState = "done"; S.uniFor = uniKey(); }
  catch (e) { S.uniState = "error"; S.uniError = e.message; }
  renderUniv(); renderTabs(); renderGuide();
}

// ---------------- 왼쪽 패널: 모집요강 · 면접 평가요소 ----------------
// 1) Google 검색 링크(키 불필요) 2) 대입 정보 서비스 자료로 자동 채우기(키 불필요) 3) 직접 추가 4) AI Google 검색(보조, Gemini 한도 사용)
const uniKey = () => [$("#univ").value.trim(), $("#major").value.trim()].join("|");
const uniFresh = () => S.uni && S.uniFor === uniKey();
const admFresh = () => S.adm && S.admFor === $("#univ").value.trim() + "|" + $("#major").value.trim();
// 수시 모집요강은 보통 4~5월에 다음 학년도 것이 나온다 (2026년 12월 → 2027학년도)
const admYear = () => { const d = new Date(); return d.getFullYear() + (d.getMonth() + 1 >= 5 ? 1 : 0); };
const googleUrl = (q) => "https://www.google.com/search?q=" + encodeURIComponent(q.replace(/\s+/g, " ").trim());

// 선택할 수 있는 평가요소 모음 (이름 기준 중복 제거)
function elementPool() {
  const out = [], seen = new Set();
  const add = (x, tag) => { const n = String(x.name || "").trim(); if (n && !seen.has(n)) { seen.add(n); out.push({ ...x, name: n, tag }); } };
  if (admFresh()) for (const x of S.adm.elements || []) add(x, x.from || "요강");
  if (uniFresh()) for (const x of S.uni.interviewElements || []) add(x, "AI 검색");
  for (const x of S.myEls) add(x, "직접");
  return out;
}

// 질문 생성 요청에 붙일 평가요소·면접 방식
function uniForQuestions() {
  const els = elementPool().filter((x) => S.uniFocus.has(x.name)).map(({ name, desc, weight }) => ({ name, desc: desc || "", weight: weight || "" }));
  let method = "";
  if (uniFresh() && S.uni.interviewMethod && !/확인\s?필요/.test(S.uni.interviewMethod)) method = S.uni.interviewMethod;
  else if (admFresh()) method = (S.adm.selections || []).filter((s) => s.stages.length).slice(0, 3).map((s) => `${s.selection}(${s.unit}): ${s.stages.join(", ")}`).join(" / ");
  return els.length || method ? { uniFocus: els, uniMethod: method } : {};
}

const CAUTION = `<p class="g-caution">⚠ 주의: AI(Google 검색)가 요약한 면접 내용은 틀린 경우가 있습니다. 반드시 이 앱이 제공하는 대학 입시요강(모집요강) 링크에 직접 들어가 면접 방식·평가요소를 다시 한 번 확인하세요.</p>`;

function guideLinks(u) {
  const link = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${icon("link")}<span>${esc(text)}</span></a>`;
  return u.guideUrl ? link(u.guideUrl, `${u.guideYear && !/확인/.test(u.guideYear) ? u.guideYear + " " : ""}${u.guideTitle && !/확인/.test(u.guideTitle) ? u.guideTitle : "모집요강"} (공식)`) : "";
}

async function runAdmission() {
  const univ = $("#univ").value.trim();
  if (!univ) { toast("대학 이름을 먼저 입력하세요.", true); $("#univ").focus(); return; }
  S.admState = "loading"; renderGuide();
  try {
    S.adm = await api("/api/admission", { university: univ, major: $("#major").value.trim() });
    S.admState = "done"; S.admFor = univ + "|" + $("#major").value.trim();
  } catch (e) { S.admState = "error"; S.admError = e.message; }
  renderGuide();
}

function renderGuide() {
  const box = $("#guideBox"), links = $("#gLinks");
  if (!box) return;
  const univ = $("#univ").value.trim(), major = $("#major").value.trim(), y = admYear();
  const admBtn = $("#admBtn");
  admBtn.disabled = S.admState === "loading";
  admBtn.innerHTML = `${icon("list")}${S.admState === "loading" ? "불러오는 중…" : "면접 평가요소 불러오기"} <small>(키 불필요)</small>`;

  // 1) Google 검색 링크: 대학·학과를 입력하면 바로 생긴다
  const gl = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${icon("globe")}${esc(text)}</a>`;
  links.innerHTML = univ || major ? [
    gl(googleUrl(`${univ} ${y}학년도 수시 모집요강`), "Google: 모집요강"),
    gl(googleUrl(`${univ} ${major} ${y}학년도 학생부종합전형 면접 평가요소 평가방법`), "Google: 면접 평가방법"),
    admFresh() && S.adm.admissionHomepage ? gl(S.adm.admissionHomepage, "입학처 홈페이지") : "",
  ].join("") : "";

  // 2) 불러온 자료 · AI 검색 결과
  let html = "";
  if (S.admState === "loading") html += `<span class="g-meta">대입정보포털·모집요강 정리 자료에서 찾는 중…</span>`;
  else if (S.admState === "error") html += `<span>${esc(S.admError)}</span>`;
  else if (S.adm && !admFresh()) html += `<span class="g-meta">대학·학과가 바뀌었습니다. ‘면접 평가요소 불러오기’를 다시 누르세요.</span>`;
  else if (admFresh()) {
    const a = S.adm;
    if (a.notice) html += `<span class="g-meta">${esc(a.notice)}</span>`;
    if (a.found && a.selections?.length) {
      const line = (s) => `<li><b>${esc(s.selection)}</b>${s.unit ? ` · ${esc(s.unit)}` : ""}${s.interviewWeight ? ` · 면접 ${esc(s.interviewWeight)}` : ""}${s.stages.length ? `<br><span class="g-meta">${esc(s.stages.join(" / "))}</span>` : ""}</li>`;
      const sels = a.selections;
      html += `<div><div class="g-label" style="margin-bottom:4px">${esc(a.university)} ${esc(a.year)} 학생부종합·면접 전형</div>
        <ul class="g-sel">${sels.slice(0, 3).map(line).join("")}</ul>
        ${sels.length > 3 ? `<details><summary>전형 ${sels.length - 3}개 더 보기</summary><ul class="g-sel">${sels.slice(3).map(line).join("")}</ul></details>` : ""}</div>`;
    }
  }
  if (S.uniState === "loading") html += `<span class="g-meta">AI가 Google 검색으로 모집요강을 찾는 중입니다(20~40초).</span>`;
  else if (S.uniState === "error") html += `<span>${esc(S.uniError)}</span>`;
  else if (uniFresh()) {
    const u = S.uni;
    const method = u.interviewMethod && !/^확인\s?필요$/.test(u.interviewMethod.trim()) ? u.interviewMethod : "";
    html += `${guideLinks(u)}${method ? `<p class="g-method"><span class="g-label">면접평가 방법(AI 검색)</span> ${esc(method)}</p>` : ""}`;
  }

  // 3) 평가요소 선택 항목
  const pool = elementPool();
  if (pool.length) html += `<div><div class="g-label" style="margin-bottom:6px">평가요소 <span class="g-meta">눌러서 질문 생성에 반영</span></div>
    <div class="pick" id="uniPick">${pool.map((x) => `<button type="button" data-v="${esc(x.name)}" class="${S.uniFocus.has(x.name) ? "on" : ""}" title="${esc([x.selection, x.desc].filter(Boolean).join(" — "))}"><span class="tag">${esc(x.tag)}</span>${esc(x.name)}${x.weight ? `<small>${esc(x.weight)}</small>` : ""}</button>`).join("")}</div></div>`;
  else if (admFresh() && S.adm.found) html += `<span class="g-meta">정리된 자료에 평가요소가 없습니다. 위 Google 링크로 모집요강을 확인하고 아래에 직접 추가하세요.</span>`;

  if (univ || major) html += `<button type="button" class="g-ai" id="aiSearch">${S.uniState === "loading" ? "" : "찾는 내용이 없으면: AI로 Google 검색 (Gemini 키·한도 사용)"}</button>`;
  if (univ || major) html += CAUTION;

  box.innerHTML = html ? `<div class="guide-box${S.admState === "error" || S.uniState === "error" ? " warn" : ""}">${html}</div>` : "";
  $("#uniPick")?.addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    const v = b.dataset.v;
    S.uniFocus.has(v) ? S.uniFocus.delete(v) : S.uniFocus.add(v);
    b.classList.toggle("on");
  });
  const ai = $("#aiSearch");
  if (ai) { ai.hidden = S.uniState === "loading"; ai.onclick = runUniv; }
}

function addMyElements() {
  const input = $("#elInput");
  const names = input.value.split(/[,，、\n]/).map((x) => x.trim()).filter((x) => x && x.length <= 30);
  if (!names.length) return input.focus();
  for (const n of names) {
    if (!S.myEls.some((x) => x.name === n)) S.myEls.push({ name: n });
    S.uniFocus.add(n); // 직접 넣은 것은 바로 선택
  }
  input.value = "";
  renderGuide();
}

function initGuide() {
  $("#admBtn").onclick = runAdmission;
  $("#elAdd").onclick = addMyElements;
  $("#elInput").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); addMyElements(); } });
  renderGuide();
}

// ---------------- 초기화 ----------------
async function init() {
  hydrateIcons();
  initTheme();
  initUpload();
  initSide();
  $(".tabs").onclick = (e) => { const b = e.target.closest("button[data-tab]"); if (b) { setTab(b.dataset.tab); if (b.dataset.tab === "univ") renderUniv(); } };
  $("#privacyBtn").onclick = () => $("#privacyDlg").showModal();
  ["#univ", "#major"].forEach((s) => {
    $(s).addEventListener("input", renderGuide);
    $(s).addEventListener("change", () => { if (S.tab === "univ") renderUniv(); });
  });
  initGuide();
  window.addEventListener("beforeunload", (e) => { if (S.questions.length || S.inspect.ai.length || allInspectItems().some((x) => x.done)) { e.preventDefault(); e.returnValue = ""; } });
  initKeyDialog();
  document.addEventListener("click", (e) => { const b = e.target.closest("[data-export]"); if (b) { const [k, f] = b.dataset.export.split(":"); runExport(k, f, b); } });
  try {
    const h = await fetch("/api/health").then((r) => r.json());
    server.key = !!h.keyConfigured;
    if (h.model) server.model = h.model;
    if (h.defaultFlash) server.defaultFlash = h.defaultFlash;
    if (Array.isArray(h.models) && h.models.length) server.models = h.models;
    fillModels([], { selected: getModel() });
  } catch {}
  silentKeyCheck();
}
init();
