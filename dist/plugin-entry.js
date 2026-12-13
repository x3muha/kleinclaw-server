import { createKleinanzeigenTools, resolveApprovalToolNames, } from "./tools.js";
import { createKleinanzeigenApprovalHook } from "./tools-approval.js";
export function createCommandRunner(runtime) {
    const runCommandWithTimeout = runtime?.system?.runCommandWithTimeout;
    if (typeof runCommandWithTimeout !== "function") {
        return undefined;
    }
    return (argv, options = {}) => runCommandWithTimeout(argv, {
        cwd: options.cwd,
        env: options.env,
        timeoutMs: options.timeoutMs ?? 120000,
        // Idle limits: the host kills a run whose output stalls, and the
        // progress watcher aborts runs that stop making per-item progress.
        ...(Number.isInteger(options.noOutputTimeoutMs) && options.noOutputTimeoutMs > 0
            ? { noOutputTimeoutMs: options.noOutputTimeoutMs }
            : {}),
        ...(options.signal ? { signal: options.signal } : {}),
    });
}
export const APPROVAL_HOOK_OPTIONS = Object.freeze({ priority: 80, timeoutMs: 5000 });
export function createKleinClawPluginEntry() {
    return {
        id: "kleinclaw",
        name: "KleinClaw",
        description: "Kleinanzeigen tools that can change live listings, edit local browser " +
            "settings, and run the embedded miniclaw browser runtime with redacted output.",
        register(api) {
            const pluginConfig = {
                ...(api.pluginConfig ?? {}),
                commandRunner: createCommandRunner(api.runtime),
            };
            const tools = createKleinanzeigenTools(pluginConfig);
            const approvalToolNames = resolveApprovalToolNames(tools, pluginConfig);
            for (const tool of tools) {
                api.registerTool(tool);
            }
            // approvalMode "none": no global hook at all. A registered
            // before_tool_call hook is invoked for every tool of a retained turn, and
            // a reloaded/disposed generation makes the host fail that invocation,
            // which blocked unrelated tools (exec, read, ...) after plugin reloads.
            if (approvalToolNames.size === 0) {
                return;
            }
            let disposed = false;
            try {
                api.lifecycle?.onDispose?.(() => {
                    disposed = true;
                });
            }
            catch {
                // Older hosts without lifecycle disposal still get a working hook.
            }
            api.on("before_tool_call", createKleinanzeigenApprovalHook({
                approvalToolNames,
                config: pluginConfig,
                isDisposed: () => disposed,
            }), {
                ...APPROVAL_HOOK_OPTIONS,
                // Host-side filter: the hook is only dispatched for gated KleinClaw
                // tools, so foreign tools never depend on this plugin generation.
                matcher: [...approvalToolNames].sort(),
            });
        },
    };
}
