// 생기부 점검 — 규칙 기반 1차 점검 (브라우저/Node 공용 ESM)
// AI 없이 즉시 실행되고 무료다. 금지어·표현 규정처럼 글자로 잡을 수 있는 것만 잡는다.
// 근거: 2026학년도 학교생활기록부 기재요령(고등학교)·현장점검 도움자료, 학교 표현 규정(기재금지어)
//
// 점검 결과 항목
//   { id, source: "규칙", level: "위반"|"주의"|"확인", category, area, grade, subject,
//     quote, context, problem, basis, fix }
//   위반: 기재요령상 기재 불가 / 주의: 고쳐야 할 가능성이 큼 / 확인: 사람이 판단해야 함

export const LEVELS = ["위반", "주의", "확인"];
export const INSPECT_AREAS = ["출결상황", "자율활동", "동아리활동", "진로활동", "세부능력및특기사항", "독서활동상황", "행동특성및종합의견", "기타"];

// 2026 기준 영역별 최대 글자 수 (NEIS는 한글 1자 = 3바이트로 계산)
const MAX_CHARS = { 자율활동: 500, 동아리활동: 500, 진로활동: 500, 세부능력및특기사항: 500, 행동특성및종합의견: 300 };

// 상호·서비스명 → 일반 명칭 (기재요령 p.18~19 예시 + 학교 표현 규정)
const BRANDS = [
  [/유튜브|YouTube/gi, "동영상 공유 서비스"],
  [/구글\s?클래스룸|Google\s?Classroom/gi, "온라인 학습 관리 서비스"],
  [/구글|Google|네이버|NAVER|다음\s?포털/gi, "인터넷 검색 사이트(포털사이트)"],
  [/챗\s?GPT|ChatGPT|챗지피티|제미나이|Gemini|클로드|Claude|뤼튼|코파일럿|Copilot|퍼플렉시티|Perplexity/gi, "대화형 인공지능 서비스"],
  [/인스타그램|Instagram|페이스북|Facebook|트위터|틱톡|TikTok|카카오톡|카톡/gi, "SNS(소셜 네트워킹 서비스)"],
  [/나무위키|위키백과|위키피디아|Wikipedia/gi, "참여자 온라인 백과사전"],
  [/테슬라|Tesla/gi, "전기자동차 개발 및 판매 업체"],
  [/(?<![가-힣])(?:WHO|UN|UNESCO|UNICEF|OECD)(?![A-Za-z])|유네스코|유니세프|세계보건기구|국제보건기구|국제연합/g, "국제기구"],
  [/삼성전자|삼성|애플|Apple|엘지|LG전자|현대자동차|기아자동차|넷플릭스|Netflix|아마존(?!\s?(?:숲|강|열대|밀림|유역|원주민|분지|지역))|Amazon|마이크로소프트|Microsoft|엔비디아|NVIDIA|카카오|쿠팡|배달의민족|스타벅스|맥도날드|오픈AI|OpenAI/g, "업종을 나타내는 일반 명칭(예: 전자 기업, 동영상 서비스 업체)"],
  [/패들렛|Padlet|띵커벨|미리캔버스|캔바|Canva|노션|Notion|잼보드|멘티미터|Mentimeter|카훗|Kahoot|퀴즈앤|아이스크림/gi, "수업 도구의 일반 명칭(예: 온라인 협업 게시판, 디자인 도구)"],
];

// 영문 허용 (기재요령 p.28: 일반화된 명사·단위 등) — 이 목록 밖의 영문은 '확인'으로 모아 알린다
const EN_OK = new Set(("AI CEO PD UCC IT POP K-POP KPOP CF TV PAPS SNS PPT DNA RNA ATP PH CO2 H2O UV LED CPU GPU PC USB URL PDF QR " +
  "OX GDP GNP ESG IQ EQ MBTI VR AR XR SW HW STEAM CT IOT ICT CM MM KM KG MG ML KCAL HZ KHZ MHZ KW KWH NM MPA KPA").split(" "));
// 학교 표현 규정에서 바꿔 쓰라고 한 영문 약어
const EN_SCHOOL = [[/(?<![A-Za-z])AI(?![A-Za-z])/g, "인공지능"], [/IoT|IOT/g, "사물 인터넷"], [/R&D/g, "연구 개발"]];

const B = {
  p18: "기재요령 p.18~19 학교생활기록부 작성 시 유의사항",
  blind: "기재요령 p.19 고교 블라인드(현장점검 2-②)",
  p28: "기재요령 p.28 문자 입력 원칙(현장점검 3-③)",
  p30: "기재요령 p.30 서술형 입력 방법(현장점검 3-④·3-⑤)",
  p61: "기재요령 p.61 수상경력(현장점검 7-①)",
  p47: "기재요령 p.47 출결상황 특기사항(현장점검 6-④)",
  p118: "기재요령 p.118 세특 입력 불가 항목(현장점검 11-⑦)",
  p157: "기재요령 p.157 독서활동상황(현장점검 12-②)",
  style: "학교 표현 규정(기재 금지어·어조 지침)",
  len: "기재요령 p.208 영역별 최대 글자 수(2026 기준)",
};

// re는 반드시 g 플래그. only/except: 적용 영역 제한. skip(m, entry): true면 건너뜀
const RULES = [
  // ---- 사교육 유발·기재 불가 (전 항목) ----
  { cat: "공인어학·인증시험", level: "위반", re: /TOEIC|TOEFL|TEPS|토익|토플|텝스|(?<![A-Za-z])(?:HSK|JPT|JLPT|DELF|DALF|TESTDAF|TestDaF|DSH|DSD|TORFL|DELE|ZD)(?![A-Za-z])|한자\s?능력\s?검정|한자\s?급수|상공회의소\s?한자|실용\s?한자|한자\s?자격|한국사\s?능력\s?검정|한국사\s?검정|상무\s?한검/g,
    problem: "공인어학시험·인증시험의 명칭과 참여 사실·성적은 어떤 항목에도 기재할 수 없습니다.", basis: B.p18, fix: "해당 내용을 삭제하세요." },
  { cat: "대회", level: "위반", re: /[가-힣]{0,8}대회|경시|올림피아드/g, except: [],
    problem: "‘대회’라는 용어와 대회 참여 사실은 수상경력 외 어떤 항목에도 기재할 수 없습니다. 대회를 단순 행사명으로 바꿔 적는 것도 금지입니다.", basis: B.p61,
    fix: (m) => /체육대회/.test(m) ? "‘체육대회’ → ‘체육한마당’" : /합창대회/.test(m) ? "‘합창대회’ → ‘노래제’" : /단합대회/.test(m) ? "‘학급단합대회’ → ‘학급단합회’" : "시상 계획이 있는 대회라면 관련 내용을 삭제하세요." },
  { cat: "수상 실적", level: "위반", re: /최우수상|(?<!최)우수상|장려상|금상|은상|특별상|공로상|감사장|표창장?|입상(?:하|함|했|한|을)|수상(?:하|함|했|한|실적|을\s?(?:함|했))|(?:대상|동상)을?\s?(?:받|수상)|[가-힣]{1,8}(?:시장|도지사|장관|교육감|교육장|구청장|군수|국회의원|총장|이사장)상/g,
    problem: "수상 실적·외부상은 수상경력 외 항목에 기재할 수 없습니다(교외상은 어떤 항목에도 불가).", basis: B.p18, fix: "수상 관련 내용을 삭제하세요." },
  { cat: "모의고사 성적", level: "위반", re: /모의고사|모의\s?평가|전국연합\s?학력평가|학력평가|백분위/g,
    problem: "모의고사·전국연합학력평가 성적과 관련 내용은 기재할 수 없습니다.", basis: B.p18, fix: "해당 내용을 삭제하세요." },
  { cat: "논문·출판", level: "위반", re: /(?:학회지|학술지|학회)(?:에|에서)?\s?(?:투고|등재|게재|발표)|논문(?:을|이)?\s?(?:투고|등재|게재)|(?:도서|책|저서)(?:를|을)?\s?(?:출간|출판)|출간(?:함|하|했)|공저/g,
    problem: "논문 투고·등재·발표 사실과 도서 출간 사실은 기재할 수 없습니다.", basis: B.p18, fix: "해당 내용을 삭제하세요." },
  { cat: "소논문·연구보고서", level: "주의", re: /소논문|연구\s?보고서/g, except: ["독서활동상황"],
    problem: "연구보고서(소논문) 관련 사항은 원칙적으로 기재 불가입니다. 수학과제 탐구·사회문제 탐구·융합과학 탐구·과학과제 연구·사회과제 연구 과목의 세특만 실적(제목·주제·참여인원·소요시간)을 빼고 기재할 수 있습니다.", basis: B.p118,
    fix: "허용 과목이 아니면 삭제하고, 허용 과목이면 제목·참여인원·소요시간을 빼고 교사가 관찰한 특기사항만 남기세요." },
  { cat: "지식재산권", level: "위반", re: /(?:특허|실용신안|상표|디자인)(?:을|를)?\s?(?:출원|등록)|출원(?:함|하|했)/g,
    problem: "특허·실용신안·상표·디자인 출원 또는 등록 사실은 기재할 수 없습니다.", basis: B.p18, fix: "해당 내용을 삭제하세요." },
  { cat: "해외 활동", level: "위반", re: /어학\s?연수|해외\s?(?:봉사|캠프|연수|탐방|체험|활동)|국외\s?(?:봉사|연수|활동)|교환\s?학생|유학(?:을|하|생활|\s?중)/g,
    problem: "어학연수·해외 봉사 등 해외 활동 실적은 기재할 수 없습니다.", basis: B.p18, fix: "해당 내용을 삭제하세요." },
  { cat: "자격증", level: "위반", re: /자격증|자격(?:을)?\s?취득|(?:\d|[일이삼])급\s?(?:을\s?)?(?:취득|합격)/g,
    problem: "자격증 명칭과 취득 사실은 ‘자격증 및 인증 취득상황’ 외 항목에 기재할 수 없습니다.", basis: B.p18, fix: "해당 내용을 삭제하세요." },
  { cat: "부모의 사회·경제적 지위", level: "위반", re: /(?:아버지|어머니|부모님?|부친|모친|아빠|엄마|삼촌|외삼촌|이모|고모|할아버지|할머니)(?:의|께서|가|이|는|와|를)?\s?[가-힣\s]{0,12}?(?:교수|의사|변호사|판사|검사|회계사|약사|공무원|사업가|사장|대표|회장|기자|경찰|군인|목사|직업|직장|회사)/g,
    problem: "부모(친인척 포함)의 직업·직장·직위 등 사회·경제적 지위를 암시하는 내용은 기재할 수 없습니다.", basis: B.p18, fix: "가족 관련 내용을 삭제하거나 학생의 행동만 남기세요." },
  { cat: "장학금", level: "위반", re: /장학금|장학생|장학\s?재단/g,
    problem: "장학생·장학금 관련 내용은 기재할 수 없습니다.", basis: B.p18, fix: "해당 내용을 삭제하세요." },
  { cat: "사교육", level: "위반", re: /(?<!대)학원(?!폭력)|과외(?:\s?수업|를|에서)|인강|인터넷\s?강의|사교육|입시\s?컨설팅/g,
    problem: "사설 학원·과외 등 사교육 관련 내용은 기재할 수 없습니다.", basis: B.p18, fix: "해당 내용을 삭제하세요." },
  { cat: "MOOC·방과후", level: "위반", re: /K-?MOOC|MOOC|KOCW|무크|방과\s?후\s?(?:학교|수업|프로그램|활동)?/gi, only: ["세부능력및특기사항", "행동특성및종합의견"],
    problem: "K-MOOC·KOCW 등 관련 사항과 방과후학교 활동은 세특·행특에 기재할 수 없습니다.", basis: B.p118, fix: "해당 내용을 삭제하세요." },
  { cat: "방과후학교", level: "주의", re: /방과\s?후\s?(?:학교|수업|프로그램)/g, only: ["자율활동", "동아리활동", "진로활동"],
    problem: "정규교육과정이 아닌 방과후학교 활동은 기재 근거가 되지 않습니다.", basis: B.p18, fix: "정규교육과정(학교교육계획)에 따른 활동인지 확인하세요." },
  { cat: "청소년단체", level: "주의", re: /스카우트|아람단|해양소년단|RCY|청소년\s?적십자|우주소년단|한별단|누리단/g,
    problem: "학교교육계획에 따른 정규교육과정 외 청소년단체 활동은 단체명과 특기사항 모두 기재하지 않습니다.", basis: "기재요령 p.78(현장점검 10-⑦)", fix: "정규교육과정 내 활동이 아니면 삭제하세요." },
  { cat: "징계·특별교육", level: "주의", re: /특별\s?교육\s?(?:을\s?)?이수|심리\s?치료|출석\s?정지|사회\s?봉사\s?(?:처분|명령)|징계/g,
    problem: "학교폭력 가해학생의 특별교육 이수·심리치료 사실 등은 입력할 수 없습니다.", basis: "기재요령 p.72(현장점검 9-③)", fix: "해당 내용을 삭제하세요." },
  { cat: "기부", level: "주의", re: /기부(?:함|하|했|금)|성금/g,
    problem: "물품·현금의 단순 기부는 어떤 항목에도 기재할 수 없습니다.", basis: "기재요령 p.87(현장점검 10-⑬)", fix: "해당 내용을 삭제하세요." },

  // ---- 특정 명칭 (대학·기관·상호·강사) ----
  { cat: "대학명", level: "위반", except: ["독서활동상황"],
    re: /[가-힣]{1,10}(?:대학교|대학원|과학기술원)|(?<![A-Za-z])(?:KAIST|POSTECH|UNIST|DGIST|GIST|MIT)(?![A-Za-z])|카이스트|포스텍|하버드|스탠퍼드|옥스퍼드|케임브리지|(?<![가-힣])(?:서울|연세|고려|성균관|한양|중앙|경희|이화여|서강|한국외|부산|경북|전남|충남|홍익|건국|동국|국민|숭실|인하|아주)대(?:학|생|병원)?(?=$|[^가-힣]|에|의|와|과|를|을|가|이|에서)/g,
    problem: "구체적인 특정 대학명은 기재할 수 없습니다(도서명·저자명에 포함된 경우 제외).", basis: B.p18, fix: "‘대학’ 또는 ‘학교 밖 교육기관(대학)’처럼 일반 명칭으로 바꾸세요." },
  { cat: "학교명", level: "위반", re: /OO(?:초등학교|중학교|고등학교|여자고등학교)/g,
    problem: "학교명이 적혀 있습니다(이 앱이 개인정보 보호를 위해 ‘OO’으로 가렸습니다). 재학 고교를 알 수 있는 내용은 기재할 수 없습니다.", basis: B.blind, fix: "원문에서 학교명을 ‘학교’ 등으로 바꾸세요." },
  { cat: "상호·서비스명", level: "위반", brands: true, except: ["독서활동상황"],
    problem: "구체적인 상호명·서비스명·기관명은 기재할 수 없습니다.", basis: B.p18 },
  { cat: "기관명", level: "확인", except: ["독서활동상황"],
    re: /[가-힣A-Za-z]{2,15}(?:연구원|연구소|재단|협회|학회|공단|공사|박물관|미술관|과학관|기념관|도서관|병원|센터)|㈜|\(주\)|주식회사/g,
    skip: (m) => /교육청|교육지원청|교육원|교육부|교육연구정보원|학생교육원|과학교육원|^(?:학교|교내|학급)|국사편찬|국립국제교육원|국립특수교육원|학술원/.test(m) || /^(?:연구원|연구소|센터|도서관)$/.test(m),
    problem: "구체적인 기관명(기구·단체·조직 포함)은 기재할 수 없습니다. 교육부·시도교육청·교육지원청과 그 소속기관만 예외입니다.", basis: B.p18,
    fix: "교육관련기관이 아니면 ‘지역 박물관’, ‘학교 밖 교육기관(지역사회기관)’처럼 일반 명칭으로 바꾸세요." },
  { cat: "강사·인물명", level: "확인", except: ["독서활동상황"],
    re: /(?<![가-힣])[가-힣]{3}\s?(?:교수|박사|작가|강사|변호사|기자|연구원)(?=님|의|가|이|를|와|과|에게|께서|로부터|\s|[,.])/g,
    skip: (m) => /^[가-힣]{2}[된한인의는운을던적들별과와외내]/.test(m) || /^(?:대학|현직|전문|초청|외부|담당|해당|유명|담임|교과)/.test(m),
    problem: "학생이 참여한 강의·교육활동의 강사명은 기재할 수 없습니다.", basis: B.p18, fix: "실명을 빼고 ‘외부 강사’, ‘대학 교수’처럼 일반 명칭으로 바꾸세요." },

  // ---- 출결 ----
  { cat: "질병명", level: "주의", only: ["출결상황"],
    re: /감기|독감|인플루엔자|장염|코로나|폐렴|우울|불안\s?장애|공황|ADHD|정신과|심리|수술|골절|맹장|천식|아토피|생리통|두통|복통|입원|암\s?치료|백혈병|당뇨|뇌전증|간질|결핵/g,
    problem: "개인정보를 보호할 필요가 있는 질병명은 출결 특기사항에 기재하지 않습니다.", basis: B.p47, fix: "‘질병’ 등으로 일반화하거나 학교 기준에 따라 사유만 간단히 적으세요." },
  { cat: "민감 정보", level: "주의", except: ["출결상황"], re: /우울증|불안\s?장애|공황\s?장애|ADHD|정신건강의학과|정신과\s?(?:진료|치료|상담|병원|의원|전문의|약)|자해|상담\s?치료/g,
    problem: "학생의 건강·심리 관련 민감 정보가 기재되어 있습니다.", basis: B.p47, fix: "꼭 필요한 내용인지 검토하고, 아니면 삭제하세요." },

  // ---- 학교 표현 규정 (어조·문체) ----
  { cat: "주관적 찬사", level: "주의", re: /매우\s?우수|탁월(?:함|한|하|히)|뛰어(?:남|난|나)|훌륭(?:함|한|하)|독보적|최고의|놀라운|완벽(?:한|함|히|하)|남다른|발군|압도적|비범|천부적/g,
    problem: "평가자의 감상이 담긴 주관적 찬사입니다. 관찰한 행동·전략·산출물을 동사로 적어야 합니다.", basis: B.style,
    fix: "형용사 대신 관찰된 행동으로 바꾸세요(예: ‘분석력이 뛰어남’ → ‘단락별 논지 전개 구조를 도식화함’)." },
  { cat: "주관적 평가", level: "확인", re: /(?<!매우\s?)우수(?:함|한|하며|하게|하고)/g,
    problem: "‘우수함’처럼 수준을 단정하는 표현입니다.", basis: B.style, fix: "수준 단정 대신 근거가 되는 행동을 적으세요." },
  { cat: "상투적 종결", level: "주의", re: /(?:발전|성장|활약|앞날)?(?:이|가)?\s?기대(?:됨|가\s?됨|되는\s?학생|된다)/g,
    problem: "미래를 예측하는 상투적 종결은 관찰자의 역할을 벗어납니다.", basis: B.style, fix: "‘~에 기여함’, ‘~로 이해를 심화함’처럼 관찰 사실로 끝내세요." },
  { cat: "직선적 부정 표현", level: "확인", re: /이해하지\s?못함|수준\s?이하|노력이\s?부족|불성실|참여하지\s?않음|소극적(?:임|이며|인)|게으름|산만함/g,
    problem: "비난의 어조로 읽힐 수 있는 직접적인 부정 표현입니다(행특의 부정적 특성은 구체적 행동으로 누가 기록 권장).", basis: B.style,
    fix: "사실은 유지하되 배움·성장의 과정으로 순화해 적으세요." },
];

const one = (re) => new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");

// 텍스트 → 점검 대상 항목 목록
export function inspectEntries(r) {
  const list = [];
  for (const a of r.attendance || []) list.push({ area: "출결상황", grade: a.grade, subject: "", text: a.text });
  for (const c of r.creative || []) if (c.text) list.push({ area: c.area, grade: c.grade, subject: "", text: c.text, hours: c.hours, hope: c.hope });
  for (const s of r.seteuk || []) list.push({ area: "세부능력및특기사항", grade: s.grade, subject: s.subject, text: s.text, kind: s.kind });
  for (const b of r.reading || []) list.push({ area: "독서활동상황", grade: b.grade, subject: "", text: b.text });
  for (const b of r.behavior || []) list.push({ area: "행동특성및종합의견", grade: b.grade, subject: "", text: b.text });
  if (!list.length && r.rawText) list.push({ area: "기타", grade: 0, subject: "", text: r.rawText });
  if (r.extraText) list.push({ area: "기타", grade: 0, subject: "기타 자료", text: r.extraText });
  return list;
}

// 사용자 지정 금지어: "원묵 => 학교" 또는 "원묵" (한 줄에 하나)
export function parseCustomTerms(text) {
  return String(text || "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => {
    const [term, to] = l.split(/\s*(?:=>|→|->)\s*/);
    return { term: term.trim(), to: (to || "").trim() };
  }).filter((t) => t.term.length >= 1);
}
export const DEFAULT_TERMS = "# 우리 학교를 알 수 있는 명칭 (학교명·축제명·별칭·시설명)\n# 형식: 금지어 => 바꿀 말\n원묵 => 학교\n묵향제 => 교내 축제\n향학당 => 자습실";

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ctx = (text, i, len, pad = 28) => (i > pad ? "…" : "") + text.slice(Math.max(0, i - pad), i + len + pad) + (i + len + pad < text.length ? "…" : "");
const neisBytes = (s) => [...s].reduce((n, ch) => n + (/[ㄱ-힝]/.test(ch) ? 3 : ch === "\n" ? 2 : 1), 0);
const norm = (s) => String(s || "").replace(/^\(\d학기\)/, "").replace(/[\s·ㆍ・]/g, "");

export function runRules(record, { customTerms = [] } = {}) {
  const items = [];
  const seen = new Set();
  const add = (e, o) => {
    const key = [e.area, e.grade, e.subject, o.category, o.quote].join("|");
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ id: `r${items.length + 1}`, source: "규칙", area: e.area, grade: e.grade, subject: e.subject || "", ...o });
  };
  readingSeen.clear();
  const entries = inspectEntries(record);

  for (const e of entries) {
    const t = e.text || "";
    const applies = (rule) => (!rule.only || rule.only.includes(e.area)) && !(rule.except || []).includes(e.area);
    for (const rule of RULES) {
      if (!applies(rule)) continue;
      const pairs = rule.brands ? BRANDS : [[rule.re, null]];
      for (const [re, to] of pairs) {
        for (const m of t.matchAll(one(re))) {
          const q = m[0].trim();
          if (!q || rule.skip?.(q, e)) continue;
          // 대학명 규칙이 '대학교'만 단독으로 잡는 경우 등 너무 짧은 일치는 건너뜀
          if (rule.cat === "대학명" && /^(?:대학교|대학원)$/.test(q)) continue;
          add(e, {
            level: rule.level, category: rule.cat, quote: q, context: ctx(t, m.index, m[0].length),
            problem: rule.problem, basis: rule.basis,
            fix: to ? `‘${q}’ → ‘${to}’` : typeof rule.fix === "function" ? rule.fix(q) : rule.fix,
          });
        }
      }
    }

    // 사용자 지정 금지어 (고교 블라인드 등)
    for (const { term, to } of customTerms) {
      for (const m of t.matchAll(new RegExp(escRe(term), "g"))) {
        add(e, { level: "위반", category: "사용자 지정 금지어", quote: m[0], context: ctx(t, m.index, m[0].length),
          problem: "선생님이 지정한 금지어입니다(학교를 알 수 있는 명칭 등).", basis: "사용자 지정 · " + B.blind, fix: to ? `‘${m[0]}’ → ‘${to}’` : "해당 표현을 삭제하거나 일반 명칭으로 바꾸세요." });
      }
    }

    if (e.area === "독서활동상황") {
      inspectReading(e, add);
      continue;
    }

    // 학교 표현 규정의 영문 약어 (AI → 인공지능 등)
    for (const [re, to] of EN_SCHOOL) {
      const m = t.match(re);
      if (m) add(e, { level: "확인", category: "학교 표현 규정(영문 약어)", quote: m[0], context: ctx(t, t.search(re), m[0].length),
        problem: `‘${m[0]}’은(는) 기재요령상 허용될 수 있으나 학교 표현 규정에서는 한글 표기를 권장합니다.`, basis: B.style, fix: `‘${m[0]}’ → ‘${to}’` });
    }

    // 영문 표기 (허용 목록 밖) — 항목당 한 건으로 모은다
    const flaggedBrand = new Set(items.filter((x) => x.area === e.area && x.grade === e.grade && x.subject === (e.subject || "")).map((x) => x.quote.toLowerCase()));
    const words = [...new Set((t.match(/[A-Za-z][A-Za-z0-9&\-]*[A-Za-z0-9]|(?<![A-Za-z])[A-Za-z](?=[0-9])/g) || []).map((w) => w.trim()))]
      .filter((w) => w.length >= 2 && !/^O+$/.test(w) && !EN_OK.has(w.toUpperCase()) && !/^(?:AI|IoT|IOT|R&D)$/.test(w) && !flaggedBrand.has(w.toLowerCase()));
    if (words.length) {
      add(e, { level: "확인", category: "영문 표기", quote: words.slice(0, 6).join(", ") + (words.length > 6 ? ` 외 ${words.length - 6}개` : ""), context: "",
        problem: "학교생활기록부는 한글로 입력하고, 외국인 성명·도서명·저자명·일반화된 명사(AI, SNS, PPT 등)·단위만 영문을 쓸 수 있습니다.", basis: B.p28,
        fix: "한글로 바꿀 수 있는 영문은 한글로 바꾸세요(전문 용어·도서명이라면 그대로 둬도 됩니다)." });
    }

    // 특수문자·문단 구분 기호 — 항목당 한 건
    const sym = [...new Set((t.replace(/\[[^\]]*삭제\]/g, "").match(/[①-⑳❶-❿●○■□▶▷◆◇★☆※♥♡◎▲△▼▽【】『』「」《》〈〉<>]|(?:^|\s)(?:\d{1,2}\)|[가나다라마바사아자차카타파하]\.|\(\d{1,2}\))(?=\s)/g) || []).map((x) => x.trim()))];
    if (sym.length) {
      const first = t.search(/[①-⑳❶-❿●○■□▶▷◆◇★☆※♥♡◎▲△▼▽【】『』「」《》〈〉<>]/);
      add(e, { level: "주의", category: "특수문자·문단 기호", quote: sym.join(" "), context: first >= 0 ? ctx(t, first, 1) : "",
        problem: "서술형 항목에는 특수문자와 문단 구분 기호(번호) 입력을 지양합니다. 도서는 ‘도서명(저자)’ 형식으로 적습니다.", basis: B.p30,
        fix: "기호를 지우고 문장으로 이어 쓰세요. 책 제목은 『』·<> 대신 작은따옴표로 ‘도서명(저자)’." });
    }

    // 명사형 종결 — '~다.'로 끝난 문장
    if (e.area !== "출결상황") {
      const ds = [...t.matchAll(/[^.!?]{0,30}[가-힣](?:다|요)\.(?=\s|$)/g)];
      if (ds.length) add(e, { level: "주의", category: "종결 어미", quote: ds[0][0].trim(), context: ds.length > 1 ? `이 항목에서 ${ds.length}곳` : "",
        problem: "서술형 문장은 명사형 종결 어미(~함, ~임, ~음)로 끝내야 합니다.", basis: B.p30, fix: "‘~하였다.’ → ‘~함.’처럼 명사형으로 바꾸세요." });
    }

    // 기계적으로 잡히는 문장 오류: 같은 단어 연속 반복, 마침표·쉼표 중복, 문장부호 앞 공백, 끝맺지 않은 마지막 문장
    for (const [re, label, fix] of [
      [/(?<![가-힣])([가-힣]{2,})\s+\1(?![가-힣])/g, "같은 단어 연속 반복", "반복된 단어 하나를 지우세요."],
      // 날짜 뒤 '2025.03.05.,' 같은 NEIS 표기는 오류가 아니므로 숫자 바로 뒤는 제외
      [/(?<!\d)[.,]{2,}|\s+[.,](?!\d)/g, "문장부호 오류", "중복된 문장부호나 문장부호 앞 공백을 지우세요."],
    ]) {
      for (const m of t.matchAll(re)) {
        // 작은따옴표 안(도서명·작품명)의 반복은 원래 제목일 수 있어 건너뜀
        if (label === "같은 단어 연속 반복" && (t.slice(0, m.index).match(/['‘’]/g) || []).length % 2 === 1) continue;
        add(e, { level: "주의", category: "오타·문장 오류", quote: m[0].trim() || m[0], context: ctx(t, m.index, m[0].length),
          problem: `${label}이(가) 있습니다.`, basis: "맞춤법·문장 부호 규정", fix });
      }
    }
    if (e.area !== "출결상황" && t.length > 20 && !/[.)』’'"]$/.test(t.trim())) add(e, { level: "확인", category: "오타·문장 오류", quote: t.trim().slice(-25), context: "",
      problem: "마지막 문장이 마침표로 끝나지 않았습니다(문장이 잘렸거나 PDF 추출 누락일 수 있음).", basis: B.p30, fix: "원본에서 문장이 끝까지 입력되었는지 확인하세요." });

    // 글자 수 (2026 기준)
    const max = MAX_CHARS[e.area];
    if (max) {
      const bytes = neisBytes(t);
      if (bytes > max * 3) add(e, { level: "확인", category: "글자 수", quote: `약 ${Math.ceil(bytes / 3)}자(${bytes}바이트)`, context: "",
        problem: `2026 기준 최대 ${max}자(${max * 3}바이트)를 넘는 것으로 보입니다. 이전 학년도 기록이면 당시 기준을, 1·2학년 공통과목은 1·2학기 합산 500자 기준을 확인하세요.`, basis: B.len,
        fix: "PDF 추출 과정에서 줄바꿈·공백이 달라질 수 있으니 NEIS 화면의 글자 수로 다시 확인하세요." });
    }

    // 개인별 세특
    if (e.area === "세부능력및특기사항" && /개인별/.test(e.subject)) add(e, { level: "확인", category: "개인별 세특", quote: e.text.slice(0, 40), context: "",
      problem: "개인별 세부능력 및 특기사항은 영재교육·발명교육·학교 밖 교육 등 정해진 경우에만 기재할 수 있습니다. 과목별 세특 글자 수 초과분을 옮겨 적을 수 없습니다.", basis: "기재요령 p.118·p.148(현장점검 11-④)",
      fix: "기재 범위에 해당하는 내용인지 확인하세요." });

    // 자율동아리: 학년당 1개, 동아리명 + 30자 이내 소개
    if (e.area === "동아리활동") {
      const n = (t.match(/자율\s?동아리/g) || []).length;
      if (n > 1) add(e, { level: "주의", category: "자율동아리", quote: `자율동아리 ${n}회 언급`, context: ctx(t, t.search(/자율\s?동아리/), 5),
        problem: "자율동아리는 학기 초 구성된 학년당 1개만, 동아리명(필요시 30자 이내 소개)만 기재합니다.", basis: "기재요령 p.84(현장점검 10-⑥)", fix: "학년당 1개, ‘(동아리명:자율동아리) 소개 30자 이내’ 형식인지 확인하세요." });
    }
    // 이수시간 0시간인데 사유가 없는 경우
    if (["자율활동", "동아리활동", "진로활동"].includes(e.area) && e.hours === 0 && !/활동\s?내용이\s?없음/.test(t)) add(e, { level: "확인", category: "이수시간 0시간", quote: "0시간", context: "",
      problem: "영역별 이수시간이 0시간이면 특기사항에 그 사유를 입력해야 합니다.", basis: "기재요령 p.83(현장점검 10-②)", fix: "예: ‘장기결석으로 활동 내용이 없음.’" });
  }

  // 세특 누락: 성적표에는 있는데 세특이 없는 과목
  const have = new Set((record.seteuk || []).map((s) => `${s.grade}|${norm(s.subject)}`));
  const missing = new Map();
  for (const g of record.grades || []) {
    const k = `${g.grade}|${norm(g.subject)}`;
    if (!g.subject || have.has(k) || missing.has(k)) continue;
    // 세특 과목명이 성적표 과목명을 포함하거나 반대인 경우(띄어쓰기·로마숫자 차이)는 있는 것으로 본다
    const near = [...have].some((h) => h.startsWith(g.grade + "|") && (h.includes(norm(g.subject)) || norm(g.subject).includes(h.split("|")[1])));
    if (!near) missing.set(k, g);
  }
  for (const g of missing.values()) {
    add({ area: "세부능력및특기사항", grade: g.grade, subject: g.subject }, { level: "확인", category: "세특 누락 의심", quote: g.subject, context: "",
      problem: "성적표에는 있지만 세부능력 및 특기사항을 찾지 못한 과목입니다. 세특은 모든 과목·모든 학생을 대상으로 입력합니다(수업 불참 시 사유 입력).", basis: "기재요령 p.117(현장점검 11-①)",
      fix: "PDF 추출 누락일 수 있으니 원본에서 확인하세요." });
  }

  const order = { 위반: 0, 주의: 1, 확인: 2 };
  const areaIdx = (a) => { const i = INSPECT_AREAS.indexOf(a); return i < 0 ? 99 : i; };
  return items.sort((a, b) => order[a.level] - order[b.level] || areaIdx(a.area) - areaIdx(b.area) || a.grade - b.grade);
}

// 독서활동상황: ‘도서명(저자)’ 형식만, 성향·감상 기재 불가, 같은 책 중복 확인
const readingSeen = new Map();
function inspectReading(e, add) {
  const t = e.text;
  if (/[『』「」《》〈〉<>“”"]/.test(t)) add(e, { level: "주의", category: "독서 기재 형식", quote: (t.match(/[『「《〈<“"][^』」》〉>”"]{0,30}[』」》〉>”"]?/) || [""])[0], context: ctx(t, t.search(/[『「《〈<“"]/), 10),
    problem: "독서활동상황은 ‘도서명(저자)’ 형식으로만 입력합니다.", basis: B.p157, fix: "겹낫표·꺾쇠·큰따옴표 대신 ‘도서명(저자)’ 형식으로 바꾸세요." });
  const prose = t.match(/[^,()]{4,}(?:함|임|음|됨|짐|하며|하고|였음|었음)(?=[.\s,]|$)/);
  if (prose) add(e, { level: "주의", category: "독서 성향·감상 기재", quote: prose[0].trim().slice(0, 50), context: "",
    problem: "독서활동상황에는 읽은 책의 제목과 저자만 기재하며, 독서 성향·감상 등은 기재하지 않습니다.", basis: B.p157, fix: "서술 문장을 지우고 ‘도서명(저자)’만 남기세요." });
  for (const m of t.matchAll(/([^,()]{2,60}?)\(([^()]{1,40})\)/g)) {
    const key = m[1].replace(/[\s'‘’]/g, "") + "|" + m[2].replace(/\s/g, "");
    const prev = readingSeen.get(key);
    if (prev && prev !== e.grade) add(e, { level: "확인", category: "독서 중복", quote: m[0].trim(), context: `${prev}학년에도 같은 책`,
      problem: "전체 학년 동안 같은 책을 중복 입력하려면 서로 다른 독서 증빙자료가 있어야 합니다.", basis: "기재요령 p.157(현장점검 12-③)", fix: "증빙자료가 다른지 확인하세요." });
    else readingSeen.set(key, e.grade);
  }
}
// 점검을 새로 돌릴 때마다 독서 중복 기록을 비운다
export function resetReadingMemo() { readingSeen.clear(); }
