import { connect } from 'node:net'
import { it, expect } from 'vitest'
import { openChildHooks } from '../../src/antigravity/child-hooks.js'

it('answers only live root MCP checks off-thread, keeping other decisions on the owning driver', async () => {
  const seen: string[] = []
  const gate = await openChildHooks((event) => {
    seen.push(event.toolCall?.name ?? event.hookEventName)
    return event.hookEventName === 'Stop'
  })
  try {
    const command = gate.config['nekro-nxt'].SessionStart[0]!.command
    const address = /host\.docker\.internal\/(\d+)/u.exec(command)
    const token = /echo ([a-f0-9]{64})/u.exec(command)?.[1]
    if (!address || !token) throw new Error('Missing local hook endpoint')
    const request = (event: unknown) =>
      new Promise<string>((resolve, reject) => {
        const socket = connect(Number(address[1]), '127.0.0.1')
        socket.on('error', reject)
        let data = ''
        socket.setEncoding('utf8')
        socket.on('data', (chunk) => {
          data += String(chunk)
        })
        socket.on('end', () => resolve(data.trim()))
        socket.write(token + '\n' + JSON.stringify(event) + '\n.\n')
      })
    const event = {
      hookEventName: 'PreToolUse',
      conversationId: 'main',
      rootConversationId: 'main',
      toolCall: { id: 'one', name: 'call_mcp_tool' },
    }
    expect(await request(event)).toContain('未授权')
    const turn = new AbortController()
    gate.activate('main', turn.signal)
    // A dispatch to the owner would deny this request.
    expect(await request(event)).toBe('{}')
    expect(await request({ ...event, hookEventName: 'PostToolUse' })).toBe('{}')
    expect(seen).toEqual(['call_mcp_tool'])
    expect(await request({ ...event, conversationId: 'child' })).toContain('未授权')
    expect(await request({ ...event, rootConversationId: 'foreign' })).toContain('未授权')
    expect(await request({ ...event, toolCall: { id: 'two', name: 'search_web' } })).toContain('未授权')
    expect(await request({ ...event, hookEventName: 'Stop' })).toBe('{}')
    expect(await request({ hookEventName: 'PreToolUse' })).toContain('无法识别')
    turn.abort()
    expect(await request(event)).toContain('未授权')
    expect(seen).toEqual(['call_mcp_tool', 'call_mcp_tool', 'call_mcp_tool', 'search_web', 'call_mcp_tool'])
  } finally {
    await gate.close()
  }
})
