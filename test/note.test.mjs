import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  extractInputTexts,
  parseQqActivityLine,
  readQqActivityInputs,
  readQqActivityLines,
  resolveQqActivityFile,
} from '../src/note.js'
import { apply } from '../src/index.js'

const msg = (text, source = { kind: 'user' }, id = 'm1') => ({
  id,
  role: 'user',
  source,
  content: [{ type: 'text', text }],
})

test('只接受 user 来源，插件/合成输入不转发', () => {
  assert.deepEqual(extractInputTexts(msg('你好', { kind: 'plugin:meow-memory' })), [])
  assert.deepEqual(extractInputTexts(msg('【当前时间】...')), [])
  assert.deepEqual(extractInputTexts(msg('普通输入')), [{ text: '普通输入', origin: 'user', key: 'event:m1' }])
})

test('QQ bridge 直连消息只取管理员原文', () => {
  const text = '【当前时间】07:20:32\n\n【管理员】你好呀'
  assert.deepEqual(extractInputTexts(msg(text)), [{ text: '你好呀', origin: 'qqbridge-direct', key: '' }])
  assert.deepEqual(extractInputTexts(msg('【当前时间】07:20:32\n\n群友：你好')), [])
})

test('QQ bridge 当前消息只取带管理员标记的那条', () => {
  const text = '【群聊上下文】\n（上下文）\n【当前消息】【管理员】小明：你好\n\n请回复消息。'
  assert.deepEqual(extractInputTexts(msg(text)), [{ text: '你好', origin: 'qqbridge-current', key: '' }])
})

test('QQ bridge 快照只取 isOwner 且非自己的消息', () => {
  const snapshot = {
    messages: [
      { seq: 1, isOwner: true, isSelf: false, plain: '第一条' },
      { seq: 2, isOwner: false, isSelf: false, plain: '群友消息' },
      { seq: 3, isOwner: true, isSelf: true, plain: '自己的消息' },
    ],
  }
  const text = '【本次消息快照】\n' + JSON.stringify(snapshot) + '\n以上消息已提供。'
  assert.deepEqual(extractInputTexts(msg(text)), [{ text: '第一条', origin: 'qqbridge-snapshot', key: 'qq:1' }])
})

test('activity log 固定读取 qq-activity.log，并只解析收进来的用户消息', () => {
  delete process.env.QQ_BRIDGE_ACTIVITY_LOG
  assert.match(resolveQqActivityFile(), /qq-activity\.log$/)

  const dir = mkdtempSync(join(tmpdir(), 'longing-note-'))
  const file = join(dir, 'qq-activity.log')
  writeFileSync(file, [
    '[07:20:32] private:123 管理员 张三：你好',
    '[07:20:33] group:1 群友 李四：大家好',
    '[07:20:34] private:123 [reserved2] 消息已入未读：私聊消息',
    '[07:20:35] private:123 agent 回复：不是输入',
    '',
  ].join('\n'), 'utf8')
  try {
    assert.equal(readQqActivityLines(file).length, 5)
    const inputs = readQqActivityInputs(file)
    assert.deepEqual(inputs.map((x) => x.text), ['你好', '私聊消息'])
    assert.equal(parseQqActivityLine('[07:20:33] group:1 群友 李四：大家好').isOwner, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply() 内置 note：user 事件进得来，插件注入进不来，dispose 会摘干净', async () => {
  delete process.env.QQ_BRIDGE_ACTIVITY_LOG
  const dir = mkdtempSync(join(tmpdir(), 'longing-note-apply-'))
  const statePath = join(dir, '欲望状态.json')
  writeFileSync(statePath, JSON.stringify({
    lust: 40, lewd: 30, possess: 20, shame: 30, resist: 50, fatigue: 20, affection: 60,
    updatedAt: Date.now(), pausedUntil: 0, lastPeak: '', scene: '', everContacted: true,
    lastContactAt: Date.now(), events: [], grudges: [], firsts: {}, anchors: [],
  }), 'utf8')

  const handlers = new Map()
  const injections = []
  const noop = () => {}
  const ctx = {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    get: (n) => (n === 'tools' ? { register: noop } : undefined),
    on: (name, fn) => {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(fn)
    },
    off: (name, fn) => {
      const list = handlers.get(name) ?? []
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    },
    inject: (deps, fn) => injections.push({ deps, fn }),
  }

  try {
    apply(ctx, {
      statePath,
      comfyEnabled: false,
      scheduleEnabled: false,
      peakWindow: '',
      ownerOnly: false,
      qqActivityPath: join(dir, 'qq-activity.log'),
    })
    assert.equal(globalThis.__dshLongingNoteBuiltIn, true)

    // session 事件：真人的话进得来
    const emit = async (event, session) => {
      for (const fn of handlers.get('session/event') ?? []) fn(session, event)
    }
    await emit({
      id: 'e1', type: 'user/message',
      data: { message: msg('今天想你了', { kind: 'user' }, 'm1') },
    }, { header: {} })
    assert.equal(globalThis.__dshLongingNoteForwarded(), 1)

    // 同一条消息不会重复记（key 去重）
    await emit({
      id: 'e1', type: 'user/message',
      data: { message: msg('今天想你了', { kind: 'user' }, 'm1') },
    }, { header: {} })
    assert.equal(globalThis.__dshLongingNoteForwarded(), 1)

    // 插件注入不进
    await emit({
      id: 'e2', type: 'user/message',
      data: { message: msg('【当前欲望状态】xxx', { kind: 'plugin:meow' }, 'm2') },
    }, { header: {} })
    assert.equal(globalThis.__dshLongingNoteForwarded(), 1)

    // subagent 不进
    await emit({
      id: 'e3', type: 'user/message',
      data: { message: msg('子代理的话', { kind: 'user' }, 'm3') },
    }, { header: { origin: 'subagent' } })
    assert.equal(globalThis.__dshLongingNoteForwarded(), 1)

    // systemPrompt 注册了变量和段
    const sys = injections.find((x) => x.deps.includes('systemPrompt'))
    assert.ok(sys, 'systemPrompt inject 没注册')
    const child = { systemPrompt: { vars: {}, sections: [], variable(n, f) { this.vars[n] = f }, section(s) { this.sections.push(s) } } }
    sys.fn(child)
    assert.ok(child.systemPrompt.vars.longing_desire_block)
    assert.equal(child.systemPrompt.sections[0].name, 'longing:desire-block')

    // dispose 摘干净
    for (const fn of handlers.get('dispose') ?? []) fn()
    assert.equal(globalThis.__dshLongingNoteBuiltIn, undefined)
    assert.equal(globalThis.__dshLongingNoteForwarded, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
