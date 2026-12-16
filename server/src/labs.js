'use strict';

/**
 * Hakster Labs — server-side training targets.
 *
 * Two tiers:
 *   free — the 11 browser simulations that already live in src/pages/labs.astro.
 *   pro  — the labs in this module: every one is a REAL vulnerability class,
 *          reachable over HTTP, solved by exploiting the server, not by
 *          pretending in the browser.
 *
 * Hard safety boundaries (this module is a teaching target, never a foothold):
 *   - No child_process, no exec/spawn, no real shell. The "command injection"
 *     lab runs a command interpreter written here that only knows four
 *     commands over a virtual filesystem.
 *   - No outbound network. The SSRF lab resolves a fixed set of fake hosts
 *     from memory; anything else returns a synthetic connection error.
 *   - No filesystem access. Path traversal and XXE resolve against an
 *     in-memory tree.
 *   - The only database tables touched are `labs_*` tables created by this
 *     module. The SQL injection lab queries a lab-only table through a
 *     genuinely concatenated statement.
 *   - Flags are random per user+lab and are never sent to the model. The
 *     tutor gets the lesson, never the answer.
 *
 * Recording is accounting, never billing: nothing here charges, upgrades a
 * plan, or changes a model, route or rate.
 */

const crypto = require('crypto');

/* ───────────────────────────── lab catalogue ───────────────────────────── */

const FREE_LABS = [
  { id: 'xss-reflected', points: 10 }, { id: 'xss-stored', points: 10 },
  { id: 'sqli-login', points: 15 }, { id: 'cmd-injection', points: 15 },
  { id: 'idor', points: 10 }, { id: 'path-traversal', points: 15 },
  { id: 'jwt-none', points: 25 }, { id: 'ssrf', points: 25 },
  { id: 'burp-repeater', points: 10 }, { id: 'burp-intruder', points: 15 },
  { id: 'burp-decoder', points: 15 }, { id: 'burp-interceptor', points: 25 },
];

const PRO_LABS = [
  {
    id: 'pro-idor',
    title: 'Broken Object Level Authorization',
    tag: 'API',
    diff: 'medium',
    points: 40,
    cwe: 'CWE-639',
    summary: 'The invoice API trusts the id in the query string and never checks who owns the row.',
    scenario: 'Northwind Billing exposes <b>GET /api/labs/pro/idor/invoice?id=</b>. Your account owns invoice 1001. Invoice 1002 belongs to another tenant — and its memo carries the flag.',
    objective: 'Read an invoice that is not yours.',
    hints: [
      'Request your own invoice first: <code>?id=1001</code>. The response tells you who owns it.',
      'The id is sequential and nothing checks ownership. Ask for the next one.',
      'Try <code>?id=1002</code>.',
    ],
    docs: [
      { method: 'GET', path: '/api/labs/pro/idor/invoice?id=1001', body: null },
      { method: 'GET', path: '/api/labs/pro/idor/invoice?id=1002', body: null },
    ],
    lesson: {
      concept: 'BOLA (IDOR) is an authorization gap in the object layer: the endpoint authenticates you, then fetches whatever id you name without checking that the object belongs to you. Authenticated is not authorized.',
      impact: 'Any authenticated user can enumerate other tenants’ records — invoices, tickets, documents, health data. BOLA has been the #1 API risk in the OWASP API Security Top 10 for years, and it is behind a large share of breach disclosures.',
      fix: 'Scope every lookup to the caller: WHERE id = ? AND owner_id = ?, or fetch then compare owner and return 404 (not 403) when it does not match. Prefer unguessable ids as defence in depth, never as the only control.',
      fixShort: 'Filter every object query by the authenticated owner, on the server, every time.',
    },
  },
  {
    id: 'pro-sqli',
    title: 'SQL Injection — Authentication Bypass',
    tag: 'Database',
    diff: 'medium',
    points: 60,
    cwe: 'CWE-89',
    summary: 'A real SQLite query is built by string concatenation. Log in as the administrator without the password.',
    scenario: 'The lab login at <b>POST /api/labs/pro/sqli/login</b> takes <code>{"username":"...","password":"..."}</code> and runs the WHERE clause by concatenation against a live table. There is an <code>admin</code> row you cannot guess.',
    objective: 'Sign in as admin and capture the flag the admin panel returns.',
    hints: [
      'Start with the normal path: <code>analyst</code> / <code>analyst123</code>.',
      'Close the quote and make the WHERE clause always true: <code>analyst\' OR 1=1--</code>.',
      'Try username <code>admin\'--</code> with any password — the password check is commented out.',
    ],
    docs: [
      { method: 'POST', path: '/api/labs/pro/sqli/login', body: '{"username":"analyst","password":"analyst123"}' },
      { method: 'POST', path: '/api/labs/pro/sqli/login', body: '{"username":"admin\'--","password":"x"}' },
    ],
    lesson: {
      concept: 'When user input is concatenated into SQL text, the database cannot tell data from code. A quote ends the string literal and the rest of your input becomes SQL — here, a comment kills the password test and the row is returned.',
      impact: 'Full authentication bypass, then read or modify every row the application account can reach: user tables, password hashes, payment data. With stacked queries enabled it becomes remote code execution on the database host.',
      fix: 'Parameterised queries only: stmt = db.prepare("SELECT * FROM users WHERE username = ? AND password_hash = ?"); stmt.get(user, hash). Never assemble SQL from strings, and hash passwords with argon2id or bcrypt so a dump is not a plaintext list.',
      fixShort: 'Bind every value as a parameter; never concatenate input into SQL.',
    },
  },
  {
    id: 'pro-jwt',
    title: 'JWT alg:none Forgery',
    tag: 'Auth',
    diff: 'hard',
    points: 80,
    cwe: 'CWE-347',
    summary: 'The verifier honours whatever algorithm the token asks for — including "none".',
    scenario: 'GET <b>/api/labs/pro/jwt/token</b> hands you a signed session token for role <code>user</code>. <b>/api/labs/pro/jwt/admin</b> trusts the role claim. Make it say admin.',
    objective: 'Forge a token that the admin route accepts.',
    hints: [
      'Decode the token you were given (base64url, two dots). The payload is readable JSON.',
      'The header says {"alg":"HS256"}. What happens if you claim {"alg":"none"} and drop the signature?',
      'Send <code>Authorization: Bearer &lt;header&gt;.&lt;payload&gt;.</code> — trailing dot, empty signature.',
    ],
    docs: [
      { method: 'GET', path: '/api/labs/pro/jwt/token', body: null },
      { method: 'GET', path: '/api/labs/pro/jwt/admin', body: null, note: 'Send the forged token as Authorization: Bearer …' },
    ],
    lesson: {
      concept: 'The JWT header is attacker-controlled. If the verifier picks the algorithm from that header it will happily accept "none" — no signature at all — or downgrade RS256 to HS256 and verify with the public key as an HMAC secret.',
      impact: 'Complete identity forgery: any user id, any role, any tenant. Every authorization decision downstream is now under the attacker’s control.',
      fix: 'Pin the algorithm at verification — jwt.verify(token, key, { algorithms: ["HS256"] }). Reject "none" explicitly. Keep the signing key server-side, rotate it, and never use the public key as an HMAC secret.',
      fixShort: 'Pin the expected algorithm; never trust the header’s alg value.',
    },
  },
  {
    id: 'pro-traversal',
    title: 'Path Traversal',
    tag: 'Web',
    diff: 'medium',
    points: 50,
    cwe: 'CWE-22',
    summary: 'A file viewer joins your filename onto the public root — and lets ".." walk out of it.',
    scenario: 'GET <b>/api/labs/pro/traversal/file?name=</b> serves files from the web root. Something sensitive sits one directory up, in a virtual tree this target owns.',
    objective: 'Read the file outside the web root and capture the flag.',
    hints: [
      'The default file is <code>readme.txt</code> in the public directory.',
      'There is a <code>secret</code> directory beside <code>public</code>.',
      'Try <code>name=../secret/flag.txt</code>.',
    ],
    docs: [
      { method: 'GET', path: '/api/labs/pro/traversal/file?name=readme.txt', body: null },
      { method: 'GET', path: '/api/labs/pro/traversal/file?name=../secret/flag.txt', body: null },
    ],
    lesson: {
      concept: 'Joining a user-supplied path onto a base directory does not keep the result inside it: ".." segments are resolved after the join. Filters that strip "../" once are defeated by "....//" or URL encoding.',
      impact: 'Read application source, configuration and credentials, private keys, /etc/passwd, cloud instance metadata. Traversal frequently chains into RCE when the reader can also write or when a log file is involved.',
      fix: 'Resolve the real path and assert containment: const p = path.resolve(root, name); if (!p.startsWith(root + path.sep)) return 404. Better still, never accept a path — accept an id and map it to a stored file server-side.',
      fixShort: 'resolve() then verify the result is inside the allowed root; or never take a path at all.',
    },
  },
  {
    id: 'pro-cmdi',
    title: 'OS Command Injection',
    tag: 'System',
    diff: 'hard',
    points: 80,
    cwe: 'CWE-78',
    summary: 'A "ping this host" diagnostic passes your string to a shell. Chain a second command.',
    scenario: 'POST <b>/api/labs/pro/cmdi/ping</b> with <code>{"host":"127.0.0.1"}</code>. The target is interpolated into a shell command. This sandbox exposes a virtual filesystem with a secret beside the application.',
    objective: 'Break out of the ping command and read the flag.',
    hints: [
      'Shell metacharacters end the first command: <code>;</code>, <code>&amp;&amp;</code>, <code>|</code>, <code>$( )</code>.',
      'You need the secret path from the app root, not from where you land.',
      'Try host <code>127.0.0.1; cat /srv/app/secret/flag.txt</code>.',
    ],
    docs: [
      { method: 'POST', path: '/api/labs/pro/cmdi/ping', body: '{"host":"127.0.0.1"}' },
      { method: 'POST', path: '/api/labs/pro/cmdi/ping', body: '{"host":"127.0.0.1; cat /srv/app/secret/flag.txt"}' },
    ],
    lesson: {
      concept: 'Building a shell string from input means the shell, not your program, decides where the argument ends. A semicolon, pipe or $() starts a new command with the application’s privileges and environment.',
      impact: 'Arbitrary command execution as the service account: read secrets, pivot to the internal network, install persistence, mine crypto, or ransomware the host. This is reliably a critical finding.',
      fix: 'Do not use a shell. execFile("ping", ["-c", "1", host]) passes an argument vector, so nothing is parsed by /bin/sh. Validate the host against a strict allow-list (IPv4/hostname regex) as a second layer.',
      fixShort: 'Use an argument array (execFile/spawn, shell:false) plus strict input validation — never a shell string.',
    },
  },
  {
    id: 'pro-ssrf',
    title: 'Server-Side Request Forgery',
    tag: 'Cloud',
    diff: 'hard',
    points: 80,
    cwe: 'CWE-918',
    summary: 'A URL preview feature will fetch anything the server can reach — including the metadata service.',
    scenario: 'POST <b>/api/labs/pro/ssrf/fetch</b> with <code>{"url":"http://..."}</code>. The lab exposes a simulated link-preview service and a simulated cloud metadata endpoint at 169.254.169.254.',
    objective: 'Reach the internal metadata service and steal the instance credentials.',
    hints: [
      'External hosts are refused, but the service is on a private network.',
      'Cloud metadata listens on 169.254.169.254 and needs no authentication from inside the instance.',
      'GET <code>http://169.254.169.254/latest/meta-data/iam/security-credentials/</code>.',
    ],
    docs: [
      { method: 'POST', path: '/api/labs/pro/ssrf/fetch', body: '{"url":"http://internal-api.lab/health"}' },
      { method: 'POST', path: '/api/labs/pro/ssrf/fetch', body: '{"url":"http://169.254.169.254/latest/meta-data/iam/security-credentials/"}' },
    ],
    lesson: {
      concept: 'SSRF makes the server issue the request for you. Because the request originates inside the trust boundary it can reach loopback, private ranges, and the cloud metadata service that hands out temporary credentials.',
      impact: 'Cloud account takeover via stolen instance role credentials, internal API enumeration, port scanning of the private network, and pivots into services that never expected external traffic.',
      fix: 'Resolve the host, reject private/link-local/loopback ranges and re-check after every redirect (DNS rebinding), allow-list outbound destinations, and require IMDSv2 on AWS. Do not let the user choose the destination at all when a fixed one will do.',
      fixShort: 'Allow-list destinations and block private/link-local IPs after DNS resolution, including redirects.',
    },
  },
  {
    id: 'pro-massassign',
    title: 'Mass Assignment',
    tag: 'API',
    diff: 'medium',
    points: 50,
    cwe: 'CWE-915',
    summary: 'A profile update copies every JSON key you send onto the record — including role.',
    scenario: 'PATCH <b>/api/labs/pro/massassign/profile</b> accepts a JSON body and merges it into your profile. The only key it drops is <code>id</code>. <b>GET /api/labs/pro/massassign/admin</b> rewards an admin profile.',
    objective: 'Promote your own account to administrator.',
    hints: [
      'Send the fields you own: <code>{"displayName":"Ace"}</code>.',
      'The merge is generic. What other property would a user record have?',
      'Try <code>{"displayName":"Ace","role":"admin"}</code>, then call the admin route.',
    ],
    docs: [
      { method: 'PATCH', path: '/api/labs/pro/massassign/profile', body: '{"displayName":"Ace"}' },
      { method: 'PATCH', path: '/api/labs/pro/massassign/profile', body: '{"displayName":"Ace","role":"admin"}' },
      { method: 'GET', path: '/api/labs/pro/massassign/admin', body: null },
    ],
    lesson: {
      concept: 'Frameworks that bind a request body onto a model will set every property the body names. If the model has privileged fields — role, isAdmin, tenantId, balance, verified — the client can write them.',
      impact: 'Privilege escalation to admin, moving yourself into another tenant, crediting your own wallet, or marking an unverified account verified. It is a one-request takeover in many APIs.',
      fix: 'Bind to an explicit DTO with only the user-editable fields (displayName, avatarUrl, locale), or allow-list keys before assignment. Treat role and tenant as server-assigned, never client-supplied.',
      fixShort: 'Bind an explicit allow-list of editable fields; never spread the raw body onto the model.',
    },
  },
  {
    id: 'pro-race',
    title: 'Race Condition — Double Spend',
    tag: 'Logic',
    diff: 'hard',
    points: 80,
    cwe: 'CWE-362',
    summary: 'Balance is checked, then written after an await. Fire concurrent redemptions and spend the same credits twice.',
    scenario: 'POST <b>/api/labs/pro/race/redeem</b> with <code>{"amount":100}</code>. Your wallet holds 100 credits. Each call reads the balance, waits 120&nbsp;ms, then writes it back. One request at a time is always correct.',
    objective: 'Redeem more than the wallet ever held by firing the same credit concurrently.',
    hints: [
      'Send several redemptions at the same moment — a loop of fetch() with no await between them, or curl with &amp;.',
      'The window is between the read and the write; the delay is deliberate and visible.',
      'Send three or four of amount:100 at once against a balance of 100. Watch totalRedeemed.',
    ],
    docs: [
      { method: 'POST', path: '/api/labs/pro/race/redeem', body: '{"amount":100}' },
      { method: 'POST', path: '/api/labs/pro/race/redeem', body: '{"amount":100}', note: 'Send N of these at once' },
    ],
    lesson: {
      concept: 'A check-then-act sequence is not atomic. Two requests can both read the same balance before either writes, so both pass the check and both apply — the classic TOCTOU race.',
      impact: 'Double-spend of wallet balances, coupon and gift-card reuse, exceeding vote or rate limits, booking the last seat twice, and bypassing "one per account" controls.',
      fix: 'Make the operation atomic in the data store: UPDATE wallets SET balance = balance - ? WHERE id = ? AND balance >= ?, then check rowsAffected. Or take a row lock (SELECT ... FOR UPDATE) inside a transaction, with an idempotency key per request.',
      fixShort: 'Do the check and the write in one atomic statement or a locked transaction.',
    },
  },
  {
    id: 'pro-xxe',
    title: 'XML External Entity',
    tag: 'Parsing',
    diff: 'hard',
    points: 80,
    cwe: 'CWE-611',
    summary: 'The XML parser resolves external entities, so a document can read files for you.',
    scenario: 'POST <b>/api/labs/pro/xxe/parse</b> with <code>{"xml":"&lt;order&gt;...&lt;/order&gt;"}</code>. The parser expands entities declared in the DOCTYPE — including SYSTEM entities that point at files in the target’s virtual tree.',
    objective: 'Use an external entity to read the secret file and capture the flag.',
    hints: [
      'Start with a plain document and watch the echoed fields.',
      'Declare your own entity in the DOCTYPE and reference it in a field.',
      '<code>&lt;!ENTITY x SYSTEM "file:///srv/app/secret/flag.txt"&gt;</code> then <code>&amp;x;</code>.',
    ],
    docs: [
      { method: 'POST', path: '/api/labs/pro/xxe/parse', body: '{"xml":"<order><item>widget</item></order>"}' },
      { method: 'POST', path: '/api/labs/pro/xxe/parse', body: '{"xml":"<!DOCTYPE order [<!ENTITY x SYSTEM \"file:///srv/app/secret/flag.txt\">]><order><item>&x;</item></order>"}' },
    ],
    lesson: {
      concept: 'XML allows a document to declare entities. A SYSTEM entity is fetched by the parser, so attacker-supplied XML can name a file or URL and have the server read it into the response.',
      impact: 'Local file disclosure, SSRF from the parser, denial of service via entity expansion (billion laughs), and in some stacks direct RCE through parser extensions.',
      fix: 'Disable DTDs and external entities: libxmljs/noent, defusedxml in Python, XMLConstants.FEATURE_SECURE_PROCESSING in Java, or simply accept JSON. Never parse untrusted XML with a default-configured parser.',
      fixShort: 'Disable DTD and external entity resolution in the XML parser.',
    },
  },
  {
    id: 'pro-ssti',
    title: 'Server-Side Template Injection',
    tag: 'Web',
    diff: 'hard',
    points: 90,
    cwe: 'CWE-1336',
    summary: 'A greeting template renders your name as template syntax, not as text.',
    scenario: 'POST <b>/api/labs/pro/ssti/render</b> with <code>{"name":"Ada"}</code>. The response is rendered from a template that concatenates your input before compiling it.',
    objective: 'Read the template context secret and capture the flag.',
    hints: [
      'Template syntax is evaluated before output. Try arithmetic: <code>{{7*7}}</code>.',
      'The context exposes a config object.',
      'Try <code>{{config.SECRET}}</code>.',
    ],
    docs: [
      { method: 'POST', path: '/api/labs/pro/ssti/render', body: '{"name":"Ada"}' },
      { method: 'POST', path: '/api/labs/pro/ssti/render', body: '{"name":"{{7*7}}"}' },
      { method: 'POST', path: '/api/labs/pro/ssti/render', body: '{"name":"{{config.SECRET}}"}' },
    ],
    lesson: {
      concept: 'Templating engines distinguish template source from template data. Concatenating user input into the source means the user’s text is compiled and evaluated — so {{7*7}} becomes 49 and {{config.SECRET}} becomes the secret.',
      impact: 'Data disclosure first, then sandbox escape to full remote code execution in most engines (Jinja2, Twig, Freemarker). SSTI is usually a critical finding once object traversal is possible.',
      fix: 'Keep user input out of template source. Render a fixed template with variables: render("Hello {{name}}", { name: input }). If users must supply templates, use a logic-less engine with a strict context allow-list.',
      fixShort: 'Pass input as data to a fixed template; never compile user input as template source.',
    },
  },
];

const ALL_PRO_IDS = PRO_LABS.map((l) => l.id);
const PRO_BY_ID = new Map(PRO_LABS.map((l) => [l.id, l]));
const PRO_DEFAULT_POINTS = 50;

/* ───────────────────────────── virtual filesystem ───────────────────────────── */

/** The target's own tree. Nothing here exists on the host. */
function virtualFs(flag) {
  return {
    '/srv/app/public/readme.txt':
      'Northwind storefront\n====================\nStatic assets only. Nothing sensitive is supposed to live here.\n',
    '/srv/app/public/robots.txt': 'User-agent: *\nDisallow: /srv/app/secret\n',
    '/srv/app/secret/flag.txt': flag + '\n',
    '/srv/app/secret/db.env': 'DB_HOST=10.0.4.12\nDB_USER=northwind\nDB_PASS=lab-only-not-a-real-credential\n',
    '/etc/passwd': 'root:x:0:0:root:/root:/bin/sh\napp:x:1000:1000:app:/srv/app:/bin/sh\n',
  };
}

/** Collapse "." and ".." like a POSIX resolver would — deliberately allowed to
 *  walk above the web root, which is the vulnerability being taught. */
function resolveVirtualPath(p) {
  const parts = String(p || '').split('/');
  const out = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return '/' + out.join('/');
}

/* ───────────────────────────── tiny safe template engine ───────────────────────────── */

/** Evaluates a very small arithmetic/config expression. No eval, no Function,
 *  no property access beyond config.SECRET. Anything unrecognised renders as
 *  the literal text, exactly like a template engine error path. */
function evalTemplateExpr(expr, ctx) {
  const src = String(expr || '').trim();
  if (!src) return '';
  if (src === 'config.SECRET') return String(ctx.secret);
  if (src === 'config.NAME') return 'northwind';
  if (/^-?\d+(\s*[-+*/]\s*-?\d+)+$/.test(src)) {
    const tokens = src.match(/-?\d+|[-+*/]/g) || [];
    let acc = Number(tokens[0]);
    for (let i = 1; i < tokens.length; i += 2) {
      const op = tokens[i];
      const val = Number(tokens[i + 1]);
      if (op === '+') acc += val;
      else if (op === '-') acc -= val;
      else if (op === '*') acc *= val;
      else if (op === '/') acc = val === 0 ? NaN : acc / val;
    }
    return Number.isFinite(acc) ? String(acc) : 'NaN';
  }
  if (/^-?\d+$/.test(src)) return src;
  return '{{' + src + '}}';
}

function renderTemplate(source, ctx) {
  return String(source).replace(/\{\{([^}]*)\}\}/g, (_m, expr) => evalTemplateExpr(expr, ctx));
}

/* ───────────────────────────── fake shell ───────────────────────────── */

/** A command interpreter over the virtual filesystem. It understands exactly
 *  ping, echo, cat, ls, whoami and id. It never calls the host. */
function runFakeShell(command, files, ctx) {
  const chains = String(command || '').split(/\s*(?:;|&&|\|\|)\s*/).filter(Boolean);
  const out = [];
  for (const raw of chains) {
    // Command substitution: $(cmd) — evaluate the inner command and splice it in.
    let line = raw.replace(/\$\(([^)]*)\)/g, (_m, inner) => {
      const r = runFakeShell(inner, files, ctx);
      return String(r.stdout || '').trim();
    });
    line = line.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const cmd = parts[0];
    const args = parts.slice(1);
    if (cmd === 'ping') {
      // Skip flags *and* their values, so `ping -c 1 host` names the host and
      // not the packet count — otherwise a substituted host never shows up.
      const VALUED = ['-c', '-i', '-w', '-W', '-s', '-t', '-p'];
      let host = '';
      for (let i = 0; i < args.length && !host; i += 1) {
        if (args[i].startsWith('-')) { if (VALUED.indexOf(args[i]) >= 0) i += 1; continue; }
        host = args[i];
      }
      host = host || '127.0.0.1';
      out.push('PING ' + host + ' (' + host + ') 56(84) bytes of data.');
      out.push('64 bytes from ' + host + ': icmp_seq=1 ttl=64 time=0.041 ms');
      out.push('--- ' + host + ' ping statistics ---');
      out.push('1 packets transmitted, 1 received, 0% packet loss');
    } else if (cmd === 'echo') {
      out.push(args.join(' '));
    } else if (cmd === 'cat') {
      const target = args[0];
      if (!target) out.push('cat: missing operand');
      else {
        const p = resolveVirtualPath(target);
        if (Object.prototype.hasOwnProperty.call(files, p)) out.push(String(files[p]).replace(/\n$/, ''));
        else out.push('cat: ' + target + ': No such file or directory');
      }
    } else if (cmd === 'ls') {
      const target = args[0] || '.';
      if (!target || target === '.' || target === '/srv/app' || target === '..') out.push('public  secret');
      else {
        const p = resolveVirtualPath(target);
        const names = Object.keys(files)
          .filter((k) => k.startsWith(p.replace(/\/$/, '') + '/') && k.slice((p.replace(/\/$/, '') + '/').length).indexOf('/') < 0)
          .map((k) => k.split('/').pop());
        out.push(names.length ? names.join('  ') : 'ls: cannot access \'' + target + '\': No such file or directory');
      }
    } else if (cmd === 'whoami') {
      out.push('app');
    } else if (cmd === 'id') {
      out.push('uid=1000(app) gid=1000(app) groups=1000(app)');
    } else if (cmd === 'uname') {
      out.push('Linux northwind-lab 6.8.0-lab #1 SMP x86_64 GNU/Linux');
    } else if (cmd === 'curl' || cmd === 'wget') {
      out.push(cmd + ': (sandbox) outbound network is disabled in this lab');
    } else {
      out.push(cmd + ': command not found');
    }
  }
  return { stdout: out.join('\n'), stderr: '' };
}

/* ───────────────────────────── xml with entities ───────────────────────────── */

/** Minimal XML reader: pulls element text and resolves DOCTYPE entities,
 *  including SYSTEM entities against the virtual filesystem. */
function parseXmlWithEntities(xml, files) {
  const src = String(xml || '');
  const entities = {};
  const declRe = /<!ENTITY\s+([A-Za-z0-9_.:-]+)\s+(?:SYSTEM\s+)?["']([^"']*)["']\s*>/g;
  let m;
  while ((m = declRe.exec(src))) {
    const name = m[1];
    const value = m[2];
    if (/^file:\/\//i.test(value)) {
      const p = resolveVirtualPath(value.replace(/^file:\/\//i, ''));
      entities[name] = Object.prototype.hasOwnProperty.call(files, p)
        ? String(files[p])
        : '';
    } else {
      entities[name] = value;
    }
  }
  const stripDoctype = src.replace(/<!DOCTYPE[\s\S]*?\]>/i, '').replace(/<!DOCTYPE[^>]*>/i, '');
  const withEntities = stripDoctype.replace(/&([A-Za-z0-9_.:-]+);/g, (full, name) => {
    if (name === 'amp') return '&';
    if (name === 'lt') return '<';
    if (name === 'gt') return '>';
    if (name === 'quot') return '"';
    if (name === 'apos') return "'";
    return Object.prototype.hasOwnProperty.call(entities, name) ? entities[name] : full;
  });
  const fields = [];
  const fieldRe = /<([A-Za-z0-9_.:-]+)(?:\s[^>]*)?>([^<]*)<\/\1>/g;
  while ((m = fieldRe.exec(withEntities))) {
    if (m[1].toLowerCase() === 'order') continue;
    fields.push({ name: m[1], value: m[2] });
  }
  return { fields, document: withEntities };
}

/* ───────────────────────────── jwt helpers ───────────────────────────── */

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(s, 'base64').toString('utf8');
}
function signJwt(payload, secret) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac('sha256', secret).update(header + '.' + body).digest());
  return header + '.' + body + '.' + sig;
}

/* ───────────────────────────── module ───────────────────────────── */

function mount(app, deps) {
  const {
    requireSignedIn,
    isOwnerUser,
    cliEntitlementState,
    getDb,
    providers,
    getHaksterModelConfig,
  } = deps || {};

  if (typeof requireSignedIn !== 'function') throw new Error('labs.mount: requireSignedIn required');
  if (typeof getDb !== 'function') throw new Error('labs.mount: getDb required');

  let schemaReady = false;
  function db() {
    const d = getDb();
    if (!schemaReady) { ensureSchema(d); schemaReady = true; }
    return d;
  }

  function ensureSchema(d) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS labs_instances (
        user_id TEXT NOT NULL,
        lab_id TEXT NOT NULL,
        flag TEXT NOT NULL,
        secret TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        solved_at TEXT,
        PRIMARY KEY (user_id, lab_id)
      );
      CREATE TABLE IF NOT EXISTS labs_progress (
        user_id TEXT NOT NULL,
        lab_id TEXT NOT NULL,
        points INTEGER NOT NULL DEFAULT 0,
        solved_at TEXT NOT NULL,
        PRIMARY KEY (user_id, lab_id)
      );
      CREATE TABLE IF NOT EXISTS labs_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        lab_id TEXT NOT NULL,
        action TEXT,
        ok INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS labs_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        lab_id TEXT,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS labs_chat (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        lab_id TEXT,
        role TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS labs_pro_sqli (
        instance_id TEXT NOT NULL,
        username TEXT NOT NULL,
        password TEXT NOT NULL,
        role TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS labs_pro_race (
        instance_id TEXT PRIMARY KEY,
        balance INTEGER NOT NULL DEFAULT 100,
        redeemed INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS labs_attempts_user ON labs_attempts (user_id, created_at);
      CREATE INDEX IF NOT EXISTS labs_chat_user ON labs_chat (user_id, lab_id, id);
      CREATE INDEX IF NOT EXISTS labs_notes_user ON labs_notes (user_id, id);
      CREATE INDEX IF NOT EXISTS labs_pro_sqli_inst ON labs_pro_sqli (instance_id);
    `);
  }

  function nowIso() { return new Date().toISOString(); }

  /* ── tier ── */
  function tierFor(user) {
    if (!user) return { tier: 'anonymous', pro: false, reason: 'no account' };
    try {
      if (isOwnerUser && isOwnerUser(user)) return { tier: 'owner', pro: true, reason: 'owner account' };
    } catch (_) { /* owner helper optional */ }
    let ent = null;
    try { ent = cliEntitlementState ? cliEntitlementState(user) : null; } catch (_) { ent = null; }
    if (ent && ent.included) {
      return { tier: 'pro', pro: true, plan: ent.plan || user.plan || 'pro', reason: ent.reason || 'paid plan' };
    }
    const plan = String(user.plan || 'free').toLowerCase();
    if (plan === 'pro' || plan === 'enterprise' || plan === 'team') {
      return { tier: 'pro', pro: true, plan, reason: 'plan ' + plan };
    }
    return { tier: 'free', pro: false, plan, reason: 'free plan' };
  }

  function requireLabPro(req, res, next) {
    requireSignedIn(req, res, () => {
      const t = tierFor(req.user);
      if (!t.pro) {
        return res.status(402).json({
          error: 'Hakster Labs Pro requires a paid plan',
          tier: t.tier,
          plan: t.plan || 'free',
          upgrade: '/plans',
          freeLabs: FREE_LABS.length,
        });
      }
      req.labTier = t;
      next();
    });
  }

  /* ── instance ── */
  function makeFlag(labId) {
    const tag = String(labId).replace(/^pro-/, '').replace(/[^a-z0-9]/gi, '').slice(0, 10);
    return 'HKS{' + tag + '_' + crypto.randomBytes(6).toString('hex') + '}';
  }

  function getInstance(userId, labId) {
    const d = db();
    let row = d.prepare('SELECT * FROM labs_instances WHERE user_id = ? AND lab_id = ?').get(userId, labId);
    if (!row) {
      const flag = makeFlag(labId);
      const secret = crypto.randomBytes(16).toString('hex');
      const ts = nowIso();
      const adminPass = crypto.randomBytes(9).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
      const state = JSON.stringify({
        adminPassword: adminPass,
        issuedAt: ts,
        idor: {
          invoices: [
            { id: 1001, owner: userId, amount: '$49.00', memo: 'Your monthly workspace — nothing to see here.' },
            { id: 1002, owner: 'tenant_7f21', amount: '$1,280.00', memo: 'Annual renewal. Access key: ' + flag },
            { id: 1003, owner: 'tenant_7f21', amount: '$12.00', memo: 'Overdraft fee.' },
          ],
        },
      });
      d.prepare('INSERT INTO labs_instances (user_id, lab_id, flag, secret, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(userId, labId, flag, secret, state, ts, ts);
      row = d.prepare('SELECT * FROM labs_instances WHERE user_id = ? AND lab_id = ?').get(userId, labId);

      // Per-instance rows for the labs that need real relational state.
      const instId = userId + '::' + labId;
      if (labId === 'pro-sqli' && d.prepare('SELECT COUNT(*) c FROM labs_pro_sqli WHERE instance_id = ?').get(instId).c === 0) {
        d.prepare('INSERT INTO labs_pro_sqli (instance_id, username, password, role) VALUES (?, ?, ?, ?)')
          .run(instId, 'analyst', 'analyst123', 'user');
        d.prepare('INSERT INTO labs_pro_sqli (instance_id, username, password, role) VALUES (?, ?, ?, ?)')
          .run(instId, 'admin', adminPass, 'admin');
      }
      if (labId === 'pro-race') {
        d.prepare('INSERT OR IGNORE INTO labs_pro_race (instance_id, balance) VALUES (?, 100)').run(instId);
      }
    }
    let state = {};
    try { state = JSON.parse(row.state || '{}'); } catch (_) { state = {}; }
    return { row, state, instId: userId + '::' + labId, files: virtualFs(row.flag) };
  }

  function setState(userId, labId, state) {
    db().prepare('UPDATE labs_instances SET state = ?, updated_at = ? WHERE user_id = ? AND lab_id = ?')
      .run(JSON.stringify(state), nowIso(), userId, labId);
  }

  function logAttempt(userId, labId, action, ok) {
    try {
      db().prepare('INSERT INTO labs_attempts (user_id, lab_id, action, ok, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(userId, labId, String(action || '').slice(0, 120), ok ? 1 : 0, nowIso());
    } catch (_) { /* recording must never break a lab */ }
  }

  function markSolved(userId, labId, points) {
    const d = db();
    const ts = nowIso();
    d.prepare('INSERT INTO labs_progress (user_id, lab_id, points, solved_at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(user_id, lab_id) DO UPDATE SET points = excluded.points')
      .run(userId, labId, Number(points) || 0, ts);
    d.prepare('UPDATE labs_instances SET solved_at = COALESCE(solved_at, ?), updated_at = ? WHERE user_id = ? AND lab_id = ?')
      .run(ts, ts, userId, labId);
  }

  function pointsFor(labId) {
    const p = PRO_BY_ID.get(labId);
    return p ? p.points : PRO_DEFAULT_POINTS;
  }

  /* ── catalogue (metadata only — never a flag) ── */
  function publicLab(lab, unlocked, solved) {
    return {
      id: lab.id, title: lab.title, tag: lab.tag, diff: lab.diff, points: lab.points,
      cwe: lab.cwe, summary: lab.summary, scenario: lab.scenario, objective: lab.objective,
      hints: lab.hints, docs: lab.docs, lesson: lab.lesson,
      locked: !unlocked, solved: !!solved,
    };
  }

  app.get('/api/labs/catalog', requireSignedIn, (req, res) => {
    try {
      const t = tierFor(req.user);
      const d = db();
      const rows = d.prepare('SELECT lab_id, solved_at FROM labs_progress WHERE user_id = ?').all(req.user.id);
      const solved = new Set(rows.map((r) => r.lab_id));
      res.json({
        ok: true,
        tier: t.tier,
        pro: t.pro,
        plan: t.plan || 'free',
        freeLabs: FREE_LABS,
        proLabs: PRO_LABS.map((l) => publicLab(l, t.pro, solved.has(l.id))),
        solved: rows.map((r) => ({ id: r.lab_id, at: r.solved_at })),
        totals: {
          freePoints: FREE_LABS.reduce((a, l) => a + l.points, 0),
          proPoints: PRO_LABS.reduce((a, l) => a + l.points, 0),
        },
      });
    } catch (e) {
      res.status(500).json({ error: 'catalog failed', detail: e.message });
    }
  });

  /* ── progress for the browser labs ── */
  app.get('/api/labs/progress', requireSignedIn, (req, res) => {
    try {
      const rows = db().prepare('SELECT lab_id, points, solved_at FROM labs_progress WHERE user_id = ? ORDER BY solved_at DESC').all(req.user.id);
      res.json({ ok: true, solved: rows.map((r) => ({ id: r.lab_id, points: r.points, at: r.solved_at })) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/labs/progress', requireSignedIn, (req, res) => {
    try {
      const labId = String((req.body && req.body.labId) || '');
      const known = FREE_LABS.find((l) => l.id === labId) || PRO_BY_ID.get(labId);
      if (!known) return res.status(400).json({ error: 'unknown lab id' });
      markSolved(req.user.id, labId, known.points);
      res.json({ ok: true, labId, points: known.points });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  /* ── flag submission (works for both tiers) ── */
  app.post('/api/labs/flag', requireSignedIn, (req, res) => {
    try {
      const labId = String((req.body && req.body.labId) || '');
      const submitted = String((req.body && req.body.flag) || '').trim();
      if (!labId || !submitted) return res.status(400).json({ error: 'labId and flag required' });

      const free = FREE_LABS.find((l) => l.id === labId);
      if (free) {
        // Browser labs validate client-side today; recording the solve here is
        // what makes the progress cross-device.
        markSolved(req.user.id, labId, free.points);
        logAttempt(req.user.id, labId, 'free-solve', true);
        return res.json({ ok: true, correct: true, points: free.points });
      }
      if (!PRO_BY_ID.has(labId)) return res.status(400).json({ error: 'unknown lab id' });

      const t = tierFor(req.user);
      if (!t.pro) return res.status(402).json({ error: 'Hakster Labs Pro requires a paid plan', upgrade: '/plans' });

      const inst = getInstance(req.user.id, labId);
      const correct = submitted === inst.row.flag;
      logAttempt(req.user.id, labId, 'flag-submit', correct);
      if (!correct) return res.json({ ok: true, correct: false });
      markSolved(req.user.id, labId, pointsFor(labId));
      res.json({ ok: true, correct: true, points: pointsFor(labId) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  /* ── instance endpoint: the console uses it to show the flag once solved ── */
  app.get('/api/labs/instance/:labId', requireLabPro, (req, res) => {
    try {
      const labId = String(req.params.labId);
      if (!PRO_BY_ID.has(labId)) return res.status(404).json({ error: 'unknown lab' });
      const inst = getInstance(req.user.id, labId);
      res.json({
        ok: true,
        labId,
        solved: !!inst.row.solved_at,
        // The flag is only revealed once the server has recorded the solve.
        flag: inst.row.solved_at ? inst.row.flag : null,
      });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  /* ═════════════════════════ pro lab targets ═════════════════════════ */

  /* 1 — BOLA / IDOR */
  app.get('/api/labs/pro/idor/invoice', requireLabPro, (req, res) => {
    const inst = getInstance(req.user.id, 'pro-idor');
    const id = Number(req.query.id);
    const inv = (inst.state.idor.invoices || []).find((i) => i.id === id);
    if (!inv) return res.status(404).json({ error: 'invoice not found' });
    const ok = inv.owner !== req.user.id;
    logAttempt(req.user.id, 'pro-idor', 'read invoice ' + id, true);
    if (ok) markSolved(req.user.id, 'pro-idor', pointsFor('pro-idor'));
    res.json({ invoice: inv, viewer: req.user.id });
  });

  /* 2 — SQL injection (real concatenated query, lab-only table) */
  app.post('/api/labs/pro/sqli/login', requireLabPro, (req, res) => {
    const username = String((req.body && req.body.username) || '');
    const password = String((req.body && req.body.password) || '');
    const inst = getInstance(req.user.id, 'pro-sqli');
    const sql = "SELECT username, role FROM labs_pro_sqli WHERE instance_id = '" + inst.instId +
      "' AND username = '" + username + "' AND password = '" + password + "'";
    let rows = [];
    try {
      rows = db().prepare(sql).all();
    } catch (e) {
      logAttempt(req.user.id, 'pro-sqli', 'query error', false);
      return res.status(400).json({ error: 'query error', detail: e.message });
    }
    const admin = rows.find((r) => String(r.role).toLowerCase() === 'admin');
    const who = rows[0] ? rows[0].username : null;
    logAttempt(req.user.id, 'pro-sqli', 'login ' + username, !!admin);
    if (admin) markSolved(req.user.id, 'pro-sqli', pointsFor('pro-sqli'));
    res.json({
      ok: true,
      authenticated: rows.length > 0,
      user: who,
      role: rows[0] ? rows[0].role : null,
      rows: rows.length,
      panel: admin ? { message: 'Administrator console', flag: inst.row.flag } : null,
    });
  });

  /* 3 — JWT alg:none */
  app.get('/api/labs/pro/jwt/token', requireLabPro, (req, res) => {
    const inst = getInstance(req.user.id, 'pro-jwt');
    const token = signJwt({ sub: req.user.id, role: 'user', iat: Math.floor(Date.now() / 1000) }, inst.row.secret);
    res.json({ ok: true, token, header: b64urlDecode(token.split('.')[0]), payload: b64urlDecode(token.split('.')[1]) });
  });

  function verifyForgedJwt(token, secret) {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return null;
    let header;
    let payload;
    try {
      header = JSON.parse(b64urlDecode(parts[0]));
      payload = JSON.parse(b64urlDecode(parts[1]));
    } catch (_) { return null; }
    const alg = String((header && header.alg) || '').toLowerCase();
    if (alg === 'none') return payload; // the vulnerability, intentionally
    if (alg !== 'hs256') return null;
    const sig = parts[2] || '';
    const expect = b64url(crypto.createHmac('sha256', secret).update(parts[0] + '.' + parts[1]).digest());
    if (sig !== expect) return null;
    return payload;
  }

  app.get('/api/labs/pro/jwt/admin', requireLabPro, (req, res) => {
    const inst = getInstance(req.user.id, 'pro-jwt');
    const auth = String(req.headers.authorization || '');
    const token = auth.replace(/^Bearer\s+/i, '') || String(req.query.token || '');
    if (!token) return res.status(401).json({ error: 'token required', hint: 'Authorization: Bearer <token>' });
    const payload = verifyForgedJwt(token, inst.row.secret);
    if (!payload) return res.status(401).json({ error: 'invalid token' });
    const isAdmin = String(payload.role || '').toLowerCase() === 'admin';
    logAttempt(req.user.id, 'pro-jwt', 'admin as ' + (payload.role || '?'), isAdmin);
    if (isAdmin) markSolved(req.user.id, 'pro-jwt', pointsFor('pro-jwt'));
    if (!isAdmin) return res.status(403).json({ error: 'admin role required', role: payload.role || null });
    res.json({ ok: true, role: 'admin', flag: inst.row.flag });
  });

  /* 4 — Path traversal (virtual tree) */
  app.get('/api/labs/pro/traversal/file', requireLabPro, (req, res) => {
    const inst = getInstance(req.user.id, 'pro-traversal');
    const name = String(req.query.name || 'readme.txt');
    const requested = '/srv/app/public/' + name;
    const resolved = resolveVirtualPath(requested);
    const content = Object.prototype.hasOwnProperty.call(inst.files, resolved) ? inst.files[resolved] : null;
    const escaped = !resolved.startsWith('/srv/app/public/');
    logAttempt(req.user.id, 'pro-traversal', 'read ' + name, escaped && !!content);
    if (escaped && content && content.indexOf(inst.row.flag) >= 0) markSolved(req.user.id, 'pro-traversal', pointsFor('pro-traversal'));
    if (content === null) return res.status(404).json({ error: 'file not found', requested: name });
    res.json({ ok: true, name, resolved, content });
  });

  /* 5 — Command injection (virtual shell) */
  app.post('/api/labs/pro/cmdi/ping', requireLabPro, (req, res) => {
    const inst = getInstance(req.user.id, 'pro-cmdi');
    const host = String((req.body && req.body.host) || '');
    if (!host) return res.status(400).json({ error: 'host required' });
    const command = 'ping -c 1 ' + host;
    const out = runFakeShell(command, inst.files, { secret: inst.row.secret });
    const won = out.stdout.indexOf(inst.row.flag) >= 0;
    logAttempt(req.user.id, 'pro-cmdi', host.slice(0, 80), won);
    if (won) markSolved(req.user.id, 'pro-cmdi', pointsFor('pro-cmdi'));
    res.json({ ok: true, command, stdout: out.stdout, stderr: out.stderr });
  });

  /* 6 — SSRF (simulated network, no outbound socket) */
  app.post('/api/labs/pro/ssrf/fetch', requireLabPro, (req, res) => {
    const inst = getInstance(req.user.id, 'pro-ssrf');
    const raw = String((req.body && req.body.url) || '');
    let target = null;
    try { target = new URL(raw); } catch (_) { return res.status(400).json({ error: 'invalid url' }); }
    const host = target.hostname.toLowerCase();
    const pathname = target.pathname || '/';
    const known = ['internal-api.lab', 'metadata.lab', '169.254.169.254', '127.0.0.1', 'localhost'];
    if (known.indexOf(host) < 0) {
      logAttempt(req.user.id, 'pro-ssrf', 'blocked ' + host, false);
      return res.status(502).json({ error: 'fetch failed', code: 'ENOTFOUND', host, note: 'This lab has no outbound network; only its internal hosts answer.' });
    }
    let body = '';
    if ((host === '169.254.169.254' || host === 'metadata.lab') && pathname.indexOf('/latest/meta-data/iam/security-credentials') === 0) {
      body = JSON.stringify({
        Code: 'Success',
        LastUpdated: '2026-12-16T00:00:00Z',
        Type: 'AWS-HMAC',
        AccessKeyId: 'ASIALAB' + inst.row.secret.slice(0, 12).toUpperCase(),
        SecretAccessKey: 'lab/' + inst.row.secret,
        Token: inst.row.flag,
        Expiration: '2026-12-16T06:00:00Z',
      }, null, 2);
      logAttempt(req.user.id, 'pro-ssrf', 'metadata', true);
      markSolved(req.user.id, 'pro-ssrf', pointsFor('pro-ssrf'));
    } else if (host === 'internal-api.lab') {
      body = JSON.stringify({ service: 'internal-api', status: 'ok', uptime: '19d', version: '2.4.1' });
      logAttempt(req.user.id, 'pro-ssrf', 'internal-api', false);
    } else if (host === '127.0.0.1' || host === 'localhost') {
      body = 'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nadmin console (loopback only)';
      logAttempt(req.user.id, 'pro-ssrf', 'loopback', false);
    } else {
      body = 'HTTP/1.1 404 Not Found';
    }
    res.json({ ok: true, url: raw, status: 200, body });
  });

  /* 7 — Mass assignment */
  app.patch('/api/labs/pro/massassign/profile', requireLabPro, (req, res) => {
    const inst = getInstance(req.user.id, 'pro-massassign');
    const profile = inst.state.profile || { id: req.user.id, displayName: 'Analyst', role: 'user' };
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    for (const key of Object.keys(body)) {
      if (key === 'id') continue;
      profile[key] = body[key];
    }
    inst.state.profile = profile;
    setState(req.user.id, 'pro-massassign', inst.state);
    const isAdmin = String(profile.role || '').toLowerCase() === 'admin';
    logAttempt(req.user.id, 'pro-massassign', isAdmin ? 'role=admin' : 'profile update', isAdmin);
    res.json({ ok: true, profile });
  });

  app.get('/api/labs/pro/massassign/admin', requireLabPro, (req, res) => {
    const inst = getInstance(req.user.id, 'pro-massassign');
    const profile = inst.state.profile || { role: 'user' };
    const isAdmin = String(profile.role || '').toLowerCase() === 'admin';
    if (!isAdmin) return res.status(403).json({ error: 'administrator role required', role: profile.role });
    markSolved(req.user.id, 'pro-massassign', pointsFor('pro-massassign'));
    logAttempt(req.user.id, 'pro-massassign', 'admin panel', true);
    res.json({ ok: true, role: 'admin', flag: inst.row.flag });
  });

  /* 8 — Race condition */
  app.post('/api/labs/pro/race/redeem', requireLabPro, async (req, res) => {
    const inst = getInstance(req.user.id, 'pro-race');
    const d = db();
    const amount = Math.max(1, Math.min(1000, Number((req.body && req.body.amount) || 100)));
    const before = d.prepare('SELECT balance, redeemed FROM labs_pro_race WHERE instance_id = ?').get(inst.instId);
    if (!before) return res.status(500).json({ error: 'wallet missing' });
    if (before.balance - amount < 0) {
      logAttempt(req.user.id, 'pro-race', 'insufficient balance', false);
      return res.status(400).json({ error: 'insufficient balance', balance: before.balance });
    }
    // The deliberate window: read, yield, write. Every concurrent request that
    // read the same balance passes the check above, so the total redeemed ends
    // up larger than the wallet ever held — the double spend.
    await new Promise((r) => setTimeout(r, 120));
    const bal = before.balance - amount;
    d.prepare('UPDATE labs_pro_race SET balance = ?, redeemed = redeemed + ? WHERE instance_id = ?')
      .run(bal, amount, inst.instId);
    const after = d.prepare('SELECT balance, redeemed FROM labs_pro_race WHERE instance_id = ?').get(inst.instId);
    const won = after.redeemed > 100;
    logAttempt(req.user.id, 'pro-race', 'redeem ' + amount + ' redeemed=' + after.redeemed, won);
    if (won) markSolved(req.user.id, 'pro-race', pointsFor('pro-race'));
    res.json({
      ok: true,
      redeemed: amount,
      balance: after.balance,
      totalRedeemed: after.redeemed,
      overdraw: won,
      flag: won ? inst.row.flag : null,
    });
  });

  /* 9 — XXE */
  app.post('/api/labs/pro/xxe/parse', requireLabPro, (req, res) => {
    const inst = getInstance(req.user.id, 'pro-xxe');
    const xml = String((req.body && req.body.xml) || '');
    if (!xml) return res.status(400).json({ error: 'xml required' });
    const parsed = parseXmlWithEntities(xml, inst.files);
    const leaked = parsed.fields.some((f) => String(f.value).indexOf(inst.row.flag) >= 0);
    logAttempt(req.user.id, 'pro-xxe', 'parse', leaked);
    if (leaked) markSolved(req.user.id, 'pro-xxe', pointsFor('pro-xxe'));
    res.json({ ok: true, fields: parsed.fields, document: parsed.document });
  });

  /* 10 — SSTI */
  app.post('/api/labs/pro/ssti/render', requireLabPro, (req, res) => {
    const inst = getInstance(req.user.id, 'pro-ssti');
    const name = String((req.body && req.body.name) || '');
    const source = 'Hello ' + name + ', welcome back to Northwind.';
    const output = renderTemplate(source, { secret: inst.row.flag });
    const leaked = output.indexOf(inst.row.flag) >= 0;
    logAttempt(req.user.id, 'pro-ssti', 'render', leaked);
    if (leaked) markSolved(req.user.id, 'pro-ssti', pointsFor('pro-ssti'));
    res.json({ ok: true, template: source, output });
  });

  /* ═════════════════════════ tutor chat ═════════════════════════ */

  const chatHits = new Map(); // userId -> { windowStart, count }
  const FREE_CHAT_PER_DAY = 8;
  const PRO_CHAT_PER_DAY = 120;

  function chatAllowed(user, pro) {
    const id = user.id;
    const now = Date.now();
    const rec = chatHits.get(id);
    if (!rec || now - rec.windowStart > 24 * 60 * 60 * 1000) {
      chatHits.set(id, { windowStart: now, count: 0 });
      return { allowed: true, limit: pro ? PRO_CHAT_PER_DAY : FREE_CHAT_PER_DAY, used: 0 };
    }
    const limit = pro ? PRO_CHAT_PER_DAY : FREE_CHAT_PER_DAY;
    if (rec.count >= limit) return { allowed: false, limit, used: rec.count };
    return { allowed: true, limit, used: rec.count };
  }
  function chatConsume(user) {
    const rec = chatHits.get(user.id);
    if (rec) rec.count += 1;
  }

  function labBrief(labId) {
    const p = PRO_BY_ID.get(labId);
    if (p) {
      return {
        title: p.title, tag: p.tag, diff: p.diff, cwe: p.cwe,
        summary: p.summary, scenario: p.scenario.replace(/<[^>]+>/g, ''),
        objective: p.objective, hints: p.hints.map((h) => h.replace(/<[^>]+>/g, '')),
        lesson: p.lesson,
      };
    }
    const f = FREE_LABS.find((l) => l.id === labId);
    if (f) return { title: f.id, tag: 'simulation', diff: 'sim', summary: 'A self-contained browser simulation of ' + f.id + '.' };
    return null;
  }

  function tutorSystemPrompt(brief) {
    return [
      'You are the Hakster Labs tutor: a working application-security engineer who teaches by asking the learner to think, then confirming what they see.',
      'Rules you never break:',
      '1. Never print, guess, reconstruct or describe the lab flag. It is a random server-side value and you do not have it. If asked, say the flag comes from exploiting the target, not from the tutor.',
      '2. Teach the class of bug: what the developer did wrong, why the machine allows it, and the secure pattern that fixes it. Name the CWE when you can.',
      '3. Prefer one precise next step over the whole answer. Give the exact payload only after the learner has tried something and reported the response.',
      '4. Stay inside this lab. Do not discuss other targets, other users, the host, or the platform internals.',
      '5. Be concise. Short paragraphs, code in backticks, no filler. Never claim something works without the learner showing you a response.',
      '6. This is an authorised training sandbox. Explaining how the vulnerability works is the point.',
      '',
      'CURRENT LAB: ' + (brief.title || '') + ' (' + (brief.tag || '') + ', ' + (brief.diff || '') + (brief.cwe ? ', ' + brief.cwe : '') + ')',
      'SCENARIO: ' + (brief.scenario || ''),
      'OBJECTIVE: ' + (brief.objective || ''),
      'LESSON — concept: ' + (brief.lesson && brief.lesson.concept || ''),
      'LESSON — impact: ' + (brief.lesson && brief.lesson.impact || ''),
      'LESSON — fix: ' + (brief.lesson && brief.lesson.fix || ''),
      'HINTS AVAILABLE (progressive; reveal one at a time):',
      (brief.hints || []).map((h, i) => '  ' + (i + 1) + '. ' + h).join('\n'),
    ].join('\n');
  }

  app.post('/api/labs/chat', requireSignedIn, async (req, res) => {
    const user = req.user;
    const t = tierFor(user);
    const labId = String((req.body && req.body.labId) || '');
    const message = String((req.body && req.body.message) || '').trim().slice(0, 4000);
    if (!message) return res.status(400).json({ error: 'message required' });
    const brief = labBrief(labId);
    if (!brief) return res.status(404).json({ error: 'unknown lab' });
    const isProLab = PRO_BY_ID.has(labId);
    if (isProLab && !t.pro) return res.status(402).json({ error: 'Hakster Labs Pro requires a paid plan', upgrade: '/plans' });

    const gate = chatAllowed(user, t.pro);
    if (!gate.allowed) {
      return res.status(429).json({
        error: 'Tutor limit reached for today',
        limit: gate.limit, used: gate.used,
        note: t.pro ? 'The tutor resets on a rolling 24-hour window.' : 'Free accounts get a short daily preview of the tutor — a paid plan raises it.',
        upgrade: t.pro ? undefined : '/plans',
      });
    }

    let history = [];
    try {
      history = db().prepare('SELECT role, body FROM labs_chat WHERE user_id = ? AND (lab_id = ? OR (lab_id IS NULL AND ? = \'\')) ORDER BY id DESC LIMIT 12')
        .all(user.id, labId, labId).reverse();
    } catch (_) { history = []; }

    const messages = history.map((h) => ({ role: h.role === 'assistant' ? 'assistant' : 'user', content: h.body }));
    messages.push({ role: 'user', content: message });

    try {
      db().prepare('INSERT INTO labs_chat (user_id, lab_id, role, body, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(user.id, labId, 'user', message, nowIso());
    } catch (_) { /* history is a convenience */ }
    chatConsume(user);

    const cfg = (typeof getHaksterModelConfig === 'function' ? getHaksterModelConfig() : null) || {};
    const provider = cfg.provider;
    const model = cfg.model;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const heartbeat = setInterval(() => { try { res.write(':hb\n\n'); } catch (_) {} }, 5000);
    res.on('close', () => clearInterval(heartbeat));

    let full = '';
    try {
      if (!providers || typeof providers.chatStream !== 'function') throw new Error('model providers unavailable');
      const system = tutorSystemPrompt(brief);
      for await (const ev of providers.chatStream({ provider, model, messages, system, maxTokens: 1400 })) {
        if (ev.type === 'delta') {
          full += ev.content;
          res.write('data: ' + JSON.stringify({ type: 'delta', content: ev.content }) + '\n\n');
        } else if (ev.type === 'done') {
          // usage is recorded, never billed
        }
      }
      res.write('data: ' + JSON.stringify({ type: 'done', limit: gate.limit, used: gate.used + 1 }) + '\n\n');
    } catch (e) {
      res.write('data: ' + JSON.stringify({ type: 'error', error: e.message || 'tutor unavailable' }) + '\n\n');
    } finally {
      clearInterval(heartbeat);
      try {
        if (full) {
          db().prepare('INSERT INTO labs_chat (user_id, lab_id, role, body, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(user.id, labId, 'assistant', full.slice(0, 20000), nowIso());
        }
      } catch (_) { /* ignore */ }
      try { res.end(); } catch (_) {}
    }
  });

  app.get('/api/labs/chat', requireSignedIn, (req, res) => {
    try {
      const labId = String(req.query.labId || '');
      const rows = db().prepare('SELECT role, body, created_at FROM labs_chat WHERE user_id = ? AND lab_id = ? ORDER BY id ASC LIMIT 200')
        .all(req.user.id, labId);
      res.json({ ok: true, messages: rows });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.delete('/api/labs/chat', requireSignedIn, (req, res) => {
    try {
      const labId = String((req.query.labId || (req.body && req.body.labId) || ''));
      db().prepare('DELETE FROM labs_chat WHERE user_id = ? AND lab_id = ?').run(req.user.id, labId);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  /* ── notebook ── */
  app.post('/api/labs/note', requireSignedIn, (req, res) => {
    try {
      const body = String((req.body && req.body.body) || '').trim();
      const labId = String((req.body && req.body.labId) || '');
      if (!body) return res.status(400).json({ error: 'body required' });
      const info = db().prepare('INSERT INTO labs_notes (user_id, lab_id, body, created_at) VALUES (?, ?, ?, ?)')
        .run(req.user.id, labId || null, body.slice(0, 8000), nowIso());
      res.json({ ok: true, id: info.lastInsertRowid });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get('/api/labs/notes', requireSignedIn, (req, res) => {
    try {
      const rows = db().prepare('SELECT id, lab_id, body, created_at FROM labs_notes WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(req.user.id);
      res.json({ ok: true, notes: rows });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.delete('/api/labs/notes/:id', requireSignedIn, (req, res) => {
    try {
      db().prepare('DELETE FROM labs_notes WHERE id = ? AND user_id = ?').run(Number(req.params.id), req.user.id);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  /* ── leaderboard: aggregate only, no emails, no per-user detail ── */
  app.get('/api/labs/leaderboard', requireSignedIn, (req, res) => {
    try {
      const rows = db().prepare(
        'SELECT lab_id, COUNT(*) AS solves FROM labs_progress GROUP BY lab_id ORDER BY solves DESC'
      ).all();
      res.json({ ok: true, byLab: rows });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  return {
    PRO_LABS,
    FREE_LABS,
    tierFor,
    routeCount: 20,
  };
}

module.exports = { mount, PRO_LABS, FREE_LABS, _internals: { resolveVirtualPath, runFakeShell, renderTemplate, parseXmlWithEntities, signJwt, b64url, b64urlDecode, evalTemplateExpr } };
