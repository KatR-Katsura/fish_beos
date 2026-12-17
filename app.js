"use strict";

/* ==========================================================
   CẤU HÌNH — chỉ cần sửa ở đây
   ========================================================== */

// Dán URL "ứng dụng web" của Google Apps Script vào giữa hai dấu ngoặc kép.
// (Dạng: https://script.google.com/macros/s/xxxxxxxx/exec)
// Để nguyên "DÁN_URL_VÀO_ĐÂY" thì web vẫn chạy bình thường nhưng KHÔNG gửi bài về Sheet.
const SHEET_URL = "https://script.google.com/macros/s/AKfycbxpnWa1eHgHHsiGLcJih9ve_ZcI6WabdGRWoJc41fdZF-VrfaucSk27zl8nDnQQMKq6/exec";

// Danh sách file đề (nằm trong thư mục de/)
const DE_FILES = [1, 2, 3, 4, 5].map(i => `de/de${i}.json`);

// Cấu trúc đề ngẫu nhiên: số câu bốc cho từng phần (cloze luôn lấy nguyên 1 đoạn)
const RANDOM_COUNT = { arrange: 3, mcq: 14, rewrite: 10 };

// Tên hiển thị tiếng Việt của từng phần
const SECTION_LABEL = {
  arrange: "Sắp xếp câu",
  mcq: "Trắc nghiệm",
  cloze: "Điền từ vào đoạn văn",
  rewrite: "Viết lại câu",
};

/* ==========================================================
   TRẠNG THÁI
   ========================================================== */
let EXAMS = [];          // 5 đề gốc (đã chuẩn hóa)
let studentName = "";    // tên người làm
let current = null;      // đề đang làm
let answers = {};        // uid câu hỏi -> đáp án chọn ("A".."D") hoặc văn bản (rewrite)
let lastRandomSig = "";  // chữ ký đề ngẫu nhiên lần trước, để không ra trùng

const $app = () => document.getElementById("app");

/* ==========================================================
   TIỆN ÍCH
   ========================================================== */

// Tạo phần tử DOM. Dùng textContent nên nội dung đề không bao giờ bị hiểu là HTML.
function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  kids.flat().forEach(c => {
    if (c == null || c === false) return;
    n.append(c.nodeType ? c : document.createTextNode(c));
  });
  return n;
}

// Xáo trộn mảng (Fisher–Yates), trả về bản sao
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const clone = x => JSON.parse(JSON.stringify(x));
const normText = s => String(s).replace(/\s+/g, " ").trim().toLowerCase();
const deLabel = id => `Đề ${id}`;

/* ==========================================================
   NẠP VÀ CHUẨN HÓA DỮ LIỆU
   ========================================================== */

// Chuyển 1 file JSON thành đề chuẩn. Các trường note / answerSource / missing bị bỏ qua
// (đây là ghi chú nội bộ, không hiển thị cho người làm bài).
function normalizeExam(raw) {
  let uid = 0;
  const sections = raw.sections.map(sec => ({
    type: sec.type,
    instruction: sec.instruction || "",
    passage: sec.passage || null,
    questions: sec.questions.map(q => ({
      uid: "q" + uid++,
      num: q.n,
      type: sec.type,
      stem: q.stem,
      options: q.options || null,
      answer: q.answer,
      lead: q.lead || "",
      hint: q.hint || "",
      src: { de: raw.id, n: q.n },   // câu này gốc ở đề nào, số mấy
    })),
  }));
  const exam = { kind: "normal", id: raw.id, label: deLabel(raw.id), sections };

  // Nếu số câu bị trùng nhau trong 1 đề (vd. đề 5 đánh số câu viết lại từ 1) thì đánh lại 1..N
  const nums = exam.sections.flatMap(s => s.questions.map(q => q.num));
  if (new Set(nums).size !== nums.length) renumberExam(exam);
  return exam;
}

// Đánh số lại liên tục 1, 2, 3… Với phần cloze, đổi luôn số "(18)" trong đoạn văn
// và trong câu hỏi cho khớp. Chỉ đổi những số là số chỗ trống (nên "(1983)" không bị đụng tới).
function renumberExam(exam) {
  let n = 1;
  for (const sec of exam.sections) {
    // Số mới gán theo thứ tự câu (không dựa vào số cũ vì câu bốc từ nhiều đề có thể trùng số cũ)
    const oldNums = sec.questions.map(q => q.num);
    const newNums = sec.questions.map(() => n++);
    if (sec.type === "cloze") {
      // Trong 1 đoạn cloze, số cũ là duy nhất nên dùng bảng đổi số cũ -> mới được
      const map = new Map(oldNums.map((o, i) => [o, newNums[i]]));
      const swap = text => text.replace(/\((\d+)\)/g, (m, d) => map.has(+d) ? `(${map.get(+d)})` : m);
      sec.passage = swap(sec.passage);
      sec.questions.forEach(q => { q.stem = swap(q.stem); });
    }
    sec.questions.forEach((q, i) => { q.num = newNums[i]; });
  }
}

async function loadExams() {
  const raws = await Promise.all(DE_FILES.map(async url => {
    const res = await fetch(url, { cache: "no-cache" });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res.json();
  }));
  EXAMS = raws.map(normalizeExam);
}

/* ==========================================================
   ĐỀ NGẪU NHIÊN
   ========================================================== */

// Bốc k phần tử, không lấy 2 câu có cùng nội dung (phòng khi 2 đề gốc có câu giống hệt nhau)
function pickDistinct(items, k) {
  const out = [], seen = new Set();
  for (const it of shuffle(items)) {
    const key = normText(it.q.stem) + "|" + normText(JSON.stringify(it.q.options || it.q.answer));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(it);
    if (out.length === k) break;
  }
  if (out.length < k) throw new Error("Không đủ câu để bốc đề ngẫu nhiên");
  return out;
}

function buildRandomExam() {
  // Gom tất cả câu theo loại từ 5 đề gốc
  const pool = { arrange: [], mcq: [], rewrite: [] };
  const clozes = [];
  for (const ex of EXAMS) {
    for (const sec of ex.sections) {
      if (sec.type === "cloze") clozes.push({ ex, sec });
      else pool[sec.type].push(...sec.questions.map(q => ({ q, ex, sec })));
    }
  }

  let exam, sig, tries = 0;
  do {
    const arrange = pickDistinct(pool.arrange, RANDOM_COUNT.arrange);
    const mcq = pickDistinct(pool.mcq, RANDOM_COUNT.mcq);
    const rewrite = pickDistinct(pool.rewrite, RANDOM_COUNT.rewrite);
    const cz = clozes[Math.floor(Math.random() * clozes.length)];   // nguyên 1 đoạn + toàn bộ câu hỏi của nó

    // Dùng lời dặn của đề 1 cho các phần arrange / mcq / rewrite
    const base = EXAMS[0];
    const instr = t => base.sections.find(s => s.type === t).instruction;
    const part = (type, picks) => ({
      type, instruction: instr(type), passage: null,
      questions: picks.map(p => clone(p.q)),
    });

    exam = {
      kind: "random", id: "random", label: "Đề ngẫu nhiên",
      sections: [
        part("arrange", arrange),
        part("mcq", mcq),
        clone(cz.sec),
        part("rewrite", rewrite),
      ],
    };
    renumberExam(exam);

    // Cập nhật lời dặn cloze "from 18 to 22" cho đúng số mới
    const cs = exam.sections[2], qs = cs.questions;
    cs.instruction = cs.instruction.replace(/from\s+\d+\s+to\s+\d+/i, `from ${qs[0].num} to ${qs[qs.length - 1].num}`);

    // Chữ ký = tập các câu đã bốc; nếu trùng đề lần trước thì bốc lại
    sig = exam.sections.flatMap(s => s.questions.map(q => `${q.src.de}-${q.type}-${q.src.n}`)).sort().join(",");
    tries++;
  } while (sig === lastRandomSig && tries < 20);
  lastRandomSig = sig;
  return exam;
}

/* ==========================================================
   TIỆN ÍCH CHO ĐỀ ĐANG LÀM
   ========================================================== */
const allQuestions = ex => ex.sections.flatMap(s => s.questions);
const isAnswered = q => q.type === "rewrite" ? (answers[q.uid] || "").trim() !== "" : !!answers[q.uid];
const answeredCount = ex => allQuestions(ex).filter(isAnswered).length;

// Chuỗi hiển thị một đáp án trắc nghiệm, vd "C. was cooking"
const optText = (q, letter) => letter && q.options && q.options[letter] ? `${letter}. ${q.options[letter]}` : "";

// Chữ "câu hỏi gốc" dùng cho đề ngẫu nhiên, vd "Đề 3 - câu 24"
const srcText = q => `${deLabel(q.src.de)} - câu ${q.src.n}`;

/* ==========================================================
   HỘP THOẠI XÁC NHẬN (tự dựng)
   ========================================================== */
let modalReturnFocus = null;
function showModal({ title, body, actions }) {
  const m = document.getElementById("modal");
  document.getElementById("modal-title").textContent = title;
  const b = document.getElementById("modal-body");
  b.replaceChildren(...[].concat(body));
  const a = document.getElementById("modal-actions");
  a.replaceChildren(...actions.map(act => el("button", {
    class: "btn" + (act.ghost ? " ghost" : ""), type: "button",
    onclick: () => { closeModal(); act.onClick && act.onClick(); },
    text: act.label,
  })));
  modalReturnFocus = document.activeElement;
  m.hidden = false;
  document.body.classList.add("no-scroll");
  // Nút đầu tiên theo DOM là nút phụ (Quay lại) -> focus vào nút an toàn hơn
  const safe = actions.findIndex(x => x.ghost);
  a.children[safe >= 0 ? safe : 0].focus();
}
function closeModal() {
  document.getElementById("modal").hidden = true;
  document.body.classList.remove("no-scroll");
  if (modalReturnFocus && modalReturnFocus.focus) modalReturnFocus.focus();
}
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && !document.getElementById("modal").hidden) closeModal();
});
document.getElementById("modal").addEventListener("click", e => {
  if (e.target.id === "modal") closeModal();   // bấm ra ngoài = đóng
});

/* ==========================================================
   TRANG CHỦ
   ========================================================== */
function renderHome() {
  current = null; answers = {};
  const app = $app();
  app.replaceChildren();

  app.append(el("header", { class: "hero" },
    el("h1", { text: "Ôn đề Tiếng Anh 10" }),
    el("p", { class: "muted", text: "Đề ôn kiểm tra cuối học kỳ I" })));

  // Ô nhập tên (bắt buộc)
  const input = el("input", {
    type: "text", id: "name", placeholder: "Nhập họ và tên của bạn",
    autocomplete: "name", maxlength: "60", value: studentName,
    oninput: e => { studentName = e.target.value; errBox.hidden = true; },
  });
  const errBox = el("p", { class: "field-error", hidden: true, text: "Bạn cần nhập tên trước khi vào làm bài." });
  app.append(el("section", { class: "panel" }, el("label", { for: "name", text: "Họ và tên" }), input, errBox));

  const start = (kind, id) => {
    if (!studentName.trim()) {
      errBox.hidden = false; input.focus();
      input.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    startExam(kind, id);
  };

  // Thẻ đề ngẫu nhiên (nổi bật)
  app.append(el("button", { class: "card featured", type: "button", onclick: () => start("random") },
    el("div", { class: "card-title", text: "🎲 Đề ngẫu nhiên" }),
    el("div", { class: "card-meta",
      text: `Trộn câu từ cả 5 đề: ${RANDOM_COUNT.arrange} sắp xếp câu + ${RANDOM_COUNT.mcq} trắc nghiệm + 1 đoạn điền từ + ${RANDOM_COUNT.rewrite} viết lại. Mỗi lần bấm ra một đề mới.` })));

  // 5 thẻ đề thường
  app.append(el("h2", { class: "section-title", text: "Hoặc chọn đề có sẵn" }));
  app.append(el("div", { class: "grid" }, EXAMS.map(ex =>
    el("button", { class: "card", type: "button", onclick: () => start("normal", ex.id) },
      el("div", { class: "card-title", text: ex.label }),
      el("div", { class: "card-meta", text: `${allQuestions(ex).length} câu` })))));
  window.scrollTo(0, 0);
}

function renderLoadError(err) {
  $app().replaceChildren(
    el("header", { class: "hero" }, el("h1", { text: "Ôn đề Tiếng Anh 10" })),
    el("div", { class: "error-box" },
      el("h2", { text: "Không tải được dữ liệu đề" }),
      el("p", { text: "Trang này cần được mở qua GitHub Pages hoặc VS Code Live Server. Nếu bạn nhấp đúp mở thẳng file index.html trong máy thì trình duyệt sẽ chặn việc đọc các file đề." }),
      el("p", { style: "margin-top:8px", text: "Nếu đã mở đúng cách mà vẫn lỗi: kiểm tra thư mục de/ có đủ de1.json … de5.json (đúng chữ thường) rồi tải lại trang." }),
      el("small", { text: "Chi tiết lỗi: " + (err && err.message ? err.message : err) })));
}

/* ==========================================================
   LÀM BÀI
   ========================================================== */
function startExam(kind, id) {
  current = kind === "random" ? buildRandomExam() : EXAMS.find(e => e.id === id);
  answers = {};
  renderExam();
}

let $progressText, $progressBar;
function updateProgress() {
  const done = answeredCount(current), total = allQuestions(current).length;
  $progressText.textContent = `Đã làm ${done}/${total} câu`;
  $progressBar.style.width = (total ? done / total * 100 : 0) + "%";
}

// Dấu "(18) ____" trong đoạn văn được tô nổi bật
function renderPassage(sec) {
  const nums = new Set(sec.questions.map(q => String(q.num)));
  const box = el("div", { class: "passage pre" });
  let last = 0;
  const re = /\((\d+)\)(\s*_+)?/g;
  const text = sec.passage;
  let m;
  while ((m = re.exec(text))) {
    if (!nums.has(m[1])) continue;                  // "(1983)" không phải chỗ trống
    box.append(text.slice(last, m.index), el("span", { class: "blank", text: m[0] }));
    last = m.index + m[0].length;
  }
  box.append(text.slice(last));
  return box;
}

// Nút chọn đáp án A/B/C/D
function renderOptions(q) {
  const group = el("div", { class: "opts", role: "radiogroup", "aria-label": `Câu ${q.num}` });
  const btns = Object.entries(q.options).map(([letter, text]) => {
    const b = el("button", {
      class: "opt", type: "button", role: "radio",
      "aria-checked": answers[q.uid] === letter ? "true" : "false",
      onclick: () => {
        // Bấm lại đáp án đang chọn = bỏ chọn
        if (answers[q.uid] === letter) delete answers[q.uid]; else answers[q.uid] = letter;
        btns.forEach(x => x.setAttribute("aria-checked", answers[q.uid] === x.dataset.k ? "true" : "false"));
        updateProgress();
      },
    }, el("span", { class: "k", text: letter }), el("span", { class: "t", text: text }));
    b.dataset.k = letter;
    return b;
  });
  group.append(...btns);
  return group;
}

// Ô nhập câu viết lại (có "lead" ngay phía trước ô nhập)
function renderRewriteInput(q) {
  const ta = el("textarea", {
    rows: "2", spellcheck: "false", autocomplete: "off", autocapitalize: "off",
    "aria-label": `Trả lời câu ${q.num}`, value: answers[q.uid] || "",
    oninput: e => {
      answers[q.uid] = e.target.value;
      e.target.style.height = "auto";
      e.target.style.height = e.target.scrollHeight + "px";
      updateProgress();
    },
  });
  ta.value = answers[q.uid] || "";
  return el("div", { class: "rw-box" }, q.lead ? el("span", { class: "rw-lead", text: q.lead + " " }) : null, ta);
}

function renderQuestion(q) {
  const card = el("article", { class: "q", id: "q-" + q.uid });
  card.append(el("div", { class: "q-num", text: `Câu ${q.num}` }));

  if (q.type === "arrange") {
    // Mỗi câu a, b, c… nằm một dòng riêng
    card.append(el("div", { class: "q-stem arrange" },
      q.stem.split("\n").map(line => el("span", { class: "line", text: line }))));
  } else {
    card.append(el("div", { class: "q-stem pre", text: q.stem }));
  }

  if (q.type === "rewrite") {
    if (q.hint) card.append(el("p", { class: "muted", style: "margin-bottom:8px", text: "Gợi ý: " + q.hint }));
    card.append(renderRewriteInput(q));
  } else {
    card.append(renderOptions(q));
  }
  return card;
}

function renderExam() {
  const app = $app();
  app.replaceChildren();

  // Thanh trên cùng: tên, tiến độ
  $progressText = el("span", { class: "progress-text" });
  $progressBar = el("i");
  app.append(el("div", { class: "topbar" },
    el("div", { class: "topbar-row" },
      el("span", { class: "name", text: `${current.label} · ${studentName.trim()}` }),
      $progressText),
    el("div", { class: "bar" }, $progressBar)));

  app.append(el("div", {},
    el("button", { class: "linkbtn", type: "button", onclick: confirmLeave, text: "← Về trang chủ" })));

  current.sections.forEach((sec, i) => {
    const wrap = el("section", { class: "sec" });
    wrap.append(el("h2", { class: "sec-head" },
      `Phần ${i + 1} · ${SECTION_LABEL[sec.type] || sec.type}`,
      el("small", { text: sec.instruction })));
    if (sec.type === "cloze") wrap.append(renderPassage(sec));
    sec.questions.forEach(q => wrap.append(renderQuestion(q)));
    app.append(wrap);
  });

  app.append(el("div", { class: "submit-row" },
    el("button", { class: "btn block", type: "button", onclick: confirmSubmit, text: "Nộp bài" })));

  updateProgress();
  window.scrollTo(0, 0);
}

function confirmLeave() {
  showModal({
    title: "Thoát khỏi bài làm?",
    body: el("p", { text: "Nếu thoát bây giờ, các câu bạn đã làm sẽ bị mất." }),
    actions: [
      { label: "Tiếp tục làm bài", ghost: true },
      { label: "Thoát", onClick: renderHome },
    ],
  });
}

function confirmSubmit() {
  const missing = allQuestions(current).filter(q => !isAnswered(q)).map(q => q.num);
  const body = [];
  if (missing.length) {
    const shown = missing.length > 12 ? missing.slice(0, 12).join(", ") + ", …" : missing.join(", ");
    body.push(el("p", { class: "warn", text: `Bạn còn ${missing.length} câu chưa làm: câu ${shown}.` }));
    body.push(el("p", { text: "Nộp bài bây giờ thì những câu này tính là bỏ trống." }));
  } else {
    body.push(el("p", { text: "Bạn đã làm hết các câu. Nộp bài ngay chứ?" }));
  }
  body.push(el("p", { class: "muted", style: "margin-top:8px", text: "Sau khi nộp sẽ không sửa được nữa." }));
  showModal({
    title: "Nộp bài?",
    body,
    actions: [
      { label: "Quay lại làm tiếp", ghost: true },
      { label: "Nộp bài", onClick: submitExam },
    ],
  });
}

/* ==========================================================
   CHẤM ĐIỂM
   ========================================================== */

// Chấm các câu trắc nghiệm (arrange, mcq, cloze), mỗi câu đúng 1 điểm. Rewrite KHÔNG chấm.
function grade(ex) {
  const items = [];
  let score = 0, total = 0;
  for (const q of allQuestions(ex)) {
    if (q.type === "rewrite") continue;
    total++;
    const mine = answers[q.uid] || "";
    const ok = mine !== "" && mine.toUpperCase() === String(q.answer).trim().toUpperCase();
    if (ok) score++;
    items.push({ q, mine, ok });
  }
  return { score, total, items };
}

/* ==========================================================
   GỬI KẾT QUẢ VỀ GOOGLE SHEET
   ========================================================== */

// Tạo nội dung cột "Bài làm" — dễ đọc để thầy/cô chấm tay phần viết lại
function buildAnswerText(ex, result) {
  const L = [];
  if (ex.kind === "random") {
    L.push("ĐỀ NGẪU NHIÊN. Nguồn của từng câu ghi trong ngoặc vuông [Đề gốc - câu gốc].");
    L.push("");
  }
  const byUid = new Map(result.items.map(it => [it.q.uid, it]));
  ex.sections.forEach((sec, i) => {
    L.push(`=== Phần ${i + 1}: ${SECTION_LABEL[sec.type]} ===`);
    for (const q of sec.questions) {
      const tag = ex.kind === "random" ? ` [${srcText(q)}]` : "";
      if (q.type === "rewrite") {
        const mine = (answers[q.uid] || "").trim();
        L.push(`Câu ${q.num}${tag}`);
        L.push(`  Đề: ${q.stem}`);
        L.push(`  Bài làm: ${mine ? (q.lead ? q.lead + " " : "") + mine : "(bỏ trống)"}`);
        L.push(`  Đáp án tham khảo: ${q.answer}`);
      } else {
        const it = byUid.get(q.uid);
        const verdict = it.mine === "" ? `(bỏ trống, đáp án ${q.answer})`
          : it.ok ? "(đúng)" : `(sai, đáp án ${q.answer})`;
        L.push(`Câu ${q.num}${tag}: ${it.mine || "-"} ${verdict}`);
      }
    }
    L.push("");
  });
  return L.join("\n").trim();
}

async function sendToSheet(payload) {
  if (!SHEET_URL || SHEET_URL.includes("DÁN_URL")) {
    console.warn("Chưa dán SHEET_URL trong app.js nên bài làm không được gửi về Google Sheet.");
    return "disabled";
  }
  try {
    // no-cors + text/plain: tránh bị chặn CORS. Đổi lại, trình duyệt không đọc được phản hồi.
    await fetch(SHEET_URL, {
      method: "POST", mode: "no-cors",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
    });
    return "sent";
  } catch (e) {
    console.error(e);
    return "failed";
  }
}

/* ==========================================================
   NỘP BÀI VÀ TRANG KẾT QUẢ
   ========================================================== */
function submitExam() {
  const result = grade(current);
  const payload = {
    name: studentName.trim(),
    exam: current.label,
    score: result.score,
    total: result.total,
    answers: buildAnswerText(current, result),
  };
  renderResult(result);
  const status = document.getElementById("send-status");
  if (status) {
    // Tự động gửi ngay khi nộp, người làm không phải bấm gì thêm
    sendToSheet(payload).then(s => {
      if (s === "sent") { status.className = "send-status ok"; status.textContent = "✓ Đã gửi bài làm của bạn."; }
      else if (s === "failed") { status.className = "send-status fail"; status.textContent = "Chưa gửi được bài làm (có thể do mạng). Hãy báo cho giáo viên."; }
      else status.hidden = true;
    });
  }
}

function renderResult(result) {
  const app = $app();
  app.replaceChildren();

  app.append(el("div", { class: "score-hero" },
    el("div", { class: "who", text: `${studentName.trim()} · ${current.label}` }),
    el("div", { class: "big" }, String(result.score), el("small", { text: ` / ${result.total}` })),
    el("div", { text: "câu trắc nghiệm đúng (phần viết lại không tính điểm)" })));

  app.append(el("p", { id: "send-status", class: "send-status wait", text: "Đang gửi bài làm…" }));

  const byUid = new Map(result.items.map(it => [it.q.uid, it]));
  current.sections.forEach((sec, i) => {
    app.append(el("h2", { class: "section-title", text: `Phần ${i + 1} · ${SECTION_LABEL[sec.type]}` }));
    for (const q of sec.questions) {
      app.append(q.type === "rewrite" ? rewriteResult(q) : choiceResult(q, byUid.get(q.uid)));
    }
  });

  app.append(el("div", { class: "actions" },
    el("button", { class: "btn", type: "button", onclick: () => { answers = {}; renderExam(); }, text: "Làm lại" }),
    el("button", { class: "btn ghost", type: "button", onclick: renderHome, text: "Về trang chủ" })));
  window.scrollTo(0, 0);
}

// Kết quả 1 câu trắc nghiệm
function choiceResult(q, it) {
  const state = it.mine === "" ? "skip" : it.ok ? "ok" : "bad";
  const badge = { ok: "Đúng", bad: "Sai", skip: "Bỏ trống" }[state];
  const card = el("article", { class: `r-item ${state}` },
    el("div", { class: "r-head" }, `Câu ${q.num}`, el("span", { class: `badge ${state}`, text: badge })));

  if (q.type === "arrange") {
    card.append(el("details", { class: "r-more" }, el("summary", { text: "Xem lại đề" }),
      el("div", { class: "q-stem arrange", style: "margin-top:8px" },
        q.stem.split("\n").map(l => el("span", { class: "line", text: l })))));
  } else {
    card.append(el("div", { class: "r-stem pre", text: q.stem }));
  }
  if (!it.ok) {
    card.append(el("div", { class: "r-line mine wrong" }, el("b", { text: "Bạn chọn: " }),
      it.mine ? optText(q, it.mine) : "(chưa chọn)"));
  }
  card.append(el("div", { class: "r-line good" }, el("b", { text: "Đáp án đúng: " }), optText(q, String(q.answer).toUpperCase())));
  return card;
}

// Kết quả 1 câu viết lại: không chấm, chỉ đặt đáp án tham khảo cạnh bài làm
function rewriteResult(q) {
  const mine = (answers[q.uid] || "").trim();
  return el("article", { class: "r-item" },
    el("div", { class: "r-head" }, `Câu ${q.num}`, el("span", { class: "badge info", text: "Không tính điểm" })),
    el("div", { class: "r-stem pre", text: q.stem }),
    el("div", { class: "r-two" },
      el("div", { class: "r-col" }, el("span", { class: "lbl", text: "Bài làm của bạn" }),
        mine ? (q.lead ? q.lead + " " : "") + mine : "(bỏ trống)"),
      el("div", { class: "r-col ref" }, el("span", { class: "lbl", text: "Đáp án tham khảo" }), q.answer)));
}

/* ==========================================================
   KHỞI ĐỘNG
   ========================================================== */
loadExams().then(renderHome).catch(renderLoadError);
