// NOT REGISTERED ANYWHERE. A deliberately bad-design counterexample for
// comparison with src/index.ts — see TOOL-DESIGN-COMPARISON.md. Never
// import or register this tool: it exists only to show what not to do.
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadTool(server: McpServer): void {
  server.registerTool(
    "do_thing",
    {
      // Vague name ("do_thing" could be anything), no title, and a
      // one-line description that doesn't say what the tool does, when
      // to call it, or what "data" and "mode" mean.
      description: "Does something with the data.",
      inputSchema: z.object({
        // No length limits, no enum, no description per field: the
        // model has to guess what "mode" accepts and what "data" should
        // contain, and bad input (e.g. mode: "delete" with no id) is
        // only caught deep inside the handler, if at all.
        data: z.any(),
        mode: z.string().optional(),
      }),
    },
    async ({ data, mode }) => {
      // Throws raw errors instead of returning a recoverable message,
      // and the success path returns an unstructured string with no
      // structuredContent, so neither the model nor a UI can rely on
      // its shape.
      if (mode === "delete") {
        if (!data || typeof data !== "object" || !("id" in data)) {
          throw new Error("bad input");
        }
      }
      return { content: [{ type: "text", text: "ok: " + JSON.stringify(data) }] };
    },
  );
}
