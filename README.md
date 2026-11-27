# shiprun

**Avant de publier ton projet : ce qui traîne, et quoi faire. Une commande, 100 % local.**

> **In English:** shiprun checks your project before you publish it: exposed `.env` files, API keys written in the code, the Supabase `service_role` key, Supabase tables without RLS, tokens in your MCP config, personal Claude Code settings, real data files, your personal email in commits, and what npm would publish. It opens a plain-language report with one action per issue. Read-only, nothing is sent anywhere. Requires Node 18+. The report and this README are in French for now.

![Exemple de rapport shiprun : les actions à faire, avec la ligne à copier et la consigne pour Claude Code](docs/apercu.png)

## Pourquoi

On entend souvent que « les vibe-codeurs laissent traîner plein de choses ». C'est vrai, et ce n'est pas un manque de sérieux : quand l'IA écrit le code, on ne voit pas tout ce qu'elle a mis dans les fichiers. Une clé collée pour tester, un `.env` oublié dans le `.gitignore`, un export de clients pour faire des essais…

shiprun passe ton projet en revue et te dit, pour chaque point, **une seule chose à faire** pour gagner en sécurité, avec la ligne à copier.

Chaque carte propose aussi **une consigne prête à coller dans Claude Code**, pour qu'il fasse la correction à ta place. Ces consignes sont pensées pour ne pas exposer tes secrets :

- elles ne contiennent **jamais de clé**, seulement des noms de fichiers, de lignes et de variables ;
- elles demandent à Claude de **ne pas ouvrir tes fichiers `.env`** : c'est toi qui y mets les nouvelles valeurs ;
- pour une clé écrite dans le code, shiprun te demande de **la régénérer d'abord** : l'ancienne ne vaut alors plus rien, même si Claude la voit en ouvrant le fichier ;
- quand Claude ne peut pas agir (régénérer une clé dans un service), la carte le dit.

Pour chaque clé trouvée, shiprun indique aussi **le nom de variable à utiliser** (`ANTHROPIC_API_KEY`…) et **l'endroit où la régénérer** (console.anthropic.com → Settings → API Keys…).

## Ce qu'il vérifie

**À faire avant de publier**
- Les fichiers `.env` qui ne sont pas protégés par `.gitignore`, ou qui sont restés dans l'historique de git.
- Les clés écrites directement dans le code : Anthropic, OpenAI, Stripe, AWS, GitHub, Telegram, Groq, Hugging Face, Supabase, clés privées, mots de passe de base de données.
- La clé Supabase `service_role`, celle qui contourne toute la sécurité de ta base.
- Les variables secrètes rendues publiques par erreur (`NEXT_PUBLIC_…`, `VITE_…`), qui partent dans le navigateur.
- Un jeton écrit en clair dans ta configuration MCP (`.mcp.json`, `.cursor/mcp.json`).
- Un `.env.example` qui contient de vraies valeurs.
- Les tables Supabase créées sans protection (RLS) dans tes migrations.

**Conseillé**
- Tes réglages personnels de Claude Code (`.claude/settings.local.json`) qui partiraient avec le projet.
- Des adresses e-mail dans tes consignes pour l'IA (`CLAUDE.md`, `AGENTS.md`, règles Cursor).
- Les fichiers de données : exports `.csv`, sauvegardes, bases `.sqlite`, avec le nombre d'adresses e-mail qu'ils contiennent.
- Ton adresse e-mail personnelle visible dans les commits.
- Ce que `npm publish` enverrait vraiment, si ton projet est un paquet npm.
- Le code source visible dans le navigateur (source maps en production).

**Petits nettoyages**
- Les chemins de ton ordinateur écrits dans le code (`/Users/ton-nom/…`).
- Fichiers système, journaux, `node_modules` commités.
- Licence ou README absents.

**Projet privé.** Si ton `package.json` contient `"private": true` (c'est le cas par défaut des applis Next.js), shiprun ne te demande ni licence ni adresse e-mail « noreply » : ces deux points ne comptent que pour un dépôt public. Attention, ce réglage empêche seulement la publication sur npm, il ne rend pas ton dépôt GitHub privé.

Le rapport se termine par **la liste complète de ce qui a été vérifié** : une ligne par point, avec ✓ (en ordre), ✗ (à corriger, avec un lien vers l'action) ou « non concerné » (par exemple, pas de configuration MCP dans ce projet). Même quand shiprun ne trouve rien, tu vois exactement ce qu'il a regardé.

![La liste de contrôle d'un projet sans problème](docs/liste.png)

## Ce dont tu as besoin : Node

shiprun se lance avec **Node 18 ou plus récent**.

Attention : **Claude Code n'installe pas Node**. Pour vérifier, ouvre un terminal et tape :

```bash
node --version
```

- Si un numéro s'affiche (par exemple `v22.1.0`) et qu'il commence par 18 ou plus : tu es prêt.
- Sinon, installe Node depuis [nodejs.org](https://nodejs.org) (version « LTS »), puis rouvre ton terminal.

## Lancer shiprun

Lance-le **à la racine de ton projet**, là où se trouve ton `package.json` ou ton dossier `.git`.

### Méthode 1 : depuis Claude Code (la plus simple)

Dans une session Claude Code ouverte sur ton projet, tape à l'invite, **avec le point d'exclamation devant** :

```
! npx shiprun@latest
```

Le `!` dit à Claude Code d'exécuter la commande directement, sans passer par Claude. Ton navigateur s'ouvre sur le rapport.

### Méthode 2 : depuis un terminal

Place-toi dans le dossier de ton projet, puis tape, **sans point d'exclamation** :

```bash
npx shiprun@latest
```

Évite de la lancer depuis un dossier nommé `shiprun`, npx s'y perdrait.

La première fois, npx te demande de confirmer l'installation temporaire : réponds `y`. Le rapport est aussi enregistré dans `~/.shiprun/rapport.html` (sous Windows : `C:\Users\<toi>\.shiprun\rapport.html`), **en dehors de ton projet**, pour qu'il ne soit jamais commité par erreur.

Le `@latest` force npx à prendre la dernière version au lieu d'une copie gardée en cache.

### Options

| Option | Rôle |
|---|---|
| `--path dossier` | Analyser un autre dossier que celui où tu te trouves |
| `--no-open` | Ne pas ouvrir le navigateur automatiquement |
| `--out fichier.html` | Écrire le rapport à un autre endroit |
| `--version` | Afficher le numéro de version |

La variable `SHIPRUN_HOME` change le dossier où le rapport est enregistré.

## Confidentialité et sécurité

- **Lecture seule** : shiprun ne modifie, ne supprime et ne committe jamais rien. C'est toi qui appliques les actions proposées.
- **Aucune donnée n'est envoyée nulle part.** Il n'y a aucun appel réseau.
- **Les clés trouvées sont masquées** dans le rapport : seuls leurs 4 premiers caractères apparaissent, avec le fichier et la ligne.
- Il ne lance **aucun script** de ton projet (pour la vérification npm, il utilise `npm pack --dry-run --ignore-scripts`).
- Il lit tes fichiers `.env` uniquement pour repérer des noms de variables dangereux, jamais pour afficher leurs valeurs.
- Le rapport affiche des noms de fichiers : relis-le avant d'en partager une capture.

## Ce que shiprun ne vérifie pas

shiprun repère les oublis les plus courants. **Il ne remplace pas un audit de sécurité.** Il ne vérifie pas :

- les failles connues de tes dépendances : lance `npm audit` ;
- les paquets inventés ou douteux proposés par l'IA : avant d'installer un paquet inconnu, regarde sur npmjs.com qu'il existe depuis longtemps et qu'il est téléchargé ;
- les règles réelles de ta base Supabase : il lit tes fichiers de migration, pas ta base. Une table créée à la main dans le tableau de bord n'apparaît pas ;
- les routes d'API sans protection : une route qui appelle Claude ou OpenAI sans vérifier qui est connecté peut être utilisée par n'importe qui, à tes frais. Mets aussi une limite de dépense chez chaque fournisseur ;
- la logique de ton application (qui a le droit de voir quoi).

## Rester à jour

shiprun **ne se connecte jamais à internet**, donc il ne vérifie pas tout seul s'il existe une nouvelle version. Relance toujours avec `npx shiprun@latest`, et pour être prévenu des nouveautés, clique sur **Watch** en haut de cette page, puis **Custom**, coche **Releases** et valide.

## Signaler un problème ou une idée

Ouvre une « issue » sur ce dépôt. Si shiprun signale à tort quelque chose (une fausse alerte), décris le cas **sans copier de vraie clé**. Ça aide à améliorer les règles.

Pour les contributeurs : `npm test` lance les vérifications sur de faux projets.

## La famille run

shiprun vérifie ton projet avant de le publier. [diagrun](https://github.com/Francoisnollet/diagrun) te montre où partent tes tokens Claude Code.

## Un coup de pouce

Si shiprun t'a servi, une étoile sur GitHub (bouton « Star », en haut de cette page) aide à le faire connaître.

## Licence

MIT. Fait par François Nollet, construit avec Claude (Anthropic) via Claude Code.
