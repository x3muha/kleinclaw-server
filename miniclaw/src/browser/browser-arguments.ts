/*
 * SPDX-FileCopyrightText: © Jens Bergmann and contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-ArtifactOfProjectHomePage: https://github.com/Second-Hand-Friends/kleinanzeigen-bot/
 */

export function validateLoopbackDebuggingHost(host: string): string {
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) {
    throw new Error("Invalid remote debugging host. Use localhost only.");
  }
  return host === "::1" ? "[::1]" : host;
}

function flagValue(args: string[], flag: string): string | null {
  const matches = args.filter((arg) => arg === flag || arg.startsWith(flag + "="));
  if (matches.length > 1 || matches[0] === flag) {
    throw new Error("Use one " + flag + "=value argument");
  }
  return matches[0]?.slice(flag.length + 1).trim() ?? null;
}

export function remoteDebuggingHostFromArguments(args: string[]): string {
  return validateLoopbackDebuggingHost(flagValue(args, "--remote-debugging-host") ?? "127.0.0.1");
}

export function remoteDebuggingPortFromArguments(args: string[]): number | null {
  const raw = flagValue(args, "--remote-debugging-port");
  if (raw === null) return null;
  if (!/^\d+$/.test(raw)) {
    throw new Error("Invalid --remote-debugging-port value; expected 0 through 65535");
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error("Invalid --remote-debugging-port value; expected 0 through 65535");
  }
  return port || null;
}
