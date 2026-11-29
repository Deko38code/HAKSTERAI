# Surface Pro → Dell — connect runbook (2026-11-29)

Dell (server): `10.0.0.131`, LAN door `http://10.0.0.131:3580` (3579 is loopback-only).
Surface Pro: `10.0.0.171` (MAC `4c:0b:be:19:93:6e`, sshd on `:22`, Windows account `deken`).
Box id the CLI registers under: `cli-vb`.

## What was blocking it

The Dell served `install.ps1` with `$Origin = 'https://10.0.0.131:3580'`. The LAN door has no TLS
listener, so the installer died on its first download (`/cli/latest.json` over https → TLS failure).

Fixed in commit `4e0d136` — both `install.sh` and `install.ps1` now follow the scheme the door
actually speaks when the origin is a private/loopback/dotless LAN host, and keep https for a public
hostname. Live on the Dell and the standby.

The Dell also now lists `10.0.0.171` as an owner device (`server/data/owner-identities.json`), so the
Surface is allowed through the access guard and the CLI gate without a sign-in.

## Step 1 — install (run on the Surface, normal PowerShell)

```powershell
irm http://10.0.0.131:3580/install.ps1 | iex
```

It brings Node/Bun if missing, installs the CLI package, and sets the server origin to
`http://10.0.0.131:3580`.

## Step 2 — verify (same window)

```powershell
hakster whoami
hakster config set server http://10.0.0.131:3580
hakster
```

`hakster` should open the dashboard signed in as owner (LAN owner IP — no Google round-trip needed).

## Step 3 (optional) — let the Dell manage the Surface over SSH

Windows OpenSSH Server is already listening on `:22`. In an **Administrator** PowerShell on the
Surface:

```powershell
$k = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILLS9istP8ADOjRW7hyQPngziGUWiWEZegaPO04tMs4v dekoneed@gmail.com'
$adm = "$env:ProgramData\ssh\administrators_authorized_keys"
Add-Content -Path $adm -Value $k -Encoding ascii
icacls $adm /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F"
$usr = "$env:USERPROFILE\.ssh\authorized_keys"
New-Item -ItemType Directory -Force (Split-Path $usr) | Out-Null
Add-Content -Path $usr -Value $k -Encoding ascii
Restart-Service sshd
```

Then from the Dell: `ssh deken@10.0.0.171` (no password).

## Verified

- Dell LAN door: `/api/health` 200, `/install.ps1` 200, `/cli/latest.json` 0.3.132, `/cli/pkg.tar.gz`
  200 (3.2 MB).
- Served `install.sh` / `install.ps1` carry the LAN guard (read from disk per request — no restart).
- Guard table: `10.*`, `192.168.*`, `172.16–31.*`, `127.*`, `169.254.*`, `localhost`, `[::1]` and a
  dotless host like `vb` → `http`; `haksterai.com` and `172.32.x` → stay `https`.
- Access decision for `10.0.0.171`: `allow / owner / paid`.
- Commit `4e0d136` pushed to origin and synced to the standby (door 200, active slot 3591).

## Not verified

The install itself has not been run on the Surface — it needs either the paste above or the SSH key
in step 3. No PowerShell exists on the Dell, so the `.ps1` guard was verified by equivalent execution
of its logic, not by running that script.
