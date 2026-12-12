const $ = id => document.getElementById(id);
const TARGET = 75;
let token = localStorage.getItem("attendalert_token") || "";
let currentUser = null, allStudents = [], meta = { subjects: [] };
let sort = { key: "name", dir: 1 }, roster = {}, intItems = [];
const COLORS = { Safe: "#159b72", Warning: "#d78a22", Critical: "#df555d" };

/* ---------- utilities ---------- */
const escapeHtml = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const initials = n => n.split(" ").map(x => x[0]).slice(0, 2).join("").toUpperCase();
const statusClass = r => r.toLowerCase().replace(" ", "-");
const badge = r => `<span class="status ${statusClass(r)}">${r}</span>`;
const isStaff = () => currentUser && currentUser.role !== "student";
const todayStr = () => new Date().toISOString().slice(0, 10);
const debounce = (fn, ms = 180) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
let toastTimer;
function showToast(msg) { const t = $("toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), 2800); }
function countUp(el, to, suffix = "") {
  const from = parseInt(el.textContent) || 0, start = performance.now();
  const step = now => { const p = Math.min(1, (now - start) / 600); el.textContent = Math.round(from + (to - from) * (1 - Math.pow(1 - p, 3))) + suffix; if (p < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
function animateBars(root = document) { requestAnimationFrame(() => requestAnimationFrame(() => root.querySelectorAll(".bar-fill[data-w]").forEach(b => b.style.width = b.dataset.w + "%"))); }
const barRow = (label, pct) => `<div class="bar-row"><span>${escapeHtml(label)}</span><div class="bar-track"><div class="bar-fill" data-w="${pct}"></div></div><b class="bar-value">${pct}%</b></div>`;
const skeleton = n => Array.from({ length: n }, () => `<div class="skeleton"></div>`).join("");

async function api(url, options = {}) {
  const res = await fetch(`/api${url}`, { ...options, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(options.headers || {}) } });
  if (res.status === 401 && url !== "/auth/login" && token) { logout(); showToast("Session expired — please sign in again."); throw new Error("Session expired."); }
  if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.message || "Something went wrong."); }
  return res;
}
const getJSON = async (url, opts) => (await api(url, opts)).json();

/* ---------- theme ---------- */
function setTheme(t) { document.documentElement.dataset.theme = t; localStorage.setItem("attendalert_theme", t); $("themeBtn").textContent = t === "dark" ? "☀️" : "🌙"; }
setTheme(localStorage.getItem("attendalert_theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
$("themeBtn").addEventListener("click", () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));

/* ---------- login ---------- */
$("rolePick").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  $("email").value = b.dataset.email; $("password").value = "Attend@123";
  [...$("rolePick").children].forEach(x => x.classList.toggle("on", x === b));
});
$("pwToggle").addEventListener("click", () => { $("password").type = $("password").type === "password" ? "text" : "password"; });
$("loginForm").addEventListener("submit", async e => {
  e.preventDefault(); $("loginError").textContent = ""; $("loginBtn").disabled = true;
  try {
    const r = await getJSON("/auth/login", { method: "POST", body: JSON.stringify({ email: $("email").value, password: $("password").value }) });
    token = r.token; localStorage.setItem("attendalert_token", token); currentUser = r.user; await enterApp();
  } catch (err) { $("loginError").textContent = err.message; }
  finally { $("loginBtn").disabled = false; }
});
$("logoutBtn").addEventListener("click", logout);
function logout() { token = ""; currentUser = null; localStorage.removeItem("attendalert_token"); $("appView").classList.add("hidden"); $("loginView").classList.remove("hidden"); closeModal(); }

async function enterApp() {
  $("loginView").classList.add("hidden"); $("appView").classList.remove("hidden");
  const hr = new Date().getHours(), greet = hr < 12 ? "Good morning" : hr < 17 ? "Good afternoon" : "Good evening";
  $("userName").textContent = currentUser.name; $("userRole").textContent = currentUser.role.toUpperCase(); $("avatar").textContent = initials(currentUser.name);
  $("welcomeTitle").textContent = `${greet}, ${currentUser.name.split(" ").slice(0, 2).join(" ")} 👋`;
  $("todayDate").textContent = new Date().toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  document.querySelectorAll(".mentor-only").forEach(el => el.classList.toggle("hidden", !isStaff()));
  document.querySelectorAll(".student-only").forEach(el => el.classList.toggle("hidden", isStaff()));
  $("attendanceDate").value = todayStr();
  ["totalStudents", "averageAttendance", "riskCount", "criticalCount"].forEach(id => $(id).textContent = "0");
  await Promise.all([loadStudents(), loadMeta()]);   // parallel requests = faster first paint
  await loadOverview();
  navigate(location.hash.slice(1) || "overview", true);
}
async function loadMeta() { meta = await getJSON("/meta"); $("subjectList").innerHTML = meta.subjects.map(s => `<option value="${escapeHtml(s)}">`).join(""); }

/* ---------- navigation ---------- */
const PAGES = ["overview", "students", "attendance", "analytics", "interventions", "emails", "import"];
function navigate(page, silent) {
  if (!PAGES.includes(page) || (page !== "overview" && page !== "students" && !isStaff())) page = "overview";
  document.querySelectorAll(".page").forEach(p => p.classList.add("hidden"));
  $(`page-${page}`).classList.remove("hidden");
  document.querySelectorAll(".nav-item").forEach(b => b.classList.toggle("active", b.dataset.page === page));
  $("pageName").textContent = page.charAt(0).toUpperCase() + page.slice(1);
  if (!silent) history.replaceState(null, "", "#" + page);
  if (page === "analytics") loadAnalytics();
  if (page === "interventions") loadInterventions();
  if (page === "attendance") loadRoster();
  if (page === "emails") loadEmails();
  if (page === "import") updateImportHelp();
  scrollTo({ top: 0 });
}
document.querySelectorAll(".nav-item").forEach(b => b.addEventListener("click", () => navigate(b.dataset.page)));
document.querySelectorAll("[data-goto]").forEach(b => b.addEventListener("click", () => navigate(b.dataset.goto)));
let gPressed = 0;
addEventListener("keydown", e => {
  if (!currentUser || e.metaKey || e.ctrlKey || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) { if (e.key === "Escape") closeModal(); return; }
  if (e.key === "Escape") closeModal();
  if (e.key === "/") { e.preventDefault(); navigate("students"); $("studentSearch").focus(); }
  if (e.key.toLowerCase() === "g") { gPressed = Date.now(); return; }
  if (Date.now() - gPressed < 1200) { const k = { o: "overview", s: "students", m: "attendance", a: "analytics", i: "interventions", e: "emails", u: "import" }[e.key.toLowerCase()]; if (k) navigate(k); gPressed = 0; }
});

/* ---------- overview ---------- */
async function loadOverview() {
  $("subjectChart").innerHTML = skeleton(4);
  const [data, alerts] = await Promise.all([getJSON("/dashboard"), isStaff() ? getJSON("/alerts") : Promise.resolve({ alerts: [] })]);
  const s = data.stats, n = s.totalStudents;
  countUp($("totalStudents"), n); countUp($("averageAttendance"), s.average, "%"); countUp($("riskCount"), s.atRisk + s.critical); countUp($("criticalCount"), s.critical);
  $("safeCount").textContent = s.safe; $("atRiskCount").textContent = s.atRisk; $("criticalLegend").textContent = s.critical;
  const safePct = n ? s.safe / n * 100 : 0, riskPct = n ? s.atRisk / n * 100 : 0;
  $("safePercent").textContent = `${Math.round(safePct)}%`;
  $("riskDonut").style.background = `conic-gradient(#159b72 0 ${safePct}%,#e7a43e ${safePct}% ${safePct + riskPct}%,#df555d ${safePct + riskPct}% 100%)`;
  $("subjectChart").innerHTML = data.subjects.length ? data.subjects.map(x => barRow(x.subject, x.percentage)).join("") : "<p class='muted'>No subject data yet.</p>";
  animateBars($("subjectChart"));
  $("trendChart").innerHTML = trendSvg(data.trend);
  const bn = $("banner");
  if (isStaff()) {
    bn.className = s.critical ? "banner crit" : s.atRisk ? "banner warn" : "banner ok";
    bn.innerHTML = s.critical ? `<span>🚨 <b>${s.critical} student${s.critical > 1 ? "s" : ""} in Critical shortage (&lt;65%)</b> — they risk exam detention. ${s.atRisk} more in Warning.</span><button class="btn ghost" id="bannerBtn">Review critical →</button>`
      : s.atRisk ? `<span>⚠️ <b>${s.atRisk} student${s.atRisk > 1 ? "s" : ""} in Warning (65–74%)</b> — act now before they turn Critical.</span>` : `<span>🎉 <b>Everyone is at or above ${TARGET}%.</b></span>`;
    const bb = $("bannerBtn"); if (bb) bb.onclick = () => { navigate("students"); $("riskFilter").value = "Critical"; renderStudents(); };
  } else if (allStudents[0]) {
    const me = allStudents[0];
    bn.className = "banner " + (me.risk === "Critical" ? "crit" : me.risk === "Warning" ? "warn" : "ok");
    bn.innerHTML = me.need > 0 ? `<span>${me.risk === "Critical" ? "🚨" : "⚠️"} <b>Attendance shortage: ${me.percentage}% (${me.risk}).</b> Attend the next <b>${me.need}</b> classes in a row to reach ${TARGET}%.</span>` : `<span>✅ <b>You're on track at ${me.percentage}%.</b> You can still miss ${me.canSkip} classes safely.</span>`;
  }

  if (isStaff()) {
    const a = alerts.alerts;
    $("alertList").innerHTML = a.length ? a.slice(0, 6).map(x => `<div class="alert-item" data-id="${x.id}"><span class="mini-avatar">${initials(x.name)}</span><div class="grow"><b>${escapeHtml(x.name)}</b><small>${x.percentage}% · attend next ${x.need} classes${x.weak.length ? " · weakest: " + x.weak.map(w => `${escapeHtml(w.subject)} ${w.percentage}% (needs ${w.need})`).join(", ") : ""}</small></div>${x.followedUp ? '<span class="tag">Followed up</span>' : `<button class="btn ghost" data-note="${x.id}">+ Note</button>`}<button class="btn ghost" data-mail="${x.id}" title="Send simulated alert email">✉</button>${badge(x.risk)}</div>`).join("") : `<div class="empty">🎉 Everyone is above ${TARGET}%.</div>`;
    const navBadge = $("navBadge"), pending = a.filter(x => !x.followedUp).length;
    navBadge.textContent = pending; navBadge.classList.toggle("hidden", !pending);
    const sorted = [...allStudents].sort((x, y) => x.percentage - y.percentage).slice(0, 5);
    $("watchTable").innerHTML = sorted.map(rowHtml).join("") || `<tr><td colspan="5">No student records found.</td></tr>`;
  } else {
    $("recentList").innerHTML = data.recent.map(r => `<div class="alert-item"><div class="grow"><b>${escapeHtml(r.subject)}</b><small>${r.date}</small></div><span class="status ${r.status === "Absent" ? "critical" : r.status === "Late" ? "warning" : "safe"}">${r.status}</span></div>`).join("") || `<div class="empty">No records yet.</div>`;
    if (allStudents[0]) { const d = await getJSON(`/students/${allStudents[0].id}`); $("myPanel").innerHTML = profileHtml(d); wireProfile($("myPanel"), d); }
  }
}
function trendSvg(t) {
  if (t.length < 2) return "<p class='muted'>Not enough sessions yet.</p>";
  const W = 560, H = 170, L = 30, B = 22, T = 10, x = i => L + i * (W - L - 8) / (t.length - 1), y = v => T + (100 - v) / 100 * (H - T - B);
  const pts = t.map((p, i) => `${x(i).toFixed(1)},${y(p.percentage).toFixed(1)}`), area = `M${x(0)},${H - B} L${pts.join(" L")} L${x(t.length - 1)},${H - B}Z`;
  return `<div class="trend"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Attendance trend"><defs><linearGradient id="tg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6547d8" stop-opacity=".25"/><stop offset="1" stop-color="#6547d8" stop-opacity="0"/></linearGradient></defs>
  ${[0, 50, 100].map(v => `<line x1="${L}" x2="${W - 8}" y1="${y(v)}" y2="${y(v)}" stroke="#8881" /><text x="0" y="${y(v) + 3}">${v}</text>`).join("")}
  <line x1="${L}" x2="${W - 8}" y1="${y(TARGET)}" y2="${y(TARGET)}" stroke="#159b72" stroke-dasharray="4 4" opacity=".7"/><text x="${W - 40}" y="${y(TARGET) - 4}" style="fill:#159b72">75% goal</text>
  <path d="${area}" fill="url(#tg)"/><polyline class="line" points="${pts.join(" ")}"/>
  ${t.map((p, i) => `<circle cx="${x(i)}" cy="${y(p.percentage)}" r="3.5" fill="#6547d8"><title>${p.date}: ${p.percentage}%</title></circle>`).join("")}
  <text x="${L}" y="${H - 5}">${t[0].date.slice(5)}</text><text x="${W - 40}" y="${H - 5}">${t[t.length - 1].date.slice(5)}</text></svg></div>`;
}
document.addEventListener("click", async e => {
  const m = e.target.closest("[data-mail]");
  if (m) { e.stopPropagation(); try { const r = await getJSON(`/alerts/${m.dataset.mail}/email`, { method: "POST" }); showToast(r.message); } catch (err) { showToast(err.message); } return; }
  const n = e.target.closest("[data-note]"); if (n) { navigate("interventions"); $("interventionStudent").value = n.dataset.note; $("interventionNote").focus(); }
});

/* ---------- students ---------- */
async function loadStudents() {
  allStudents = (await getJSON("/students")).students; renderStudents();
  const opts = allStudents.map(s => `<option value="${s.id}">${escapeHtml(s.name)} — ${escapeHtml(s.roll_no)}</option>`).join("");
  $("interventionStudent").innerHTML = opts;
}
const rowHtml = s => `<tr data-id="${s.id}"><td><div class="student-cell"><span class="mini-avatar">${initials(s.name)}</span>${escapeHtml(s.name)}</div></td><td>${escapeHtml(s.roll_no)}</td><td>${escapeHtml(s.department)}</td><td class="percent-cell">${s.percentage}%<span class="mini-bar"><i style="width:${s.percentage}%;background:${COLORS[s.risk]}"></i></span></td><td>${badge(s.risk)}</td></tr>`;
function renderStudents() {
  const q = $("studentSearch").value.toLowerCase().trim(), risk = $("riskFilter").value;
  const rank = { Critical: 0, "Warning": 1, Safe: 2 };
  const list = allStudents.filter(s => `${s.name} ${s.roll_no} ${s.department}`.toLowerCase().includes(q) && (risk === "all" || s.risk === risk))
    .sort((a, b) => { const k = sort.key, av = k === "risk" ? rank[a.risk] : a[k], bv = k === "risk" ? rank[b.risk] : b[k]; return (av > bv ? 1 : av < bv ? -1 : 0) * sort.dir; });
  $("studentsTable").innerHTML = list.map(s => `<tr data-id="${s.id}"><td><div class="student-cell"><span class="mini-avatar">${initials(s.name)}</span>${escapeHtml(s.name)}</div></td><td>${escapeHtml(s.roll_no)}</td><td>${escapeHtml(s.department)}</td><td>${s.year}</td><td class="percent-cell">${s.percentage}%<span class="mini-bar"><i style="width:${s.percentage}%;background:${COLORS[s.risk]}"></i></span></td><td>${badge(s.risk)}</td></tr>`).join("") || `<tr><td colspan="6" class="empty">No matching students.</td></tr>`;
  $("studentCount").textContent = `${list.length} of ${allStudents.length} students`;
  document.querySelectorAll("th[data-sort] i").forEach(i => i.textContent = i.parentElement.dataset.sort === sort.key ? (sort.dir > 0 ? "▲" : "▼") : "");
}
$("studentSearch").addEventListener("input", debounce(renderStudents)); $("riskFilter").addEventListener("change", renderStudents);
document.querySelector("th[data-sort]").closest("thead").addEventListener("click", e => {
  const th = e.target.closest("th[data-sort]"); if (!th) return;
  sort = { key: th.dataset.sort, dir: sort.key === th.dataset.sort ? -sort.dir : 1 }; renderStudents();
});
document.addEventListener("click", e => { const tr = e.target.closest("table.clickable tbody tr[data-id], #watchTable tr[data-id]"); if (tr) openProfile(tr.dataset.id); });
$("watchTable").closest("table").classList.add("clickable");

$("exportBtn").addEventListener("click", async () => {
  try {
    const blob = await (await api("/export/students.csv")).blob(), a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = `attendance-report-${todayStr()}.csv`; a.click(); URL.revokeObjectURL(a.href); showToast("Report downloaded");
  } catch (err) { showToast(err.message); }
});

/* ---------- profile modal / recovery planner / what-if ---------- */
function ringSvg(pct, risk) { const C = 2 * Math.PI * 50; return `<div class="ring"><svg width="118" height="118" viewBox="0 0 118 118"><circle class="bg" cx="59" cy="59" r="50"/><circle class="fg" cx="59" cy="59" r="50" stroke="${COLORS[risk]}" stroke-dasharray="${C}" stroke-dashoffset="${C}" data-off="${C * (1 - pct / 100)}"/></svg><b>${pct}%</b></div>`; }
function profileHtml(d) {
  const s = d.student;
  const plan = s.need > 0 ? `<div class="plan bad">📈 <b>Recovery plan:</b> attend the next <b>${s.need}</b> classes in a row to reach ${TARGET}%.${s.risk === "Critical" ? " Immediate mentor follow-up is recommended." : ""}</div>`
    : `<div class="plan ok">✅ <b>On track.</b> You can still miss up to <b>${s.canSkip}</b> classes and stay at ${TARGET}% or above.</div>`;
  return `<div class="profile-head">${ringSvg(s.percentage, s.risk)}<div><h2>${escapeHtml(s.name)}</h2><p class="muted">${escapeHtml(s.roll_no)} · ${escapeHtml(s.department)} · Year ${s.year}<br>${s.present} present of ${s.total} classes</p>${badge(s.risk)}</div></div>${plan}
  <div class="sec-title">Subject-wise attendance</div><div class="table-wrap"><table class="sub-table"><thead><tr><th>SUBJECT</th><th>ATTENDED</th><th>%</th><th>STATUS</th><th>RECOVERY</th></tr></thead><tbody>${d.subjects.map(x => `<tr><td><b>${escapeHtml(x.subject)}</b></td><td>${x.present}/${x.total}</td><td class="percent-cell">${x.percentage}%</td><td>${badge(x.risk)}</td><td>${x.need > 0 ? `attend next <b>${x.need}</b>` : `can miss ${x.canSkip}`}</td></tr>`).join("")}</tbody></table></div>
  <div class="sim"><h4>🔮 What-if simulator</h4><p class="muted">See how your overall percentage changes over the coming classes.</p>
   <div class="sim-row"><label>Classes I will attend<input type="number" min="0" max="200" value="5" data-sim="a"></label><label>Classes I will miss<input type="number" min="0" max="200" value="2" data-sim="m"></label><div class="sim-out" data-sim-out></div></div></div>
  <div class="sec-title">Last 20 sessions</div><div class="hist">${d.history.map(h => `<span class="${h.status[0]}" title="${h.date}">${escapeHtml(h.subject.slice(0, 4))} ${h.date.slice(5)}</span>`).join("") || "<span>No records</span>"}</div>
  ${d.interventions.length ? `<div class="sec-title">Mentor notes</div><div class="intervention-list">${d.interventions.map(i => `<div class="intervention-item"><div class="int-top"><b>${escapeHtml(i.status)}</b></div><p>${escapeHtml(i.note)}</p></div>`).join("")}</div>` : ""}`;
}
function wireProfile(root, d) {
  const s = d.student, a = root.querySelector("[data-sim=a]"), m = root.querySelector("[data-sim=m]"), out = root.querySelector("[data-sim-out]");
  const calc = () => {
    const A = Math.max(0, +a.value || 0), M = Math.max(0, +m.value || 0), total = s.total + A + M, pct = total ? (s.present + A) / total * 100 : 0;
    const risk = pct < 65 ? "Critical" : pct < 75 ? "Warning" : "Safe", diff = pct - s.percentage;
    out.innerHTML = `Projected: <b style="color:${COLORS[risk]}">${pct.toFixed(1)}%</b> <span class="muted">(${diff >= 0 ? "▲" : "▼"} ${Math.abs(diff).toFixed(1)}) · ${risk}</span>`;
  };
  a.addEventListener("input", calc); m.addEventListener("input", calc); calc();
  requestAnimationFrame(() => requestAnimationFrame(() => { const fg = root.querySelector(".ring .fg"); if (fg) fg.style.strokeDashoffset = fg.dataset.off; }));
  animateBars(root);
}
async function openProfile(id) {
  $("modal").classList.remove("hidden"); $("modalBody").innerHTML = skeleton(8);
  try { const d = await getJSON(`/students/${id}`); $("modalBody").innerHTML = profileHtml(d); wireProfile($("modalBody"), d); }
  catch (err) { closeModal(); showToast(err.message); }
}
function closeModal() { $("modal").classList.add("hidden"); }
$("modalClose").addEventListener("click", closeModal);
$("modal").addEventListener("click", e => { if (e.target === $("modal")) closeModal(); });

/* ---------- bulk attendance ---------- */
async function loadRoster() {
  if (!isStaff()) return;
  const subject = $("attendanceSubject").value.trim(), date = $("attendanceDate").value;
  roster = Object.fromEntries(allStudents.map(s => [s.id, "Present"]));
  if (subject.length >= 2 && date) {
    try { const { marks } = await getJSON(`/attendance/session?subject=${encodeURIComponent(subject)}&date=${date}`); Object.assign(roster, marks); $("attendanceMessage").textContent = Object.keys(marks).length ? "Existing session loaded — saving will correct it." : ""; $("attendanceMessage").style.color = "#788397"; } catch { /* keep defaults */ }
  }
  renderRoster();
}
function renderRoster() {
  $("roster").innerHTML = allStudents.map(s => { const st = roster[s.id] || "Present"; return `<div class="roster-row ${st === "Absent" ? "absent" : ""}" data-id="${s.id}"><span class="mini-avatar">${initials(s.name)}</span><div class="meta"><b>${escapeHtml(s.name)}</b><small>${escapeHtml(s.roll_no)} · currently ${s.percentage}%</small></div><div class="seg"><button type="button" class="seg-btn p ${st === "Present" ? "on" : ""}" data-st="Present">Present</button><button type="button" class="seg-btn l ${st === "Late" ? "on" : ""}" data-st="Late">Late</button><button type="button" class="seg-btn a ${st === "Absent" ? "on" : ""}" data-st="Absent">Absent</button></div></div>`; }).join("");
  const vals = allStudents.map(s => roster[s.id] || "Present"), p = vals.filter(v => v === "Present").length, l = vals.filter(v => v === "Late").length, n = allStudents.length;
  $("rosterSummary").innerHTML = `<span class="chip">${n} students</span><span class="chip g">${p} present</span><span class="chip a">${l} late</span><span class="chip r">${n - p - l} absent</span><span class="chip">${n ? Math.round((p + l) / n * 100) : 0}% turnout</span>`;
}
$("roster").addEventListener("click", e => { const b = e.target.closest(".seg-btn"); if (!b) return; roster[b.closest(".roster-row").dataset.id] = b.dataset.st; renderRoster(); });
$("allPresent").addEventListener("click", () => { allStudents.forEach(s => roster[s.id] = "Present"); renderRoster(); });
$("allAbsent").addEventListener("click", () => { allStudents.forEach(s => roster[s.id] = "Absent"); renderRoster(); });
$("attendanceSubject").addEventListener("change", loadRoster); $("attendanceDate").addEventListener("change", loadRoster);
$("saveRoster").addEventListener("click", async () => {
  const btn = $("saveRoster"); btn.disabled = true; $("attendanceMessage").textContent = "";
  try {
    const r = await getJSON("/attendance/bulk", { method: "POST", body: JSON.stringify({ subject: $("attendanceSubject").value, date: $("attendanceDate").value, records: allStudents.map(s => ({ studentId: s.id, status: roster[s.id] || "Present" })) }) });
    $("attendanceMessage").textContent = r.message; $("attendanceMessage").style.color = "#159b72"; showToast(r.alertsQueued ? `Saved ✓ — ${r.alertsQueued} critical alert email(s) queued` : "Attendance saved ✓");
    await Promise.all([loadStudents(), loadMeta()]); await loadOverview(); renderRoster(); if (r.alertsQueued) loadEmails();
  } catch (err) { $("attendanceMessage").textContent = err.message; $("attendanceMessage").style.color = "#df555d"; }
  finally { btn.disabled = false; }
});

/* ---------- analytics ---------- */
async function loadAnalytics() {
  $("departmentChart").innerHTML = skeleton(4);
  try {
    const d = await getJSON("/analytics");
    $("departmentChart").innerHTML = d.departments.map(x => barRow(`${x.department} (${x.students})`, x.percentage)).join("");
    $("yearChart").innerHTML = d.years.map(x => barRow(`Year ${x.year} (${x.students})`, x.percentage)).join("");
    $("analyticsSubjects").innerHTML = d.subjects.map(x => `<div class="analytics-item"><div><span>${escapeHtml(x.subject)}</span><b>${x.percentage}%</b></div><div class="bar-track"><div class="bar-fill" data-w="${x.percentage}"></div></div></div>`).join("") || "<p class='muted'>No subject data yet.</p>";
    $("topList").innerHTML = d.top.map((t, i) => `<div class="alert-item"><span class="mini-avatar">${["🥇", "🥈", "🥉"][i]}</span><div class="grow"><b>${escapeHtml(t.name)}</b><small>${escapeHtml(t.department)}</small></div><span class="tag">${t.percentage}%</span></div>`).join("");
    animateBars($("page-analytics"));
  } catch (err) { showToast(err.message); }
}

/* ---------- interventions ---------- */
$("interventionNote").addEventListener("input", () => $("noteCount").textContent = `${$("interventionNote").value.length} / 500`);
$("interventionForm").addEventListener("submit", async e => {
  e.preventDefault(); $("interventionMessage").textContent = "";
  try {
    const r = await getJSON("/interventions", { method: "POST", body: JSON.stringify({ studentId: Number($("interventionStudent").value), note: $("interventionNote").value }) });
    $("interventionMessage").textContent = r.message; $("interventionMessage").style.color = "#159b72"; $("interventionNote").value = ""; $("noteCount").textContent = "0 / 500";
    await Promise.all([loadInterventions(), loadOverview()]); showToast("Intervention recorded");
  } catch (err) { $("interventionMessage").textContent = err.message; $("interventionMessage").style.color = "#df555d"; }
});
async function loadInterventions() {
  try { intItems = (await getJSON("/interventions")).interventions; renderInterventions(); } catch (err) { showToast(err.message); }
}
function renderInterventions() {
  const f = $("intFilter").value, list = intItems.filter(i => f === "all" || i.status === f);
  $("interventionList").innerHTML = list.map(i => `<div class="intervention-item"><div class="int-top"><b>${escapeHtml(i.student)}</b><select class="mini-select" data-int="${i.id}">${["Open", "In Progress", "Resolved"].map(s => `<option ${s === i.status ? "selected" : ""}>${s}</option>`).join("")}</select></div><p>${escapeHtml(i.note)}</p><small>${new Date(i.created_at.replace(" ", "T") + "Z").toLocaleString()}</small></div>`).join("") || "<p class='muted'>Nothing here yet.</p>";
}
$("intFilter").addEventListener("change", renderInterventions);
$("interventionList").addEventListener("change", async e => {
  const sel = e.target.closest("[data-int]"); if (!sel) return;
  try { const r = await getJSON(`/interventions/${sel.dataset.int}`, { method: "PATCH", body: JSON.stringify({ status: sel.value }) }); showToast(r.message); await loadInterventions(); loadOverview(); }
  catch (err) { showToast(err.message); }
});

/* ---------- email outbox ---------- */
async function loadEmails() {
  $("emailList").innerHTML = skeleton(4);
  try {
    const { emails } = await getJSON("/emails");
    $("emailList").innerHTML = emails.length ? emails.map(m => `<details class="email"><summary><span class="tag sim">SIMULATED</span><b>${escapeHtml(m.subject)}</b><small>${m.kind === "auto" ? "auto" : "manual"} · ${new Date(m.created_at.replace(" ", "T") + "Z").toLocaleString()}</small></summary><div class="email-body"><p class="muted">To: ${escapeHtml(m.to_email)}${m.cc_email ? " · Cc: " + escapeHtml(m.cc_email) : ""}</p><pre>${escapeHtml(m.body)}</pre></div></details>`).join("")
      : `<div class="panel empty">No alert emails yet. Mark a student absent until they fall below 65%, or click ✉ on the Needs attention list.</div>`;
  } catch (err) { showToast(err.message); }
}

/* ---------- CSV import ---------- */
const IMPORT_INFO = {
  attendance: { help: "Columns: roll_no, subject, date (YYYY-MM-DD), status (Present / Absent / Late — also P, A, L, 1, 0 for biometric exports).", sample: "roll_no,subject,date,status\nCSE1101,Data Structures,2025-01-06,Present\nCSE1101,Physics,2025-01-06,Late\nIT3102,DBMS,2025-01-06,Absent\n" },
  roster: { help: "Columns: name, roll_no, department, year (+ optional email, parent_email). Existing roll numbers are skipped.", sample: "name,roll_no,department,year,email,parent_email\nTest Student,CSE1999,CSE,1,test@college.edu,parent.test@gmail.com\n" }
};
const updateImportHelp = () => { $("importHelp").textContent = IMPORT_INFO[$("importType").value].help; $("importText").placeholder = IMPORT_INFO[$("importType").value].sample.split("\n")[0]; };
$("importType").addEventListener("change", updateImportHelp);
$("importFile").addEventListener("change", async () => { const f = $("importFile").files[0]; if (f) $("importText").value = await f.text(); });
$("sampleBtn").addEventListener("click", () => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([IMPORT_INFO[$("importType").value].sample], { type: "text/csv" })); a.download = `sample-${$("importType").value}.csv`; a.click(); URL.revokeObjectURL(a.href); });
$("importForm").addEventListener("submit", async e => {
  e.preventDefault(); const btn = $("importBtn"), out = $("importResult"); btn.disabled = true; out.innerHTML = "";
  try {
    const r = await getJSON(`/import/${$("importType").value}`, { method: "POST", body: JSON.stringify({ csv: $("importText").value }) });
    out.innerHTML = `<div class="plan ok">✅ ${escapeHtml(r.message)}</div>` + (r.errors.length ? `<div class="plan bad"><b>Rejected rows</b><br>${r.errors.map(escapeHtml).join("<br>")}</div>` : "");
    showToast("Import complete"); await Promise.all([loadStudents(), loadMeta()]); loadOverview();
  } catch (err) { out.innerHTML = `<div class="plan bad">❌ ${escapeHtml(err.message)}</div>`; }
  finally { btn.disabled = false; }
});

/* ---------- boot ---------- */
(async () => {
  if (!token) return;
  try { currentUser = (await getJSON("/auth/me")).user; await enterApp(); } catch { logout(); }
})();
