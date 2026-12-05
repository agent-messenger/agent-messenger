import { describe, expect, it } from 'bun:test'

import type Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'

import { ComputerAgent, type AgentTask } from './computer-agent'
import { ActionPacer } from './pacing'
import { FakeDesktop, MAIN_WINDOW, noSleep, reply, ScriptedClient, toolUse } from './test-helpers'

const pacer = () => new ActionPacer({ minActionGapMs: 0, jitterMs: 0 }, noSleep)

const task = (readOnly = true): AgentTask<{ value: string }> => ({
  instruction: 'Read the value.',
  resultSchema: {
    type: 'object',
    properties: { value: { type: 'string' } },
    required: ['value'],
    additionalProperties: false,
  },
  resultParser: z.object({ value: z.string() }),
  readOnly,
})

function lastToolResults(req: Anthropic.MessageCreateParamsNonStreaming): Anthropic.ToolResultBlockParam[] {
  const last = req.messages[req.messages.length - 1]!
  return (last.content as Anthropic.ContentBlockParam[]).filter(
    (b): b is Anthropic.ToolResultBlockParam => b.type === 'tool_result',
  )
}

describe('ComputerAgent', () => {
  it('sends the toolset, a strict finish tool and the first screenshot', async () => {
    const client = new ScriptedClient([
      reply([toolUse('finish', { success: true, note: '', result: { value: 'x' } }, null)]),
    ])
    const agent = new ComputerAgent(client, new FakeDesktop(), { pacer: pacer(), sleep: noSleep })
    const out = await agent.run(task())
    expect(out.result).toEqual({ value: 'x' })
    const req = client.requests[0]!
    expect(req.model).toBe('claude-haiku-5-5')
    expect(req.tools![0]).toMatchObject({ type: 'computer_toolset_20260801' })
    expect(req.tools![1]).toMatchObject({ name: 'finish', strict: true })
    expect(req.tool_choice).toEqual({ type: 'auto' })
    const first = req.messages[0]!.content as Anthropic.ContentBlockParam[]
    expect(first.some((b) => b.type === 'image')).toBe(true)
    expect(out.frame).toEqual({ scale: 1280 / 1920, screenWidth: 1920, screenHeight: 1080 })
  })

  it('puts systemPrefix first as its own system block', async () => {
    const client = new ScriptedClient([
      reply([toolUse('finish', { success: true, note: '', result: { value: 'x' } }, null)]),
    ])
    const agent = new ComputerAgent(client, new FakeDesktop(), {
      pacer: pacer(),
      sleep: noSleep,
      systemPrefix: 'PREFIX',
    })
    await agent.run(task())
    const system = client.requests[0]!.system as Anthropic.TextBlockParam[]
    expect(system[0]).toEqual({ type: 'text', text: 'PREFIX' })
    expect(system).toHaveLength(2)
  })

  it('runs a batch in order, scales coordinates and echoes toolset_name on every result', async () => {
    const desktop = new FakeDesktop()
    const client = new ScriptedClient([
      reply([
        toolUse('left_click', { coordinate: [640, 60] }), // the search field
        toolUse('type', { text: '스냅' }),
        toolUse('screenshot', {}),
      ]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    const agent = new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep })
    await agent.run(task())
    const ops = desktop.calls.filter((c) => c.op !== 'screenshot')
    expect(ops[0]).toEqual({ op: 'click', args: [960, 90, 'left', 1, undefined] })
    expect(ops[1]).toEqual({ op: 'typeText', args: ['스냅'] })
    const results = lastToolResults(client.requests[1]!)
    expect(results).toHaveLength(3)
    expect(results.every((r) => r.toolset_name === 'computer')).toBe(true)
    expect((results[2]!.content as Anthropic.ContentBlockParam[])[0]!.type).toBe('image')
  })

  it('passes drag and scroll modifiers through to the desktop', async () => {
    const desktop = new FakeDesktop()
    const client = new ScriptedClient([
      reply([
        toolUse('left_click_drag', { start_coordinate: [0, 0], coordinate: [640, 360], text: 'shift' }),
        toolUse('scroll', { scroll_direction: 'down', scroll_amount: 2, coordinate: [640, 360], text: 'ctrl' }),
      ]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(false))
    const ops = desktop.calls.filter((c) => c.op !== 'screenshot')
    expect(ops).toEqual([
      { op: 'drag', args: [[0, 0], [960, 540], 'shift'] },
      { op: 'scroll', args: ['down', 2, [960, 540], 'ctrl'] },
    ])
  })

  it('refuses Enter in read-only tasks and skips the rest of the batch', async () => {
    const desktop = new FakeDesktop()
    const client = new ScriptedClient([
      reply([toolUse('key', { text: 'Return' }), toolUse('left_click', { coordinate: [1, 1] })]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(true))
    expect(desktop.calls.some((c) => c.op === 'key' || c.op === 'click')).toBe(false)
    const [enter, click] = lastToolResults(client.requests[1]!)
    expect(enter).toMatchObject({ is_error: true, toolset_name: 'computer' })
    expect(String(enter!.content)).toContain('Refused')
    expect(click).toMatchObject({
      is_error: true,
      content: 'Not executed: an earlier computer action in this turn failed.',
    })
  })

  it('keeps read-only tasks away from the message box, Send button and menus', async () => {
    const chat = { id: '2', name: '드레스샵', x: 960, y: 0, width: 960, height: 1080 }
    const desktop = new FakeDesktop()
    desktop.windows = [chat, MAIN_WINDOW]
    desktop.active = [chat]
    const finish = reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)])
    // Model coordinates are 2/3 of screen pixels (1280 / 1920).
    const steps = [
      toolUse('left_click', { coordinate: [1200, 700] }), // Send button, bottom of the chat window
      toolUse('left_click', { coordinate: [1200, 10] }), // chat window title bar
      toolUse('right_click', { coordinate: [100, 100] }), // context menu in the main window
      toolUse('left_click', { coordinate: [100, 100], text: 'shift' }),
      toolUse('type', { text: 'hello' }), // focus is in the chat window
      toolUse('key', { text: 'BackSpace' }),
      toolUse('key', { text: 'ctrl+v' }),
      toolUse('key', { text: 'Escape' }),
    ]
    const client = new ScriptedClient([...steps.map((s) => reply([s])), finish])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(true))

    const errors = client.requests.slice(1).map((r) => lastToolResults(r)[0]!.is_error === true)
    expect(errors).toEqual([true, false, true, true, true, true, true, false])
    const ops = desktop.calls.filter((c) => c.op !== 'screenshot')
    expect(ops).toEqual([
      { op: 'click', args: [1800, 15, 'left', 1, undefined] },
      { op: 'key', args: ['Escape', 1] },
    ])
  })

  it('keeps read-only clicks in the main window to the list and search, and typing to the search field', async () => {
    const desktop = new FakeDesktop()
    const finish = reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)])
    // Model coordinates are 2/3 of screen pixels (1280 / 1920).
    const steps = [
      toolUse('left_click', { coordinate: [640, 10] }), // title bar with the close button
      toolUse('left_click', { coordinate: [20, 680] }), // settings at the foot of the left rail
      toolUse('left_click', { coordinate: [1270, 40] }), // add-friend and new-chat buttons at the right end of the header
      toolUse('type', { text: 'abc' }), // nothing was clicked yet
      toolUse('left_click', { coordinate: [640, 400] }), // a chat row
      toolUse('type', { text: 'abc' }), // the last click was not on the search field
      toolUse('left_click', { coordinate: [640, 60] }), // the search field
      toolUse('type', { text: 'abc' }),
      toolUse('key', { text: 'BackSpace' }),
      toolUse('scroll', { scroll_direction: 'down', coordinate: [640, 400], text: 'ctrl' }),
    ]
    const client = new ScriptedClient([...steps.map((s) => reply([s])), finish])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(true))

    const errors = client.requests.slice(1).map((r) => lastToolResults(r)[0]!.is_error === true)
    expect(errors).toEqual([true, true, true, true, false, true, false, false, false, true])
    expect(desktop.calls.filter((c) => c.op !== 'screenshot')).toEqual([
      { op: 'click', args: [960, 600, 'left', 1, undefined] },
      { op: 'click', args: [960, 90, 'left', 1, undefined] },
      { op: 'typeText', args: ['abc'] },
      { op: 'key', args: ['BackSpace', 1] },
    ])
  })

  it("lets a read-only task click the search field's clear button and nothing else at the main window's right edge", async () => {
    const desktop = new FakeDesktop()
    const finish = reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)])
    // Model coordinates are 2/3 of screen pixels (1280 / 1920).
    const steps = [
      toolUse('left_click', { coordinate: [1270, 70] }), // the search field's clear button, under the header
      toolUse('left_click', { coordinate: [1270, 40] }), // the new-chat button in the header, same edge
      toolUse('left_click', { coordinate: [1270, 400] }), // the right end of a chat row, same edge
    ]
    const client = new ScriptedClient([...steps.map((s) => reply([s])), finish])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(true))

    const errors = client.requests.slice(1).map((r) => lastToolResults(r)[0]!.is_error === true)
    expect(errors).toEqual([false, true, true])
    expect(desktop.calls.filter((c) => c.op !== 'screenshot')).toEqual([
      { op: 'click', args: [1905, 105, 'left', 1, undefined] },
    ])
  })

  it('lets typing reach the search field only after a click in its row, until a key may move focus', async () => {
    const desktop = new FakeDesktop()
    const finish = reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)])
    // Model coordinates are 2/3 of screen pixels (1280 / 1920).
    const steps = [
      toolUse('left_click', { coordinate: [640, 40] }), // the list title and magnifier, above the search row
      toolUse('type', { text: 'abc' }),
      toolUse('left_click', { coordinate: [640, 70] }), // the search field
      toolUse('type', { text: 'abc' }),
      toolUse('key', { text: 'Left' }), // moves the caret, not focus
      toolUse('key', { text: 'BackSpace' }),
      toolUse('key', { text: 'Tab' }), // moves focus to another control
      toolUse('type', { text: 'abc' }),
      toolUse('key', { text: 'BackSpace' }),
    ]
    const client = new ScriptedClient([...steps.map((s) => reply([s])), finish])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(true))

    const errors = client.requests.slice(1).map((r) => lastToolResults(r)[0]!.is_error === true)
    expect(errors).toEqual([false, true, false, false, false, false, false, true, true])
    expect(desktop.calls.filter((c) => c.op === 'typeText')).toEqual([{ op: 'typeText', args: ['abc'] }])
  })

  it('refuses Escape while the main window is in front or focus is unknown', async () => {
    const chat = { id: '2', name: '드레스샵', x: 960, y: 0, width: 960, height: 1080 }
    const desktop = new FakeDesktop()
    desktop.windows = [chat, MAIN_WINDOW]
    const client = new ScriptedClient([
      reply([toolUse('key', { text: 'Escape' })]), // the main window is in front
      reply([toolUse('key', { text: 'Escape' })]), // a chat window is in front
      reply([toolUse('key', { text: 'Escape' })]), // no window reports focus
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    desktop.active = [MAIN_WINDOW, chat, null, null]
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(false))

    const results = client.requests.slice(1).map((r) => lastToolResults(r)[0]!)
    expect(results.map((r) => r.is_error === true)).toEqual([true, false, true])
    expect(String(results[0]!.content)).toContain('hides the window')
    expect(desktop.calls.filter((c) => c.op === 'key')).toEqual([{ op: 'key', args: ['Escape', 1] }])
  })

  it('lets a task click inside a window it opened, except where a chat window sends or calls', async () => {
    const card = { id: '5', name: '홍길동', x: 960, y: 0, width: 480, height: 1080 }
    const stale = { id: '2', name: '드레스샵', x: 1440, y: 0, width: 480, height: 1080 }
    const desktop = new FakeDesktop()
    desktop.windows = [card, stale, MAIN_WINDOW]
    desktop.visible = ['1', '2'] // the card opens during the task
    const steps = [
      toolUse('left_click', { coordinate: [800, 700] }), // a button low in the middle of the new card
      toolUse('left_click', { coordinate: [950, 710] }), // where a new chat window has Send
      toolUse('left_click', { coordinate: [660, 710] }), // where a new chat window has its toolbar
      toolUse('left_click', { coordinate: [940, 40] }), // where a new chat window has call and menu
      toolUse('left_click', { coordinate: [1100, 700] }), // Send in the chat that was already open
    ]
    const client = new ScriptedClient([
      ...steps.map((s) => reply([s])),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run({
      ...task(true),
      clickNewWindows: true,
    })
    expect(desktop.calls.filter((c) => c.op === 'click')).toEqual([
      { op: 'click', args: [1200, 1050, 'left', 1, undefined] },
    ])
    const errors = client.requests.slice(1).map((r) => lastToolResults(r)[0]!.is_error === true)
    expect(errors).toEqual([false, true, true, true, true])
  })

  it('accepts finish only in a turn of its own, so a failed action cannot be overridden', async () => {
    const client = new ScriptedClient([
      reply([
        toolUse('key', { text: 'exec' }),
        toolUse('finish', { success: true, note: '', result: { value: 'stale' } }, null),
      ]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'fresh' } }, null)]),
    ])
    const out = await new ComputerAgent(client, new FakeDesktop(), { pacer: pacer(), sleep: noSleep }).run(task())
    expect(out.result).toEqual({ value: 'fresh' })
    const [failed, finish] = lastToolResults(client.requests[1]!)
    expect(failed).toMatchObject({ is_error: true })
    expect(finish).toMatchObject({ is_error: true })
  })

  it('refuses typed newlines in read-only tasks', async () => {
    const desktop = new FakeDesktop()
    const client = new ScriptedClient([
      reply([toolUse('type', { text: 'hi\n' })]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(true))
    expect(desktop.calls.some((c) => c.op === 'typeText')).toBe(false)
  })

  it('allows Enter when the task is not read-only', async () => {
    const desktop = new FakeDesktop()
    const client = new ScriptedClient([
      reply([toolUse('key', { text: 'Return' })]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    await new ComputerAgent(client, desktop, { pacer: pacer(), sleep: noSleep }).run(task(false))
    expect(desktop.calls.some((c) => c.op === 'key')).toBe(true)
  })

  it('surfaces finish(success=false) and refusals as errors', async () => {
    const fail = new ScriptedClient([
      reply([toolUse('finish', { success: false, note: 'not logged in', result: { value: '' } }, null)]),
    ])
    await expect(new ComputerAgent(fail, new FakeDesktop(), { pacer: pacer() }).run(task())).rejects.toMatchObject({
      code: 'task_failed',
    })
    const refused = new ScriptedClient([reply([], 'refusal')])
    await expect(new ComputerAgent(refused, new FakeDesktop(), { pacer: pacer() }).run(task())).rejects.toMatchObject({
      code: 'model_refused',
    })
  })

  it('rejects malformed results', async () => {
    const client = new ScriptedClient([
      reply([toolUse('finish', { success: true, note: '', result: { wrong: 1 } }, null)]),
    ])
    await expect(new ComputerAgent(client, new FakeDesktop(), { pacer: pacer() }).run(task())).rejects.toMatchObject({
      code: 'model_error',
    })
  })

  it('nudges once when the model stops without finish, then gives up at the step limit', async () => {
    const client = new ScriptedClient([
      reply([{ type: 'text', text: 'looking', citations: null } as Anthropic.TextBlock], 'end_turn'),
      reply([toolUse('screenshot', {})]),
      reply([toolUse('screenshot', {})]),
    ])
    await expect(
      new ComputerAgent(client, new FakeDesktop(), { pacer: pacer(), maxSteps: 3 }).run(task()),
    ).rejects.toMatchObject({ code: 'step_limit' })
    const nudge = client.requests[1]!.messages.at(-1)!.content as Anthropic.ContentBlockParam[]
    expect(nudge[0]).toMatchObject({ type: 'text' })
  })

  it('passes assistant content back unchanged and accumulates usage', async () => {
    const thinking = { type: 'thinking', thinking: '', signature: 'sig' } as Anthropic.ThinkingBlock
    const client = new ScriptedClient([
      reply([thinking, toolUse('screenshot', {})]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    const out = await new ComputerAgent(client, new FakeDesktop(), { pacer: pacer() }).run(task())
    expect((client.requests[1]!.messages[1]!.content as Anthropic.ContentBlockParam[])[0]).toEqual(thinking)
    expect(out.usage).toMatchObject({
      steps: 2,
      actions: 1,
      input_tokens: 200,
      output_tokens: 20,
      cache_read_input_tokens: 100,
    })
  })

  it('zooms into a region of the full-resolution screen', async () => {
    const client = new ScriptedClient([
      reply([toolUse('zoom', { region: [0, 0, 320, 180] })]),
      reply([toolUse('finish', { success: true, note: '', result: { value: 'ok' } }, null)]),
    ])
    await new ComputerAgent(client, new FakeDesktop(), { pacer: pacer() }).run(task())
    const [zoom] = lastToolResults(client.requests[1]!)
    expect((zoom!.content as Anthropic.ContentBlockParam[])[0]!.type).toBe('image')
  })
})
