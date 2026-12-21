/**
 * dsh-longing 内置 longingnote（v1.17.0 起从独立插件 dsh-longing-note 合并）。
 *
 * 【两个方向】
 *   进：监听 session/event 的 user/message 与 ~/qq-bridge/state/qq-activity.log 里的真人消息
 *       → note('owner', text)（只转发真正的主人输入，插件/系统注入/子代理一律不认）
 *   出：注册 systemPrompt 变量 + 段 + pre-step 通知，欲望块最多每 noteInjectIntervalMin 分钟
 *       刷新/注入一次 —— 不是每个 turn 都换一份；取值和注入都不落盘，rollback 安全。
 *
 * 【为什么「出」要用 systemPrompt 注册表，而不是写 session 事件】
 *   2026-11-10 00:50 踩过一次大的：在 agent/pre-step 里 append system/message 去替换 node 0。
 *   pre-step 在 step/start **之前**触发，那条事件落在 step 外面，resume 校验直接报
 *   "system/message does not match an open turn and step"，会话打不开（已手工修复）。
 *   正解是 dsh-system-prompt 的注册表：只在组装提示词时生效，不写任何事件。
 *
 * 【边界】
 *   · 只转发，不改任何值 —— 改值是 longing 自己的事
 *   · subagent 的消息不转发；注入合成出来的长 prompt 不转发（只转发他真正打的那一句）
 *   · QQ bridge 以 ~/qq-bridge/state/qq-activity.log 为真实收发内容源（session 里的
 *     QQ prompt 只做兜底，识别出是 bridge 消息就交给 activity reader，避免重复）
 *   · 没有宿主 / 依赖缺失 → 跳过不报错，绝不挡主流程
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_ACTIVITY_FILE = join(homedir(), 'qq-bridge', 'state', 'qq-activity.log')
const MAX_SEEN_INPUTS = 2000

/** QQ bridge 结构化消息的标记 */
const QQ_SNAPSHOT_MARKER = '【本次消息快照】'
const QQ_CURRENT_MESSAGE_MARKER = '【当前消息】'
const QQ_OWNER_MARKER = '【管理员】'

/** 带这些标记的判为「DSH 注入合成出来的文本」，不是他打的原话 */
const NON_INPUT_MARKERS = [
  '【当前欲望状态】',
  '【当前时间】',
  '【当前角色】',
  '【会话令牌】',
  '【后台控制端提醒】',
  '【群聊上下文】',
  '【唤醒】',
  '【引导唤醒】',
  '【回复检查】',
  '【主动机会】',
  '【沉睡前强制等待】',
  'Current runtime context',
  'Current working directory',
  'Current DSH file policy',
]

function sourceKindOf(message) {
  const source = message?.source
  if (typeof source === 'string') return source
  return String(source?.kind ?? '')
}

function sourceFormOf(message) {
  const source = message?.source
  return typeof source === 'object' && source ? String(source?.form ?? '') : ''
}

/** 从一条消息里抠纯文本 */
function textOf(m) {
  if (!m) return ''
  if (typeof m === 'string') return m
  const parts = []
  for (const b of m?.content ?? []) {
    if (!b) continue
    if (b.type === 'text' && b.text) parts.push(String(b.text))
  }
  return parts.join('\n')
}

/** 只对 QQ bridge 的结构化消息做拆包，其他合成文本一律不猜。 */
function balancedJsonAfter(text, marker) {
  const value = String(text ?? '')
  const markerAt = value.indexOf(marker)
  if (markerAt < 0) return null
  const start = value.indexOf('{', markerAt + marker.length)
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < value.length; i += 1) {
    const ch = value[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(value.slice(start, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

function firstMessageText(message) {
  return String(message?.plain ?? message?.text ?? message?.tail ?? '').trim()
}

function cleanQqText(raw) {
  let out = String(raw ?? '').replace(/\r\n/g, '\n').trim()
  out = out.replace(/\n【图片\/表情】[\s\S]*$/, '').trim()
  out = out.replace(/^【管理员】\s*/, '')
  if (out.startsWith('私聊：')) out = out.slice(3)
  else out = out.replace(/^[^\n：]{1,32}：\s*/, '')
  return out.trim()
}

/** QQ bridge 的 reserved2 唤醒包：只取 messages 里 isOwner=true 且不是自己的那几条。 */
function extractQqSnapshot(text) {
  const data = balancedJsonAfter(text, QQ_SNAPSHOT_MARKER)
  if (!data || !Array.isArray(data.messages)) return []
  const out = []
  for (const message of data.messages) {
    if (!message || message.isSelf === true || message.isOwner !== true) continue
    const value = cleanQqText(firstMessageText(message))
    if (!value) continue
    const id = String(message.seq ?? message.messageId ?? '')
    out.push({ text: value, origin: 'qqbridge-snapshot', key: id ? 'qq:' + id : '' })
  }
  return out
}

/** 普通 QQ bridge prompt：只认带【管理员】的那条真人原文。 */
function extractQqDirect(text) {
  const value = String(text ?? '')
  if (value.includes(QQ_SNAPSHOT_MARKER)) return []
  const currentAt = value.indexOf(QQ_CURRENT_MESSAGE_MARKER)
  if (currentAt >= 0) {
    const body = value.slice(currentAt + QQ_CURRENT_MESSAGE_MARKER.length).split(/\n【图片\/表情】|\n\n/)[0]
    if (!body.includes(QQ_OWNER_MARKER)) return []
    const cleaned = cleanQqText(body)
    return cleaned ? [{ text: cleaned, origin: 'qqbridge-current', key: '' }] : []
  }
  if (NON_INPUT_MARKERS.some((marker) => value.includes(marker) && marker !== '【当前时间】' && marker !== '【当前角色】')) return []
  const ownerAt = value.indexOf(QQ_OWNER_MARKER)
  if (ownerAt < 0) return []
  const body = value.slice(ownerAt + QQ_OWNER_MARKER.length).split(/\n【图片\/表情】|\n\n/)[0]
  const cleaned = cleanQqText(body)
  return cleaned ? [{ text: cleaned, origin: 'qqbridge-direct', key: '' }] : []
}

function isComposite(text) {
  if (!text) return false
  return NON_INPUT_MARKERS.some((k) => text.includes(k))
}

/**
 * 从 session/event 的 user/message 中提取真正的人类输入。
 * 返回 [{ text, origin, key }]；不认识的合成输入返回 []。
 */
export function extractInputTexts(message, session = {}, event = {}) {
  if (session?.header?.origin === 'subagent') return []
  const kind = sourceKindOf(message)
  if (kind !== 'user') return []
  const form = sourceFormOf(message)
  if (['notice', 'summary', 'context', 'prompt', 'system'].includes(form)) return []
  const text = textOf(message).trim()
  if (!text) return []
  const snapshot = extractQqSnapshot(text)
  if (snapshot.length) return snapshot
  const direct = extractQqDirect(text)
  if (direct.length) return direct
  if (isComposite(text)) return []
  const id = String(message?.id ?? event?.id ?? '')
  return [{ text, origin: 'user', key: id ? 'event:' + id : '' }]
}

/**
 * qq-activity.log 是 QQ bridge 的真实收发内容源。
 * 只解析「别人发进来的消息」，不把 agent 回复/工具记录当成用户输入。
 */
export function parseQqActivityLine(line) {
  const value = String(line ?? '').trim()
  if (!value) return null
  const incoming = /^\[[^\]]+\]\s+(?<key>\S+?)(?:（[^）]*）)?\s+(?<role>管理员|群友)\s+(?<sender>[^：]+)：(?<text>.*)$/.exec(value)
  if (incoming) {
    return {
      kind: 'message',
      key: incoming.groups.key,
      role: incoming.groups.role,
      sender: incoming.groups.sender,
      text: incoming.groups.text.trim(),
      isOwner: incoming.groups.role === '管理员',
    }
  }
  const reserved = /^\[[^\]]+\]\s+(?<key>\S+)\s+\[reserved2\]\s+消息已入未读：(?<text>.*)$/.exec(value)
  if (reserved) {
    return {
      kind: 'reserved2',
      key: reserved.groups.key,
      role: '',
      sender: '',
      text: reserved.groups.text.trim(),
      isOwner: reserved.groups.key.startsWith('private:'),
    }
  }
  return null
}

/** 活动日志路径：显式参数 > 环境变量 > 默认 ~/qq-bridge/state/qq-activity.log */
export function resolveQqActivityFile(override = '') {
  const value = String(override ?? '').trim() || String(process.env.QQ_BRIDGE_ACTIVITY_LOG ?? '').trim()
  return value || DEFAULT_ACTIVITY_FILE
}

export function readQqActivityLines(file = resolveQqActivityFile(), limit = 500) {
  if (!file || !existsSync(file)) return []
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  return lines.slice(-Math.max(1, Math.min(500, Number(limit) || 500)))
}

export function readQqActivityText(file = resolveQqActivityFile(), limit = 500) {
  return readQqActivityLines(file, limit).join('\n')
}

export function readQqActivityInputs(file = resolveQqActivityFile(), limit = 500) {
  return readQqActivityLines(file, limit)
    .map(parseQqActivityLine)
    .filter((entry) => entry && entry.text && entry.isOwner === true)
}

/**
 * 把 longingnote 挂到宿主上下文上。返回 { stop() }。
 * @param {object} ctx 宿主上下文（ctx.on / ctx.inject）
 * @param {object} opts
 *   - note(kind, text)      longing 的记账入口（必传）
 *   - logger                日志（可选）
 *   - debug                 是否输出 skip 细节（可选）
 *   - intervalMin()         欲望块注入间隔（分钟，函数，随面板实时读）（可选，默认 8）
 *   - activityPath()        qq-activity.log 路径（函数，随配置实时读）（可选）
 */
export function attachNote(ctx, opts = {}) {
  const note = typeof opts.note === 'function' ? opts.note : null
  const logger = opts.logger ?? console
  const debug = opts.debug === true
  const intervalOf = () => Math.max(1, Number(opts.intervalMin?.() ?? 8) || 8) * 60_000
  const activityFileOf = () => resolveQqActivityFile(typeof opts.activityPath === 'function' ? opts.activityPath() : '')
  const stopFns = []
  const timers = []
  const disposers = []

  if (!note) {
    logger?.warn?.('[dsh-longing] note 未挂载：缺少记账入口')
    return { stop() {} }
  }

  let forwarded = 0
  let queued = 0
  const seenInputKeys = new Set()

  const rememberKey = (set, key) => {
    if (!key) return true
    if (set.has(key)) return false
    set.add(key)
    while (set.size > MAX_SEEN_INPUTS) {
      const first = set.values().next().value
      set.delete(first)
    }
    return true
  }

  // ───────── 进①：session 事件里的真人输入 ─────────
  try {
    const handler = (session, event) => {
      try {
        if (session?.header?.origin === 'subagent') return
        if (event?.type !== 'user/message') return
        const message = event.data?.message ?? event.data
        const inputs = extractInputTexts(message, session, event)
        if (!inputs.length) {
          if (debug) logger?.debug?.(`[dsh-longing] note skip len=${textOf(message).trim().length}`)
          return
        }
        const activityOwnsQq = existsSync(activityFileOf())
        for (const input of inputs) {
          if (activityOwnsQq && input.origin.startsWith('qqbridge-')) continue
          const key = input.key || (event?.id ? 'event:' + String(event.id) : '')
          if (!rememberKey(seenInputKeys, key)) continue
          note('owner', input.text)
          forwarded += 1
          if (debug) logger?.debug?.(`[dsh-longing] note forwarded #${forwarded} origin=${input.origin} len=${input.text.length}`)
        }
      } catch (e) {
        logger?.warn?.(`[dsh-longing] note 转发失败：${e?.message ?? e}`)
      }
    }
    ctx?.on?.('session/event', handler)
    disposers.push(() => ctx?.off?.('session/event', handler))
  } catch (e) {
    logger?.warn?.(`[dsh-longing] note 事件监听注册失败：${e?.message ?? e}`)
  }

  // ───────── 进②：qq-activity.log（QQ bridge 的真实消息源）─────
  // 按行追加、500 行轮转。只跟随新增行；管理员消息和 private reserved2 才喂给 longing。
  try {
    let filePath = ''
    let offset = 0
    let pending = ''
    let initialized = false
    let lastStatSize = 0
    let stopped = false
    const seenActivityKeys = new Set()

    const emit = (line) => {
      const entry = parseQqActivityLine(line)
      if (!entry || !entry.text || entry.isOwner !== true) return
      const key = 'activity:' + String(entry.key ?? '') + ':' + String(entry.text)
      if (!rememberKey(seenActivityKeys, key)) return
      note('owner', entry.text)
      forwarded += 1
      if (debug) logger?.debug?.(`[dsh-longing] note forwarded #${forwarded} origin=qq-activity len=${entry.text.length}`)
    }

    const poll = () => {
      if (stopped) return
      const nextFile = activityFileOf()
      if (!nextFile) return
      if (nextFile !== filePath) {
        filePath = nextFile
        offset = 0
        pending = ''
        initialized = false
        lastStatSize = 0
      }
      let stat
      try {
        stat = statSync(filePath)
      } catch {
        return
      }
      let content
      try {
        content = readFileSync(filePath, 'utf8')
      } catch {
        return
      }
      if (!initialized) {
        initialized = true
        offset = content.length
        lastStatSize = stat.size
        if (debug) logger?.debug?.(`[dsh-longing] qq-activity baseline file=${filePath} size=${stat.size}`)
        return
      }
      if (stat.size < lastStatSize || content.length < offset) {
        offset = 0
        pending = ''
      }
      lastStatSize = stat.size
      if (content.length <= offset) return
      pending += content.slice(offset)
      offset = content.length
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) emit(line)
    }

    const timer = setInterval(poll, 3000)
    timer?.unref?.()
    timers.push(timer)
    poll()
    stopFns.push(() => {
      stopped = true
      clearInterval(timer)
    })
  } catch (e) {
    logger?.warn?.(`[dsh-longing] qq-activity 监听启动失败：${e?.message ?? e}`)
  }

  // ───────── 出：欲望块注入 system prompt ─────────
  // variable 每次 assemble() 求值，但内容按间隔缓存；段文本为空时组装器会删掉整段。
  let blockSnapshot = ''
  let snapshotAt = 0
  let lastNoticeAt = 0

  const sampleBlock = (now) => {
    if (snapshotAt && now - snapshotAt < intervalOf()) return blockSnapshot
    const block = typeof globalThis.__dshDesireBlock === 'string' ? globalThis.__dshDesireBlock.trim() : ''
    if (!block) return blockSnapshot
    blockSnapshot = block
    snapshotAt = now
    return blockSnapshot
  }

  try {
    ctx?.inject?.(['systemPrompt'], (child) => {
      try {
        child.systemPrompt.variable('longing_desire_block', () => {
          try {
            const block = sampleBlock(Date.now())
            if (!block) return ''
            return `\n\n【当前欲望状态】\n${block}`
          } catch {
            return ''
          }
        })
        child.systemPrompt.section({
          name: 'longing:desire-block',
          order: 10100,
          text: '{{longing_desire_block}}',
        })
      } catch (e) {
        logger?.warn?.(`[dsh-longing] systemPrompt 注册失败：${e?.message ?? e}`)
      }
    })
  } catch (e) {
    logger?.warn?.(`[dsh-longing] systemPrompt 注入不可用：${e?.message ?? e}`)
  }

  // ───────── 出：每间隔把欲望块送成这一步最末的 user 消息 ─────────
  // pre-step 返回值里的 messages 只进请求输入、不持久化 —— 权重高且写不坏会话日志。
  try {
    ctx?.on?.('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
        const now = Date.now()
        if (lastNoticeAt && now - lastNoticeAt < intervalOf()) return decision
        const block = sampleBlock(now)
        if (!block) return decision
        lastNoticeAt = now
        const text = `【当前欲望状态】\n${block}`
        queued += 1
        if (debug && (queued <= 5 || queued % 50 === 0)) logger?.debug?.(`[dsh-longing] note queued #${queued} len=${text.length}`)
        return {
          ...decision,
          messages: [...decision.messages, {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text }],
            source: { kind: 'plugin:dsh-longing', form: 'notice', summary: '当前欲望状态' },
          }],
        }
      } catch (e) {
        logger?.warn?.(`[dsh-longing] note 注入失败：${e?.message ?? e}`)
        return decision
      }
    }, true)
  } catch (e) {
    logger?.warn?.(`[dsh-longing] pre-step 注入注册失败：${e?.message ?? e}`)
  }

  globalThis.__dshLongingQqActivityLines = (limit = 500) => readQqActivityLines(activityFileOf(), limit)
  globalThis.__dshLongingQqActivityText = (limit = 500) => readQqActivityText(activityFileOf(), limit)
  globalThis.__dshLongingQqActivityInputs = (limit = 500) => readQqActivityInputs(activityFileOf(), limit)
  globalThis.__dshLongingNoteForwarded = () => forwarded
  globalThis.__dshLongingQueued = () => queued

  return {
    stop() {
      for (const stop of stopFns) {
        try { stop() } catch { /* 退出不报错 */ }
      }
      for (const dispose of disposers) {
        try { dispose() } catch { /* 退出不报错 */ }
      }
      for (const k of ['__dshLongingQqActivityLines', '__dshLongingQqActivityText', '__dshLongingQqActivityInputs', '__dshLongingNoteForwarded', '__dshLongingQueued']) {
        try { delete globalThis[k] } catch { /* 退出不报错 */ }
      }
    },
    debugInfo: () => ({ forwarded, queued }),
  }
}
