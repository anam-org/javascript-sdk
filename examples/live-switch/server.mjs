// Serves the live switch page and keeps the API key out of the browser. No dependencies. See README.md.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const API = (process.env.ANAM_API_URL ?? 'https://api.anam.ai').replace(/\/$/, '');
const PORT = Number(process.env.PORT ?? 3180);
const here = (path) => new URL(path, import.meta.url);

const apiKey = process.env.ANAM_API_KEY;
if (!apiKey) {
  console.error('Set ANAM_API_KEY.');
  process.exit(1);
}
// For a protected Vercel preview: a file holding its automation bypass secret.
const bypass = process.env.VERCEL_BYPASS_FILE
  ? (await readFile(process.env.VERCEL_BYPASS_FILE, 'utf8')).trim()
  : undefined;
const extraHeaders = bypass ? { 'x-vercel-protection-bypass': bypass } : {};

const readSession = async () =>
  JSON.parse(await readFile(here('./session.json'), 'utf8'));

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function forward(path, { method, headers, body }) {
  const answer = await fetch(`${API}${path}`, {
    method,
    headers: { ...headers, ...extraHeaders },
    body: body?.length ? body : undefined,
  });
  return [
    answer.status,
    answer.headers.get('content-type') ?? 'application/json',
    Buffer.from(await answer.arrayBuffer()),
  ];
}

async function handle(request) {
  const { pathname, search } = new URL(request.url, 'http://localhost');
  if (request.method === 'GET' && pathname === '/') {
    return [200, 'text/html; charset=utf-8', await readFile(here('./index.html'))];
  }
  if (request.method === 'GET' && pathname === '/anam.js') {
    return [200, 'text/javascript', await readFile(here('../../dist/umd/anam.js'))];
  }
  if (request.method === 'GET' && pathname === '/choices') {
    // Only what the page needs for its buttons: no prompts.
    const { personaConfig } = await readSession();
    const { roles = [], avatarIds = [], voiceIds = [] } = personaConfig.liveSwitch ?? {};
    const unique = (ids) => [...new Set(ids.filter(Boolean))];
    const choices = {
      roles: roles.map(({ name, toolNames }) => ({ name, toolNames })),
      avatarIds: unique([personaConfig.avatarId, ...avatarIds, ...roles.map((role) => role.avatarId)]),
      voiceIds: unique([personaConfig.voiceId, ...voiceIds, ...roles.map((role) => role.voiceId)]),
      tools: (personaConfig.tools ?? [])
        .filter((tool) => tool.type === 'client')
        .map((tool) => tool.name),
      audioPassthrough: personaConfig.enableAudioPassthrough === true,
    };
    return [200, 'application/json', JSON.stringify(choices)];
  }
  if (request.method === 'POST' && pathname === '/session-token') {
    return forward('/v1/auth/session-token', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: Buffer.from(JSON.stringify(await readSession())),
    });
  }
  // The SDK's own calls, authorised by the session token it already holds.
  if (pathname.startsWith('/v1/')) {
    const headers = {};
    for (const name of ['content-type', 'authorization']) {
      if (request.headers[name]) headers[name] = request.headers[name];
    }
    return forward(`${pathname}${search}`, {
      method: request.method,
      headers,
      body: await readBody(request),
    });
  }
  return [404, 'text/plain', 'Not found'];
}

createServer(async (request, response) => {
  let answer;
  try {
    answer = await handle(request);
  } catch (error) {
    console.error(error);
    answer = [500, 'application/json', JSON.stringify({ error: error.message })];
  }
  const [status, type, body] = answer;
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  response.end(body);
}).listen(PORT, '127.0.0.1', () => {
  console.log(`Live switch page: http://127.0.0.1:${PORT} (API: ${API})`);
});
