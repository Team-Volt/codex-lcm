import fs from "node:fs";
import path from "node:path";

import { DEFAULT_LIMITS, loadConfig } from "./config.ts";
import { importCodexSessions } from "./codex-import.ts";
import { normalizeHookEvent } from "./events.ts";
import { resolveGitMetadata } from "./git.ts";
import {
  encodeDynamicHookStdout,
  type ContextCapableHook,
  type HookStdout,
} from "./host-profile.ts";
import { acquireMaintenanceLock, queueMaintenance } from "./maintenance.ts";
import { shouldStoreEventOverflow, storeEventOverflow } from "./overflow.ts";
import { sha256 } from "./redact.ts";
import { createStorage } from "./storage.ts";

export async function runHook(args: string[]): Promise<void> {
  const hookEvent = args[0];
  if (!hookEvent) throw new Error("Usage: codex-lcm hook <event>");
  const config = loadConfig();
  const rawInput = await readStdinWithLimit(config.limits.maxOverflowInputBytes);
  const hookInput = parseHookInput(rawInput);
  const payloadCwd = nonEmptyString(hookInput.cwd) ?? process.env.PWD ?? process.cwd();
  const transcriptPath = hookEvent === "SubagentStop"
    ? nonEmptyString(hookInput.agent_transcript_path)
    : undefined;
  const toolHook = hookEvent === "PreToolUse" || hookEvent === "PostToolUse";
  const repo = toolHook ? {} : resolveGitMetadata(payloadCwd);
  const eventInput = { hookEvent, rawInput, env: process.env, repo };
  const event = normalizeHookEvent(eventInput);
  const storage = createStorage({ config });
  try {
    if (toolHook) {
      const session = storage.getCurrentSession({ sessionId: event.session_id });
      event.repo_root = session?.repo_root;
      event.git_branch = session?.git_branch;
    }
    const needsOverflow = shouldStoreEventOverflow(config, event);
    const releaseMaintenanceLock = needsOverflow ? acquireMaintenanceLock(config, 5_000) : undefined;
    if (needsOverflow && !releaseMaintenanceLock) throw new Error("Storage maintenance is running. Retry the hook.");
    try {
      if (needsOverflow) storeEventOverflow(config, event, eventInput);
      storage.ingest(event);
    } finally {
      releaseMaintenanceLock?.();
    }
    if (transcriptPath) {
      try {
        const report = await importCodexSessions(storage, { from: transcriptPath });
        for (const error of report.errors) {
          process.stderr.write(`codex-lcm: failed to import subagent transcript: ${error.message}\n`);
        }
      } catch (error) {
        process.stderr.write(
          `codex-lcm: failed to import subagent transcript: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
  } finally {
    storage.close();
  }
  queueMaintenance(config);
  if (hookEvent === "Stop" && hookInput.stop_hook_active === true) return;
  const stdout = postCompactRecoveryOutput({
    home: config.home,
    hookEvent: event.hook_event,
    sessionId: event.session_id,
    payload: event.payload,
  });
  const output = encodeDynamicHookStdout(event.hook_event, stdout);
  if (output.length > 0) process.stdout.write(output);
}

function postCompactRecoveryOutput(args: {
  home: string;
  hookEvent: string;
  sessionId: string;
  payload: Record<string, unknown>;
}): HookStdout {
  if (args.hookEvent === "PostCompact") {
    markPostCompactPending(args.home, args.sessionId);
    return { kind: "empty" };
  }
  if (args.hookEvent === "PostToolUse" && hasPostCompactPending(args.home, args.sessionId)) {
    const toolName = args.payload.tool_name;
    const isPackTool = toolName === "lcm_pack_context" || toolName === "mcp__codex_lcm__lcm_pack_context";
    if (isPackTool && hasPackedContextResult(args.payload)) {
      claimPostCompactPending(args.home, args.sessionId);
      return { kind: "empty" };
    }
    return additionalContextStdout(args.hookEvent);
  }
  if (args.hookEvent === "Stop" && hasPostCompactPending(args.home, args.sessionId)) {
    return {
      kind: "stopBlock",
      reason: "Post-compaction LCM recovery required: call `lcm_pack_context`, then continue.",
    };
  }
  if (
    args.hookEvent !== "UserPromptSubmit" &&
    (args.hookEvent !== "SessionStart" || (args.payload.source !== "compact" && args.payload.source !== "resume"))
  ) return { kind: "empty" };
  if (!hasPostCompactPending(args.home, args.sessionId)) return { kind: "empty" };
  return additionalContextStdout(args.hookEvent);
}

function additionalContextStdout(hookEvent: string): HookStdout {
  const hookEventName = asContextCapableHook(hookEvent);
  if (!hookEventName) return { kind: "empty" };
  return {
    kind: "additionalContext",
    hookEventName,
    additionalContext: buildPostCompactLcmDirective(),
  };
}

function asContextCapableHook(hookEvent: string): ContextCapableHook | undefined {
  if (hookEvent === "SessionStart" || hookEvent === "UserPromptSubmit" || hookEvent === "PostToolUse") {
    return hookEvent;
  }
  return undefined;
}

function hasPackedContextResult(payload: Record<string, unknown>): boolean {
  if (!Object.hasOwn(payload, "tool_response")) return false;
  const response = payload.tool_response;
  if (!isRecord(response)) return false;
  if (Object.hasOwn(response, "isError") && response.isError !== false) return false;
  const structuredContent = Object.hasOwn(response, "structuredContent")
    ? response.structuredContent
    : undefined;
  return isRecord(structuredContent)
    && Object.hasOwn(structuredContent, "markdown")
    && typeof structuredContent.markdown === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function markPostCompactPending(home: string, sessionId: string): void {
  const recoveryDir = postCompactRecoveryDir(home);
  const markerPath = postCompactRecoveryPath(home, sessionId);
  fs.mkdirSync(recoveryDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(recoveryDir, 0o700);
  fs.writeFileSync(markerPath, JSON.stringify({ pending: true }), { mode: 0o600 });
  fs.chmodSync(markerPath, 0o600);
}

function claimPostCompactPending(home: string, sessionId: string): boolean {
  const markerPath = postCompactRecoveryPath(home, sessionId);
  if (!fs.existsSync(markerPath)) return false;
  fs.unlinkSync(markerPath);
  return true;
}

function hasPostCompactPending(home: string, sessionId: string): boolean {
  return fs.existsSync(postCompactRecoveryPath(home, sessionId));
}

function postCompactRecoveryPath(home: string, sessionId: string): string {
  return path.join(postCompactRecoveryDir(home), `${sha256(sessionId).slice(0, 24)}.json`);
}

function postCompactRecoveryDir(home: string): string {
  return path.join(home, "post-compact-recovery");
}

function buildPostCompactLcmDirective(): string {
  return [
    "## MANDATORY: POST-COMPACTION LCM RECOVERY",
    "",
    "Context compaction just ran. Before continuing any task that may depend on earlier turns, call Codex LCM now.",
    "",
    "Call `lcm_pack_context` once for broad recovery of the current task/session.",
    "Consume `structuredContent.markdown` from that same result; do not call it again to retrieve the Markdown.",
    "Use `lcm_expand_query` when you need focused source evidence for a specific prior decision, bug, test result, or implementation detail.",
    "Perform recovery silently. Unless the user asks, do not announce, describe, summarize, or allude to compaction, recovery, LCM, or checking prior task state; make the next user-visible message only about the task.",
    "After recovery, continue unfinished work unless a concrete blocker remains.",
    "Do not stop or wait for the user merely because compaction occurred.",
    "",
    "Do not rely on memory alone for pre-compaction details that are retrievable through LCM.",
  ].join("\n");
}

async function readStdinWithLimit(limit = DEFAULT_LIMITS.maxOverflowInputBytes): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    bytes += buffer.length;
    if (bytes > limit) {
      throw new Error(`Hook input exceeds the ${limit} byte limit.`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, bytes).toString("utf8");
}

function parseHookInput(rawInput: string): Record<string, unknown> {
  try {
    const input: unknown = JSON.parse(rawInput);
    return isRecord(input) ? input : {};
  } catch {
    return {};
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}
