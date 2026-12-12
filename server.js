require("dotenv").config();
const express = require("express");
const path = require("path");
const helmet = require("helmet");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const { body, param, query, validationResult } = require("express-validator");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const db = require("./src/db");

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || "development-only-change-this-secret";
const TARGET = 75;

app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1h" }));
app.use("/api/auth", rateLimit({ windowMs: 15 * 60 * 1000, limit: 50 }));
app.use("/api", rateLimit({ windowMs: 60 * 1000, limit: 300 }));

/* ---------- helpers ---------- */
const validate = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ message: errors.array()[0].msg === "Invalid value" ? "Please check the submitted information." : errors.array()[0].msg, errors: errors.array() });
  next();
};
const signToken = u => jwt.sign({ id: u.id, name: u.name, role: u.role, email: u.email }, JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || "2h" });
function auth(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!token) return res.status(401).json({ message: "Please sign in to continue." });
  try { req.user = jwt.verify(token, JWT_SECRET); next(); }
  catch { return res.status(401).json({ message: "Your session has expired. Please sign in again." }); }
}
const allow = (...roles) => (req, res, next) => roles.includes(req.user.role) ? next() : res.status(403).json({ message: "You do not have permission to perform this action." });

const attendancePercent = (present, total) => total === 0 ? 0 : Math.round((present / total) * 1000) / 10; // one decimal so 74.6% is never shown as 75%
const riskFor = p => p < 65 ? "Critical" : p < 75 ? "Warning" : "Safe";
const ATTENDED = ["Present", "Late"]; // Late still counts as attended
const STATUS_LIST = ["Present", "Absent", "Late"];

/** Smart recovery planner: classes to attend in a row to reach target, or classes that can still be skipped. */
function planFor(present, total, target = TARGET) {
  const pct = total ? (present / total) * 100 : 0;
  if (pct >= target) return { need: 0, canSkip: Math.max(0, Math.floor((100 * present - target * total) / target)) };
  return { need: Math.max(0, Math.ceil((target * total - 100 * present) / (100 - target))), canSkip: 0 };
}
const decorate = s => { const percentage = attendancePercent(s.present, s.total); return { ...s, percentage, risk: riskFor(percentage), ...planFor(s.present, s.total) }; };
const getStudents = user => {
  let rows = db.prepare("SELECT * FROM students ORDER BY name").all();
  if (user.role === "student") rows = rows.filter(s => s.email === user.email);
  return rows.map(decorate);
};
const inClause = ids => ids.length ? ids.map(() => "?").join(",") : "NULL";

/* ---------- prepared statements (reused = faster) ---------- */
const st = {
  findMark: db.prepare("SELECT id,status FROM attendance WHERE student_id=? AND subject=? AND date=?"),
  insMark: db.prepare("INSERT INTO attendance (student_id,subject,status,date) VALUES (?,?,?,?)"),
  updMark: db.prepare("UPDATE attendance SET status=? WHERE id=?"),
  subRow: db.prepare("SELECT present,total FROM subject_attendance WHERE student_id=? AND subject=?"),
  updSub: db.prepare("UPDATE subject_attendance SET present=?, total=? WHERE student_id=? AND subject=?"),
  insSub: db.prepare("INSERT INTO subject_attendance (student_id,subject,present,total) VALUES (?,?,?,?)"),
  bumpStu: db.prepare("UPDATE students SET present=present+?, total=total+? WHERE id=?"),
  stuExists: db.prepare("SELECT id FROM students WHERE id=?"),
  stuRow: db.prepare("SELECT * FROM students WHERE id=?"),
  insMail: db.prepare("INSERT INTO email_log (student_id,to_email,cc_email,subject,body,kind) VALUES (?,?,?,?,?,?)")
};
function bump(sid, subject, dp, dt) {
  const r = st.subRow.get(sid, subject);
  if (r) st.updSub.run(r.present + dp, r.total + dt, sid, subject); else st.insSub.run(sid, subject, dp, dt);
  st.bumpStu.run(dp, dt, sid);
}
/** Duplicate-safe marking: same class is never counted twice; a changed status corrects the totals. */
function mark(sid, subject, status, date) {
  const ex = st.findMark.get(sid, subject, date), isP = status !== "Absent" ? 1 : 0;
  if (ex) {
    if (ex.status === status) return "unchanged";
    st.updMark.run(status, ex.id);
    const wasP = ex.status !== "Absent" ? 1 : 0;
    if (wasP !== isP) bump(sid, subject, isP ? 1 : -1, 0); // Present <-> Late changes nothing in the totals
    return "updated";
  }
  st.insMark.run(sid, subject, status, date); bump(sid, subject, isP, 1); return "saved";
}

/* ---------- simulated email alerts (stored in email_log, never actually sent) ---------- */
const riskMap = ids => new Map(ids.map(id => { const r = st.stuRow.get(id); return [id, r ? riskFor(attendancePercent(r.present, r.total)) : "Safe"]; }));
function weakSubjects(sid) {
  return db.prepare("SELECT subject, present, total FROM subject_attendance WHERE student_id=?").all(sid)
    .map(x => ({ subject: x.subject, percentage: attendancePercent(x.present, x.total), ...planFor(x.present, x.total) })).filter(x => x.percentage < TARGET).sort((a, b) => a.percentage - b.percentage);
}
function queueEmail(row, kind = "auto") {
  const d = decorate(row), weak = weakSubjects(row.id).slice(0, 3);
  const to = row.parent_email || `parent.${(row.email || row.roll_no).split("@")[0]}@attendalert.demo`;
  const subject = `${d.risk === "Critical" ? "URGENT: " : ""}Attendance shortage - ${row.name} (${row.roll_no}) at ${d.percentage}%`;
  const body = `Dear Parent/Guardian,\n\n${row.name} (${row.roll_no}, ${row.department} Year ${row.year}) currently has ${d.percentage}% attendance (${d.present}/${d.total} classes). ` +
    `The university requires at least ${TARGET}% to sit semester examinations${d.risk === "Critical" ? ", and this is now in the CRITICAL range (below 65%)" : ""}.\n\n` +
    `Recovery plan: attend the next ${d.need} consecutive classes without any absence to reach ${TARGET}%.\n` +
    (weak.length ? `Subjects needing attention:\n${weak.map(w => ` - ${w.subject}: ${w.percentage}% (attend next ${w.need} classes)`).join("\n")}\n` : "") +
    `\nPlease speak with your child and contact the mentor for a counselling session.\n\nRegards,\nPresentSir AttendAlert (automated message)`;
  st.insMail.run(row.id, to, row.email, subject, body, kind);
}
/** Queue an email for every student who has just fallen into the Critical tier. */
function triggerAlerts(ids, before) {
  let n = 0;
  for (const id of ids) { const row = st.stuRow.get(id); if (row && decorate(row).risk === "Critical" && before.get(id) !== "Critical") { queueEmail(row, "auto"); n++; } }
  return n;
}
const tomorrow = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10);
const dateRule = body("date").matches(/^\d{4}-\d{2}-\d{2}$/).withMessage("Use a valid date.").custom(v => v <= tomorrow()).withMessage("Attendance cannot be marked for a future date.");

/* ---------- auth ---------- */
app.post("/api/auth/login", [body("email").isEmail().normalizeEmail(), body("password").isString().isLength({ min: 6, max: 100 })], validate, (req, res) => {
  const user = db.prepare("SELECT * FROM users WHERE email = ?").get(req.body.email);
  if (!user || !bcrypt.compareSync(req.body.password, user.password_hash)) return res.status(401).json({ message: "Invalid email or password." });
  const { password_hash, ...safeUser } = user;
  res.json({ token: signToken(user), user: safeUser });
});
app.get("/api/auth/me", auth, (req, res) => {
  const user = db.prepare("SELECT id, name, email, role FROM users WHERE id = ?").get(req.user.id);
  if (!user) return res.status(404).json({ message: "Account not found." });
  res.json({ user });
});

/* ---------- dashboard ---------- */
app.get("/api/meta", auth, (req, res) => {
  const subjects = db.prepare("SELECT DISTINCT subject FROM subject_attendance ORDER BY subject").all().map(r => r.subject);
  res.json({ subjects, target: TARGET });
});

app.get("/api/dashboard", auth, (req, res) => {
  const students = getStudents(req.user), ids = students.map(s => s.id), n = students.length;
  const stats = {
    totalStudents: n, average: n ? Math.round(students.reduce((a, s) => a + s.percentage, 0) / n) : 0,
    safe: students.filter(s => s.risk === "Safe").length, atRisk: students.filter(s => s.risk === "Warning").length, critical: students.filter(s => s.risk === "Critical").length
  };
  const subjects = db.prepare(`SELECT subject, SUM(present) present, SUM(total) total FROM subject_attendance WHERE student_id IN (${inClause(ids)}) GROUP BY subject ORDER BY subject`).all(...ids)
    .map(s => ({ ...s, percentage: attendancePercent(s.present, s.total) }));
  const recent = db.prepare(`SELECT a.id, s.name student, a.subject, a.status, a.date FROM attendance a JOIN students s ON s.id=a.student_id
    WHERE a.student_id IN (${inClause(ids)}) ORDER BY a.date DESC, a.id DESC LIMIT 6`).all(...ids);
  const trend = db.prepare(`SELECT date, SUM(status!='Absent') present, COUNT(*) total FROM attendance WHERE student_id IN (${inClause(ids)})
    GROUP BY date ORDER BY date DESC LIMIT 14`).all(...ids).reverse().map(t => ({ date: t.date, percentage: attendancePercent(t.present, t.total) }));
  res.json({ stats, subjects, recent, trend });
});

/* ---------- students ---------- */
app.get("/api/students", auth, (req, res) => res.json({ students: getStudents(req.user) }));

app.get("/api/students/:id", auth, [param("id").isInt({ min: 1 })], validate, (req, res) => {
  const row = db.prepare("SELECT * FROM students WHERE id=?").get(Number(req.params.id));
  if (!row) return res.status(404).json({ message: "Student not found." });
  if (req.user.role === "student" && row.email !== req.user.email) return res.status(403).json({ message: "You can only view your own record." });
  const subjects = db.prepare("SELECT subject, present, total FROM subject_attendance WHERE student_id=? ORDER BY subject").all(row.id)
    .map(s => { const percentage = attendancePercent(s.present, s.total); return { ...s, percentage, risk: riskFor(percentage), ...planFor(s.present, s.total) }; });
  const history = db.prepare("SELECT subject, status, date FROM attendance WHERE student_id=? ORDER BY date DESC, id DESC LIMIT 20").all(row.id);
  const interventions = req.user.role === "student" ? [] : db.prepare("SELECT id, note, status, created_at FROM interventions WHERE student_id=? ORDER BY created_at DESC").all(row.id);
  res.json({ student: decorate(row), subjects, history, interventions });
});

app.get("/api/alerts", auth, allow("mentor", "admin"), (req, res) => {
  const followed = new Set(db.prepare("SELECT DISTINCT student_id FROM interventions WHERE status != 'Resolved'").all().map(r => r.student_id));
  const alerts = getStudents(req.user).filter(s => s.percentage < TARGET).sort((a, b) => a.percentage - b.percentage)
    .map(s => ({ id: s.id, name: s.name, roll_no: s.roll_no, department: s.department, percentage: s.percentage, risk: s.risk, need: s.need, followedUp: followed.has(s.id), weak: weakSubjects(s.id).slice(0, 2) }));
  res.json({ alerts });
});

app.get("/api/export/students.csv", auth, allow("mentor", "admin"), (req, res) => {
  const safe = v => { v = String(v ?? ""); if (/^[=+\-@]/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"`; }; // blocks CSV formula injection
  const lines = [["Name", "Roll No", "Department", "Year", "Present", "Total", "Attendance %", "Status", "Classes needed for 75%"].join(",")]
    .concat(getStudents(req.user).map(s => [s.name, s.roll_no, s.department, s.year, s.present, s.total, s.percentage, s.risk, s.need].map(safe).join(",")));
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="attendance-report-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(lines.join("\r\n"));
});

/* ---------- attendance ---------- */
app.get("/api/attendance/session", auth, allow("mentor", "admin"), [query("subject").trim().isLength({ min: 2, max: 60 }), query("date").matches(/^\d{4}-\d{2}-\d{2}$/)], validate, (req, res) => {
  const rows = db.prepare("SELECT student_id, status FROM attendance WHERE subject=? AND date=?").all(req.query.subject, req.query.date);
  res.json({ marks: Object.fromEntries(rows.map(r => [r.student_id, r.status])) });
});

app.post("/api/attendance", auth, allow("mentor", "admin"), [
  body("studentId").isInt({ min: 1 }), body("subject").trim().isLength({ min: 2, max: 60 }), body("status").isIn(STATUS_LIST), dateRule
], validate, (req, res) => {
  const sid = Number(req.body.studentId);
  if (!st.stuExists.get(sid)) return res.status(404).json({ message: "Student not found." });
  const before = riskMap([sid]);
  const result = db.transaction(() => mark(sid, req.body.subject, req.body.status, req.body.date))();
  const alertsQueued = triggerAlerts([sid], before);
  const msg = { saved: "Attendance saved successfully.", updated: "Existing record corrected.", unchanged: "Already recorded — nothing was double counted." }[result];
  res.status(result === "saved" ? 201 : 200).json({ message: msg, result, alertsQueued });
});

app.post("/api/attendance/bulk", auth, allow("mentor", "admin"), [
  body("subject").trim().isLength({ min: 2, max: 60 }), dateRule,
  body("records").isArray({ min: 1, max: 500 }), body("records.*.studentId").isInt({ min: 1 }), body("records.*.status").isIn(STATUS_LIST)
], validate, (req, res) => {
  const counts = { saved: 0, updated: 0, unchanged: 0 };
  const ids = [...new Set(req.body.records.map(r => Number(r.studentId)))], before = riskMap(ids);
  try {
    db.transaction(() => req.body.records.forEach(r => {
      if (!st.stuExists.get(Number(r.studentId))) throw new Error(`Student ${r.studentId} not found.`);
      counts[mark(Number(r.studentId), req.body.subject, r.status, req.body.date)]++;
    }))();
  } catch (e) { return res.status(404).json({ message: e.message }); }
  const alertsQueued = triggerAlerts(ids, before);
  res.status(201).json({ message: `Class saved: ${counts.saved} new, ${counts.updated} corrected, ${counts.unchanged} unchanged.` + (alertsQueued ? ` ${alertsQueued} critical-shortage email alert(s) queued.` : ""), ...counts, alertsQueued });
});

/* ---------- analytics ---------- */
app.get("/api/analytics", auth, allow("mentor", "admin"), (req, res) => {
  const withPct = r => ({ ...r, percentage: attendancePercent(r.present, r.total) });
  const departments = db.prepare("SELECT department, COUNT(*) students, SUM(present) present, SUM(total) total FROM students GROUP BY department ORDER BY department").all().map(withPct);
  const subjects = db.prepare("SELECT subject, SUM(present) present, SUM(total) total FROM subject_attendance GROUP BY subject ORDER BY subject").all().map(withPct);
  const years = db.prepare("SELECT year, COUNT(*) students, SUM(present) present, SUM(total) total FROM students GROUP BY year ORDER BY year").all().map(withPct);
  const all = getStudents(req.user);
  const top = [...all].sort((a, b) => b.percentage - a.percentage).slice(0, 3).map(s => ({ name: s.name, percentage: s.percentage, department: s.department }));
  res.json({ departments, subjects, years, top });
});

/* ---------- interventions ---------- */
const STATUSES = ["Open", "In Progress", "Resolved"];
app.get("/api/interventions", auth, allow("mentor", "admin"), (req, res) => {
  res.json({ interventions: db.prepare("SELECT i.*, s.name student FROM interventions i JOIN students s ON s.id=i.student_id ORDER BY i.created_at DESC, i.id DESC").all() });
});
app.post("/api/interventions", auth, allow("mentor", "admin"), [body("studentId").isInt({ min: 1 }), body("note").trim().isLength({ min: 5, max: 500 })], validate, (req, res) => {
  if (!st.stuExists.get(Number(req.body.studentId))) return res.status(404).json({ message: "Student not found." });
  db.prepare("INSERT INTO interventions (student_id, mentor_id, note) VALUES (?, ?, ?)").run(Number(req.body.studentId), req.user.id, req.body.note.trim());
  res.status(201).json({ message: "Mentor intervention recorded." });
});
app.patch("/api/interventions/:id", auth, allow("mentor", "admin"), [param("id").isInt({ min: 1 }), body("status").isIn(STATUSES)], validate, (req, res) => {
  const r = db.prepare("UPDATE interventions SET status=? WHERE id=?").run(req.body.status, Number(req.params.id));
  if (!r.changes) return res.status(404).json({ message: "Intervention not found." });
  res.json({ message: `Marked as ${req.body.status}.` });
});


/* ---------- email outbox (simulated) ---------- */
app.get("/api/emails", auth, allow("mentor", "admin"), (req, res) => {
  res.json({ emails: db.prepare("SELECT e.*, s.name student FROM email_log e JOIN students s ON s.id=e.student_id ORDER BY e.id DESC LIMIT 50").all() });
});
app.post("/api/alerts/:id/email", auth, allow("mentor", "admin"), [param("id").isInt({ min: 1 })], validate, (req, res) => {
  const row = st.stuRow.get(Number(req.params.id));
  if (!row) return res.status(404).json({ message: "Student not found." });
  if (decorate(row).risk === "Safe") return res.status(400).json({ message: "This student is above 75% - no alert needed." });
  queueEmail(row, "manual");
  res.status(201).json({ message: `Simulated alert email queued for ${row.name}'s parent/guardian.` });
});

/* ---------- CSV importer (attendance logs / biometric dumps / class rosters) ---------- */
function parseCsv(text) {
  const rows = []; let row = [], f = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(f); f = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(f); f = ""; if (row.some(x => x.trim() !== "")) rows.push(row); row = []; }
    else f += c;
  }
  row.push(f); if (row.some(x => x.trim() !== "")) rows.push(row);
  return rows;
}
const STATUS_ALIASES = { present: "Present", p: "Present", "1": "Present", in: "Present", absent: "Absent", a: "Absent", "0": "Absent", out: "Absent", late: "Late", l: "Late" };
app.post("/api/import/:type", auth, allow("mentor", "admin"), [param("type").isIn(["attendance", "roster"]), body("csv").isString().isLength({ min: 5, max: 900000 })], validate, (req, res) => {
  const rows = parseCsv(req.body.csv.replace(/^\uFEFF/, ""));
  if (rows.length < 2) return res.status(400).json({ message: "The file needs a header row and at least one data row." });
  if (rows.length > 2001) return res.status(400).json({ message: "Please import at most 2000 rows at a time." });
  const header = rows.shift().map(h => h.trim().toLowerCase().replace(/[\s-]+/g, "_")), idx = n => header.indexOf(n);
  const type = req.params.type, required = type === "attendance" ? ["roll_no", "subject", "date", "status"] : ["name", "roll_no", "department", "year"];
  const missing = required.filter(c => idx(c) < 0);
  if (missing.length) return res.status(400).json({ message: `Missing column(s): ${missing.join(", ")}. Expected: ${required.join(", ")}.` });
  const cell = (r, n) => idx(n) < 0 ? "" : String(r[idx(n)] ?? "").trim();
  const errors = [], byRoll = new Map(db.prepare("SELECT id, roll_no FROM students").all().map(s => [s.roll_no.toUpperCase(), s.id]));
  const fail = (line, msg) => { if (errors.length < 20) errors.push(`Row ${line}: ${msg}`); };

  if (type === "attendance") {
    const counts = { saved: 0, updated: 0, unchanged: 0, rejected: 0 }, touched = new Set(), before = riskMap([...byRoll.values()]);
    db.transaction(() => rows.forEach((r, i) => {
      const roll = cell(r, "roll_no").toUpperCase(), subject = cell(r, "subject"), date = cell(r, "date").slice(0, 10), status = STATUS_ALIASES[cell(r, "status").toLowerCase()], sid = byRoll.get(roll);
      const err = !sid ? `unknown roll no "${roll}"` : subject.length < 2 || subject.length > 60 ? "invalid subject" : !/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date)) || date > tomorrow() ? "invalid or future date (use YYYY-MM-DD)" : !status ? "status must be Present, Absent or Late" : null;
      if (err) { counts.rejected++; fail(i + 2, err); return; }
      counts[mark(sid, subject, status, date)]++; touched.add(sid);
    }))();
    const alertsQueued = triggerAlerts([...touched], before);
    return res.status(201).json({ message: `Imported ${counts.saved + counts.updated} records (${counts.unchanged} unchanged, ${counts.rejected} rejected).` + (alertsQueued ? ` ${alertsQueued} critical alert email(s) queued.` : ""), ...counts, alertsQueued, errors });
  }
  const counts = { added: 0, skipped: 0, rejected: 0 }, ins = db.prepare("INSERT INTO students (name,email,parent_email,roll_no,department,year) VALUES (?,?,?,?,?,?)");
  db.transaction(() => rows.forEach((r, i) => {
    const name = cell(r, "name"), roll = cell(r, "roll_no"), dept = cell(r, "department"), year = Number(cell(r, "year"));
    const err = name.length < 2 || name.length > 80 ? "invalid name" : !roll || roll.length > 30 ? "invalid roll_no" : !dept || dept.length > 20 ? "invalid department" : !Number.isInteger(year) || year < 1 || year > 6 ? "year must be 1-6" : null;
    if (err) { counts.rejected++; fail(i + 2, err); return; }
    if (byRoll.has(roll.toUpperCase())) { counts.skipped++; return; }
    byRoll.set(roll.toUpperCase(), ins.run(name, cell(r, "email") || null, cell(r, "parent_email") || null, roll, dept, year).lastInsertRowid); counts.added++;
  }))();
  res.status(201).json({ message: `Roster imported: ${counts.added} added, ${counts.skipped} already existed, ${counts.rejected} rejected.`, ...counts, errors });
});

/* ---------- misc ---------- */
app.get("/api/health", (req, res) => res.json({ status: "ok", database: "connected", uptime: Math.round(process.uptime()) }));
app.use("/api", (req, res) => res.status(404).json({ message: "API endpoint not found." }));
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ message: "Something went wrong on the server." }); });

if (require.main === module) app.listen(PORT, () => console.log(`AttendAlert running at http://localhost:${PORT}`));
module.exports = { app, attendancePercent, riskFor, planFor, parseCsv };
