const express = require("express");
const path    = require("path");
const fs      = require("fs");
const cors    = require("cors");
const multer  = require("multer");
const crypto  = require("crypto");
const { execFile } = require("child_process");

const app  = express();
const PORT = process.env.PORT || 4000;

// Set ADMIN_PASSWORD env var before deploying, or change the fallback here
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "changeme";

const UPLOADS_DIR   = path.join(__dirname, "uploads");
// Metadata lives inside uploads/ because that folder is the persistent Railway
// volume; anything else in the container is wiped on every deploy.
const DATA_DIR      = path.join(UPLOADS_DIR, "_data");
const PROJECTS_PATH = path.join(DATA_DIR, "projects.json");
const REPORTS_PATH  = path.join(DATA_DIR, "reports.json");
const DEMO_PATH     = path.join(DATA_DIR, "demo.json");

fs.mkdirSync(DATA_DIR, { recursive: true });

// One-time migration: carry over files from the old (non-persistent) location
for (const [name, target] of [["projects.json", PROJECTS_PATH], ["reports.json", REPORTS_PATH], ["demo.json", DEMO_PATH]]) {
  const legacy = path.join(__dirname, name);
  if (!fs.existsSync(target) && fs.existsSync(legacy)) {
    fs.copyFileSync(legacy, target);
    console.log(`[startup] Migrated ${name} to ${DATA_DIR}`);
  }
}
if (!fs.existsSync(PROJECTS_PATH)) fs.writeFileSync(PROJECTS_PATH, "[]");
if (!fs.existsSync(REPORTS_PATH))  fs.writeFileSync(REPORTS_PATH, "[]");
if (!fs.existsSync(DEMO_PATH))     fs.writeFileSync(DEMO_PATH, "null");

// Folders in uploads/ that are not projects (_tmp for multer, _data for metadata)
const isProjectDir = entry => entry.isDirectory() && !entry.name.startsWith("_");

// ── Auto-recover on startup ───────────────────────────────────────────────────
// If projects.json is empty but uploads exist, rebuild from disk automatically.
// This ensures Railway redeploys never lose the project list.
(function autoRecover() {
  try {
    const existing = JSON.parse(fs.readFileSync(PROJECTS_PATH, "utf8"));
    if (existing.length > 0) return; // already populated, nothing to do

    const recovered = [];
    if (fs.existsSync(UPLOADS_DIR)) {
      for (const entry of fs.readdirSync(UPLOADS_DIR, { withFileTypes: true })) {
        if (!isProjectDir(entry)) continue;
        const code  = entry.name.toUpperCase();
        const dir   = path.join(UPLOADS_DIR, entry.name);
        const files = fs.readdirSync(dir).filter(f => f.endsWith(".3dm"));
        if (!files.length) continue;
        const filename = files[0];
        const stat     = fs.statSync(path.join(dir, filename));
        recovered.push({
          code,
          projectName: filename.replace(/\.3dm$/i, ""),
          clientName:  "",
          modelType:   "production",
          filename,
          fileSize:    stat.size,
          createdAt:   stat.birthtime.toISOString()
        });
      }
    }
    if (recovered.length > 0) {
      fs.writeFileSync(PROJECTS_PATH, JSON.stringify(recovered, null, 2));
      console.log(`[startup] Auto-recovered ${recovered.length} project(s) from uploads/`);
    }
  } catch (err) {
    console.error("[startup] Auto-recover failed:", err);
  }
})();

// ── Filename encoding repair ──────────────────────────────────────────────────
// Multer reads the uploaded filename as Latin-1, so "Gyngetræet" became
// "GyngetrÃ¦et". Undo that when the string is valid UTF-8 read as Latin-1;
// leave any other string untouched.
function fixFilenameEncoding(s) {
  if (!s || !/[\u0080-\u00ff]/.test(s) || /[^\u0000-\u00ff]/.test(s)) return s;
  const fixed = Buffer.from(s, "latin1").toString("utf8");
  return fixed.includes("\uFFFD") ? s : fixed;
}

// Repair names of projects uploaded before the fix (renames the file on disk too)
(function repairFilenames() {
  try {
    const projects = JSON.parse(fs.readFileSync(PROJECTS_PATH, "utf8"));
    let changed = 0;
    for (const p of projects) {
      const fixedFile = fixFilenameEncoding(p.filename);
      if (fixedFile !== p.filename) {
        const from = path.join(UPLOADS_DIR, p.code, p.filename);
        const to   = path.join(UPLOADS_DIR, p.code, fixedFile);
        if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to);
        if (fs.existsSync(to)) { p.filename = fixedFile; changed++; }
      }
      const fixedName = fixFilenameEncoding(p.projectName);
      if (fixedName !== p.projectName) { p.projectName = fixedName; changed++; }
    }
    if (changed) {
      fs.writeFileSync(PROJECTS_PATH, JSON.stringify(projects, null, 2));
      console.log(`[startup] Repaired ${changed} garbled file/project name(s)`);
    }
  } catch (err) {
    console.error("[startup] Filename repair failed:", err);
  }
})();

// ── Open tracking ─────────────────────────────────────────────────────────────
// Each project records lastOpenedAt / openCount whenever its code is looked up,
// so the admin page can show which projects nobody uses any more.
// TRACKING_SINCE: the earliest date the history covers. Projects never opened
// since then show as "not opened since <date>".
let TRACKING_SINCE = new Date().toISOString();

(function seedOpenHistory() {
  try {
    const seedPath = path.join(__dirname, "opens-seed.json");
    const markPath = path.join(DATA_DIR, "opens-seed.applied");
    if (fs.existsSync(markPath)) { TRACKING_SINCE = fs.readFileSync(markPath, "utf8").trim() || TRACKING_SINCE; return; }
    const seed = fs.existsSync(seedPath) ? JSON.parse(fs.readFileSync(seedPath, "utf8")) : null;
    const projects = JSON.parse(fs.readFileSync(PROJECTS_PATH, "utf8"));
    let applied = 0;
    for (const p of projects) {
      const hit = seed?.opens[crypto.createHash("sha256").update(p.code).digest("hex")];
      if (hit && !p.lastOpenedAt) { p.lastOpenedAt = hit.lastOpenedAt; p.openCount = hit.openCount; applied++; }
    }
    if (applied) fs.writeFileSync(PROJECTS_PATH, JSON.stringify(projects, null, 2));
    TRACKING_SINCE = seed?.since || TRACKING_SINCE;
    fs.writeFileSync(markPath, TRACKING_SINCE);
    console.log(`[startup] Open history: seeded ${applied} project(s), tracking since ${TRACKING_SINCE}`);
  } catch (err) {
    console.error("[startup] Open history seed failed:", err);
  }
})();

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

// ------- Helpers -------
function readProjects()          { return JSON.parse(fs.readFileSync(PROJECTS_PATH, "utf8")); }
function writeProjects(projects) { fs.writeFileSync(PROJECTS_PATH, JSON.stringify(projects, null, 2)); }

function generateCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L
  let code;
  do {
    code = Array.from(crypto.randomBytes(6)).map(b => chars[b % chars.length]).join("");
  } while (readProjects().some(p => p.code === code));
  return code;
}

function requireAdmin(req, res, next) {
  const pw = req.headers["x-admin-password"];
  if (!pw || pw !== ADMIN_PASSWORD) return res.status(401).json({ error: "Unauthorized" });
  next();
}

// Multer: land in _tmp, rename into code folder after code is assigned
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const tmp = path.join(UPLOADS_DIR, "_tmp");
      fs.mkdirSync(tmp, { recursive: true });
      cb(null, tmp);
    },
    filename: (req, file, cb) => cb(null, `${Date.now()}_${file.originalname}`)
  }),
  fileFilter: (req, file, cb) => {
    if (path.extname(file.originalname).toLowerCase() !== ".3dm")
      return cb(new Error("Only .3dm files are allowed"));
    cb(null, true);
  },
  limits: { fileSize: 500 * 1024 * 1024 } // 500 MB
});

// ------- Routes -------

// POST /api/viewer/projects — upload file + create project (admin)
app.post("/api/viewer/projects", requireAdmin, upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  const { projectName, clientName, modelType } = req.body;
  if (!projectName?.trim()) return res.status(400).json({ error: "projectName is required" });

  const code       = generateCode();
  const filename   = path.basename(fixFilenameEncoding(req.file.originalname));
  const projectDir = path.join(UPLOADS_DIR, code);
  fs.mkdirSync(projectDir, { recursive: true });
  fs.renameSync(req.file.path, path.join(projectDir, filename));

  const project = {
    code,
    projectName: projectName.trim(),
    clientName:  (clientName || "").trim(),
    modelType:   modelType === "quotation" ? "quotation" : "production",
    filename,
    fileSize:    req.file.size,
    createdAt:   new Date().toISOString()
  };

  const projects = readProjects();
  projects.unshift(project);
  writeProjects(projects);
  queueCompact(code);
  res.json({ ok: true, project });
});

// GET /api/viewer/projects — list all projects (admin)
app.get("/api/viewer/projects", requireAdmin, (req, res) => {
  res.json(readProjects().map(p => ({ ...p, diskBytes: dirSize(path.join(UPLOADS_DIR, p.code)) })));
});

// GET /api/viewer/storage — admin: volume usage, for the storage bar
app.get("/api/viewer/storage", requireAdmin, (req, res) => {
  let totalBytes = null, freeBytes = null;
  try {
    const st = fs.statfsSync(UPLOADS_DIR);
    totalBytes = st.blocks * st.bsize;
    freeBytes  = st.bavail * st.bsize;
  } catch { /* not supported here */ }
  res.json({ usedBytes: dirSize(UPLOADS_DIR), totalBytes, freeBytes, trackingSince: TRACKING_SINCE });
});

function dirSize(dir) {
  let total = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      total += e.isDirectory() ? dirSize(full) : fs.statSync(full).size;
    }
  } catch { /* missing folder counts as 0 */ }
  return total;
}

// DELETE /api/viewer/projects/:code — delete project + files (admin)
app.delete("/api/viewer/projects/:code", requireAdmin, (req, res) => {
  const code   = req.params.code.toUpperCase();
  let projects = readProjects();
  const idx    = projects.findIndex(p => p.code === code);
  if (idx === -1) return res.status(404).json({ error: "Project not found" });

  projects.splice(idx, 1);
  writeProjects(projects);
  try { if (JSON.parse(fs.readFileSync(DEMO_PATH, "utf8")) === code) fs.writeFileSync(DEMO_PATH, "null"); } catch {}

  const dir = path.join(UPLOADS_DIR, code);
  if (fs.existsSync(dir)) {
    fs.readdirSync(dir).forEach(f => fs.unlinkSync(path.join(dir, f)));
    fs.rmdirSync(dir);
  }
  res.json({ ok: true });
});

// GET /api/viewer/project/:code — public lookup by code
// ── Remembered projects ─────────────────────────────────────────────────────────
// The viewer remembers which projects a device has opened, so customers don't
// have to type their code every time. The list lives in a cookie set by the
// server: Safari wipes storage written by scripts after 7 days without a
// visit, but leaves cookies set in an HTTP response alone.
const RECENT_COOKIE = "ws_recent";
const RECENT_MAX    = 8;
function readRecentCodes(req) {
  const m = (req.headers.cookie || "").match(/(?:^|;\s*)ws_recent=([^;]*)/);
  if (!m) return [];
  let raw = m[1];
  try { raw = decodeURIComponent(raw); } catch {}
  const codes = raw.split(".").map(c => c.trim().toUpperCase()).filter(c => /^[A-Z0-9]{4,12}$/.test(c));
  return [...new Set(codes)].slice(0, RECENT_MAX);
}
function writeRecentCodes(req, res, codes) {
  const secure = req.secure || req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  res.append("Set-Cookie", codes.length
    ? `${RECENT_COOKIE}=${codes.slice(0, RECENT_MAX).join(".")}; Path=/; Max-Age=${400 * 86400}; SameSite=Lax${secure}`
    : `${RECENT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure}`);
}

// GET /api/viewer/recent — the projects this device has opened, newest first
app.get("/api/viewer/recent", (req, res) => {
  const codes    = readRecentCodes(req);
  const projects = readProjects();
  const list = codes
    .map(code => projects.find(p => p.code === code))
    .filter(Boolean)
    .map(p => ({ code: p.code, projectName: p.projectName, clientName: p.clientName }));
  // Drop codes of deleted projects from the cookie
  if (list.length !== codes.length) writeRecentCodes(req, res, list.map(p => p.code));
  res.set("Cache-Control", "no-store").json(list);
});

// DELETE /api/viewer/recent/:code — forget a project on this device
app.delete("/api/viewer/recent/:code", (req, res) => {
  const code = req.params.code.toUpperCase();
  writeRecentCodes(req, res, readRecentCodes(req).filter(c => c !== code));
  res.json({ ok: true });
});

app.get("/api/viewer/project/:code", (req, res) => {
  const code     = req.params.code.toUpperCase();
  const projects = readProjects();
  const project  = projects.find(p => p.code === code);
  const recent   = readRecentCodes(req);
  if (!project) {
    if (recent.includes(code)) writeRecentCodes(req, res, recent.filter(c => c !== code));
    return res.status(404).json({ error: "Invalid code" });
  }
  // Admin preview ("View ↗" from the admin page) passes ?admin=1 and is not counted
  if (req.query.admin !== "1") {
    project.lastOpenedAt = new Date().toISOString();
    project.openCount    = (project.openCount || 0) + 1;
    writeProjects(projects);
    // The demo tour passes ?remember=0: the demo is not the customer's project
    if (req.query.remember !== "0") writeRecentCodes(req, res, [code, ...recent.filter(c => c !== code)]);
  }
  res.json({
    projectName: project.projectName,
    clientName:  project.clientName,
    filename:    project.filename,
    modelType:   project.modelType || "production",
    compact:     fs.existsSync(compactPath(project.code))
  });
});

// PATCH /api/viewer/projects/:code/type — update model type (admin)
app.patch("/api/viewer/projects/:code/type", requireAdmin, express.json(), (req, res) => {
  const code = req.params.code.toUpperCase();
  const { modelType } = req.body || {};
  if (!["production", "quotation"].includes(modelType))
    return res.status(400).json({ error: "modelType must be 'production' or 'quotation'" });
  const projects = readProjects();
  const project  = projects.find(p => p.code === code);
  if (!project) return res.status(404).json({ error: "Project not found" });
  project.modelType = modelType;
  writeProjects(projects);
  res.json({ ok: true });
});

// GET /api/viewer/files/:code/:filename — stream the .3dm file
app.get("/api/viewer/files/:code/:filename", (req, res) => {
  const code    = req.params.code.toUpperCase();
  const { filename } = req.params;
  const project = readProjects().find(p => p.code === code);
  if (!project || project.filename !== filename) return res.status(404).json({ error: "Not found" });
  const filePath = path.join(UPLOADS_DIR, code, filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: "File missing on disk" });
  res.on("finish", () => dropFromCache(filePath));
  res.sendFile(filePath);
});

// GET /api/viewer/compact/:code — the light, phone-friendly version of the model
app.get("/api/viewer/compact/:code", (req, res) => {
  const code = req.params.code.toUpperCase();
  if (!readProjects().some(p => p.code === code)) return res.status(404).json({ error: "Not found" });
  const file = compactPath(code);
  if (!fs.existsSync(file)) return res.status(404).json({ error: "Not converted yet" });
  // Stored gzipped; the browser unpacks it on the fly
  res.set({ "Content-Type": "application/octet-stream", "Content-Encoding": "gzip" });
  res.sendFile(file);
});

// POST /api/viewer/reports — receive a flag/issue report from a customer

app.post("/api/viewer/reports", express.json({ limit: "12mb" }), (req, res) => {
  const { element, module: mod, step, note, photo, projectName, sentAt } = req.body || {};
  if (!note?.trim()) return res.status(400).json({ error: "note is required" });

  const report = {
    id:          Date.now(),
    projectName: String(projectName || "").trim(),
    module:      String(mod        || "").trim(),
    element:     String(element    || "").trim(),
    step:        step ?? null,
    note:        String(note).trim(),
    photo:       photo || null,   // base64 data-URL or null
    receivedAt:  new Date().toISOString(),
    sentAt:      sentAt || null,
  };

  try {
    const reports = JSON.parse(fs.readFileSync(REPORTS_PATH, "utf8"));
    reports.unshift(report);
    // Keep most recent 500 reports; avoid unbounded growth
    if (reports.length > 500) reports.length = 500;
    fs.writeFileSync(REPORTS_PATH, JSON.stringify(reports, null, 2));
    console.log(`[report] ${report.projectName} / ${report.element}: ${report.note.slice(0, 80)}`);
    res.json({ ok: true, id: report.id });
  } catch (err) {
    console.error("Failed to save report:", err);
    res.status(500).json({ error: "Could not save report" });
  }
});

// GET /api/viewer/reports — list all reports (admin only)
app.get("/api/viewer/reports", requireAdmin, (req, res) => {
  try {
    const reports = JSON.parse(fs.readFileSync(REPORTS_PATH, "utf8"));
    // Strip photo payloads from list view to keep response small
    res.json(reports.map(r => ({ ...r, photo: r.photo ? "[photo attached]" : null })));
  } catch {
    res.json([]);
  }
});

// ── Demo project ─────────────────────────────────────────────────────────────
// Admin can mark one project as the "demo" used in the interactive guide.

// GET /api/viewer/demo — public: returns demo project info (or null)
app.get("/api/viewer/demo", (req, res) => {
  try {
    const code = JSON.parse(fs.readFileSync(DEMO_PATH, "utf8"));
    if (!code) return res.json({ demo: null });
    const project = readProjects().find(p => p.code === code);
    if (!project) return res.json({ demo: null });
    res.json({ demo: { code: project.code, projectName: project.projectName, filename: project.filename } });
  } catch { res.json({ demo: null }); }
});

// POST /api/viewer/demo — admin: set or clear the demo project
app.post("/api/viewer/demo", requireAdmin, express.json(), (req, res) => {
  const { code } = req.body || {};
  if (code && !readProjects().some(p => p.code === code))
    return res.status(404).json({ error: "Project not found" });
  fs.writeFileSync(DEMO_PATH, JSON.stringify(code || null));
  console.log(`[demo] Demo project set to: ${code || "(none)"}`);
  res.json({ ok: true });
});

// ── Recovery: scan uploads and rebuild projects.json ─────────────────────────
// GET /api/viewer/scan-uploads — admin: scan uploads dir and return discovered projects
// POST /api/viewer/scan-uploads — admin: scan AND write recovered projects to projects.json
app.get("/api/viewer/scan-uploads", requireAdmin, (req, res) => {
  try {
    const existing  = readProjects();
    const existCodes = new Set(existing.map(p => p.code));
    const discovered = [];

    if (fs.existsSync(UPLOADS_DIR)) {
      for (const entry of fs.readdirSync(UPLOADS_DIR, { withFileTypes: true })) {
        if (!isProjectDir(entry)) continue;
        const code = entry.name.toUpperCase();
        if (existCodes.has(code)) continue; // already in projects.json

        const dir   = path.join(UPLOADS_DIR, entry.name);
        const files = fs.readdirSync(dir).filter(f => f.endsWith(".3dm"));
        if (!files.length) continue;

        const filename = files[0];
        const stat     = fs.statSync(path.join(dir, filename));
        discovered.push({
          code,
          projectName: filename.replace(/\.3dm$/i, ""),
          clientName:  "",
          modelType:   "production",
          filename,
          fileSize:    stat.size,
          createdAt:   stat.birthtime.toISOString()
        });
      }
    }
    res.json({ existing: existing.length, discovered });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

app.post("/api/viewer/scan-uploads", requireAdmin, (req, res) => {
  try {
    const existing   = readProjects();
    const existCodes = new Set(existing.map(p => p.code));
    const recovered  = [];

    if (fs.existsSync(UPLOADS_DIR)) {
      for (const entry of fs.readdirSync(UPLOADS_DIR, { withFileTypes: true })) {
        if (!isProjectDir(entry)) continue;
        const code = entry.name.toUpperCase();
        if (existCodes.has(code)) continue;

        const dir   = path.join(UPLOADS_DIR, entry.name);
        const files = fs.readdirSync(dir).filter(f => f.endsWith(".3dm"));
        if (!files.length) continue;

        const filename = files[0];
        const stat     = fs.statSync(path.join(dir, filename));
        recovered.push({
          code,
          projectName: filename.replace(/\.3dm$/i, ""),
          clientName:  "",
          modelType:   "production",
          filename,
          fileSize:    stat.size,
          createdAt:   stat.birthtime.toISOString()
        });
      }
    }

    const merged = [...existing, ...recovered];
    writeProjects(merged);
    console.log(`[recover] Recovered ${recovered.length} project(s) from uploads/`);
    res.json({ ok: true, recovered: recovered.length, total: merged.length, projects: recovered });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// Convenience routes
app.get("/",      (req, res) => {   // keep ?code=… when redirecting
  const q = req.originalUrl.indexOf("?");
  res.redirect("/viewer.html" + (q >= 0 ? req.originalUrl.slice(q) : ""));
});
app.get("/admin", (req, res) => res.redirect("/viewer-admin.html"));

// ── Page cache ────────────────────────────────────────────────────────────────
// Linux keeps every file it reads in RAM (page cache), and Railway bills that as
// the service's memory: after reading the .3dm files the service sat at ~4 GB.
// Once a big file has been read, tell the kernel to drop it from the cache.
// Uses GNU dd; if it is missing nothing breaks, memory just stays higher.
function dropFromCache(file) {
  execFile("dd", [`if=${file}`, "iflag=nocache", "count=0", "status=none"], () => {});
}

function dropAllModelsFromCache() {
  for (const p of readProjects()) dropFromCache(path.join(UPLOADS_DIR, p.code, p.filename));
}

// ── Compact model conversion ──────────────────────────────────────────────────
// Each project gets uploads/<CODE>/model.wsm.gz next to its .3dm (see convert.js).
// Conversions run one at a time in a child process, so a huge file cannot take
// the web server down with it. Until a project is converted the viewer falls
// back to the .3dm.
// Bump COMPACT_VERSION when convert.js changes its output: every project is
// then converted again in the background, and older files are removed.
const COMPACT_VERSION = 2;
function compactPath(code)     { return path.join(UPLOADS_DIR, code, `model.v${COMPACT_VERSION}.wsm.gz`); }
function compactSkipPath(code) { return path.join(UPLOADS_DIR, code, `model.v${COMPACT_VERSION}.unsupported`); }
const { EXIT_UNSUPPORTED } = require("./convert.js");

const compactQueue = [];
const compactFailed = new Set();
let compactBusy = false;

function queueCompact(code) {
  if (compactQueue.includes(code)) return;
  compactQueue.push(code);
  runCompactQueue();
}

function runCompactQueue() {
  if (compactBusy || !compactQueue.length) return;
  const code    = compactQueue.shift();
  const project = readProjects().find(p => p.code === code);
  const input   = project && path.join(UPLOADS_DIR, code, project.filename);
  if (!input || !fs.existsSync(input) || fs.existsSync(compactPath(code)) || fs.existsSync(compactSkipPath(code)))
    return runCompactQueue();

  compactBusy = true;
  execFile(process.execPath, [path.join(__dirname, "convert.js"), input, compactPath(code)],
    { maxBuffer: 1024 * 1024 },
    (err, stdout, stderr) => {
      compactBusy = false;
      dropFromCache(input);
      if (err && err.code === EXIT_UNSUPPORTED) {
        fs.writeFileSync(compactSkipPath(code), (stderr || "").trim());   // remembered across restarts
        console.log(`[compact] ${code} not converted, viewer uses the .3dm: ${(stderr || "").trim()}`);
      } else if (err) {
        compactFailed.add(code);
        console.error(`[compact] ${code} failed:`, (stderr || err.message).trim());
        fs.rmSync(compactPath(code) + ".part", { force: true });
      } else {
        console.log(`[compact] ${code} ${stdout.trim()}`);
      }
      runCompactQueue();
    });
}

// Backfill: convert every existing project that has no compact model yet
function queueMissingCompacts() {
  // Remove light models from older converter versions
  for (const p of readProjects()) {
    const dir = path.join(UPLOADS_DIR, p.code);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir))
      if (/^model(\.v\d+)?\.(wsm\.gz|unsupported)$/.test(f) && f !== path.basename(compactPath(p.code)) && f !== path.basename(compactSkipPath(p.code)))
        fs.rmSync(path.join(dir, f), { force: true });
  }
  for (const p of readProjects())
    if (!compactFailed.has(p.code) && !fs.existsSync(compactPath(p.code))) queueCompact(p.code);
}

app.listen(PORT, () => {
  console.log(`Woodstock Assembly Viewer running on http://localhost:${PORT}`);
  console.log(`Admin panel: http://localhost:${PORT}/admin`);
  dropAllModelsFromCache();
  setTimeout(queueMissingCompacts, 5000);   // let the server settle before heavy work
});
