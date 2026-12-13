import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const entry = fileURLToPath(new URL("entrypoint.sh", import.meta.url));
const smoke = fileURLToPath(new URL("smoke-about-blank.sh", import.meta.url));
const run = (file, args = [], env = {}) => spawnSync("bash", [file, ...args], { encoding: "utf8", timeout: 5000, env: { ...process.env, ...env } });

async function checkConfig(runCheck) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-browser-container-test-"));
  try {
    await fs.writeFile(path.join(tmp, "id"), "#!/bin/sh\nprintf '%s\\n' 10001\n", { mode: 0o700 });
    const passwordFile = path.join(tmp, "vnc-password");
    await fs.writeFile(passwordFile, "fake-vnc-file", {mode: 0o600});
    await runCheck({ PATH: tmp + path.delimiter + process.env.PATH, KLEINCLAW_VNC_PASSWORD_FILE: passwordFile, KLEINCLAW_NO_SANDBOX: "0" });
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
}

describe("isolated browser container offline checks", () => {
  it("has syntactically valid scripts without executing their commands", () => {
    for (const file of [entry, smoke]) {
      const result = spawnSync("bash", ["-n", file], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
    }
  });

  it("refuses root before touching profiles or launching services", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-browser-root-test-"));
    try {
      await fs.writeFile(path.join(tmp, "id"), "#!/bin/sh\necho 0\n", { mode: 0o700 });
      const result = run(entry, ["--check-config"], { PATH: tmp + path.delimiter + process.env.PATH });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Refusing root/);
    } finally { await fs.rm(tmp, { recursive: true, force: true }); }
  });

  it("validates nonroot config without launching a browser", async () => {
    await checkConfig((env) => {
      const result = run(entry, ["--check-config"], env);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /no browser launched/);
      assert.doesNotMatch(result.stderr, /WARNING/);
    });
  });

  it("requires a VNC password file and refuses arbitrary startup arguments", async () => {
    await checkConfig((env) => {
      const missing = run(entry, ["--check-config"], { ...env, KLEINCLAW_VNC_PASSWORD_FILE: "/deliberately/missing/vnc-file" });
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /anonymous VNC is forbidden/);
      const url = run(entry, ["https://must-not-be-opened.invalid"], env);
      assert.equal(url.status, 1);
      assert.match(url.stderr, /No startup URLs/);
    });
  });

  it("requires an exact sandbox opt-in and emits a warning", async () => {
    await checkConfig((env) => {
      const explicit = run(entry, ["--check-config"], { ...env, KLEINCLAW_NO_SANDBOX: "1" });
      assert.equal(explicit.status, 0);
      assert.match(explicit.stderr, /WARNING.*disables.*sandbox/);
      for (const value of ["true", "yes", "2", "false"]) {
        const rejected = run(entry, ["--check-config"], { ...env, KLEINCLAW_NO_SANDBOX: value });
        assert.equal(rejected.status, 1);
        assert.match(rejected.stderr, /must be 0/);
      }
    });
  });

  it("uses nonroot maintained desktop utilities with no anonymous VNC", async () => {
    const dockerfile = await fs.readFile(new URL("Dockerfile", import.meta.url), "utf8");
    const source = await fs.readFile(entry, "utf8");
    assert.match(dockerfile, /USER 10001:10001/);
    assert.match(dockerfile, /KLEINCLAW_NO_SANDBOX=0/);
    assert.match(dockerfile, /chromium-sandbox/);
    for (const utility of ["novnc", "websockify", "x11vnc", "xvfb", "tini"]) assert.ok(dockerfile.includes(utility));
    assert.match(source, /--new-window about:blank/);
    assert.match(source, /-rfbauth/);
    assert.doesNotMatch(source, /-nopw|--privileged|seccomp=unconfined|https?:\/\//);
    assert.match(source, /trap cleanup EXIT/);
  });

  it("requires explicit confirmation before running even the blank smoke", () => {
    const result = run(smoke);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /confirm-about-blank-only/);
  });

  it("blank smoke owns only its created tab and never follows redirects/proxies", async () => {
    const source = await fs.readFile(smoke, "utf8");
    const python = source.split("<<'PY'\n")[1].split("\nPY")[0];
    const prelude = [
      "import urllib.request, json, io",
      "calls = []",
      "class Response(io.StringIO):",
      "    def __init__(self): super().__init__(json.dumps({'id':'owned-blank','url':'about:blank'}))",
      "class Opener:",
      "    def open(self, request, timeout):",
      "        url = request if isinstance(request,str) else request.full_url",
      "        calls.append(url)",
      "        return Response()",
      "def build(*handlers):",
      "    assert isinstance(handlers[0], urllib.request.ProxyHandler)",
      "    assert handlers[0].proxies == {}",
      "    assert handlers[1].redirect_request(None, None, None, None) is None",
      "    return Opener()",
      "urllib.request.build_opener = build",
    ].join("\n");
    const after = "\nassert calls == ['http://127.0.0.1:9222/json/new?about%3Ablank','http://127.0.0.1:9222/json/close/owned-blank']\n";
    const result = spawnSync("python3", ["-c", prelude + "\n" + python + after], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /closing only the owned target/);
  });
});
