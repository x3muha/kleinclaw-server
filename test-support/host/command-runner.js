import fs from "node:fs/promises";
import { spawn } from "node:child_process";

const EMBEDDED_MINICLAW_CLI_RE = /[/\\]miniclaw[/\\]dist[/\\]cli\.js$/;

export function createNodeCommandRunner() {
  return (argv, options = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(argv[0], argv.slice(1), {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      let noOutputTimedOut = false;
      let aborted = false;
      let idleTimer = null;

      const stop = () => {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      };
      const finish = (result) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        clearTimeout(idleTimer);
        options.signal?.removeEventListener?.("abort", onAbort);
        resolve(result);
      };
      // Mirrors the OpenClaw runner: noOutputTimeoutMs and an abort signal.
      const armIdle = () => {
        if (!options.noOutputTimeoutMs) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          noOutputTimedOut = true;
          stop();
        }, options.noOutputTimeoutMs);
        idleTimer.unref();
      };
      const onAbort = () => {
        aborted = true;
        stop();
      };
      options.signal?.addEventListener?.("abort", onAbort, { once: true });
      if (options.signal?.aborted) onAbort();
      armIdle();

      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, options.timeoutMs ?? 120000);
      timer.unref();

      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => {
        stdout += String(chunk);
        armIdle();
      });
      child.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
        armIdle();
      });
      child.on("error", reject);
      child.on("close", (code, signal) => {
        finish({
          stdout,
          stderr,
          code,
          signal,
          killed: child.killed,
          termination: timedOut
            ? "timeout"
            : noOutputTimedOut
            ? "no-output-timeout"
            : aborted || signal
            ? "signal"
            : "exit",
          noOutputTimedOut,
        });
      });
    });
}

export function createMockMiniclawCommandRunner(scriptPath) {
  const runNodeCommand = createNodeCommandRunner();

  return (argv, options = {}) => {
    const [command, maybeCli, ...args] = argv;
    if (
      command === process.execPath &&
      EMBEDDED_MINICLAW_CLI_RE.test(String(maybeCli ?? ""))
    ) {
      return runNodeCommand([process.execPath, scriptPath, ...args], options);
    }

    return runNodeCommand(argv, options);
  };
}

export function withCommandRunner(config = {}) {
  return {
    commandRunner: createNodeCommandRunner(),
    ...config,
  };
}

export function withMockMiniclawScript(scriptPath, config = {}) {
  return {
    commandRunner: createMockMiniclawCommandRunner(scriptPath),
    ...config,
  };
}

export async function writeExecutableMockScript(scriptPath, lines) {
  await fs.writeFile(scriptPath, lines.join("\n"), "utf8");
  await fs.chmod(scriptPath, 0o700);
  return scriptPath;
}
