const http = require("http");
const https = require("https");

const PORT = process.env.PROXY_PORT || 9001;
const DEEPSEEK_HOST = "api.deepseek.com";
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;

if (!DEEPSEEK_API_KEY) {
  console.error("ERROR: DEEPSEEK_API_KEY environment variable is not set");
  process.exit(1);
}

function flattenHeaders(headers) {
  const result = {};
  if (typeof headers.entries === "function") {
    for (const [k, v] of headers) result[k] = v;
  }
  return result;
}

function forwardToDeepSeek(targetPath, method, headers, body, callback) {
  const opts = {
    hostname: DEEPSEEK_HOST,
    port: 443,
    path: targetPath,
    method: method,
    headers: {
      "Content-Type": headers["content-type"] || "application/json",
      Authorization: `Bearer ${DEEPSEEK_API_KEY}`,
      Accept: headers["accept"] || "application/json"
    }
  };
  if (body) opts.headers["Content-Length"] = Buffer.byteLength(body);

  const proxyReq = https.request(opts, (proxyRes) => {
    callback(null, proxyRes);
  });
  proxyReq.on("error", (err) => callback(err));
  if (body) proxyReq.write(body);
  proxyReq.end();
}

function proxyNonStream(clientRes, proxyRes) {
  let chunks = [];
  proxyRes.on("data", (c) => chunks.push(c));
  proxyRes.on("end", () => {
    const raw = Buffer.concat(chunks).toString();
    clientRes.writeHead(proxyRes.statusCode, {
      "Content-Type": proxyRes.headers["content-type"] || "application/json"
    });
    clientRes.end(raw);
  });
}

function translateRequest(responsesBody) {
  const chatBody = {};
  for (const key of Object.keys(responsesBody)) {
    if (key === "input") continue;
    if (key === "instructions") continue;
    if (key === "object") continue;
    if (key === "metadata") continue;
    if (key === "parallel_tool_calls") continue;
    chatBody[key] = responsesBody[key];
  }

  if (chatBody.max_output_tokens) {
    chatBody.max_tokens = chatBody.max_output_tokens;
    delete chatBody.max_output_tokens;
  }

  const messages = [];
  if (responsesBody.instructions) {
    messages.push({ role: "system", content: responsesBody.instructions });
  }
  if (responsesBody.input) {
    for (const item of responsesBody.input) {
      const msg = { role: item.role, content: item.content };
      if (item.name) msg.name = item.name;
      if (item.tool_calls) msg.tool_calls = item.tool_calls;
      if (item.tool_call_id) msg.tool_call_id = item.tool_call_id;
      messages.push(msg);
    }
  }
  chatBody.messages = messages;
  return chatBody;
}

function translateNonStreamResponse(chatJson) {
  const items = [];
  const respId = chatJson.id || "resp_" + Date.now();
  let contentIdx = 0;

  for (const choice of chatJson.choices || []) {
    const msg = choice.message || {};
    const item = {
      id: "msg_" + respId + "_" + (choice.index || 0),
      type: "message",
      role: msg.role || "assistant",
      status: "completed",
      content: []
    };
    if (msg.content) {
      item.content.push({ type: "output_text", text: msg.content, annotations: [] });
    }
    if (msg.tool_calls) {
      for (const tc of msg.tool_calls) {
        items.push({
          type: "function_call",
          id: tc.id,
          call_id: tc.id,
          name: tc.function?.name || "",
          arguments: tc.function?.arguments || ""
        });
      }
    }
    items.push(item);
  }

  return {
    id: respId,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: chatJson.model,
    output: items,
    usage: chatJson.usage || null
  };
}

function translateStreamResponse(clientRes, proxyRes) {
  let buffer = "";
  let respId = "resp_" + Date.now();
  let modelName = "";
  let started = false;
  let toolCalls = [];
  let contentParts = [];
  let msgIdx = 0;

  clientRes.writeHead(proxyRes.statusCode, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive"
  });

  proxyRes.on("data", (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith("data: ")) continue;

      const data = line.slice(6).trim();
      if (data === "[DONE]") {
        const output = [];
        if (contentParts.length > 0) {
          output.push({
            id: "msg_" + respId,
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: contentParts.join(""), annotations: [] }]
          });
        }
        for (const tc of toolCalls) {
          output.push({
            type: "function_call",
            id: tc.id,
            call_id: tc.id,
            name: tc.name || "",
            arguments: tc.args.join("") || ""
          });
        }
        clientRes.write(`event: response.completed\n`);
        clientRes.write(`data: {"type":"response.completed","response":{"id":"${respId}","object":"response","status":"completed","model":"${modelName}","output":${JSON.stringify(output)}}}\n\n`);
        continue;
      }

      try {
        const chunk = JSON.parse(data);
        if (chunk.model) modelName = chunk.model;

        if (!started) {
          started = true;
          clientRes.write(`event: response.created\n`);
          clientRes.write(`data: {"type":"response.created","response":{"id":"${respId}","object":"response","status":"in_progress","model":"${modelName}","output":[]}}\n\n`);
        }

        const delta = (chunk.choices && chunk.choices[0]?.delta) || {};
        if (delta.content) {
          contentParts.push(delta.content);
          const esc = delta.content.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r");
          clientRes.write(`event: response.output_text.delta\n`);
          clientRes.write(`data: {"type":"response.output_text.delta","item_id":"msg_${respId}","output_index":${msgIdx},"content_index":0,"delta":"${esc}"}\n\n`);
        }

        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            if (!tc.id) continue;
            let existing = toolCalls.find(t => t.id === tc.id);
            if (!existing) {
              existing = { id: tc.id, name: "", args: [] };
              toolCalls.push(existing);
              clientRes.write(`event: response.function_call_arguments.delta\n`);
              clientRes.write(`data: {"type":"response.function_call_arguments.delta","item_id":"${tc.id}","output_index":${toolCalls.length},"delta":""}\n\n`);
            }
            if (tc.function?.name) {
              existing.name = tc.function.name;
            }
            if (tc.function?.arguments) {
              existing.args.push(tc.function.arguments);
              const esc = tc.function.arguments.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r");
              clientRes.write(`event: response.function_call_arguments.delta\n`);
              clientRes.write(`data: {"type":"response.function_call_arguments.delta","item_id":"${tc.id}","output_index":${toolCalls.length},"delta":"${esc}"}\n\n`);
            }
          }
        }
      } catch (e) { /* skip bad JSON */ }
    }
  });

  proxyRes.on("end", () => {
    clientRes.write(`data: [DONE]\n\n`);
    clientRes.end();
  });
}

function proxyRequest(clientReq, clientRes, bodyStr) {
  const url = clientReq.url;
  const method = clientReq.method;

  // Connectivity check: respond locally for non-model GETs
  if (method === "GET" && !url.startsWith("/v1/models")) {
    clientRes.writeHead(200, { "Content-Type": "application/json" });
    clientRes.end(JSON.stringify({ status: "ok", proxy: "deepseek-translator" }));
    return;
  }

  // Forward /v1/models* to DeepSeek
  if (url.startsWith("/v1/models") && method === "GET") {
    forwardToDeepSeek(url, method, clientReq.headers, null, (err, proxyRes) => {
      if (err) {
        clientRes.writeHead(502);
        clientRes.end(JSON.stringify({ error: { message: "Model fetch error: " + err.message } }));
        return;
      }
      proxyNonStream(clientRes, proxyRes);
    });
    return;
  }

  // Responses API translation: POST /v1/responses -> POST /v1/chat/completions
  if (url === "/v1/responses" && method === "POST") {
    let reqBody;
    try { reqBody = JSON.parse(bodyStr); } catch (e) {
      clientRes.writeHead(400);
      clientRes.end(JSON.stringify({ error: { message: "Bad request body" } }));
      return;
    }

    const isStream = reqBody.stream === true;
    const translated = translateRequest(reqBody);
    const targetBody = JSON.stringify(translated);

    forwardToDeepSeek("/v1/chat/completions", "POST", clientReq.headers, targetBody, (err, proxyRes) => {
      if (err) {
        clientRes.writeHead(502);
        clientRes.end(JSON.stringify({ error: { message: "Upstream error: " + err.message } }));
        return;
      }

      if (!isStream) {
        let chunks = [];
        proxyRes.on("data", (c) => chunks.push(c));
        proxyRes.on("end", () => {
          const raw = Buffer.concat(chunks).toString();
          if (proxyRes.statusCode === 200) {
            try {
              const translated = translateNonStreamResponse(JSON.parse(raw));
              clientRes.writeHead(200, { "Content-Type": "application/json" });
              clientRes.end(JSON.stringify(translated));
            } catch (e) {
              clientRes.writeHead(200, { "Content-Type": "application/json" });
              clientRes.end(raw);
            }
          } else {
            clientRes.writeHead(proxyRes.statusCode, { "Content-Type": "application/json" });
            clientRes.end(raw);
          }
        });
      } else {
        if (proxyRes.statusCode !== 200) {
          let chunks = [];
          proxyRes.on("data", (c) => chunks.push(c));
          proxyRes.on("end", () => {
            clientRes.writeHead(proxyRes.statusCode, { "Content-Type": "application/json" });
            clientRes.end(Buffer.concat(chunks));
          });
          return;
        }
        translateStreamResponse(clientRes, proxyRes);
      }
    });
    return;
  }

  // Fallback: pass through to DeepSeek
  forwardToDeepSeek(url, method, clientReq.headers, bodyStr || null, (err, proxyRes) => {
    if (err) {
      clientRes.writeHead(502);
      clientRes.end(JSON.stringify({ error: { message: "Upstream: " + err.message } }));
      return;
    }
    proxyNonStream(clientRes, proxyRes);
  });
}

const server = http.createServer((req, res) => {
  let body = [];
  req.on("data", (c) => body.push(c));
  req.on("end", () => proxyRequest(req, res, Buffer.concat(body).toString()));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Proxy listening on http://127.0.0.1:${PORT}`);
  console.log("Translating: Responses API <-> Chat Completions API");
});
