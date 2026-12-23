// Step 16, prompt 4: sealed confirmation for this server's destructive
// tools (add_policy_document, remove_member, clear_draft — src/index.ts's
// destructiveHint: true tools).
//
// The prompt asks for the protocol's own multi-round-trip elicitation
// (`inputRequired()` with an embedded `elicitation/create` request) as the
// primary mechanism, with a two-call fallback for clients that don't speak
// it. Tried first, dropped on purpose: this server uses Cloudflare's
// *stateless* createMcpHandler (AGENTS.md — no protocol session, no
// retained `initialize` handshake; every request is independent). Calling
// `inputRequired.elicit(...)` against that shape fails even for an
// otherwise-ordinary POST (confirmed by actually running it in
// src/confirmations.test.ts's own earlier draft): the SDK answers "the
// client on this 2025-era connection did not declare the required
// capability (no client capabilities are available on this connection —
// per-request legacy serving cannot receive server-to-client requests)".
// That's not a quirk of the test harness — a stateless server never has
// anywhere to remember a client's negotiated capabilities between the
// `initialize` call and a later `tools/call`, so the push-style elicitation
// path is unreachable here for ANY client. The two-call fallback the
// prompt describes for non-elicitation clients is therefore this server's
// only mechanism, not a fallback for some of them — and it's enough: it
// gets everything the prompt actually asks for (a human-readable summary,
// a sealed, expiring, tamper-evident confirmation, a required typed word)
// without needing a capability this deployment shape can't offer.
//
// What's kept from the prompt's exact wording: MCP SDK v2's
// createRequestStateCodec still does the HMAC sealing, expiry and
// constant-time verification — just carried over an ordinary tool argument
// (`confirmationToken`) instead of the protocol's own `requestState` echo
// channel, since that channel is itself part of the multi-round-trip
// extension this server can't use. And — the doc comment on
// RequestStateCodecOptions.bind says it plainly — "the codec only binds
// what we give it": `bind` only ever sees a ServerContext, which carries no
// tool name and no call arguments. So this module binds company+user
// through `bind` (checked automatically, fail-closed, by the codec itself
// before this module ever sees the decoded payload — the spec's
// user-binding MUST), and binds tool name + the call's own arguments by
// putting them INSIDE the sealed payload, checked by hand below. Without
// the argument hash, a sealed "yes, remove member X" could be replayed
// against a request to remove member Y instead — this step's own practice
// question 3.
import { createRequestStateCodec, type CallToolResult, type RequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCaller } from "./tenant";

/**
 * Spread into the outputSchema of every tool that calls requestConfirmation.
 *
 * Step 21's eval (prompt 13) showed why the token must not reach the model:
 * steps 16 to 20 returned it in the text and in structuredContent, so the
 * model could, and once did, send the word and the token itself and clear a
 * draft the person never confirmed. Now the token travels only in the
 * result's `_meta` (CONFIRMATION_META_KEY), which MCP Apps hosts hand to the
 * widget. The widget's ConfirmPanel shows the message, the person types the
 * word, and the widget sends the confirming call. The model sees what will
 * happen and what to ask the person to type, and nothing it could confirm
 * with. The cost: a client with no widgets can't confirm these actions at
 * all, which is the safe way round.
 */
export const pendingConfirmationShape = {
  confirmationRequired: z.boolean().optional().describe("True when nothing happened yet: the person confirms in the card shown with this result."),
  message: z.string().optional().describe("What will happen if the person confirms."),
  requiredWord: z.string().optional().describe("What the person types in the card to confirm."),
};

/** Where the "ask" result carries the sealed token, for the widget. */
export const CONFIRMATION_META_KEY = "stockroom/confirmation";

/** The description for every confirmed tool's `confirmationToken` input. */
export const CONFIRMATION_TOKEN_INPUT_DESCRIPTION =
  "Sent only by the confirmation card when the person confirms there. Never fill this in yourself; you are never given one.";

/** What gets sealed into the confirmation token. JSON-serializable, and —
 * per the codec's own doc comment — readable in clear by whoever holds the
 * token (signed, not encrypted): never put anything secret in here. */
interface ConfirmationPayload {
  tool: string;
  orgId: string;
  userId: string;
  /** SHA-256 of the call's own (non-confirmation) arguments, stable key
   * order, so a sealed confirmation only ever confirms the exact call it
   * was minted for. */
  argsHash: string;
}

/** Stable (sorted-key) JSON, then SHA-256, hex-encoded. Workers' own
 * WebCrypto — no extra dependency. */
async function hashArgs(args: Record<string, unknown>): Promise<string> {
  const stable = JSON.stringify(args, Object.keys(args).sort());
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stable));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

let cachedCodec: RequestStateCodec<ConfirmationPayload> | undefined;

/** One codec for the whole server, built lazily from the Wrangler secret
 * the first time it's needed (every call site runs inside runWithTenant,
 * so getCaller() is available — see tenant.ts's AsyncLocalStorage).
 * Cached across calls within the same isolate; cheap to rebuild if the
 * isolate is recycled. */
function confirmationCodec(): RequestStateCodec<ConfirmationPayload> {
  if (cachedCodec) return cachedCodec;
  cachedCodec = createRequestStateCodec<ConfirmationPayload>({
    key: getCaller().env.CONFIRMATION_SEAL_KEY,
    // "a short expiry" per the prompt — long enough for a human to read a
    // confirmation prompt and type an answer, short enough that a leaked
    // sealed token is useless within minutes.
    ttlSeconds: 300,
    // Binds the seal to the authenticated principal, independent of the
    // payload: a token minted for user A's session is rejected if echoed
    // under user B's, even if B obtained the sealed string and B's own
    // call happens to target the same tool/arguments. getCaller() works
    // here (not just in a handler) because mint/verify run inside the
    // same AsyncLocalStorage scope the request's tool handler is in.
    bind: () => {
      const caller = getCaller();
      return `${caller.orgId}:${caller.userId}`;
    },
  });
  return cachedCodec;
}

/** The exact word (or identifier) the confirming call must send back. */
export interface ConfirmationAsk {
  /** Human-readable statement of exactly what will happen, shown to the
   * user. Never phrased as a yes/no — states the concrete effect. */
  message: string;
  /** What the user must type to confirm — e.g. "CLEAR", or the member's
   * own email. Compared exactly (case-sensitive). */
  requiredWord: string;
  /** This tool's own outputSchema requires structuredContent on EVERY
   * result, including the "ask" one — the SDK rejects a result with no
   * structuredContent as an output-validation error the instant a tool
   * declares an outputSchema at all. Give the "nothing happened yet"
   * value here (e.g. `{ cleared: false }`, `{ removed: false }`); the
   * confirmation fields are added to it, so the tool's outputSchema must
   * spread `pendingConfirmationShape`. */
  pendingOutput: Record<string, unknown>;
}

/** What requestConfirmation found on this call. The handler never builds
 * a response for "ask" itself — `result` already is a complete, successful
 * CallToolResult carrying the summary and the sealed token to echo back. */
export type ConfirmationOutcome =
  | { status: "ask"; result: CallToolResult }
  | { status: "confirmed" }
  | { status: "refused"; reason: string };

/**
 * Call at the top of a destructive tool's handler, before any mutation.
 * `args` is the handler's own parsed input, confirmation fields included
 * (`confirm?: string`, `confirmationToken?: string` — add both, optional,
 * to the tool's Zod schema).
 *
 * - No `confirmationToken` on this call → a fresh request: mints a sealed
 *   token bound to this exact tool call (company, user, tool name, and a
 *   hash of the real arguments) and returns `{ status: "ask" }` with a
 *   result stating what will happen and the word to type. The token goes
 *   only in the result's `_meta`, for the widget's confirmation card.
 * - `confirmationToken` present → the confirming retry: verifies it
 *   (HMAC, expiry, principal binding — all via the codec), then checks by
 *   hand that it was minted for this exact tool and these exact arguments,
 *   and that the typed word matches `ask.requiredWord`. Any mismatch is a
 *   refusal, never a partial action.
 * - `confirm` sent without a `confirmationToken` is treated as an attempted
 *   (not fresh) retry with its state missing, and refused rather than
 *   silently re-asked.
 */
export async function requestConfirmation(
  toolName: string,
  args: { confirm?: string; confirmationToken?: string } & Record<string, unknown>,
  ctx: ServerContext,
  ask: ConfirmationAsk,
): Promise<ConfirmationOutcome> {
  const caller = getCaller();
  const codec = confirmationCodec();

  // Never let the confirmation fields themselves affect the hash: a first
  // call (neither field set) and its confirming retry (both set) must hash
  // to the SAME value, since both describe the same real action.
  const { confirm: typedWord, confirmationToken, ...realArgs } = args;
  const expectedHash = await hashArgs(realArgs);

  if (confirmationToken || typedWord) {
    if (!confirmationToken) {
      return { status: "refused", reason: "a confirmation word was sent with no confirmationToken. Start over." };
    }
    let payload: ConfirmationPayload;
    try {
      payload = await codec.verify(confirmationToken, ctx);
    } catch {
      // Opaque reason code only ('malformed'/'mac'/'expired'/'bind') per
      // the codec's own doc comment — never surfaced to the caller as-is.
      return { status: "refused", reason: "this confirmation is missing, altered, expired, or was issued to someone else. Start over." };
    }
    if (payload.tool !== toolName || payload.argsHash !== expectedHash) {
      return { status: "refused", reason: "this confirmation doesn't match the current request's own arguments. Start over." };
    }
    if (typedWord !== ask.requiredWord) {
      return { status: "refused", reason: `the typed confirmation did not match "${ask.requiredWord}". Start over.` };
    }
    return { status: "confirmed" };
  }

  const sealed = await codec.mint({ tool: toolName, orgId: caller.orgId, userId: caller.userId, argsHash: expectedHash }, ctx);
  return {
    status: "ask",
    result: {
      content: [
        {
          type: "text",
          text: `Nothing has happened yet. ${ask.message}\n\nThe person confirms by typing ${ask.requiredWord} in the confirmation card shown with this result. Only they can confirm it, there: don't call this tool again to confirm, and don't answer for them.`,
        },
      ],
      // ask.pendingOutput is the tool's own "nothing happened yet" value
      // (e.g. { cleared: false }); the confirmation fields ride beside it,
      // declared in the tool's outputSchema via pendingConfirmationShape.
      structuredContent: {
        ...ask.pendingOutput,
        confirmationRequired: true,
        message: ask.message,
        requiredWord: ask.requiredWord,
      },
      // For the widget only: the tool to call again, the exact arguments the
      // token was sealed for, and the token itself.
      _meta: { [CONFIRMATION_META_KEY]: { tool: toolName, arguments: realArgs, token: sealed } },
    },
  };
}
