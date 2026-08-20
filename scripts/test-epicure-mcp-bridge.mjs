const endpoint = process.env.EPICURE_MCP_ENDPOINT || 'https://epicure-mcp.kaikaku.ai/mcp';
const protocolVersion = '2025-03-26';

function parseSseOrJson(text) {
  const trimmed = String(text || '').trim();
  const dataLine = trimmed
    .split('\n')
    .find((line) => line.startsWith('data: '));

  return JSON.parse(dataLine ? dataLine.slice(6) : trimmed);
}

async function mcpPost(body, sessionId) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': protocolVersion,
  };

  if (sessionId) {
    headers['mcp-session-id'] = sessionId;
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const responseSessionId = response.headers.get('mcp-session-id') || sessionId;

  if (!response.ok) {
    throw new Error('Epicure MCP HTTP ' + response.status + ': ' + text);
  }

  return {
    sessionId: responseSessionId,
    message: parseSseOrJson(text),
  };
}

const seeds = process.argv.slice(2);
const ingredients = seeds.length > 0 ? seeds : ['tofu', 'egg', 'ginger'];

const init = await mcpPost({
  jsonrpc: '2.0',
  id: 'init',
  method: 'initialize',
  params: {
    protocolVersion,
    capabilities: {},
    clientInfo: {
      name: 'local-epicure-test',
      version: '0.1.0',
    },
  },
});

const toolCall = await mcpPost({
  jsonrpc: '2.0',
  id: 'find_pairings',
  method: 'tools/call',
  params: {
    name: 'find_pairings',
    arguments: {
      ingredients,
      is_vegetarian: true,
    },
  },
}, init.sessionId);

const textBlock = (toolCall.message.result?.content || [])
  .filter((part) => part.type === 'text')
  .map((part) => part.text)
  .join('\n\n');

console.log(JSON.stringify({
  protocolVersion,
  sessionId: toolCall.sessionId,
  ingredients,
  preview: textBlock.slice(0, 1200),
}, null, 2));
