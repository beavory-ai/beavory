import type { ToolPart } from "@/lib/transcript";

export interface TerminalOutput { command: string; output: string; exitCode: number | null }

const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/** A tool that runs a command, told by its shape, so a developer's own command tool counts too. `null` for any other. */
export function terminalOf({ arguments: given, status, result }: Pick<ToolPart, "arguments" | "status" | "result">): TerminalOutput | null {
  const command = given?.command;
  if (typeof command !== "string") return null;
  if (!result) return status === "running" ? { command, output: "", exitCode: null } : null;
  for (const part of result) {
    const value = part.type === "data" ? part.data : part.type === "text" ? parsed(part.text) : null;
    if (value === null || typeof value !== "object" || !("stdout" in value) || typeof value.stdout !== "string") continue;
    const { stdout, stderr, exitCode } = value as { stdout: string; stderr?: unknown; exitCode?: unknown };
    return { command, output: (stdout + (typeof stderr === "string" ? stderr : "")).replace(ANSI, ""), exitCode: typeof exitCode === "number" ? exitCode : null };
  }
  return null;
}
function parsed(text: string): unknown { try { return JSON.parse(text); } catch { return null; } }
