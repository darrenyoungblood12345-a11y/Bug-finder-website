/**
 * A stand-in model server for the tests that run a real Hermes Agent (real-hermes.test.ts and
 * real-containers.test.ts), with the two small helpers they share.
 */
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';

export interface ModelRequest {
  /** The key the request carried, as the model server saw it. */
  authorization: string | null;
  tools: string[];
  system: string;
  messages: Array<{ role: string; content: string }>;
  bytes: number;
}

/** A stand-in model server. Asked to "REMEMBER: x", it calls the agent's memory tool once. */
export function startModel(port: number, seen: ModelRequest[], probes: string[] = [], host = '127.0.0.1'): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      if (req.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'local-model', object: 'model' }] }));
      }
      // Hermes also probes other routes (for example an Ollama-style model lookup). Only chat counts.
      if (!req.url?.endsWith('/chat/completions')) {
        probes.push(`${req.method} ${req.url}`);
        res.statusCode = 404;
        return res.end('{}');
      }
      let parsed: any = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        // answered below as an empty conversation
      }
      const messages: Array<{ role: string; content: unknown }> = parsed.messages ?? [];
      const text = (m: { content: unknown } | undefined) => (typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? ''));
      seen.push({
        authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : null,
        tools: (parsed.tools ?? []).map((t: any) => t.function?.name),
        system: messages.filter((m) => m.role === 'system').map(text).join('\n'),
        messages: messages.map((m) => ({ role: m.role, content: text(m) })),
        bytes: Buffer.byteLength(body),
      });
      const lastUser = text(messages.filter((m) => m.role === 'user').at(-1));
      const remember = /Question: .*REMEMBER: (.+)$/m.exec(lastUser);
      const toolDone = messages.some((m) => m.role === 'tool');
      if (/Question: .*SLOW/.test(lastUser)) await new Promise((resolve) => setTimeout(resolve, 8000));
      if (res.destroyed) return;
      const toolCall = remember && !toolDone ? [{ index: 0, id: 'call_memory_1', type: 'function', function: { name: 'memory', arguments: JSON.stringify({ action: 'add', target: 'user', content: remember[1] }) } }] : null;
      const content = toolCall ? null : toolDone ? 'Noted. I will keep that in mind.' : /Question: .*EMPTYANSWER/.test(lastUser) ? '' : 'The records show what the lab observed.';
      const finish = toolCall ? 'tool_calls' : 'stop';
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (delta: unknown, finish_reason: string | null = null) =>
          res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'local-model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
        chunk({ role: 'assistant', content: toolCall ? null : '', ...(toolCall ? { tool_calls: toolCall } : {}) });
        if (content) chunk({ content });
        chunk({}, finish);
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'local-model', choices: [], usage })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', model: 'local-model', choices: [{ index: 0, message: { role: 'assistant', content, ...(toolCall ? { tool_calls: toolCall } : {}) }, finish_reason: finish }], usage }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

export const stop = (server: http.Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
