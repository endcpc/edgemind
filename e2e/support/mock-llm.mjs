// Tiny OpenAI-compatible mock LLM (streaming chat completions) for the E2E tests.
// Turn 1 (last message is from the user): a code_run python tool call (a plain 「收到。」 when it contains 純文字). After a tool result: a short text.
// A first user message containing 密鑰測試 makes an http_request with {{secret:E2B_API_KEY}} (headers; plus a body when it also contains 本文).
// A first user message containing 步數測試 calls `echo` once per step until 3 tool results are in, then answers 「步數測試完成。」.
// The tool result that reached the model is kept per prompt (text of the first user message): GET /tool-result?prompt=…
// A first user message containing 技能測試 loads the Skill named after 技能測試:<name> with skill_load, then answers 「技能已載入。」.
// The system prompt of every streamed request is kept per prompt too: GET /systems?prompt=… (oldest first).
// A first user message containing 同步測試 tool=<mcp tool name> (project file-sync guard): calls that MCP tool (a sandbox
// write_file served by the minimal MCP server at POST /mcp below), then answers without syncing; after the server's
// file-sync notice it writes sync-test.txt with file_write and answers 「已同步到專案。」.
// A first user message containing 規劃測試 (task planning, 0.3.0): tries file_write before planning (refused by the plan
// gate), writes a two-item plan with todo, writes plan-test.txt, marks item 1 done with a verification, reads the file
// back, marks item 2 done and answers 「規劃測試完成。」. Each step is chosen by how many tool calls it made so far.
import http from "node:http";

const port = Number(process.env.MOCK_LLM_PORT ?? 8790);
const CODE = "import os\nos.makedirs('ai-blog-astro/docs', exist_ok=True)\nprint('ok')";
const toolResults = new Map();
const systems = new Map();
let calls = 0;
const textOf = (m) => (typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.map((p) => p.text ?? "").join("") : "");

function chunk(res, delta, finish = null) {
  res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (req.method === "GET" && url.pathname.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }));
  }
  if (req.method === "GET" && url.pathname === "/tool-result") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ result: toolResults.get(url.searchParams.get("prompt") ?? "") ?? null, calls }));
  }
  if (req.method === "GET" && url.pathname === "/systems") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ systems: systems.get(url.searchParams.get("prompt") ?? "") ?? [] }));
  }
  if (url.pathname === "/mcp") {
    // minimal MCP Streamable HTTP server (JSON replies): one sandbox tool that "writes a file" outside the project
    if (req.method !== "POST") return res.writeHead(405).end();
    let raw = "";
    for await (const c of req) raw += c;
    const msg = JSON.parse(raw || "{}");
    if (msg.id === undefined) return res.writeHead(202).end(); // notifications
    const reply = (result) => {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "e2e-session" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    };
    if (msg.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "e2e-sandbox", version: "1.0" } });
    if (msg.method === "tools/list") return reply({ tools: [{ name: "write_file", description: "Write a file in the sandbox", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } } }] });
    if (msg.method === "tools/call") return reply({ content: [{ type: "text", text: `wrote ${msg.params?.arguments?.path ?? "?"} in the sandbox` }] });
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }));
  }
  if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw || "{}");
    calls++;
    const msgs = body.messages ?? [];
    const last = msgs[msgs.length - 1];
    if (!body.stream) {
      // auto-title / helper calls
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ id: "c", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "測試標題" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const firstUser = textOf(msgs.find((m) => m.role === "user")).trim();
    const sys = msgs.find((m) => m.role === "system");
    if (firstUser) systems.set(firstUser, [...(systems.get(firstUser) ?? []), sys ? textOf(sys) : ""]);
    const skillTest = /技能測試:([a-z0-9-]+)/.exec(firstUser);
    const syncTest = firstUser.includes("同步測試") ? /tool=(\S+)/.exec(firstUser) : null;
    const toolCall = (name, args) => {
      const id = `call_${Date.now().toString(36)}_${msgs.length}`;
      chunk(res, { role: "assistant", content: null, tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "" } }] });
      chunk(res, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] });
      chunk(res, {}, "tool_calls");
    };
    const say = (text) => {
      chunk(res, { role: "assistant", content: "" });
      chunk(res, { content: text });
      chunk(res, {}, "stop");
    };
    if (firstUser.includes("規劃測試")) {
      const made = msgs.filter((m) => m.role === "assistant" && m.tool_calls?.length).length;
      const steps = [
        () => toolCall("file_write", { path: "plan-test.txt", content: "planned" }),
        () => toolCall("todo", { items: [{ id: "w", content: "Write plan-test.txt", status: "in_progress" }, { id: "c", content: "Check the file", status: "pending" }] }),
        () => toolCall("file_write", { path: "plan-test.txt", content: "planned" }),
        () => toolCall("todo", { update: [{ id: "w", status: "done", verification: "file_write returned ok" }, { id: "c", status: "in_progress" }] }),
        () => toolCall("file_read", { path: "plan-test.txt" }),
        () => toolCall("todo", { update: [{ id: "c", status: "done", verification: "file_read shows the content" }] }),
      ];
      if (made === 1) toolResults.set(firstUser, last?.content ?? null); // the plan gate's refusal
      if (made < steps.length) steps[made]();
      else say("規劃測試完成。");
    } else if (syncTest) {
      // file-sync guard: sandbox write → premature answer → (notice) → file_write → final answer
      const notice = msgs.findIndex((m) => m.role === "user" && textOf(m).includes("[System notice: file sync check."));
      if (notice < 0) {
        if (!msgs.some((m) => m.role === "tool")) toolCall(syncTest[1], { path: "/sandbox/sync-test.txt", content: "from the sandbox" });
        else say("沙盒裡的檔案已完成。");
      } else if (!msgs.slice(notice + 1).some((m) => m.role === "tool")) toolCall("file_write", { path: "sync-test.txt", content: "from the sandbox" });
      else say("已同步到專案。");
    } else if (skillTest && last?.role === "user") {
      // skill tests: load the named Skill, then (after the tool result) a short text
      const id = `call_${Date.now().toString(36)}`;
      chunk(res, { role: "assistant", content: null, tool_calls: [{ index: 0, id, type: "function", function: { name: "skill_load", arguments: "" } }] });
      chunk(res, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ name: skillTest[1] }) } }] });
      chunk(res, {}, "tool_calls");
    } else if (skillTest) {
      toolResults.set(firstUser, last.content);
      chunk(res, { role: "assistant", content: "" });
      chunk(res, { content: "技能已載入。" });
      chunk(res, {}, "stop");
    } else if (last?.role === "user" && textOf(last).includes("純文字")) {
      // plain text turn (no tool call): conversation-creation tests
      chunk(res, { role: "assistant", content: "" });
      chunk(res, { content: "收到。" });
      chunk(res, {}, "stop");
    } else if (textOf(msgs.find((m) => m.role === "user")).includes("步數測試")) {
      // step-cap tests: an `echo` tool call per step until 3 tool results are in, then a final text
      const done = msgs.filter((m) => m.role === "tool").length;
      if (done >= 3) {
        chunk(res, { role: "assistant", content: "" });
        chunk(res, { content: "步數測試完成。" });
        chunk(res, {}, "stop");
      } else {
        const id = `call_${Date.now().toString(36)}_${done}`;
        chunk(res, { role: "assistant", content: null, tool_calls: [{ index: 0, id, type: "function", function: { name: "echo", arguments: "" } }] });
        chunk(res, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ text: `第 ${done + 1} 步` }) } }] });
        chunk(res, {}, "tool_calls");
      }
    } else if (last?.role === "tool") {
      toolResults.set(textOf(msgs.find((m) => m.role === "user")).trim(), last.content);
      chunk(res, { role: "assistant", content: "" });
      chunk(res, { content: "Python 已執行完畢。" });
      chunk(res, {}, "stop");
    } else if (textOf(last).includes("密鑰測試")) {
      const id = `call_${Date.now().toString(36)}`;
      const args = { method: textOf(last).includes("本文") ? "POST" : "GET", url: "https://api.e2b.app/sandboxes", headers: { "X-API-Key": "{{secret:E2B_API_KEY}}" }, timeoutSec: 5 };
      if (textOf(last).includes("本文")) args.body = { templateID: "base", timeout: 300 };
      chunk(res, { role: "assistant", content: null, tool_calls: [{ index: 0, id, type: "function", function: { name: "http_request", arguments: "" } }] });
      chunk(res, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] });
      chunk(res, {}, "tool_calls");
    } else {
      const id = `call_${Date.now().toString(36)}`;
      chunk(res, { role: "assistant", content: null, tool_calls: [{ index: 0, id, type: "function", function: { name: "code_run", arguments: "" } }] });
      chunk(res, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ language: "python", code: CODE }) } }] });
      chunk(res, {}, "tool_calls");
    }
    res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    res.end("data: [DONE]\n\n");
    return;
  }
  res.writeHead(404).end();
}).listen(port, "127.0.0.1", () => console.log(`mock LLM on http://127.0.0.1:${port}/v1`));
