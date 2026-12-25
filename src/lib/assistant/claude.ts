import "server-only";
import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { and, asc, eq, gt } from "drizzle-orm";
import { getDb } from "@/db";
import { chatMessages } from "@/db/schema";
import type { User } from "../auth";
import { getSetting, setSetting } from "../settings";
import { parsePreview } from "./choices";
import { SYSTEM_PROMPT as SYSTEM, contextLine, previewNote, type AssistantChunk } from "./prompt";
import { modelText } from "./toolkit";
import { TOOLS, runTool, type ToolContext } from "./tools";

/**
 * Claude-backed assistant on Claude Managed Agents.
 *
 * Anthropic hosts the agent loop; this app only defines the agent once, opens a
 * session per student and answers the agent's custom tool calls with data from our own
 * database. The agent has no sandbox tools: everything it can do is in `tools.ts`.
 */

const MODEL = "claude-opus-5-5";

export function claudeConfigured(): boolean {
  return Boolean(
    process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE,
  );
}

interface AgentRef {
  environmentId: string;
  agentId: string;
  version: number;
  hash: string;
}

const AGENT_KEY = "assistant.agent";
let provisioning: Promise<AgentRef> | null = null;

function agentTools() {
  return TOOLS.map((t) => ({
    type: "custom" as const,
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
  }));
}

/**
 * Creates the environment and agent on first use and stores their ids; afterwards
 * only updates the agent when its prompt or tools have changed in code.
 */
export function ensureAgent(client: Anthropic): Promise<AgentRef> {
  provisioning ??= (async () => {
    const hash = createHash("sha1").update(JSON.stringify([MODEL, SYSTEM, agentTools()])).digest("hex");
    const stored = getSetting(AGENT_KEY);
    let ref = stored ? (JSON.parse(stored) as AgentRef) : null;
    if (ref && ref.hash === hash) return ref;

    if (!ref) {
      const environment = await client.beta.environments.create({
        name: "upt-assistant",
        config: {
          type: "cloud",
          // The agent only talks to this app through custom tools; it needs no network.
          networking: { type: "limited", allow_package_managers: false, allow_mcp_servers: false },
        },
      });
      const agent = await client.beta.agents.create({
        name: "Poli",
        model: MODEL,
        system: SYSTEM,
        tools: agentTools(),
      });
      ref = { environmentId: environment.id, agentId: agent.id, version: agent.version, hash };
    } else {
      const agent = await client.beta.agents.update(ref.agentId, { model: MODEL, system: SYSTEM, tools: agentTools() });
      ref = { ...ref, version: agent.version, hash };
    }
    setSetting(AGENT_KEY, JSON.stringify(ref));
    return ref;
  })().finally(() => {
    provisioning = null;
  });
  return provisioning;
}

const sessionKey = (userId: string) => `assistant.session.${userId}`;

/** The student's session, with the id of the last question it was given (a new one has none). */
async function openSession(client: Anthropic, user: User, ref: AgentRef): Promise<{ id: string; seen?: number }> {
  const key = sessionKey(user.id);
  const stored = getSetting(key);
  if (stored) {
    const [version, id, seen] = stored.split("|");
    // A session stays pinned to the agent version it started with.
    if (+version === ref.version && id) return { id, seen: seen ? +seen : undefined };
  }
  const session = await client.beta.sessions.create({
    agent: { type: "agent", id: ref.agentId, version: ref.version },
    environment_id: ref.environmentId,
    title: "Poli",
  });
  setSetting(key, `${ref.version}|${session.id}`);
  return { id: session.id };
}

/** How many earlier messages are recounted to a session that did not see them. */
const MISSED_MESSAGES = 10;

/**
 * A session only knows the turns sent to it. The Accept button, the time editor, a spoken
 * "yes" and the built-in assistant answer without it, so the next message says what happened
 * meanwhile. Also returns the id of the question being sent now.
 */
function missedTurns(userId: string, current: string, seen: number | undefined) {
  const rows = getDb()
    .select({ id: chatMessages.id, role: chatMessages.role, content: chatMessages.content, preview: chatMessages.preview })
    .from(chatMessages)
    .where(and(eq(chatMessages.userId, userId), seen === undefined ? undefined : gt(chatMessages.id, seen)))
    .orderBy(asc(chatMessages.id))
    .all();
  const last = rows.at(-1);
  // The question being answered is already stored.
  if (last?.role === "user" && last.content === current) rows.pop();
  // The first reply after the question the session last saw is its own.
  const missed = (seen !== undefined && rows[0]?.role === "assistant" ? rows.slice(1) : rows).slice(-MISSED_MESSAGES);
  const preview = missed.length ? parsePreview(rows.findLast((row) => row.preview)?.preview) : undefined;
  const note = missed.length
    ? [
        "[Earlier turns you did not see, as context and not as new requests:",
        ...missed.map((row) => `${row.role === "user" ? "student" : "Poli"}: ${JSON.stringify(modelText(row.content, 300))}`),
        ...(preview ? [previewNote(preview)] : []),
        "]",
      ].join("\n")
    : "";
  return { note, turn: last?.id };
}

/** The session ended a turn without saying anything: an error, a refusal or a lost stream. */
export class ClaudeNoAnswer extends Error {
  constructor(reason: string) {
    super(`Claude gave no answer (${reason})`);
    this.name = "ClaudeNoAnswer";
  }
}

export function forgetSession(user: User) {
  setSetting(`assistant.session.${user.id}`, null);
}

/** Sends one student message and yields the agent's reply as it is produced. */
export async function* askClaude(user: User, message: string, ctx: ToolContext, spoken = false): AsyncGenerator<AssistantChunk> {
  const client = new Anthropic();
  const ref = await ensureAgent(client);
  const { id: sessionId, seen } = await openSession(client, user, ref);
  const { note, turn } = missedTurns(user.id, message, seen);

  // Open the stream before sending so no early event is missed.
  const stream = await client.beta.sessions.events.stream(sessionId);
  await client.beta.sessions.events.send(sessionId, {
    events: [{ type: "user.message", content: [{ type: "text", text: [contextLine(user, ctx, spoken), note, message].filter(Boolean).join("\n") }] }],
  });
  // Unless the conversation was cleared meanwhile, which forgets the session.
  if (turn !== undefined && getSetting(sessionKey(user.id))?.split("|")[1] === sessionId) {
    setSetting(sessionKey(user.id), `${ref.version}|${sessionId}|${turn}`);
  }

  let answered = false;
  let problem: string | undefined;
  for await (const event of stream) {
    if (event.type === "agent.message") {
      for (const block of event.content) {
        if (block.type === "text" && block.text) {
          answered = true;
          yield { type: "text", text: block.text };
        }
      }
    } else if (event.type === "agent.custom_tool_use") {
      yield { type: "tool", name: event.name };
      const result = await runTool(event.name, event.input, ctx);
      await client.beta.sessions.events.send(sessionId, {
        events: [
          {
            type: "user.custom_tool_result",
            custom_tool_use_id: event.id,
            content: [{ type: "text", text: JSON.stringify(result) }],
          },
        ],
      });
    } else if (event.type === "session.error") {
      // Some errors are retried and recovered from: this only explains a turn that says nothing.
      problem = event.error.type;
    } else if (event.type === "session.status_idle") {
      // "requires_action" means the agent is waiting for the tool result sent above.
      if (event.stop_reason.type !== "requires_action") {
        problem ??= event.stop_reason.type;
        break;
      }
    } else if (event.type === "session.status_terminated") {
      forgetSession(user);
      problem ??= "session terminated";
      break;
    }
  }
  if (!answered) throw new ClaudeNoAnswer(problem ?? "stream closed");
}
