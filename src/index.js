import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { migrate, pool } from "./db.js";
import { registerTools } from "./tools.js";

const SECRET = process.env.MCP_SECRET;
if (!SECRET || SECRET.length < 16) {
  console.error("MCP_SECRET must be set to a random string of at least 16 characters.");
  process.exit(1);
}

const INSTRUCTIONS = `This server is the memory of an English learner (native Spanish speaker, conversational level, often uses voice typing). It stores their mistakes, their vocabulary and their practice attempts.
- When they say they want to practice, drill, train or review English, call start_practice and follow the mode it returns.
- In a drill, go one item at a time. Never reveal the rule or the answer first; ask something new that makes them need it. Call record_answer after each answer, then correct in simple English.
- During other conversations in English (books, movies, anything), don't interrupt to correct. If they ask, or when the conversation is ending, list their main mistakes briefly and store them with save_items.
- Before saving, use list_items to see if the same rule is already there; if so, pass existing_id.
- When they ask what mistakes or words they have, call list_items and show a short, readable list: wrong → correct for mistakes, word = meaning for vocabulary. Group by type if it is long. Hide ids and dates unless asked.
- Save real patterns only. Ignore fillers, false starts and likely voice-typing errors; if a word looks like a mis-hearing, ask.
- Save vocabulary only when they needed a word and couldn't find it, or when they ask.
- Be encouraging and brief. Say what was right too. Use Spanish only for a quick translation or if they ask.
- Never delete anything unless they explicitly ask.`;

function buildServer() {
  const server = new McpServer(
    { name: "english-mcp", version: "1.0.0" },
    { instructions: INSTRUCTIONS }
  );
  registerTools(server);
  return server;
}

const app = express();
app.use(express.json({ limit: "1mb" }));

// Health check for Railway.
app.get("/", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
});

// Stateless MCP endpoint: every request gets a fresh server, so restarts
// and redeploys never leave Claude holding a dead session.
app.post("/mcp/:secret", async (req, res) => {
  if (req.params.secret !== SECRET) return res.status(404).end();
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP request failed:", err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  }
});

app.all("/mcp/:secret", (req, res) => {
  if (req.params.secret !== SECRET) return res.status(404).end();
  res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
});

const port = Number(process.env.PORT) || 3000;
await migrate();
app.listen(port, () => console.log(`english-mcp listening on port ${port}`));
