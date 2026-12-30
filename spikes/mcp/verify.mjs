// Honoに載せたMCP Streamable HTTPを、公式クライアントで検証する(ステートレス方式)
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
const tokens = { 'tok-a': { projects: ['A'] } }
const make = () => {
  const app = new Hono()
  app.all('/mcp', async (c) => {
    const actor = tokens[c.req.header('authorization')?.replace('Bearer ', '')]
    if (!actor) return c.json({ error: 'unauthorized' }, 401)
    if (c.req.method !== 'POST') return c.body(null, 405)
    const server = new McpServer({ name: 'spike', version: '0' })
    server.registerTool('list_cases', { description: 'ケース一覧', inputSchema: { projectId: z.string(), limit: z.number().int().max(200).default(50) }, outputSchema: { items: z.array(z.object({ id: z.string() })) }, annotations: { readOnlyHint: true } },
      async ({ projectId }) => {
        if (!actor.projects.includes(projectId)) return { isError: true, content: [{ type: 'text', text: 'FORBIDDEN' }] }
        const structuredContent = { items: [{ id: 'TC-1' }] }
        return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] }
      })
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await server.connect(transport)
    return transport.handleRequest(c.req.raw)
  })
  return app
}
// 2プロセス相当: リクエストごとに別インスタンスへ振り分けても動くこと
const apps = [make(), make()]; let n = 0; const hits = [0, 0]
const srv = serve({ fetch: (r) => { const i = n++ % 2; hits[i]++; return apps[i].fetch(r) }, port: 4701 })
const connect = async (token) => { const c = new Client({ name: 't', version: '0' }); await c.connect(new StreamableHTTPClientTransport(new URL('http://localhost:4701/mcp'), { requestInit: { headers: { authorization: `Bearer ${token}` } } })); return c }
const c = await connect('tok-a')
assert.deepEqual((await c.listTools()).tools.map((t) => t.name), ['list_cases'])
assert.deepEqual((await c.callTool({ name: 'list_cases', arguments: { projectId: 'A' } })).structuredContent, { items: [{ id: 'TC-1' }] })
assert.equal((await c.callTool({ name: 'list_cases', arguments: { projectId: 'B' } })).isError, true)
assert.equal((await c.callTool({ name: 'list_cases', arguments: { projectId: 'A', limit: 999 } })).isError, true)
await assert.rejects(connect('bad'))
assert.ok(hits[0] > 0 && hits[1] > 0)
console.log('OK MCP: 接続/一覧/呼出/越権拒否/入力検証/未認証拒否、2インスタンス分散', hits); srv.close(); process.exit(0)
