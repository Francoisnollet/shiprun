// Tests de shiprun : crée de faux projets dans un dossier temporaire, lance shiprun dessus,
// et vérifie que le bon contrôle se déclenche. Les fausses clés sont construites ici, morceau par morceau,
// pour qu'aucune clé complète n'apparaisse dans le dépôt. Lancer : node test/run.js
const fs = require("fs"), path = require("path"), os = require("os");
const { execFileSync } = require("child_process");
const CLI = path.join(__dirname, "..", "cli.js");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "shiprun-test-"));
const r = (n) => Array.from({ length: n }, (_, i) => "aB3xK9pQ2mZ7"[i % 12]).join("");
const FAKE = {
  anthropic: "sk-" + "ant-api03-" + r(40),
  openai: "sk-" + "proj-" + r(40),
  github: "gh" + "p_" + r(36),
  telegram: "7123456789" + ":AA" + r(33),
};
const PUB = "NEXT_" + "PUBLIC_";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
FAKE.service = "eyJ" + b64({ alg: "HS256" }).slice(3) + "." + b64({ role: "service_role", iss: "supabase" }) + "." + r(30);
FAKE.anon = "eyJ" + b64({ alg: "HS256" }).slice(3) + "." + b64({ role: "anon", iss: "supabase" }) + "." + r(30);

let fails = 0, n = 0;
function project(name, files, { git = true, email = "1+t@users.noreply.github.com", commit = true, after = null } = {}) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); }
  if (git) {
    const g = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
    g("init", "-q"); g("config", "user.name", "Test"); g("config", "user.email", email); g("config", "commit.gpgsign", "false");
    if (commit) { g("add", "-A"); g("commit", "-q", "-m", "init"); }
    if (after) after(g, dir);
  }
  return dir;
}
function run(dir) {
  const out = path.join(dir, "..", path.basename(dir) + ".html"), json = path.join(dir, "..", path.basename(dir) + ".json");
  execFileSync("node", [CLI, "--path", dir, "--no-open", "--out", out, "--json", json], { stdio: "ignore" });
  return { ...JSON.parse(fs.readFileSync(json, "utf8")), html: fs.readFileSync(out, "utf8") };
}
function expect(label, cond) { n++; if (!cond) { fails++; console.log("  ✗ " + label); } else console.log("  ✓ " + label); }
const has = (res, re, level) => res.findings.some((f) => re.test(f.title) && (!level || f.level === level));
const ok = (res, re) => res.checklist.some((c) => re.test(c.label) && c.status === "ok");
const status = (res, re) => (res.checklist.find((c) => re.test(c.label)) || {}).status;
const noLeak = (res) => !Object.values(FAKE).some((k) => res.html.includes(k));

const BASE = { "README.md": "# Projet\n", "LICENSE": "MIT\n", ".gitignore": ".env*\n!.env.example\n" };

console.log("Projet propre");
let res = run(project("propre", { ...BASE, "index.js": "const k = process.env.ANTHROPIC_API_KEY;\nconst a = '" + FAKE.anon + "';\n", ".env.local": "ANTHROPIC_API_KEY=" + FAKE.anthropic + "\n", ".env.example": "ANTHROPIC_API_KEY=ta-cle-ici\n" }));
expect("aucune action proposée", res.findings.length === 0);
expect("le .env ignoré est salué", ok(res, /\.env protégés/));
expect("chaque vérification a sa ligne (19)", res.checklist.length === 19);
expect("la clé anon (publique) n'est pas signalée", !has(res, /clé/));
if (res.findings.length) console.log(res.findings.map((f) => "    → " + f.title).join("\n"));

console.log(".env non ignoré");
res = run(project("env", { "README.md": "x", "LICENSE": "x", ".env": "OPENAI_API_KEY=" + FAKE.openai + "\n" }));
expect("signalé comme à faire", has(res, /\.env pas protégé/, "must"));
expect("propose git rm --cached", res.findings.some((f) => /git rm --cached/.test(f.copy || "")));
expect("aucune clé complète dans le rapport", noLeak(res));

console.log(".env resté dans l'historique");
res = run(project("historique", { ...BASE, ".gitignore": "", ".env": "X=1\n" }, { after: (g, d) => { fs.writeFileSync(path.join(d, ".gitignore"), ".env\n"); g("rm", "-q", "--cached", ".env"); g("add", "-A"); g("commit", "-q", "-m", "fix"); } }));
expect("historique signalé", has(res, /historique/, "must"));
expect("le .env actuel n'est plus exposé", !has(res, /pas protégé/));

console.log("Clés dans le code");
res = run(project("cles", { ...BASE, "lib/ai.js": `const a = "${FAKE.anthropic}";\nconst g = "${FAKE.github}";\nconst t = "${FAKE.telegram}";\n`, "lib/db.js": `const s = "${FAKE.service}";\nconst u = "postgresql://postgres.abc:${r(16)}@aws-0-eu.pooler.supabase.com:6543/postgres";\n`, "lib/demo.js": `const k = "sk-ant-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";\n` }));
expect("service_role signalée à part", has(res, /service_role/, "must"));
const cles = res.findings.find((f) => /écrites? directement/.test(f.title));
expect("4 clés trouvées (Anthropic, GitHub, Telegram, base de données)", cles && cles.details.length === 4);
expect("le texte d'exemple xxxx n'est pas pris pour une clé", cles && !cles.details.some((d) => /demo\.js/.test(d)));
expect("conseil adapté : bon nom de variable et endroit où régénérer", cles && /process\.env\.ANTHROPIC_API_KEY/.test(cles.prompt) && /process\.env\.TELEGRAM_BOT_TOKEN/.test(cles.prompt) && cles.details.some((d) => /console\.anthropic\.com/.test(d)) && /ANTHROPIC_API_KEY=/.test(cles.copy));
expect("consigne Claude : régénérer d'abord, ne pas ouvrir les .env", cles && /Régénère/.test(cles.before) && /\.env\*/.test(cles.prompt));
expect("aucune clé complète dans le rapport", noLeak(res));

console.log("Variable secrète rendue publique");
res = run(project("public", { ...BASE, "app/page.tsx": "const k = process.env." + PUB + "OPENAI_API_KEY;\nconst u = process.env." + PUB + "SUPABASE_ANON_KEY;\n", ".env.local": PUB + "SUPABASE_SERVICE_ROLE_KEY=x\n" }));
const pub = res.findings.find((f) => /rendue publique/.test(f.title));
expect("signalée", !!pub);
expect("OpenAI et service_role repérées, pas la clé anon", pub && pub.details.length === 2 && !pub.details.some((d) => /ANON/.test(d)));

console.log("Fichiers des outils IA");
res = run(project("ia", { ...BASE, ".mcp.json": JSON.stringify({ mcpServers: { n8n: { command: "npx", env: { N8N_API_KEY: r(32) } } } }, null, 2), ".claude/settings.local.json": "{}", "CLAUDE.md": "Client : jean.dupont@cabinet-dupont.be\n" }));
expect("jeton MCP signalé", has(res, /configuration MCP/, "must"));
expect("settings.local.json signalé", has(res, /réglages personnels/));
expect("e-mail dans CLAUDE.md signalé", has(res, /consignes pour l'IA/));

console.log("MCP propre");
res = run(project("mcp-ok", { ...BASE, ".mcp.json": JSON.stringify({ mcpServers: { n8n: { command: "npx", env: { N8N_API_KEY: "${N8N_API_KEY}" } } } }) }));
expect("rien signalé", !has(res, /MCP/) && ok(res, /configuration MCP/));

console.log(".env.example avec de vraies valeurs");
res = run(project("example", { ...BASE, ".env.example": "ANTHROPIC_API_KEY=" + FAKE.anthropic + "\nSESSION_SECRET=" + r(32) + "\nNEXT_PUBLIC_SITE_URL=https://exemple.be\nPORT=3000\n" }));
const ex = res.findings.find((f) => /fichier d'exemple/.test(f.title));
expect("signalé, 2 valeurs (pas l'URL ni le port)", ex && ex.details.length === 2);
expect("aucune clé complète dans le rapport", noLeak(res));

console.log("Données réelles");
const csv = "nom,email\n" + Array.from({ length: 8 }, (_, i) => `Client ${i},client${i}@entreprise${i}.be`).join("\n");
res = run(project("donnees", { ...BASE, "exports/clients.csv": csv, "backup.db": "x", "supabase/migrations/001_init.sql": "create table public.notes (id int);\nalter table public.notes enable row level security;\n" }));
const d = res.findings.find((f) => /fichiers? de données/.test(f.title));
expect("csv (avec e-mails) et .db signalés, pas la migration", d && d.details.length === 2 && d.details.some((x) => /8 adresses/.test(x)) && !d.details.some((x) => /migrations/.test(x)));

console.log("Supabase sans RLS");
res = run(project("rls", { ...BASE, "supabase/migrations/001.sql": "create table public.profiles (id uuid);\ncreate table if not exists \"messages\" (id int);\ncreate table private.logs (id int);\nalter table public.profiles enable row level security;\n" }));
const rls = res.findings.find((f) => /RLS/.test(f.title));
expect("seule la table messages est signalée", rls && rls.level === "must" && /public\.messages/.test(rls.copy) && !/profiles|logs/.test(rls.copy));
res = run(project("rls-tableau", { ...BASE, "package.json": JSON.stringify({ name: "app", private: true, dependencies: { "@supabase/supabase-js": "^2" } }) }));
expect("Supabase sans migrations : conseil de vérifier le tableau de bord", has(res, /Vérifie la protection/, "advice"));

res = run(project("rls-0-table", { ...BASE, "supabase/migrations/001.sql": "create function hello() returns text as $$ select 'x' $$ language sql;\n" }));
expect("migrations sans table : pas de faux « tout va bien », conseil de vérifier", has(res, /Vérifie la protection/, "advice") && !ok(res, /RLS/));
const u16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("create table public.secrets (id int);\n", "utf16le")]);
const d16 = project("rls-utf16", BASE, { commit: false });
fs.mkdirSync(path.join(d16, "supabase/migrations"), { recursive: true }); fs.writeFileSync(path.join(d16, "supabase/migrations/001.sql"), u16);
res = run(d16);
expect("migration en UTF-16 (PowerShell) bien lue", has(res, /sans protection \(RLS\)/, "must"));

console.log("E-mail personnel dans les commits");
res = run(project("email", BASE, { email: "francois.test@gmail.com" }));
expect("signalé", has(res, /e-mail personnelle/));
expect("adresse masquée dans le rapport", !res.html.includes("francois.test@gmail.com"));

res = run(project("email-autre", BASE, { after: (g, d) => { fs.writeFileSync(path.join(d, "b.txt"), "x"); g("add", "-A"); g("-c", "user.name=Autre", "-c", "user.email=autre.personne@gmail.com", "commit", "-q", "-m", "contrib"); } }));
expect("l'adresse d'un autre contributeur n'est pas signalée", !has(res, /e-mail personnelle/));
res = run(project("example-anon", { ...BASE, ".env.example": "NEXT_PUBLIC_SUPABASE_ANON_KEY=" + FAKE.anon + "\n" }));
expect("la clé publique anon dans .env.example n'est pas signalée", !has(res, /fichier d'exemple/));

console.log("Ce que npm publierait");
res = run(project("npm", { ...BASE, "package.json": JSON.stringify({ name: "mon-outil", version: "1.0.0", bin: "cli.js" }), "cli.js": "console.log(1)\n", "CLAUDE.md": "# notes\n", "test/a.test.js": "x", "debug.log": "x" }));
const npm = res.findings.find((f) => /npm publierait/.test(f.title));
expect("CLAUDE.md, tests et journal repérés", npm && ["CLAUDE.md", "test/a.test.js", "debug.log"].every((p) => npm.details.some((d) => d.startsWith(p))));
expect("propose le champ files", npm && /"files"/.test(npm.copy));

console.log("Petits nettoyages");
res = run(project("nettoyage", { "index.js": "const p = '/" + "Users/francois/projets/app/data.json';\nconst q = '/home/user/x';\n", ".DS_Store": "x", "node_modules/a/index.js": "x" }));
expect("chemin personnel (pas /home/user)", res.findings.some((f) => /chemins de ton ordinateur/.test(f.title) && f.details.length === 1 && /francois/.test(f.details[0])));
expect("fichiers inutiles", has(res, /fichiers? inutiles?/, "clean"));
expect("licence et README manquants", has(res, /Pas de licence/) && has(res, /Pas de README/));

res = run(project("appli-privee", { "README.md": "x", "package.json": JSON.stringify({ name: "app", private: true }) }));
expect("appli privée : pas de carte licence", !has(res, /Pas de licence/));
res = run(project("appli-privee-email", { "README.md": "x", "package.json": JSON.stringify({ name: "app", private: true }) }, { email: "francois.test@gmail.com" }));
expect("appli privée : pas de carte e-mail, ligne « non concerné »", !has(res, /e-mail personnelle/) && status(res, /e-mail personnelle/) === "na");

console.log("Liste de contrôle");
res = run(project("liste", { "README.md": "x", ".gitignore": ".env*\n", "package.json": JSON.stringify({ name: "app", private: true }), ".env.local": "X=1\n", "a.js": `const k = "${FAKE.openai}";\n` }));
expect("clé trouvée : ligne « à corriger » reliée à sa carte", (() => { const c = res.checklist.find((x) => /Clés et mots de passe/.test(x.label)); return c && c.status === "ko" && res.findings.some((f) => f.id === c.ref && /directement dans le code/.test(f.title)); })());
expect("pas de MCP : « non concerné »", status(res, /configuration MCP/) === "na");
expect("appli privée : licence « non concernée »", status(res, /^Licence/) === "na");
expect("les lignes sont dans le rapport", /Tout ce que shiprun a vérifié/.test(res.html) && /Variables secrètes rendues publiques/.test(res.html));

console.log("Source maps en production");
res = run(project("sourcemaps", { ...BASE, "next.config.mjs": "export default { productionBrowserSourceMaps: true };\n" }));
expect("signalées", has(res, /code source est visible/, "advice"));

console.log("Dossier sans git");
res = run(project("sans-git", { ...BASE, ".env": "X=" + FAKE.anthropic + "\n", "a.js": "x" }, { git: false }));
expect("fonctionne et le dit", res.isRepo === false && /pas un dépôt git/.test(res.html));
expect("le .env est signalé", has(res, /\.env pas protégé/));

console.log("Fichier pas encore commité");
res = run(project("pas-commite", { ...BASE, "lib/k.js": `const a = "${FAKE.openai}";\n` }, { commit: false }));
expect("repéré avant le premier commit", has(res, /directement dans le code/));

console.log("Chaque problème a sa consigne pour Claude Code");
const all = fs.readdirSync(TMP).filter((f) => f.endsWith(".json")).flatMap((f) => JSON.parse(fs.readFileSync(path.join(TMP, f), "utf8")).findings);
expect(`${all.length} cartes : toutes ont une consigne ou une explication`, all.length > 20 && all.every((f) => f.prompt || f.manual));
const leaks = fs.readdirSync(TMP).filter((f) => f.endsWith(".json")).filter((f) => { const j = fs.readFileSync(path.join(TMP, f), "utf8"); return Object.values(FAKE).some((k) => j.includes(k)); });
expect("aucune consigne ne contient de clé", leaks.length === 0);

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${n - fails}/${n} vérifications réussies`);
process.exit(fails ? 1 : 0);
