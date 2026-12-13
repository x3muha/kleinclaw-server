# Isolated manual browser

This optional image reuses maintained, free Debian packages: Chromium,
Xvfb, Fluxbox, x11vnc, noVNC/websockify and socat. No browser framework,
external login service, plugin installation, or host sandbox change is needed.
The utility selection follows exashox/kleinclaw commit 8559dea's Home Assistant
browser add-on; this standalone entrypoint is newly implemented. Runtime
changes retain the upstream AGPL-3.0-or-later headers and attribution.

## Security boundary

- Dedicated non-root UID/GID 10001, dedicated profile only; never mount a host
  browser profile, Docker socket, home directory, or credentials directory.
- Chromium sandbox is **on by default**. If the host's supported container
  runtime cannot provide its sandbox, startup must fail rather than changing
  the host, using privileged mode, or silently retrying without a sandbox.
  Only an operator's deliberate **KLEINCLAW_NO_SANDBOX=1** enables the warned
  isolated-container exception. Local launch also supports the explicit
  **browser.no_sandbox: true** option, default false; legacy exact
  **--no-sandbox** remains an explicit, warned opt-in.
- Startup requests **about:blank** only; no startup URL/argument override is
  accepted. A local preflight rejects persisted startup URLs/restoration settings,
  crash flags, active/dangling locks and credential-storage settings that do not
  match the dedicated safe profile. Existing preferences are never overwritten.
  An incompatible profile requires private operator inspection, not automated
  repair or lock removal. Actual Chromium restoration behavior still requires
  the deployment runtime gate below. A human navigates and logs in using the
  desktop. No application password, MFA code or cookie export is implemented.
- A mounted x11vnc password file is mandatory: nonempty, regular, owned by
  the browser UID, exactly mode 0400 or 0600, no symlink or extra hardlinks.
  Permissive mounted files are rejected, never silently chmodded; anonymous
  VNC is refused. x11vnc listens internally on loopback. VNC authentication is not
  modern transport encryption: use a local browser or authenticated SSH/TLS
  tunnel, not an exposed HTTP noVNC endpoint.
- **CDP has full browser/account authority and no application authentication.**
  Publish it only to host loopback, never a public interface, reverse proxy, or
  an untrusted/shared Docker network. An untrusted same-host process is also
  outside this boundary. Do not use host networking. Only the trusted local
  plugin process should attach. Public/private-LAN endpoints and hostname
  resolution are intentionally unsupported: the runtime allows loopback only.
- The profile contains sensitive session cookies. Keep it operator-only,
  uncommitted, out of tool results/backups shared with models, and mounted into
  exactly one browser container. No profile-lock deletion is automated.
  Use a stable container hostname if reusing the profile. A stale lock requires
  an operator to verify that no browser still owns it before recovery.

## Operator setup (not performed by the implementation/tests)

Build from the repository root; this downloads Debian packages:

~~~sh
docker build -t kleinclaw-browser:local server/browser
~~~

Create a private profile directory writable by UID/GID 10001 and a private
secrets directory. Generate a VNC password file interactively using x11vnc's
**-storepasswd /secrets/vnc-password** command (for example via the built image
with **--entrypoint x11vnc** and a writable private secrets mount). Ensure the
file is readable by UID 10001 and not by unrelated users; never put the password
in a command argument or environment variable. Do not submit it to a model.

After replacing the paths with dedicated absolute operator-owned paths:

~~~sh
docker run --rm --name kleinclaw-browser --hostname kleinclaw-browser \
  --shm-size=256m \
  -p 127.0.0.1:6080:6080 -p 127.0.0.1:9222:9223 \
  --mount type=bind,src=/PRIVATE/kleinclaw-profile,dst=/home/browser/profile \
  --mount type=bind,src=/PRIVATE/vnc-password,dst=/run/secrets/vnc-password,readonly \
  kleinclaw-browser:local
~~~

Open **http://127.0.0.1:6080/vnc.html**, authenticate with the local VNC
password, then navigate and log in yourself. The CDP host port must remain 9222
because Chromium advertises that WebSocket port. For a remote server, tunnel
both loopback ports over authenticated SSH; do not broaden runtime CDP access.

An optional smoke check creates and closes only its own blank tab, performs no
site navigation, ignores HTTP proxies, and refuses HTTP redirects:

~~~sh
bash server/browser/smoke-about-blank.sh --confirm-about-blank-only
~~~

## Explicit session-only auth

Compute the SHA-256 digest of the expected account e-mail **locally**, outside
chat/model tools. This command masks the input and keeps it out of shell history:

~~~sh
python3 -c 'import getpass,hashlib; print(hashlib.sha256(getpass.getpass("Expected account e-mail (local only): ").strip().lower().encode()).hexdigest())'
~~~

Put only the digest in the operator-managed miniclaw workspace config. Treat
that digest as sensitive identifying configuration, not as a credential or a
value to return through model-facing tools. Keep existing unrelated config.

~~~yaml
login:
  mode: manual
  expected_account_sha256: REPLACE_WITH_64_CHARACTER_LOCAL_DIGEST
browser:
  arguments:
    - --remote-debugging-host=127.0.0.1
    - --remote-debugging-port=9222
~~~

Manual mode rejects configured username/password and malformed account binding.
An unbound config remains valid for offline initialization/authoring, but browser
authentication fails with needs_login until the operator supplies the private
account pin. It never falls back to credential login. The runtime creates a fresh
owned tab, refreshes the trusted HTTPS origin and checks the specific
server-rendered logged-in-user marker. It compares the normalized exact
account's digest inside the browser and returns **only a boolean and a generic
reason**, never the account text, hash, cookies, or tokens. Wrong account,
logged-out state, absent/changed markup, execution failures, and unsupported
origins fail closed with **NeedsLoginError**, **code/status: needs_login**.
No identifying login screenshots/DOM dumps are captured in this mode. The
operator finishes login in their original tab and retries; the runtime neither
navigates nor closes that tab or the external browser.

### Explicit limitations

This is an exact account binding to a fresh trusted page's authenticated header,
not an account API, authorization-server assertion, or multi-tenant identity
provider. Changed/localized header markup is deliberately rejected rather than
inferred from navigation links. It does not defend against a compromised
browser/site, a malicious same-host user, or the operator changing accounts
between authentication and a later operation. Do not share a profile across
users/accounts or switch accounts while a command is running. Per-action
account revalidation/transactional account locking is not implemented; such a
multi-account deployment must remain disabled. The existing explicit live
browser gate and mutation confirmation gates remain required independently.
The pre-existing credentials auth mode remains the legacy default for existing
local workspaces; server workspaces must opt into manual mode explicitly.

Docker is not installed in the development environment used for this change,
so the image has not been built or started here. Tests validate syntax,
fail-closed configuration, CDP ownership and DOM/account detection offline;
no live site, login, account, profile, or service is exercised.
