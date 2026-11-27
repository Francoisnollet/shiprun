#!/usr/bin/env node
// shiprun : une commande, lancée à la racine de ton projet avant de le publier.
// Elle repère ce qui traîne (clés, .env, données, fichiers d'outils IA…) et ouvre un rapport dans le navigateur.
// Lecture seule : shiprun ne modifie, ne supprime et ne committe rien. Tout reste en local. Aucune dépendance (Node 18+).
const fs = require("fs"), path = require("path"), os = require("os");
const { execFileSync, spawn } = require("child_process");

const VERSION = (() => { try { return require("./package.json").version; } catch { return "dev"; } })();
if (process.argv.includes("--version")) { console.log(VERSION); process.exit(0); }
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d; };
const ROOT = path.resolve(arg("--path", process.cwd()));
const MAX_SIZE = 1024 * 1024;
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", "out", ".vercel", ".turbo", "coverage", ".cache", ".svelte-kit", ".nuxt", ".output"]);
const LOCKS = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock", "composer.lock", "Cargo.lock", "poetry.lock", "Gemfile.lock"]);

// ---------- Outils ----------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const mask = (s) => s.slice(0, 4) + "…";
const norm = (p) => p.split(path.sep).join("/");
const base = (p) => p.split("/").pop();
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
function git(args) {
  try { return execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return null; }
}
const zlist = (s) => (s || "").split("\0").filter(Boolean);
const isEnv = (p) => /^\.env(\..+)?$/.test(base(p)) && !isEnvExample(p);
const isEnvExample = (p) => /^\.env\.(example|sample|template|dist|defaults)$/i.test(base(p)) || /^\.env\.[^.]+\.(example|sample|template)$/i.test(base(p));
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PLACEHOLDER = /x{5,}|\.{3}|your|exemple|example|placeholder|changeme|change[-_]me|ta[-_]?cl[eé]|votre|<|\*{4,}|0{8,}|1234567890|abcdef(gh)?\b|dummy|fake|redacted/i;

function readText(rel) {
  const full = path.join(ROOT, rel);
  try {
    const st = fs.statSync(full);
    if (!st.isFile() || st.size > MAX_SIZE) return null;
    const buf = fs.readFileSync(full);
    // Fichiers UTF-16 (ex. « supabase db dump > fichier.sql » sous PowerShell) : on les décode au lieu de les prendre pour du binaire.
    if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
    if (buf[0] === 0xfe && buf[1] === 0xff) { const b = Buffer.from(buf.subarray(2)); b.swap16(); return b.toString("utf16le"); }
    if (buf.subarray(0, 8000).includes(0)) return null;
    return buf.toString("utf8").replace(/^\uFEFF/, "");
  } catch { return null; }
}
function walk(dir, out = [], rel = "") {
  let items = [];
  try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const it of items) {
    if (out.length > 20000) break;
    const r = rel ? rel + "/" + it.name : it.name;
    if (it.isDirectory()) { if (!SKIP_DIRS.has(it.name)) walk(path.join(dir, it.name), out, r); }
    else if (it.isFile()) out.push(r);
  }
  return out;
}

// ---------- Inventaire ----------
const isRepo = (git(["rev-parse", "--is-inside-work-tree"]) || "").trim() === "true";
let tracked = [], pending = [], ignored = [];
if (isRepo) {
  tracked = zlist(git(["ls-files", "-z"]));
  pending = zlist(git(["ls-files", "-z", "--others", "--exclude-standard"]));
  ignored = zlist(git(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"])).filter((p) => !p.endsWith("/"));
} else {
  pending = walk(ROOT);
}
// "files" = ce qui est publié ou le sera au prochain « git add . »
const files = [...new Set([...tracked, ...pending])].filter((p) => fs.existsSync(path.join(ROOT, p)));
const inFiles = new Set(files);
const textCache = new Map();
const text = (p) => { if (!textCache.has(p)) textCache.set(p, readText(p)); return textCache.get(p); };
const scannable = files.filter((p) => !LOCKS.has(base(p)) && !isEnv(p) && !/\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf|otf|mp[34]|mov|lockb)$/i.test(p));

let PKG = null; try { PKG = JSON.parse(text("package.json") || "null"); } catch {}
// "private": true (par défaut avec create-next-app) : appli pas faite pour être publiée ni réutilisée.
// Ce n'est qu'un indice : le dépôt GitHub peut quand même être public.
const PRIVATE = !!(PKG && PKG.private);
const findings = [];   // { level, title, why, action, copy, details: [] }
// La liste de contrôle : une ligne par vérification, avec son état (ok, à corriger, non concerné),
// pour que l'utilisateur voie tout ce qui a été regardé, même quand rien n'est trouvé.
const checklist = [];   // { label, status: "ok" | "ko" | "na", note, ref }
let lastId = null;
const add = (f) => { f.id = "c" + (findings.length + 1); lastId = f.id; findings.push(f); return f; };
const item = (label, status, note = "") => checklist.push({ label, status, note, ref: status === "ko" ? lastId : null });
const how = (p) => tracked.includes(p) ? "déjà suivi par git" : isRepo ? "sera ajouté au prochain « git add . »" : "présent dans le dossier";

// ---------- Motifs de secrets ----------
const SECRETS = [
  { name: "clé Anthropic (Claude)", re: /sk-ant-[A-Za-z0-9_-]{24,}/g, level: "must" },
  { name: "clé OpenAI", re: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{28,}/g, level: "must", digit: true },
  { name: "clé secrète Stripe", re: /\b[sr]k_live_[A-Za-z0-9]{16,}/g, level: "must" },
  { name: "clé de test Stripe", re: /\b[sr]k_test_[A-Za-z0-9]{16,}/g, level: "advice" },
  { name: "clé AWS", re: /\bAKIA[0-9A-Z]{16}\b/g, level: "must" },
  { name: "jeton GitHub", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g, level: "must" },
  { name: "jeton Slack", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, level: "must" },
  { name: "jeton de bot Telegram", re: /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}/g, level: "must" },
  { name: "clé Groq", re: /\bgsk_[A-Za-z0-9]{40,}/g, level: "must" },
  { name: "jeton Hugging Face", re: /\bhf_[A-Za-z0-9]{30,}/g, level: "must" },
  { name: "clé secrète Supabase", re: /\bsb_secret_[A-Za-z0-9_-]{20,}/g, level: "must" },
  { name: "clé Google", re: /\bAIza[0-9A-Za-z_-]{35}\b/g, level: "advice", note: "souvent publique par nature (Firebase, Maps) : vérifie qu'elle est limitée à ton domaine dans la console Google" },
  { name: "clé privée", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g, level: "must", whole: true },
];
// Pour chaque type de clé : le nom de variable conseillé et l'endroit où la régénérer.
const FIX = {
  "clé Anthropic (Claude)": ["ANTHROPIC_API_KEY", "console.anthropic.com → Settings → API Keys"],
  "clé OpenAI": ["OPENAI_API_KEY", "platform.openai.com → API keys"],
  "clé secrète Stripe": ["STRIPE_SECRET_KEY", "dashboard.stripe.com → Développeurs → Clés API (« Renouveler la clé »)"],
  "clé de test Stripe": ["STRIPE_SECRET_KEY", "dashboard.stripe.com → mode test → Développeurs → Clés API"],
  "clé AWS": ["AWS_ACCESS_KEY_ID et AWS_SECRET_ACCESS_KEY", "console AWS → IAM → Utilisateurs → Informations d'identification de sécurité"],
  "jeton GitHub": ["GITHUB_TOKEN", "github.com → Settings → Developer settings → Personal access tokens"],
  "jeton Slack": ["SLACK_BOT_TOKEN", "api.slack.com/apps → ton app → OAuth & Permissions"],
  "jeton de bot Telegram": ["TELEGRAM_BOT_TOKEN", "Telegram → @BotFather → /revoke"],
  "clé Groq": ["GROQ_API_KEY", "console.groq.com → API Keys"],
  "jeton Hugging Face": ["HF_TOKEN", "huggingface.co → Settings → Access Tokens"],
  "clé secrète Supabase": ["SUPABASE_SECRET_KEY", "Supabase → Project Settings → API Keys (crée une nouvelle clé secrète, puis supprime l'ancienne)"],
  "clé Supabase service_role": ["SUPABASE_SERVICE_ROLE_KEY", "Supabase → Project Settings → API Keys : passe aux nouvelles clés secrètes et désactive l'ancienne ; sur les anciens projets, il faut régénérer le JWT secret (ça change aussi la clé anon)"],
  "clé Google": ["GOOGLE_API_KEY", "console.cloud.google.com → API et services → Identifiants"],
  "clé privée": ["PRIVATE_KEY", "là où cette clé a été créée (service ou serveur concerné)"],
  "mot de passe de base de données": ["DATABASE_URL", "Supabase → Project Settings → Database → Reset database password (ou l'hébergeur de ta base)"],
  "jeton JWT": ["un nom de variable de ton choix", "le service qui a émis ce jeton"],
};
const NOT_ENV = "N'ouvre pas, n'affiche pas et ne modifie pas les fichiers .env* : c'est moi qui y mettrai les valeurs.";
const ASK_END = "Montre-moi les changements avant de committer.";
const JWT = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
const DBURL = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss):\/\/([^:\s'"\/@]+):([^@\s'"]+)@([^\s'"\/:?]+)/g;
const PUBLIC_VAR = /\b(?:NEXT_PUBLIC|VITE|EXPO_PUBLIC|REACT_APP|NUXT_PUBLIC|PUBLIC)_[A-Z0-9_]+/g;
const PUBLIC_BAD = /SERVICE_ROLE|SECRET|PRIVATE|PASSWORD|(?:OPENAI|ANTHROPIC|CLAUDE|MISTRAL|GROQ|GEMINI|RESEND|SENDGRID|TWILIO|ELEVENLABS|REPLICATE|PERPLEXITY|DEEPSEEK|OPENROUTER|TELEGRAM|AIRTABLE|NOTION|N8N)\w*(?:KEY|TOKEN)/;
const jwtRole = (t) => { try { return JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString("utf8")).role || ""; } catch { return ""; } };

function secretsIn(content) {
  const out = [];
  const lines = content.split(/\r?\n/);
  lines.forEach((line, i) => {
    const l = line.length > 10000 ? line.slice(0, 10000) : line;
    for (const s of SECRETS) {
      for (const m of l.matchAll(s.re)) {
        const v = m[0];
        if (!s.whole && PLACEHOLDER.test(v)) continue;
        if (s.digit && !/\d/.test(v)) continue;
        out.push({ name: s.name, level: s.level, value: s.whole ? "-----BEGIN…" : mask(v), line: i + 1, note: s.note });
      }
    }
    for (const m of l.matchAll(JWT)) {
      const role = jwtRole(m[0]);
      if (role === "service_role") out.push({ name: "clé Supabase service_role", level: "must", value: mask(m[0]), line: i + 1, service: true });
      else if (role && role !== "anon" && role !== "authenticated") out.push({ name: "jeton JWT", level: "advice", value: mask(m[0]), line: i + 1 });
    }
    for (const m of l.matchAll(DBURL)) {
      const [, , pwd, host] = m;
      if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|db|postgres|host\.docker\.internal)$/i.test(host)) continue;
      if (PLACEHOLDER.test(pwd) || /^(\$|\[|password|pass|pwd|motdepasse|mot_de_passe|secret)/i.test(pwd)) continue;
      out.push({ name: "mot de passe de base de données", level: "must", value: mask(m[0].split("://")[0] + "://…"), line: i + 1 });
    }
  });
  return out;
}

// ---------- 1. Fichiers .env ----------
{
  const envOnDisk = [...new Set([...files, ...ignored])].filter(isEnv);
  const exposed = files.filter(isEnv);
  let history = [];
  if (isRepo) {
    const added = (git(["log", "--all", "--format=", "--name-only", "--diff-filter=A"]) || "").split(/\r?\n/).filter(Boolean);
    history = [...new Set(added.filter(isEnv))].filter((p) => !exposed.includes(p));
  }
  if (exposed.length) add({
    level: "must", title: `${plural(exposed.length, "fichier .env", "fichiers .env")} pas protégé${exposed.length > 1 ? "s" : ""} par .gitignore`,
    why: "Un fichier .env contient tes clés et mots de passe. S'il part sur GitHub, n'importe qui peut les lire, et des robots scannent les dépôts publics en permanence.",
    action: tracked.some((p) => isEnv(p))
      ? "Ajoute ces lignes à ton .gitignore, puis retire le fichier du suivi de git (il reste sur ton ordinateur). Comme il a déjà été commité, régénère aussi les clés qu'il contient."
      : "Ajoute ces lignes à ton .gitignore avant ton prochain commit.",
    copy: `.env\n.env.*\n!.env.example` + (tracked.some((p) => isEnv(p)) ? `\n\n# puis dans le terminal :\ngit rm --cached ${tracked.filter(isEnv).map((p) => `"${p}"`).join(" ")}` : ""),
    details: exposed.map((p) => `${p} — ${how(p)}`),
    prompt: `Ajoute ces lignes à mon .gitignore : .env, .env.* et !.env.example.${tracked.some((p) => isEnv(p)) ? ` Puis retire du suivi de git, sans les supprimer de mon ordinateur : ${tracked.filter(isEnv).map((p) => `git rm --cached "${p}"`).join(" ; ")}.` : ""} ${NOT_ENV} ${ASK_END}`,
  });
  item("Fichiers .env protégés par .gitignore", exposed.length ? "ko" : envOnDisk.length ? "ok" : "na",
    exposed.length ? "" : envOnDisk.length ? `${plural(envOnDisk.length, "fichier bien ignoré", "fichiers bien ignorés")}` : "aucun fichier .env dans le projet");
  if (history.length) add({
    level: "must", title: "Un fichier .env est resté dans l'historique de git",
    why: "Même supprimé aujourd'hui, un fichier commité une fois reste lisible dans l'historique. Si le dépôt est ou devient public, ses clés sont exposées.",
    action: "Régénère chaque clé que ce fichier contenait (dans le tableau de bord de chaque service). C'est la seule vraie protection : nettoyer l'historique est possible, mais délicat et pas indispensable une fois les clés changées.",
    details: history.map((p) => `${p} — présent dans un ancien commit`),
    manual: "Claude Code ne peut pas le faire à ta place : la régénération se fait dans le tableau de bord de chaque service.",
  });
  item("Fichiers .env oubliés dans l'historique de git", !isRepo ? "na" : history.length ? "ko" : "ok", !isRepo ? "pas de dépôt git" : history.length ? "" : "aucun");
}

// ---------- 2. Clés écrites dans le code ----------
{
  const hits = [], publicVars = new Map();
  for (const p of scannable) {
    const c = text(p); if (!c) continue;
    for (const h of secretsIn(c)) hits.push({ ...h, file: p });
  }
  for (const p of [...scannable, ...new Set([...files, ...ignored])].filter((p, i, a) => a.indexOf(p) === i)) {
    const c = text(p); if (!c) continue;
    for (const m of c.matchAll(PUBLIC_VAR)) if (PUBLIC_BAD.test(m[0]) && !/ANON|PUBLISHABLE/.test(m[0])) {
      if (!publicVars.has(m[0])) publicVars.set(m[0], new Set());
      publicVars.get(m[0]).add(p);
    }
  }
  const service = hits.filter((h) => h.service);
  if (service.length) add({
    level: "must", title: "La clé Supabase « service_role » est dans ton code",
    why: "Cette clé contourne toutes les règles de sécurité de ta base : avec elle, on peut lire, modifier et supprimer toutes tes données.",
    action: "1. Régénère-la (voir le détail). 2. Mets la nouvelle dans .env.local sous le nom SUPABASE_SERVICE_ROLE_KEY. 3. Dans le code, remplace la valeur par process.env.SUPABASE_SERVICE_ROLE_KEY, uniquement côté serveur.",
    details: [...service.map((h) => `${h.file}:${h.line} — ${h.value}`), `À régénérer : ${FIX["clé Supabase service_role"][1]}`],
    before: "Régénère la clé avant de lancer cette consigne : l'ancienne ne vaudra plus rien, même si Claude la voit en ouvrant le fichier.",
    prompt: `La clé Supabase service_role est écrite en dur ici : ${service.map((h) => `${h.file} ligne ${h.line}`).join(", ")}. Remplace-la par process.env.SUPABASE_SERVICE_ROLE_KEY et vérifie que ce code ne tourne que côté serveur (route API, Server Action), jamais dans un composant client. Ne recopie pas l'ancienne valeur dans ta réponse. ${NOT_ENV} ${ASK_END}`,
  });
  item("Clé Supabase service_role dans le code", service.length ? "ko" : "ok", service.length ? "" : "absente");
  const others = hits.filter((h) => !h.service);
  const must = others.filter((h) => h.level === "must"), soft = others.filter((h) => h.level === "advice");
  if (must.length) add({
    level: "must", title: `${plural(must.length, "clé écrite", "clés écrites")} directement dans le code`,
    why: "Une clé dans le code part avec chaque commit et chaque copie du projet. Quelqu'un qui la trouve peut l'utiliser à tes frais.",
    action: "1. Régénère chaque clé (l'endroit est indiqué dans le détail) : l'ancienne ne marchera plus, même si quelqu'un l'a copiée. 2. Mets la nouvelle dans .env.local, sous le nom indiqué. 3. Dans le code, remplace la valeur par process.env.NOM, côté serveur uniquement.",
    copy: [...new Set(must.map((h) => (FIX[h.name] || [])[0]).filter((v) => v && !/ /.test(v)))].map((v) => `${v}=colle-ta-nouvelle-cle-ici`).join("\n") || undefined,
    details: must.map((h) => `${h.file}:${h.line} — ${h.name} (${h.value}) → variable ${(FIX[h.name] || ["NOM_DE_LA_CLE"])[0]} · à régénérer : ${(FIX[h.name] || ["", "dans le service concerné"])[1]}`),
    before: "Régénère les clés avant de lancer cette consigne : les anciennes ne vaudront plus rien, même si Claude les voit en ouvrant les fichiers.",
    prompt: `Des clés sont écrites en dur dans le code. Remplace chacune par sa variable d'environnement : ${must.map((h) => `${h.file} ligne ${h.line} → process.env.${(FIX[h.name] || ["NOM_DE_LA_CLE"])[0].split(" ")[0]}`).join(" ; ")}. Si le code qui utilise une de ces clés tourne dans le navigateur, déplace l'appel dans une route API côté serveur. Ne recopie aucune ancienne valeur dans ta réponse. ${NOT_ENV} ${ASK_END}`,
  });
  item("Clés et mots de passe écrits dans le code", must.length ? "ko" : "ok", must.length ? "" : `aucun dans ${plural(scannable.length, "fichier", "fichiers")} (Anthropic, OpenAI, Stripe, AWS, GitHub, Telegram, Supabase…)`);
  if (soft.length) add({
    level: "advice", title: `${plural(soft.length, "jeton à vérifier", "jetons à vérifier")} dans le code`,
    why: "Ces valeurs ressemblent à des clés, mais elles sont parfois publiques par nature (clé de test, clé Google limitée à ton site).",
    action: "Vérifie pour chacune qu'elle peut être publique. Dans le doute, déplace-la dans .env.local.",
    details: soft.map((h) => `${h.file}:${h.line} — ${h.name} (${h.value})${h.note ? " : " + h.note : ""}`),
    prompt: `Ces valeurs ressemblent à des clés : ${soft.map((h) => `${h.file} ligne ${h.line} (${h.name})`).join(" ; ")}. Dis-moi pour chacune si elle peut rester publique ; sinon, remplace-la par une variable d'environnement (${[...new Set(soft.map((h) => (FIX[h.name] || ["NOM"])[0]))].join(", ")}). Ne recopie aucune valeur dans ta réponse. ${NOT_ENV} ${ASK_END}`,
  });
  item("Clés de test et clés Google", soft.length ? "ko" : "ok", soft.length ? "" : "aucune");
  if (publicVars.size) add({
    level: "must", title: "Une variable secrète est rendue publique",
    why: "Tout ce qui commence par NEXT_PUBLIC_ (ou VITE_, EXPO_PUBLIC_…) est envoyé dans le navigateur : n'importe quel visiteur peut le lire.",
    action: "Retire le préfixe de ces variables et utilise-les seulement côté serveur (route API, Server Action). Si l'application a déjà été mise en ligne avec, régénère les clés.",
    details: [...publicVars].map(([v, ps]) => `${v} — ${[...ps].slice(0, 3).join(", ")}`),
    prompt: `Ces variables sont secrètes mais leur préfixe les envoie dans le navigateur : ${[...publicVars.keys()].join(", ")}. Renomme-les sans le préfixe et déplace leur utilisation côté serveur (route API ou Server Action). ${NOT_ENV} Dis-moi seulement quelles lignes je dois renommer dans .env.local. ${ASK_END}`,
  });
  item("Variables secrètes rendues publiques (NEXT_PUBLIC_…, VITE_…)", publicVars.size ? "ko" : "ok", publicVars.size ? "" : "aucune");
}

// ---------- 3. Fichiers des outils IA ----------
{
  const local = files.filter((p) => /(^|\/)\.claude\/settings\.local\.json$|(^|\/)\.claude\/.*\.local\.(json|md)$|(^|\/)CLAUDE\.local\.md$/.test(p));
  const mcp = files.filter((p) => /(^|\/)(\.mcp\.json|\.cursor\/mcp\.json|\.vscode\/mcp\.json|\.windsurf\/mcp\.json|mcp_config\.json)$/.test(p));
  const tokens = [];
  for (const p of mcp) {
    const c = text(p); if (!c) continue;
    if (secretsIn(c).length) { tokens.push(p); continue; }
    if (/"[^"]*(token|key|secret|password|authorization|bearer)[^"]*"\s*:\s*"(?!\$\{)(?:Bearer\s+)?[A-Za-z0-9_\-.]{16,}"/i.test(c)) tokens.push(p);
  }
  if (tokens.length) add({
    level: "must", title: "Un jeton est écrit dans la configuration MCP",
    why: "Le fichier de configuration MCP est souvent partagé avec le projet. Un jeton écrit en clair dedans part avec lui.",
    action: "Remplace la valeur par une référence à une variable d'environnement, puis régénère le jeton s'il a déjà été commité.",
    copy: `"env": { "API_TOKEN": "\${API_TOKEN}" }`,
    details: tokens.map((p) => `${p} — ${how(p)}`),
    before: "Régénère le jeton avant de lancer cette consigne : l'ancien ne vaudra plus rien, même si Claude le voit.",
    prompt: `Dans ${tokens.join(", ")}, un jeton est écrit en clair. Remplace la valeur par une référence à une variable d'environnement (par exemple "\${NOM_DU_JETON}") et dis-moi quelle variable je dois définir. Ne recopie pas l'ancienne valeur dans ta réponse. ${ASK_END}`,
  });
  item("Jetons dans la configuration MCP", tokens.length ? "ko" : mcp.length ? "ok" : "na", tokens.length ? "" : mcp.length ? "aucun jeton en clair" : "pas de configuration MCP dans le projet");
  if (local.length) add({
    level: "advice", title: "Tes réglages personnels de Claude Code partiraient avec le projet",
    why: "Les fichiers « .local » de Claude Code sont faits pour rester sur ta machine : ils peuvent contenir tes chemins, tes autorisations et tes habitudes.",
    action: "Ajoute-les à ton .gitignore" + (local.some((p) => tracked.includes(p)) ? " et retire-les du suivi de git (ils restent sur ton ordinateur)." : "."),
    copy: ".claude/settings.local.json\nCLAUDE.local.md" + (local.some((p) => tracked.includes(p)) ? `\n\n# puis dans le terminal :\ngit rm --cached ${local.filter((p) => tracked.includes(p)).map((p) => `"${p}"`).join(" ")}` : ""),
    details: local.map((p) => `${p} — ${how(p)}`),
    prompt: `Ajoute .claude/settings.local.json et CLAUDE.local.md à mon .gitignore${local.some((p) => tracked.includes(p)) ? `, puis retire-les du suivi de git sans les supprimer de mon ordinateur (git rm --cached)` : ""}. ${ASK_END}`,
  });
  item("Réglages personnels de Claude Code (.claude/settings.local.json)", local.length ? "ko" : "ok", local.length ? "" : "ils restent sur ton ordinateur");
  const rules = files.filter((p) => /(^|\/)(CLAUDE\.md|AGENTS\.md|GEMINI\.md|\.cursorrules|\.windsurfrules|\.github\/copilot-instructions\.md)$|(^|\/)\.cursor\/rules\//.test(p));
  const personal = [];
  for (const p of rules) {
    const c = text(p); if (!c) continue;
    const emails = [...new Set((c.match(EMAIL) || []).filter(realEmail))];
    if (emails.length) personal.push(`${p} — ${plural(emails.length, "adresse e-mail", "adresses e-mail")} (${emails.slice(0, 2).map((e) => mask(e)).join(", ")})`);
  }
  if (personal.length) add({
    level: "advice", title: "Des adresses e-mail dans tes consignes pour l'IA",
    why: "CLAUDE.md et les fichiers de règles sont publiés avec le projet. On y met vite des infos personnelles ou des noms de clients sans y penser.",
    action: "Relis ces fichiers comme si un inconnu allait les lire, et retire ce qui ne concerne que toi.",
    details: personal,
    prompt: `Relis ${rules.join(", ")} comme si un inconnu allait les lire, et propose-moi de retirer les informations personnelles (adresses e-mail, noms de clients, URL internes). Montre-moi d'abord ce que tu veux retirer, sans rien modifier.`,
  });
  item("Infos personnelles dans les consignes pour l'IA (CLAUDE.md, AGENTS.md…)", personal.length ? "ko" : rules.length ? "ok" : "na",
    personal.length ? "" : rules.length ? `${plural(rules.length, "fichier relu", "fichiers relus")}, rien de personnel` : "pas de fichier de consignes");
}

// ---------- 4. .env.example ----------
{
  const examples = files.filter(isEnvExample), bad = [];
  const entropy = (s) => { const f = {}; for (const ch of s) f[ch] = (f[ch] || 0) + 1; return Object.values(f).reduce((h, n) => h - (n / s.length) * Math.log2(n / s.length), 0); };
  for (const p of examples) {
    const c = text(p); if (!c) continue;
    c.split(/\r?\n/).forEach((line, i) => {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/); if (!m) return;
      const v = m[2].trim().replace(/^["']|["']$/g, "");
      if (!v || PLACEHOLDER.test(v)) return;
      if (/^eyJ/.test(v) && ["anon", "authenticated"].includes(jwtRole(v))) return;   // clé publique (ex. clé de démo Supabase locale)
      const looksKey = secretsIn(v).length > 0;
      const random = v.length >= 20 && !/^https?:\/\//.test(v) && /\d/.test(v) && /[A-Za-z]/.test(v) && entropy(v) > 3.5 && !/\s/.test(v);
      if (looksKey || random) bad.push(`${p}:${i + 1} — ${m[1]} contient une valeur qui ressemble à une vraie clé (${mask(v)})`);
    });
  }
  if (bad.length) add({
    level: "must", title: "Ton fichier d'exemple contient de vraies valeurs",
    why: "Le .env.example est fait pour être publié : il montre quelles variables remplir. S'il a été copié depuis ton .env, il publie tes vraies clés.",
    action: "Remplace chaque valeur par un texte du type « ta-cle-ici », puis régénère les clés concernées si le fichier a déjà été commité.",
    copy: "ANTHROPIC_API_KEY=ta-cle-ici",
    details: bad,
    before: "Régénère d'abord les clés concernées : les anciennes ne vaudront plus rien, même si Claude les voit.",
    prompt: `Dans ${[...new Set(bad.map((b) => b.split(":")[0]))].join(", ")}, remplace chaque valeur par un texte d'exemple (comme « ta-cle-ici »), en gardant les noms de variables. Ne recopie aucune valeur dans ta réponse. N'ouvre pas les autres fichiers .env*. ${ASK_END}`,
  });
  item("Vraies valeurs dans .env.example", bad.length ? "ko" : examples.length ? "ok" : "na", bad.length ? "" : examples.length ? "seulement des valeurs d'exemple" : "pas de .env.example");
}

// ---------- 5. Données réelles ----------
function realEmail(e) { return !/(example\.(com|org|net)|exemple\.|test\.|localhost|noreply|no-reply|users\.noreply\.github\.com|\.(png|jpe?g|svg|webp|gif)$|^[^@]+@\d+x\.)/i.test(e) && !/^(you|user|name|nom|toi|vous|email|e-mail|contact)@/i.test(e); }
{
  const out = [];
  for (const p of files) {
    const ext = (p.match(/\.([a-z0-9]+)$/i) || [])[1]; if (!ext) continue;
    const e = ext.toLowerCase();
    if (["db", "sqlite", "sqlite3", "dump", "bak", "backup"].includes(e)) { out.push(`${p} — fichier de base de données ou de sauvegarde`); continue; }
    if (!["sql", "csv", "tsv", "xlsx", "xls"].includes(e)) continue;
    const c = ["xlsx", "xls"].includes(e) ? null : text(p);
    const n = c ? new Set((c.match(EMAIL) || []).filter(realEmail)).size : 0;
    const migration = /(^|\/)(supabase\/migrations|prisma\/migrations|migrations|drizzle)\//.test(p);
    if (e === "sql" && migration && n <= 5) continue;
    if (e === "sql" && n <= 5 && !/(dump|backup|export|sauvegarde)/i.test(p)) continue;
    out.push(`${p}${n > 5 ? ` — ${n} adresses e-mail` : ""}`);
  }
  if (out.length) add({
    level: "advice", title: `${plural(out.length, "fichier de données", "fichiers de données")} dans le projet`,
    why: "Exports, sauvegardes et fichiers de test contiennent souvent de vraies données : clients, e-mails, téléphones. Les publier pose aussi un problème de RGPD.",
    action: "Retire ces fichiers du projet (ou remplace-les par de fausses données), et ajoute leur extension à ton .gitignore.",
    copy: "*.sql\n*.csv\n*.db\n*.sqlite\n*.dump\n*.bak\n!supabase/migrations/*.sql",
    details: out,
    prompt: `Retire ces fichiers du suivi de git sans les supprimer de mon ordinateur (git rm --cached), et ajoute-les à mon .gitignore : ${out.map((o) => o.split(" — ")[0]).join(", ")}. Ne les ouvre pas : ils contiennent peut-être des données personnelles. ${ASK_END}`,
  });
  item("Fichiers de données (exports, sauvegardes, bases)", out.length ? "ko" : "ok", out.length ? "" : "aucun");
}

// ---------- 6. Supabase sans RLS ----------
{
  const migs = files.filter((p) => /(^|\/)supabase\/migrations\/.*\.sql$/i.test(p)).sort();
  const pkg = text("package.json") || "";
  const usesSupabase = /@supabase\//.test(pkg);
  let created = new Map();
  if (migs.length) {
    const secured = new Set();
    const name = (raw) => { const n = raw.replace(/"/g, "").toLowerCase(); return n.includes(".") ? n : "public." + n; };
    for (const p of migs) {
      const c = (text(p) || "").replace(/--.*$/gm, "");
      for (const m of c.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?((?:"?\w+"?\.)?"?\w+"?)/gi)) if (!created.has(name(m[1]))) created.set(name(m[1]), p);
      for (const m of c.matchAll(/alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?((?:"?\w+"?\.)?"?\w+"?)\s+enable\s+row\s+level\s+security/gi)) secured.add(name(m[1]));
    }
    const open = [...created].filter(([t]) => t.startsWith("public.") && !secured.has(t));
    if (open.length) add({
      level: "must", title: `${plural(open.length, "table Supabase", "tables Supabase")} sans protection (RLS)`,
      why: "Sans RLS, n'importe qui qui a ta clé publique (elle est dans le navigateur, c'est normal) peut lire toute la table. C'est la fuite la plus fréquente sur Supabase.",
      action: "Active la RLS sur chaque table dans une nouvelle migration, puis ajoute des règles (policies) pour dire qui peut lire et écrire. Vérifie ensuite dans Supabase : Table Editor, le badge « RLS disabled » doit avoir disparu.",
      copy: open.map(([t]) => `alter table ${t} enable row level security;`).join("\n"),
      prompt: `Crée une nouvelle migration Supabase qui active la RLS sur ces tables : ${open.map(([t]) => t).join(", ")}. Puis propose des règles (policies) adaptées à la façon dont mon code utilise chaque table. Explique-moi chaque règle en une phrase avant de l'écrire, et ne l'applique pas à la base. ${ASK_END}`,
      details: [...open.map(([t, p]) => `${t} — créée dans ${p}`), "shiprun lit tes fichiers de migration, pas ta vraie base : une table créée à la main dans le tableau de bord n'apparaît pas ici."],
    });
    if (created.size) item("Protection RLS des tables Supabase", open.length ? "ko" : "ok", open.length ? "" : `activée sur ${created.size > 1 ? `les ${created.size} tables` : "la table"} de tes migrations`);
  }
  if (!created.size && (migs.length || usesSupabase)) add({
    level: "advice", title: "Vérifie la protection (RLS) de tes tables Supabase",
    why: migs.length
      ? "Tes fichiers de migration Supabase ne créent aucune table : elles ont sans doute été créées dans le tableau de bord, et shiprun ne peut pas les vérifier."
      : "Ton projet utilise Supabase, mais shiprun n'a trouvé aucun fichier de migration : tes tables ont sans doute été créées dans le tableau de bord, et il ne peut pas les vérifier.",
    action: "Ouvre Supabase → Table Editor et regarde chaque table : si le badge « RLS disabled » apparaît, active la RLS et ajoute des règles d'accès.",
    details: ["Sans RLS, n'importe qui avec ta clé publique peut lire la table."],
    prompt: "Liste les tables Supabase que mon code utilise et, pour chacune, propose le SQL pour activer la RLS et une règle (policy) adaptée à son usage. Ne te connecte pas à la base : donne-moi seulement le SQL à relire, avec une phrase d'explication par règle.",
  });
  if (!created.size && (migs.length || usesSupabase)) item("Protection RLS des tables Supabase", "ko", "à vérifier dans le tableau de bord");
  else if (!migs.length && !usesSupabase) item("Protection RLS des tables Supabase", "na", "Supabase non utilisé");
}

// ---------- 7. E-mail personnel dans les commits ----------
const PERSO = /@(gmail|googlemail|hotmail|outlook|live|msn|yahoo|ymail|icloud|me|mac|aol|gmx|proton|protonmail|pm|orange|wanadoo|free|sfr|laposte|neuf|bbox|skynet|proximus|telenet|voo|scarlet|web|t-online|libero|tiscali|yandex|mail|zoho)\.[a-z.]+$/i;
if (isRepo) {
  // Seulement TES adresses : celles de ta configuration git, ou des commits signés de ton nom.
  // Les adresses des autres contributeurs ne te concernent pas.
  const current = (git(["config", "user.email"]) || "").trim();
  const me = (git(["config", "user.name"]) || "").trim();
  const rows = (git(["log", "--all", "--format=%an\t%ae%n%cn\t%ce"]) || "").split(/\r?\n/).map((l) => l.split("\t")).filter((x) => x[1]);
  const mine = (n, e) => (!current && !me) || e.toLowerCase() === current.toLowerCase() || (me && n === me);
  const emails = [...new Set(rows.filter(([n, e]) => mine(n, e)).map(([, e]) => e.trim()))];
  const perso = emails.filter((e) => PERSO.test(e));
  if (perso.length && !PRIVATE) add({
    level: "advice", title: "Ton adresse e-mail personnelle est visible dans les commits",
    why: "Chaque commit enregistre l'adresse e-mail de son auteur. Sur un dépôt public, n'importe qui peut la lire (et des robots la collectent pour le spam).",
    action: "Pour les prochains commits, utilise ton adresse « noreply » de GitHub : tu la trouves dans GitHub → Settings → Emails, où tu peux aussi cocher « Keep my email addresses private ». Réécrire les anciens commits est possible, mais délicat et pas indispensable.",
    copy: `git config user.email "ID+pseudo@users.noreply.github.com"`,
    manual: "C'est une commande à taper toi-même, avec ton adresse noreply trouvée sur GitHub.",
    details: perso.map((e) => `${mask(e)}${e === current ? " (ta configuration actuelle)" : ""}`),
  });
  if (perso.length && PRIVATE) item("Adresse e-mail personnelle dans les commits", "na", "projet marqué privé (à revoir si tu rends le dépôt public)");
  else item("Adresse e-mail personnelle dans les commits", perso.length ? "ko" : "ok", perso.length ? "" : emails.length ? "aucune" : "aucun commit");
} else item("Adresse e-mail personnelle dans les commits", "na", "pas de dépôt git");

// ---------- 8. Ce que npm publierait ----------
{
  let pkg = null; try { pkg = JSON.parse(text("package.json") || "null"); } catch {}
  if (pkg && !pkg.private && pkg.name && pkg.version) {
    let list = null;
    try {
      const cmd = "npm pack --dry-run --json --ignore-scripts";
      const out = process.platform === "win32"
        ? execFileSync("cmd", ["/d", "/s", "/c", cmd], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60000, maxBuffer: 64 * 1024 * 1024 })
        : execFileSync("npm", cmd.split(" ").slice(1), { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
      const j = JSON.parse(out.slice(out.indexOf("[")));
      list = (j[0] && j[0].files || []).map((f) => f.path);
    } catch {}
    if (list) {
      const SENS = /(^|\/)(\.env(\.[^/]+)?|\.claude\/.*|\.cursor\/.*|\.mcp\.json|CLAUDE(\.local)?\.md|AGENTS\.md|\.vscode\/.*|\.idea\/.*|\.DS_Store|.*\.log|.*\.(pem|key|p12|sql|csv|db|sqlite|dump|bak)|test\/.*|tests\/.*|__tests__\/.*|coverage\/.*|docs\/.*\.(png|jpe?g|gif|mp4))$/i;
      const bad = list.filter((p) => SENS.test(p) && !isEnvExample(p));
      const noFiles = !pkg.files && !fs.existsSync(path.join(ROOT, ".npmignore"));
      if (bad.length) add({
        level: "advice", title: `npm publierait ${plural(bad.length, "fichier inutile ou sensible", "fichiers inutiles ou sensibles")}`,
        why: "npm publie par défaut presque tout le dossier. Une fois sur npm, une version ne peut plus être corrigée : elle reste téléchargeable telle quelle.",
        action: "Liste dans package.json, avec le champ « files », seulement ce qui doit être publié. Vérifie ensuite avec npm pack --dry-run.",
        copy: `"files": [${list.filter((p) => !SENS.test(p) && !/^(README|LICEN[CS]E|package\.json)/i.test(p)).slice(0, 4).map((p) => `"${p.split("/")[0]}"`).filter((v, i, a) => a.indexOf(v) === i).join(", ") || '"cli.js"'}]`,
        details: [...bad.slice(0, 30), ...(noFiles ? ["Ton package.json n'a pas de champ « files » et il n'y a pas de .npmignore."] : [])],
        prompt: `Ajoute un champ "files" à package.json pour ne publier sur npm que ce qui est nécessaire au fonctionnement du paquet (pas les tests, les journaux, CLAUDE.md ni les fichiers .claude). Puis lance npm pack --dry-run --ignore-scripts et montre-moi la liste. ${ASK_END}`,
      });
      item("Ce que npm publierait", bad.length ? "ko" : "ok", bad.length ? "" : `${plural(list.length, "fichier", "fichiers")}, rien de sensible`);
    } else item("Ce que npm publierait", "na", "npm n'a pas pu être lancé : vérifie avec npm pack --dry-run");
  } else item("Ce que npm publierait", "na", "pas un paquet npm");
}

// ---------- 9. Petits nettoyages ----------
{
  const HOME = /(?:\/Users\/|\/home\/|[A-Za-z]:\\{1,2}Users\\{1,2})([A-Za-z0-9._-]+)/g;
  const GENERIC = /^(runner|user|username|users|you|votre|ton|nom|name|me|moi|example|exemple|shared|public|default|admin|node|ubuntu|vscode|app|dev|x|xxx|toi|prenom|john|jane|foo)$/i;
  const homes = [];
  for (const p of scannable) {
    const c = text(p); if (!c) continue;
    const who = new Set();
    for (const m of c.matchAll(HOME)) if (!GENERIC.test(m[1]) && !/nom|name|toi|user|pseudo/i.test(m[1]) && !m[1].startsWith("$") && !/[<{]/.test(m[1])) who.add(m[1]);
    if (who.size) homes.push(`${p} — chemin vers le dossier de « ${[...who][0]} »`);
  }
  if (homes.length) add({
    level: "clean", title: "Des chemins de ton ordinateur sont écrits dans le code",
    why: "Un chemin comme /Users/ton-nom/… révèle ton nom, et il ne marchera pas chez les autres.",
    action: "Remplace ces chemins par des chemins relatifs au projet, ou par une variable d'environnement.",
    copy: `path.join(__dirname, "dossier")`,
    details: homes.slice(0, 20),
    prompt: `Remplace les chemins absolus vers mon ordinateur (/Users/…, C:\\Users\\…) par des chemins relatifs au projet ou par une variable d'environnement, dans : ${homes.slice(0, 20).map((h) => h.split(" — ")[0]).join(", ")}. ${ASK_END}`,
  });
  item("Chemins de ton ordinateur dans le code (/Users/ton-nom/…)", homes.length ? "ko" : "ok", homes.length ? "" : "aucun");
  const junk = files.filter((p) => /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|npm-debug\.log.*|yarn-error\.log|.*\.log|.*\.swp|.*~)$/.test(p) || /(^|\/)(node_modules|\.idea|\.next)\//.test(p));
  const vscode = files.filter((p) => /(^|\/)\.vscode\//.test(p) && !/\/(extensions|launch|tasks)\.json$/.test(p));
  if (junk.length || vscode.length) {
    const pats = [...new Set(junk.map((p) => /node_modules\//.test(p) ? "node_modules/" : /\.idea\//.test(p) ? ".idea/" : /\.next\//.test(p) ? ".next/" : /\.log$/.test(p) ? "*.log" : base(p)))];
    add({
      level: "clean", title: `${plural(junk.length + vscode.length, "fichier inutile", "fichiers inutiles")} dans le projet`,
      why: "Fichiers système, journaux et dossiers générés alourdissent le projet, et les journaux contiennent parfois des données ou des clés.",
      action: "Ajoute-les à ton .gitignore" + (junk.some((p) => tracked.includes(p)) ? ", puis retire-les du suivi de git avec git rm -r --cached (ils restent sur ton ordinateur)." : "."),
      copy: [...pats, ...(vscode.length ? [".vscode/settings.json"] : [])].join("\n"),
      prompt: `Ajoute à mon .gitignore : ${[...pats, ...(vscode.length ? [".vscode/settings.json"] : [])].join(", ")}. Puis retire ces fichiers du suivi de git sans les supprimer de mon ordinateur (git rm -r --cached). ${ASK_END}`,
      details: [...junk.slice(0, 15).map((p) => `${p} — ${how(p)}`), ...vscode.slice(0, 5).map((p) => `${p} — tes réglages d'éditeur, à garder pour toi si ce sont des préférences personnelles`)],
    });
  }
  item("Fichiers inutiles (système, journaux, node_modules)", junk.length || vscode.length ? "ko" : "ok", junk.length || vscode.length ? "" : "aucun");
  const top = files.filter((p) => !p.includes("/")).map((p) => p.toLowerCase());
  let pkg = null; try { pkg = JSON.parse(text("package.json") || "null"); } catch {}
  const hasLicense = top.some((p) => /^(licen[cs]e|copying)(\.|$)/.test(p));
  // Une appli marquée "private": true (par défaut avec create-next-app) n'est pas faite pour être réutilisée : pas besoin de licence.
  const isPrivate = !!(pkg && pkg.private);
  if (!hasLicense && !isPrivate) add({
    level: "clean", title: "Pas de licence",
    why: "Si ton dépôt est public : sans licence, ton code est visible, mais personne n'a légalement le droit de le réutiliser. Si tu veux qu'on puisse s'en servir, il en faut une. Si le projet reste privé, ignore ce point (ou ajoute \"private\": true dans package.json).",
    action: "Ajoute un fichier LICENSE. La licence MIT est la plus simple : tu la crées en un clic sur GitHub (Add file → Create new file → nomme-le LICENSE → « Choose a license template »).",
    details: pkg && pkg.license ? [`Ton package.json indique « ${pkg.license} », mais le fichier LICENSE manque.`] : [],
    prompt: `Ajoute un fichier LICENSE avec la licence MIT, à mon nom, pour l'année en cours. ${ASK_END}`,
  });
  item("Licence", hasLicense ? "ok" : isPrivate ? "na" : "ko", hasLicense ? "présente" : isPrivate ? "projet marqué privé (à revoir si tu rends le dépôt public)" : "");
  if (!top.some((p) => /^readme(\.|$)/.test(p))) add({
    level: "clean", title: "Pas de README",
    why: "C'est la première page que les gens voient sur GitHub : sans elle, ils ne savent pas à quoi sert ton projet ni comment le lancer.",
    action: "Écris quelques lignes : à quoi sert le projet, comment l'installer et le lancer. Claude Code peut le faire pour toi.",
    prompt: "Écris un README court pour ce projet : à quoi il sert, comment l'installer et le lancer. N'y mets aucune clé ni valeur de fichier .env. Montre-le-moi avant de l'enregistrer.",
  });
  item("README", top.some((p) => /^readme(\.|$)/.test(p)) ? "ok" : "ko", top.some((p) => /^readme(\.|$)/.test(p)) ? "présent" : "");
  const conf = files.filter((p) => /^(next|vite)\.config\.(js|mjs|cjs|ts|mts)$/.test(p));
  for (const p of conf) {
    const c = text(p) || "";
    if (/productionBrowserSourceMaps\s*:\s*true/.test(c) || (/^vite/.test(p) && /sourcemap\s*:\s*true/.test(c))) add({
      level: "advice", title: "Ton code source est visible dans le navigateur",
      why: "Les « source maps » activées en production permettent à n'importe quel visiteur de lire tout ton code d'origine, commentaires compris.",
      action: "Désactive-les dans ta configuration, sauf si tu en as vraiment besoin pour déboguer.",
      copy: /^next/.test(p) ? "productionBrowserSourceMaps: false" : "build: { sourcemap: false }",
      details: [p],
      prompt: `Désactive les source maps de production dans ${p}. ${ASK_END}`,
    });
  }
  const mapsOn = findings.some((f) => /code source est visible/.test(f.title));
  item("Code source visible dans le navigateur (source maps)", mapsOn ? "ko" : conf.length ? "ok" : "na", mapsOn ? "" : conf.length ? "désactivées" : "pas de configuration Next.js ou Vite");
}

// ---------- Rapport ----------
const LEVELS = [["must", "À faire avant de publier"], ["advice", "Conseillé"], ["clean", "Petits nettoyages"]];
const counts = Object.fromEntries(LEVELS.map(([k]) => [k, findings.filter((f) => f.level === k).length]));
const total = findings.length;
const nPts = checklist.filter((c) => c.status !== "na").length;
const nNa = checklist.length - nPts, nKo = checklist.filter((c) => c.status === "ko").length;
const CSS = `
:root{color-scheme:dark;--marine:#0B2E4A;--deep:#082238;--sable:#FFE3A6;--ciel:#5E9BA6;--rouge:#E0262B;--vert:#9BD3A0;--muted:#A9C1D1;
--sans:"Space Grotesk",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--mono:"Space Mono",ui-monospace,"SF Mono",Menlo,Consolas,monospace}
body{margin:0;background:var(--marine);color:#fff;font:16px/1.55 var(--sans)}
main{max-width:760px;margin:0 auto;padding:36px 20px 72px}
.logo{font:700 30px var(--sans);letter-spacing:-.5px;margin:0 0 6px}.pill{display:inline-block;margin-left:2px;padding:0 12px;background:var(--rouge);border-radius:999px}
.sub{color:var(--muted);margin:0 0 28px}
section{background:var(--deep);border:2px solid var(--deep);border-radius:12px;padding:22px 24px;margin:22px 0;box-shadow:8px 8px 0 var(--ciel)}
section.must{box-shadow:8px 8px 0 var(--rouge)}section.clean{box-shadow:8px 8px 0 var(--muted)}
h2{margin:34px 0 0;font:700 12px var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--sable)}
h3{margin:0 0 8px;font-size:20px;line-height:1.3}
.big{font-size:52px;font-weight:700;line-height:1.1;color:var(--sable)}.big small{display:block;font-size:16px;font-weight:400;color:var(--muted);margin-top:4px}
.levels{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}.levels span{font:700 13px var(--mono);border:2px solid var(--ciel);border-radius:999px;padding:4px 12px}
.levels .m{border-color:var(--rouge)}
ul{padding-left:20px}li{margin:7px 0}em{color:var(--muted);font-style:normal}
code,pre{font-family:var(--mono);font-size:.9em}code{background:var(--marine);padding:1px 6px;border-radius:4px}
.tip{background:var(--ciel);color:#fff;border-radius:8px;padding:12px 14px;margin:14px 0 0}
.copy{position:relative;margin:10px 0 0}.copy pre{background:var(--marine);border-radius:6px;padding:12px 92px 12px 14px;margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.ask pre{font:15px/1.5 var(--sans)}
.copy button{position:absolute;top:6px;right:6px;font:700 11px var(--mono);letter-spacing:.04em;background:var(--sable);color:var(--marine);border:0;border-radius:999px;padding:4px 10px;cursor:pointer}
.ask{margin:16px 0 0;padding-top:14px;border-top:1px dashed var(--ciel)}.asklabel{margin:0 0 6px;font:700 12px var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--ciel)}
.before{margin:0 0 8px;color:var(--sable);font-size:15px}
.checks ul{padding:0;margin:0}.checks li{list-style:none;display:flex;gap:10px;margin:9px 0;line-height:1.4}.checks b{font-weight:600}
.checks .ic{flex:0 0 18px;font-weight:700;text-align:center}.checks .ok .ic{color:var(--vert)}.checks .ko .ic{color:var(--rouge)}.checks .na{color:var(--muted)}.checks .na b{font-weight:400}
.checks a{color:var(--sable)}.sum{margin:0 0 12px;color:var(--muted)}.sum b{color:#fff}section:target{outline:3px solid var(--sable)}
details{margin:14px 0 0}summary{cursor:pointer;color:var(--ciel);font:700 13px var(--mono);letter-spacing:.04em}summary::marker{color:var(--ciel)}details[open] summary{margin-bottom:6px}
details li{font-family:var(--mono);font-size:13px;word-break:break-all}
footer{color:var(--muted);font-size:13px;margin-top:34px;line-height:1.6}footer a{color:var(--sable)}
`;
const COPY_JS = `document.querySelectorAll(".copy button").forEach(function(b){b.onclick=function(){var t=b.previousElementSibling.textContent;function done(){b.textContent="COPIÉ ✓";setTimeout(function(){b.textContent="COPIER"},1500)}if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(t).then(done,fb)}else fb();function fb(){var a=document.createElement("textarea");a.value=t;document.body.appendChild(a);a.select();try{document.execCommand("copy");done()}catch(e){}a.remove()}}})`;
const ask = (f) => f.prompt
  ? `<div class="ask"><p class="asklabel">Ou demande à Claude Code</p>${f.before ? `<p class="before">⚠ ${esc(f.before)}</p>` : ""}<div class="copy"><pre>${esc(f.prompt)}</pre><button type="button">COPIER</button></div></div>`
  : f.manual ? `<div class="ask"><p class="asklabel">Avec Claude Code ?</p><p class="before">${esc(f.manual)}</p></div>` : "";
const card = (f) => `<section class="${f.level}" id="${f.id}"><h3>${esc(f.title)}</h3><p>${esc(f.why)}</p><div class="tip">${esc(f.action)}</div>${f.copy ? `<div class="copy"><pre>${esc(f.copy)}</pre><button type="button">COPIER</button></div>` : ""}${ask(f)}${f.details && f.details.length ? `<details><summary>Voir le détail</summary><ul>${f.details.map((d) => `<li>${esc(d)}</li>`).join("")}</ul></details>` : ""}</section>`;
const headline = total
  ? `<div class="big">${total}<small>${total > 1 ? "actions pour un projet plus sûr" : "action pour un projet plus sûr"}</small></div><div class="levels">${LEVELS.filter(([k]) => counts[k]).map(([k, l]) => `<span class="${k === "must" ? "m" : ""}">${counts[k]} · ${l.toLowerCase()}</span>`).join("")}</div>`
  : `<div class="big">0<small>action proposée : rien à corriger parmi les ${nPts} points vérifiés</small></div>`;
const html = `<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>shiprun · ${esc(path.basename(ROOT))}</title><style>${CSS}</style>
<main><h1 class="logo">ship<span class="pill">run</span></h1>
<p class="sub">Projet <b>${esc(path.basename(ROOT))}</b> · ${nPts} points vérifiés · ${plural(files.length, "fichier vérifié", "fichiers vérifiés")}. Tout est resté sur ton ordinateur, et rien n'a été modifié.${isRepo ? "" : " Ce dossier n'est pas un dépôt git : les contrôles liés à git ont été sautés."}</p>
<section>${headline}</section>
${LEVELS.map(([k, l]) => counts[k] ? `<h2>${l}</h2>${findings.filter((f) => f.level === k).map(card).join("\n")}` : "").join("\n")}
<h2>Tout ce que shiprun a vérifié</h2><section class="checks"><p class="sum"><b>${nPts - nKo}</b> ${nPts - nKo > 1 ? "points en ordre" : "point en ordre"}${nKo ? ` · <b>${nKo}</b> à corriger` : ""}${nNa ? ` · ${nNa} non ${nNa > 1 ? "concernés" : "concerné"} par ce projet` : ""}</p><ul>${checklist.map((c) => `<li class="${c.status}"><span class="ic">${c.status === "ok" ? "✓" : c.status === "ko" ? "✗" : "–"}</span><span><b>${esc(c.label)}</b>${c.status === "ko" ? ` · <a href="#${c.ref}">voir l'action</a>` : c.note ? ` · <em>${c.status === "na" ? "non concerné : " : ""}${esc(c.note)}</em>` : ""}</span></li>`).join("")}</ul></section>
<h2>Ce que shiprun ne vérifie pas</h2><section><ul>
<li><b>Les failles connues de tes dépendances</b> : lance <code>npm audit</code>.</li>
<li><b>Les paquets proposés par l'IA</b> : avant d'installer un paquet que tu ne connais pas, regarde sur npmjs.com qu'il existe depuis longtemps et qu'il est téléchargé.</li>
<li><b>Les règles réelles de ta base de données</b> : shiprun lit tes fichiers, pas ta base Supabase.</li>
<li><b>Les routes d'API sans protection</b> : une route qui appelle Claude ou OpenAI sans vérifier qui est connecté peut être utilisée par n'importe qui, à tes frais. Mets aussi une limite de dépense chez chaque fournisseur.</li>
<li><b>La logique de ton application</b> : qui a le droit de voir quoi.</li>
</ul><p class="tip">shiprun repère les oublis les plus courants. Il ne remplace pas un audit de sécurité.</p></section>
<footer>shiprun v${VERSION} · Les clés trouvées sont masquées dans ce rapport (seuls les premiers caractères apparaissent). Les consignes pour Claude Code ne contiennent jamais de clé : seulement des noms de fichiers et de variables. Il montre des noms de fichiers : relis-le avant d'en partager une capture.<br>Ça t'a servi ? Une étoile sur GitHub aide à faire connaître shiprun : <a href="https://github.com/Francoisnollet/shiprun" target="_blank" rel="noopener">github.com/Francoisnollet/shiprun</a></footer></main><script>${COPY_JS}</script></html>`;

const out = arg("--out", path.join(process.env.SHIPRUN_HOME || path.join(os.homedir(), ".shiprun"), "rapport.html"));
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html);
const jsonOut = arg("--json", null);
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ checklist, findings, files: files.length, isRepo }, null, 2));

console.log(`\nshiprun v${VERSION} · ${path.basename(ROOT)} · ${nPts} points vérifiés, ${plural(files.length, "fichier", "fichiers")}`);
if (!total) console.log(`Rien à corriger parmi les ${nPts} points vérifiés. (Ça ne remplace pas un audit de sécurité.)`);
else {
  console.log(`${total} ${total > 1 ? "actions" : "action"} pour un projet plus sûr :`);
  for (const [k, l] of LEVELS) if (counts[k]) console.log(`  ${k === "must" ? "●" : "○"} ${counts[k]} · ${l.toLowerCase()}`);
}
console.log(`Rapport : ${out}\n`);
if (!process.argv.includes("--no-open")) {
  const [cmd, args] = process.platform === "darwin" ? ["open", [out]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", out]] : ["xdg-open", [out]];
  try { spawn(cmd, args, { detached: true, stdio: "ignore" }).unref(); } catch {}
}
