import { Plugin } from "@opencode/plugin"
import { Fleet, MAIL_MAX_CHARS, type AgentConfig, type Comms, type CommsChannel, type CommsMessage, type Letter, type Snapshot } from "./rpc.js"
import { execFile } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)

type Host = { provider: string; label: string; baseUrl: string }
type HostState = {
  label: string
  provider: string
  ok: boolean
  models: { name: string; ctx: number; size: number }[]
}
type HostMetrics = {
  provider: string
  at: number
  cpu: number
  gpu: number
  memUsed: number
  memTotal: number
  memPressurePct: number
  who: string[]
}

const POLL = 2_000
const DEFAULT_TTL = 6 * 60 * 60 * 1000
const MAX_TTL = 7 * 24 * 60 * 60 * 1000
type Pref = { server: string; project: string; expires: number }
type Counts = { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }
const PREFS_KEY = "prefs"
const DISABLED_KEY = "disabled"
const LETTERS_KEY = "letters"
const AUTO_KEY = "mailAuto"
const AUTO_OFF_KEY = "mailAutoOff"
const COMMS_CHANNELS_KEY = "commsChannels"
const COMMS_MESSAGES_KEY = "commsMessages"
const COMMS_CHANNEL_IDS = ["1", "2", "3"]
const METRICS_KEY = "metricsEnabled"
const METRICS_POLL = 10_000
const zeroCounts = (): Counts => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 })
function addTokens(into: Counts, t: any) {
  into.input += Number(t?.input ?? 0)
  into.output += Number(t?.output ?? 0)
  into.reasoning += Number(t?.reasoning ?? 0)
  into.cacheRead += Number(t?.cache?.read ?? 0)
  into.cacheWrite += Number(t?.cache?.write ?? 0)
}

function parseTtl(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_TTL
  const text = String(raw).trim().toLowerCase()
  const match = text.match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d)?$/)
  if (!match) return DEFAULT_TTL
  const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] ?? "s"] ?? 1000
  return Math.max(1000, Math.min(Math.round(Number(match[1]) * unit), MAX_TTL))
}

function remaining(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  if (days) return `${days}d${hours ? `${hours}h` : ""}`
  if (hours) return `${hours}h${mins ? `${mins}m` : ""}`
  return `${mins}m`
}

function rows(value: unknown): any[] {
  if (Array.isArray(value)) return value
  if (value && typeof value === "object" && "data" in value) {
    const data = (value as { data: unknown }).data
    return Array.isArray(data) ? data : []
  }
  return []
}

function descendants(root: string, all: { id: string; parent: string }[]): Set<string> {
  const children = new Map<string, string[]>()
  for (const s of all) {
    if (!s.parent) continue
    const list = children.get(s.parent) ?? []
    list.push(s.id)
    children.set(s.parent, list)
  }
  const out = new Set<string>()
  const queue = [...(children.get(root) ?? [])]
  while (queue.length) {
    const id = queue.shift()!
    if (out.has(id)) continue
    out.add(id)
    queue.push(...(children.get(id) ?? []))
  }
  return out
}

function paramsOf(tag: string): string {
  const quantRaw = tag.match(/qat-int4|mxfp8|nvfp4|int4|mlx/i)?.[0] ?? ""
  const quant = quantRaw.toLowerCase() === "qat-int4" ? "int4 QAT" : quantRaw
  const active = tag.match(/(\d+(?:[.,]\d+)?)b-a(\d+)b/i)
  const e = tag.match(/\be(\d)b\b/i)
  const total = tag.match(/(\d+(?:[.,]\d+)?)b/i)
  const size = active
    ? `${active[1]}B-A${active[2]}B`
    : e
      ? `E${e[1]}B`
      : total
        ? `${total[1]}B`
        : tag.split(":")[0]!.split("/").pop()!
  return `${size}${quant ? " " + quant : ""}`.trim() || "?"
}

export default Plugin.define({
  id: "fleet-live",
  async setup(ctx) {
    const root = join(process.env.HOME ?? "", ".config", "opencode")
    const cfg = JSON.parse(readFileSync(join(root, "opencode.json"), "utf8"))
    // Configured hosts give the pretty labels; any other provider pointing at an Ollama
    // endpoint is discovered from opencode.json so new servers need no code change.
    const configuredHosts = (rows(ctx.options.hosts) as Host[]).filter((h) => h && h.provider && h.baseUrl)
    const discoveredHosts: Host[] = []
    {
      const known = new Set(configuredHosts.map((h) => h.provider))
      const knownUrl = new Set(configuredHosts.map((h) => h.baseUrl.replace(/\/+$/, "")))
      for (const [pid, prov] of Object.entries<any>({ ...(cfg.provider ?? {}), ...(cfg.providers ?? {}) })) {
        if (known.has(pid)) continue
        const raw = String(prov?.settings?.baseURL ?? prov?.options?.baseURL ?? prov?.baseURL ?? "")
        let url: URL
        try {
          url = new URL(raw)
        } catch {
          continue
        }
        if (url.port !== "11434") continue
        if (["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) continue
        const baseUrl = `http://${url.hostname}:11434`
        if (knownUrl.has(baseUrl)) continue
        const label = String(prov?.name ?? "").match(/\(([^)]+)\)/)?.[1] ?? `.${url.hostname.split(".").pop()}`
        discoveredHosts.push({ provider: pid, label, baseUrl })
        known.add(pid)
        knownUrl.add(baseUrl)
      }
    }
    const targets = [...configuredHosts, ...discoveredHosts]
    const hostOf = new Map(targets.map((h) => [h.provider, h.label]))
    // prefs live in shared plugin storage so every setup() instance sees the same data
    const storage = (ctx as unknown as {
      storage: {
        get: (key: string) => Promise<unknown>
        set: (key: string, value: unknown) => Promise<void>
      }
    }).storage
    const prefs = new Map<string, Pref>()
    async function loadPrefs() {
      try {
        const saved = ((await storage.get(PREFS_KEY)) ?? []) as Pref[]
        prefs.clear()
        for (const p of saved) prefs.set(p.server, p)
      } catch {}
    }
    async function savePrefs() {
      try {
        await storage.set(PREFS_KEY, [...prefs.values()])
      } catch {}
    }
    const disabled = new Set<string>()
    async function loadDisabled() {
      try {
        const saved = ((await storage.get(DISABLED_KEY)) ?? []) as string[]
        disabled.clear()
        for (const provider of saved) disabled.add(String(provider))
      } catch {}
    }
    async function saveDisabled() {
      try {
        await storage.set(DISABLED_KEY, [...disabled])
      } catch {}
    }
    // Inter-project mail: same shared storage as preferences.
    let letters: Letter[] = []
    const autoSessions = new Set<string>()
    let autoOff = false
    let execSessionID = ""
    let commsChannels: CommsChannel[] = []
    let commsMessages: CommsMessage[] = []
    async function loadLetters() {
      try {
        const saved = ((await storage.get(LETTERS_KEY)) ?? []) as Letter[]
        letters = Array.isArray(saved) ? saved : []
      } catch {}
    }
    async function saveLetters() {
      try {
        await storage.set(LETTERS_KEY, letters)
      } catch {}
    }
    async function loadAuto() {
      try {
        const saved = ((await storage.get(AUTO_KEY)) ?? []) as string[]
        autoSessions.clear()
        for (const id of saved) autoSessions.add(String(id))
      } catch {}
    }
    async function saveAuto() {
      try {
        await storage.set(AUTO_KEY, [...autoSessions])
      } catch {}
    }
    async function loadAutoOff() {
      try {
        autoOff = (await storage.get(AUTO_OFF_KEY)) === true
      } catch {}
    }
    async function saveAutoOff() {
      try {
        await storage.set(AUTO_OFF_KEY, autoOff)
      } catch {}
    }
    // Host metrics over SSH (memory, CPU, GPU, logged-in users), sampled only while a GUI panel asks for them.
    let metricsEnabled = true
    let metricsActiveUntil = 0
    const metricsCache = new Map<string, HostMetrics>()
    const metricsBusy = new Set<string>()
    async function loadMetricsEnabled() {
      try {
        metricsEnabled = (await storage.get(METRICS_KEY)) !== false
      } catch {}
    }
    async function saveMetricsEnabled() {
      try {
        await storage.set(METRICS_KEY, metricsEnabled)
      } catch {}
    }
    function parseMetrics(out: string): Omit<HostMetrics, "provider" | "at"> | undefined {
      const lines = out.split("\n")
      const total = Number(lines[0] ?? 0)
      if (!total) return undefined
      let cpu = 0
      let gpu = 0
      let memUsed = 0
      let memPressurePct = -1
      const who = new Set<string>()
      for (const line of lines) {
        const idle = line.match(/CPU usage:.*?([\d.]+)% idle/)
        if (idle) cpu = Math.max(0, Math.round(100 - Number(idle[1])))
        const mem = line.match(/PhysMem:\s*([\d.]+)([MG])\s*used/)
        if (mem) memUsed = Number(mem[1]) * (mem[2] === "G" ? 1 : 0.001)
        const memFree = line.match(/System-wide memory free percentage:\s*(\d+)%/)
        if (memFree) memPressurePct = 100 - Number(memFree[1])
        const g = line.match(/"Device Utilization %"=(\d+)/)
        if (g) gpu = Math.max(gpu, Number(g[1]))
        if (/^\S+\s+(console|ttys|pts)/.test(line)) who.add(line.split(/\s+/)[0])
      }
      return { cpu, gpu, memUsed: Math.round(memUsed * 10) / 10, memTotal: Math.round(total / 2 ** 30), memPressurePct, who: [...who] }
    }
    async function sampleMetrics() {
      if (!metricsEnabled || Date.now() > metricsActiveUntil) return
      await Promise.all(
        targets.map(async (h) => {
          if (disabled.has(h.provider) || metricsBusy.has(h.provider)) return
          let ip = ""
          try {
            ip = new URL(h.baseUrl).hostname
          } catch {
            return
          }
          if (!ip) return
          metricsBusy.add(h.provider)
          try {
            const cmd = `sysctl -n hw.memsize; top -l 1 -n 0 | grep -E 'CPU usage|PhysMem'; memory_pressure 2>/dev/null | grep 'free percentage'; ioreg -r -d 1 -w 0 -c IOAccelerator 2>/dev/null | grep -o '"Device Utilization %"=[0-9]*'; who`
            const { stdout } = await exec(
              "ssh",
              [
                "-o", "BatchMode=yes",
                "-o", "ConnectTimeout=3",
                "-o", "ControlMaster=auto",
                "-o", "ControlPath=/tmp/ssh-fleet-%h",
                "-o", "ControlPersist=120",
                `administrator@${ip}`,
                cmd,
              ],
              { timeout: 8000 },
            )
            const parsed = parseMetrics(stdout)
            if (parsed) metricsCache.set(h.provider, { provider: h.provider, at: Date.now(), ...parsed })
          } catch {}
          finally {
            metricsBusy.delete(h.provider)
          }
        }),
      )
    }
    const metricsView = () => ({ enabled: metricsEnabled, hosts: [...metricsCache.values()] })

    const WATCHES_KEY = "watches"
    type Watch = { sessionID: string; server: string; createdAt: number }
    let watches: Watch[] = []
    async function loadWatches() {
      try {
        const saved = ((await storage.get(WATCHES_KEY)) ?? []) as Watch[]
        watches = Array.isArray(saved) ? saved : []
      } catch {}
    }
    async function saveWatches() {
      try {
        await storage.set(WATCHES_KEY, watches)
      } catch {}
    }
    function isFreeHost(h: Snapshot["hosts"][number], dis: Set<string>) {
      return !dis.has(h.provider) && h.ok && h.models.length <= 1 && h.sessions.length === 0
    }
    function resolveServerKey(raw: string): string | undefined {
      const key = raw.trim().toLowerCase()
      if (!key || key === "any") return "any"
      const host = targets.find((h) => h.provider === key || h.label.toLowerCase() === key)
      return host?.label
    }
    function watchLabel(server: string) {
      return server === "any" ? "any" : targets.find((h) => h.label.toLowerCase() === server.toLowerCase())?.label ?? server
    }
    async function notifyWatch(w: Watch, hostLabel: string) {
      try {
        const text = `[fleet-watch] server ${hostLabel} is free now (idle). You can delegate.`
        const synthetic = (
          ctx.session as unknown as { synthetic: (args: Record<string, unknown>) => Promise<unknown> }
        ).synthetic.bind(ctx.session)
        for (const args of [
          {
            sessionID: w.sessionID,
            text,
            description: `Fleet: ${hostLabel} free`,
            metadata: { fleetWatch: hostLabel },
            delivery: "queue",
            resume: true,
          },
          { sessionID: w.sessionID, text, delivery: "queue", resume: true },
          { sessionID: w.sessionID, text, delivery: "queue" },
        ]) {
          try {
            await synthetic(args)
            return true
          } catch {}
        }
      } catch {}
      return false
    }
    async function checkWatches() {
      await loadWatches()
      if (!watches.length) return
      const live = new Set(allSessions.map((s) => s.id))
      let changed = false
      if (live.size) {
        const before = watches.length
        watches = watches.filter((w) => live.has(w.sessionID))
        changed = watches.length !== before
      }
      const dis = new Set(snap.disabled)
      const freeHosts = snap.hosts.filter((h) => isFreeHost(h, dis))
      if (!freeHosts.length) {
        if (changed) await saveWatches()
        return
      }
      const keep: Watch[] = []
      const fire: { watch: Watch; host: string }[] = []
      for (const w of watches) {
        const hit = w.server === "any" ? freeHosts[0] : freeHosts.find((h) => h.label.toLowerCase() === w.server.toLowerCase())
        if (!hit) {
          keep.push(w)
          continue
        }
        fire.push({ watch: w, host: hit.label })
      }
      if (fire.length || changed) {
        watches = keep
        await saveWatches()
      }
      for (const f of fire) await notifyWatch(f.watch, f.host)
    }
    async function loadComms() {
      try {
        const c = ((await storage.get(COMMS_CHANNELS_KEY)) ?? []) as CommsChannel[]
        const m = ((await storage.get(COMMS_MESSAGES_KEY)) ?? []) as CommsMessage[]
        commsChannels = Array.isArray(c) ? c : []
        commsMessages = Array.isArray(m) ? m : []
      } catch {}
    }
    async function saveCommsChannels() {
      try {
        await storage.set(COMMS_CHANNELS_KEY, commsChannels)
      } catch {}
    }
    async function saveCommsMessages() {
      try {
        await storage.set(COMMS_MESSAGES_KEY, commsMessages)
      } catch {}
    }
    const commsLabel = (sessionID: string) => {
      const p = sessionProjects.get(sessionID)
      return p ? `${p.name}:${sessionID.slice(-6)}` : sessionID.slice(-6)
    }
    const commsOf = (sessionID: string) => commsChannels.filter((c) => c.members.includes(sessionID))
    const commsUnread = (sessionID: string) =>
      commsMessages.filter(
        (m) =>
          m.fromSession !== sessionID &&
          !m.delivered.some((d) => d.sessionID === sessionID) &&
          (m.toSession === sessionID || (!!m.omni && commsChannels.some((c) => c.id === m.channel && c.members.includes(sessionID)))),
      ).length
    const callerOf = () => sessionProjects.get(execSessionID || callerID) ?? callerProject
    // A letter is addressed either to a project or to one session of it.
    const letterTo = (l: Letter, sessionID: string, projectID: string, projectName: string) =>
      l.toSession
        ? l.toSession === sessionID
        : l.to === projectID || l.toName.toLowerCase() === projectName.toLowerCase()
    async function sendLetter(
      from: string,
      fromName: string,
      to: string,
      toName: string,
      body: string,
      toSession?: string,
    ) {
      const letter: Letter = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        from,
        fromName: fromName || from,
        to,
        toName: toName || to,
        body,
        at: Date.now(),
        read: false,
        ...(toSession ? { toSession } : {}),
      }
      await loadLetters()
      letters.push(letter)
      await saveLetters()
      // Fire-and-forget: never await a prompt inside the tool (deadlock risk).
      void injectAuto(letter.id)
      return letter
    }

    // Automatic delivery: synthetic event into the recipient project's open session.
    // Only when that session has the toggle on; otherwise the letter stays pending.
    async function deliverToSession(letter: Letter, sessionID: string): Promise<boolean> {
      try {
        const text = `[LLM→LLM · terse]\n✉ Letter from ${letter.fromName} (${letter.from}) → ${letter.toName} (${letter.to}):\n${letter.body}\n\nReply via fleet_mail_send only if needed.`
        const synthetic = (
          ctx.session as unknown as { synthetic: (args: Record<string, unknown>) => Promise<unknown> }
        ).synthetic.bind(ctx.session)
        let ok = false
        for (const args of [
          {
            sessionID,
            text,
            description: `Letter from ${letter.fromName}`,
            metadata: { fleetMail: letter.id },
            delivery: "queue",
          },
          { sessionID, text, delivery: "queue" },
        ]) {
          try {
            await synthetic(args)
            ok = true
            break
          } catch {}
        }
        if (!ok) return false
        await loadLetters()
        const saved = letters.find((l) => l.id === letter.id)
        if (saved) {
          saved.delivered = [...(saved.delivered ?? []), { at: Date.now(), sessionID }]
          saved.read = true
          await saveLetters()
        }
        return true
      } catch {
        return false
      }
    }

    async function deliverComms(messageID: string) {
      try {
        await loadComms()
        const msg = commsMessages.find((m) => m.id === messageID)
        if (!msg) return
        const room = commsChannels.find((c) => c.id === msg.channel)
        if (!room) return
        const targets = msg.omni
          ? room.members.filter((id) => id !== msg.fromSession)
          : msg.toSession
            ? [msg.toSession]
            : []
        const text = `[LLM→LLM · comms · #${msg.channel}${msg.omni ? " · omni" : ""}]\n✉ ${msg.fromName}: ${msg.body}\n\nReply with fleet_comms_send.`
        const synthetic = (
          ctx.session as unknown as { synthetic: (args: Record<string, unknown>) => Promise<unknown> }
        ).synthetic.bind(ctx.session)
        for (const id of targets) {
          if (msg.delivered.some((d) => d.sessionID === id)) continue
          let ok = false
          for (const args of [
            {
              sessionID: id,
              text,
              description: `Comms #${msg.channel} from ${msg.fromName}`,
              metadata: { fleetComms: messageID, channel: msg.channel },
              delivery: "queue",
              resume: true,
            },
            { sessionID: id, text, delivery: "queue", resume: true },
            { sessionID: id, text, delivery: "queue" },
          ]) {
            try {
              await synthetic(args)
              ok = true
              break
            } catch {}
          }
          if (!ok) continue
          await loadComms()
          const saved = commsMessages.find((m) => m.id === messageID)
          if (saved) {
            saved.delivered = [...saved.delivered, { at: Date.now(), sessionID: id }]
            await saveCommsMessages()
          }
        }
      } catch {
        // delivery failure keeps the message pending for other members
      }
    }

    async function injectAuto(letterID: string) {
      try {
        await loadAuto()
        await loadAutoOff()
        if (autoOff) return
        const letter = letters.find((l) => l.id === letterID)
        if (!letter) return
        const targets = letter.toSession
          ? allSessions.filter((s) => s.id === letter.toSession && autoSessions.has(s.id))
          : allSessions
              .filter(
                (s) =>
                  autoSessions.has(s.id) &&
                  !s.parent &&
                  s.project &&
                  s.id !== (execSessionID || callerID) &&
                  (s.project === letter.to || projectNames.get(s.project)?.toLowerCase() === letter.toName.toLowerCase()),
              )
              .sort((a, b) => b.updated - a.updated)
        const target = targets[0]
        if (!target) return
        if (target.id === (execSessionID || callerID)) return
        if ((letter.delivered ?? []).some((d) => d.sessionID === target.id)) return
        await deliverToSession(letter, target.id)
      } catch {
        // a delivery failure never deletes the letter: it stays pending
      }
    }
    const projectNames = new Map<string, string>()
    const rememberProject = (id: unknown, location: unknown) => {
      const key = String(id ?? "")
      if (!key || projectNames.has(key)) return
      const dir = String((location as { directory?: string })?.directory ?? "")
      const name = dir.split("/").filter(Boolean).pop() ?? ""
      projectNames.set(key, name || key.slice(0, 8))
    }
    rememberProject((ctx as any).location?.project?.id, (ctx as any).location?.project)

    function collectTokens(listed: any[]) {
      const total = zeroCounts()
      const byProject = new Map<string, Counts>()
      for (const s of listed) {
        addTokens(total, s?.tokens)
        rememberProject(s?.projectID, s?.location)
        const pid = String(s?.projectID ?? "")
        if (!pid) continue
        const c = byProject.get(pid) ?? zeroCounts()
        addTokens(c, s?.tokens)
        byProject.set(pid, c)
      }
      const projects = [...byProject]
        .map(([id, c]) => ({
          id,
          name: projectNames.get(id) ?? id.slice(0, 8),
          ...c,
        }))
        .sort((a, b) => b.input + b.output - (a.input + a.output) || b.output - a.output)
      return { total, projects }
    }

    let states: HostState[] = []
    let callerID = ""
    let callerProject: { id: string; name: string } | undefined
    const sessionProjects = new Map<string, { id: string; name: string }>()
    let allSessions: { id: string; parent: string; project: string; updated: number }[] = []
    let snap: Snapshot = {
      updated: 0,
      agents: [],
      hosts: [],
      sessions: [],
      prefs: [],
      disabled: [],
      tokens: { total: zeroCounts(), projects: [] },
      letters: [],
      auto: [],
      comms: { channels: [], messages: [] },
      sessionProjects: [],
      metrics: { enabled: true, hosts: [] },
    }
    let fleetReg: Awaited<ReturnType<typeof ctx.rpc.register<typeof Fleet>>> | undefined
    let providerReg: { dispose: () => Promise<void> } | undefined
    let hookRegDisabled: { dispose: () => Promise<void> } | undefined

    async function applyServer(host: Host, enabled: boolean) {
      await loadDisabled()
      if (enabled) disabled.delete(host.provider)
      else disabled.add(host.provider)
      await saveDisabled()
      snap.disabled = [...disabled]
      await Promise.all([ctx.provider.reload(), ctx.tool.reload()])
      return `${host.label} (${host.provider}) ${enabled ? "enabled" : "DISABLED"}`
    }

    const limits = new Map<string, number>()
    for (const [pid, prov] of Object.entries<any>({ ...(cfg.provider ?? {}), ...(cfg.providers ?? {}) })) {
      for (const [mid, model] of Object.entries<any>(prov.models ?? {})) {
        limits.set(`${pid}/${mid}`, Number(model?.limit?.context ?? 0))
      }
    }

    const configs = new Map<string, AgentConfig>()
    const put = (id: string, ref: string) => {
      const slash = ref.indexOf("/")
      if (slash < 0) return
      const provider = ref.slice(0, slash)
      const model = ref.slice(slash + 1)
      configs.set(id, {
        id,
        provider,
        model,
        params: paramsOf(model),
        ctx: limits.get(`${provider}/${model}`) ?? 0,
        host: hostOf.get(provider) ?? "",
      })
    }

    for (const [id, agent] of Object.entries<any>(cfg.agent ?? {})) {
      const model = agent?.model
      if (typeof model === "string") put(id, model)
      else if (model?.providerID && model?.id) put(id, `${model.providerID}/${model.id}`)
    }
    for (const file of readdirSync(join(root, "agent"))) {
      if (!file.endsWith(".md")) continue
      const text = readFileSync(join(root, "agent", file), "utf8")
      const front = text.match(/^---\n([\s\S]*?)\n---/)
      const ref = front?.[1].match(/^model:\s*(\S+)/m)?.[1]
      if (ref) put(file.slice(0, -3), ref)
    }

    function activePrefs(now: number) {
      for (const [key, p] of prefs) if (p.expires <= now) prefs.delete(key)
      return [...prefs.values()].map((p) => ({
        server: p.server,
        project: p.project,
        ttl: remaining(p.expires - now),
      }))
    }

    function prefLine(now: number) {
      const items = activePrefs(now)
      if (!items.length) return ""
      return `\npreferences: ${items.map((p) => `${p.server}=${p.project}(${p.ttl})`).join(" | ")}`
    }

    function configText(filter?: string) {
      const all = [...configs.values()].filter((c) => !filter || c.id === filter || c.id.includes(filter))
      return (
        all
          .map((c) => {
            const head = `${c.id}: ${c.host || c.provider} ${c.model}`
            return `${head} [${c.params} ctx ${Math.round(c.ctx / 1024)}K]`
          })
          .join("\n") || "agent not found"
      )
    }

    function agentsText(filter?: string) {
      const needle = filter?.trim().toLowerCase()
      const all = [...configs.values()].filter(
        (c) =>
          !needle ||
          c.id.toLowerCase().includes(needle) ||
          c.host.toLowerCase() === needle ||
          c.provider.toLowerCase() === needle ||
          c.model.toLowerCase().includes(needle),
      )
      if (!all.length) return "agent not found"
      const byHost = new Map<string, AgentConfig[]>()
      for (const c of all) {
        const key = c.host || c.provider || "?"
        const list = byHost.get(key) ?? []
        list.push(c)
        byHost.set(key, list)
      }
      const hostOrder = new Map(targets.map((t, i) => [t.label, i]))
      const lines: string[] = []
      for (const [host, items] of [...byHost].sort(
        (a, b) => (hostOrder.get(a[0]) ?? 999) - (hostOrder.get(b[0]) ?? 999) || a[0].localeCompare(b[0]),
      )) {
        const h = targets.find((t) => t.label === host || t.provider === host)
        const off = h && snap.disabled.includes(h.provider) ? " [DISABLED]" : ""
        const live = snap.hosts.find((x) => x.provider === h?.provider)
        const down = live && !live.ok ? " [OFFLINE]" : ""
        lines.push(`${host}${off}${down}:`)
        for (const c of items.sort((a, b) => a.id.localeCompare(b.id))) {
          lines.push(`  - ${c.id} [${c.params} ctx ${Math.round(c.ctx / 1024)}K] ${c.model}`)
        }
      }
      return lines.join("\n")
    }

    function render(s: Snapshot, agentID?: string, project?: { id: string; name: string }, sessionID?: string) {
      const now = Date.now()
      const short = (id: string) => id.slice(-6)
      const agentLine = s.agents.map((a) => `${a.id}(${a.sessions.length})`).join(" ") || "none"
      const serverLine =
        s.hosts
          .map((h) => {
            const resident = h.models.map((m) => `${m.name}@${m.ctx}`).join(",") || "free"
            const uses = h.sessions.map(short).join(",")
            const off = disabled.has(h.provider) ? "[disabled]" : ""
            return `${h.label}:${resident}${uses ? "<-" + uses : ""}${h.ok ? "" : "[offline]"}${off}`
          })
          .join(" | ") || "none"
      const cfg = agentID ? configs.get(agentID) : undefined
      const current = cfg
        ? `\nagent: ${cfg.id} ${cfg.host || cfg.provider}/${cfg.model} [${cfg.params} ctx ${Math.round(cfg.ctx / 1024)}K]`
        : ""
      const t = s.tokens.total
      const compact = (n: number) =>
        n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n)
      const tokLine = `\ntokens: new ${compact(t.input)} visible ${compact(t.output)} reasoning ${compact(t.reasoning)} cache-read ${compact(t.cacheRead)}` +
        (s.tokens.projects.length
          ? ` | ${s.tokens.projects.slice(0, 4).map((p) => `${p.name} ${compact(p.input + p.output)}`).join(" ")}`
          : "")
      let mailLine = ""
      const p = project
      if (p) {
        const pending = s.letters.filter(
          (l) => !l.read && (l.to === p.id || l.toName.toLowerCase() === p.name.toLowerCase()),
        )
        if (pending.length) {
          const senders = [...new Set(pending.map((l) => l.fromName))]
          const names = senders.slice(0, 3).join(", ") + (senders.length > 3 ? ` +${senders.length - 3}` : "")
          mailLine = `\n✉ ${pending.length} new letter(s) from ${names} — use fleet_mail_read`
        }
      }
      let commsLine = ""
      if (sessionID) {
        const mine = s.comms.channels.filter((c) => c.members.includes(sessionID))
        if (mine.length) {
          const parts = mine.map((c) => {
            const unread = s.comms.messages.filter(
              (m) =>
                m.channel === c.id &&
                m.fromSession !== sessionID &&
                !m.delivered.some((d) => d.sessionID === sessionID) &&
                (m.toSession === sessionID || m.omni),
            ).length
            const names = c.members.map((m) => commsLabel(m)).join(", ")
            return `#${c.id}[${names}]${unread ? ` ${unread} unread` : ""}`
          })
          commsLine = `\ncomms: ${parts.join(" | ")}`
        }
      }
      return `<fleet-live>${current}\nrule: REQUIRED before delegating — call fleet_status first and pick a host marked "best"; never delegate blind.\nagents: ${agentLine}\nservers: ${serverLine}${prefLine(now)}${tokLine}${mailLine}${commsLine}\n</fleet-live>`
    }

    function recommend(s: Snapshot): string {
      type Item = { label: string; kind: "best" | "busy" | "avoid"; reason: string; busy: number; models: number }
      const items: Item[] = s.hosts.map((h) => {
        const off = s.disabled.includes(h.provider)
        if (off) return { label: h.label, kind: "avoid", reason: "disabled", busy: 0, models: h.models.length }
        if (!h.ok) return { label: h.label, kind: "avoid", reason: "offline", busy: 0, models: h.models.length }
        if (h.models.length > 1) {
          return { label: h.label, kind: "avoid", reason: `overloaded:${h.models.length}models`, busy: h.sessions.length, models: h.models.length }
        }
        const busy = h.sessions.length
        const warm = h.models[0]?.name?.split("/").pop()?.split(":")[0]
        if (busy === 0) {
          return {
            label: h.label,
            kind: "best",
            reason: h.models.length === 0 ? "free,idle" : `idle,warm:${warm ?? "model"}`,
            busy,
            models: h.models.length,
          }
        }
        return { label: h.label, kind: "busy", reason: `busy:${busy}${warm ? `,warm:${warm}` : ""}`, busy, models: h.models.length }
      })
      const byLabel = (a: Item, b: Item) => a.label.localeCompare(b.label)
      const best = items.filter((x) => x.kind === "best").sort((a, b) => a.models - b.models || byLabel(a, b))
      const busy = items.filter((x) => x.kind === "busy").sort((a, b) => a.busy - b.busy || a.models - b.models || byLabel(a, b))
      const avoid = items.filter((x) => x.kind === "avoid").sort(byLabel)
      const fmt = (xs: Item[]) => xs.map((x) => `${x.label}(${x.reason})`).join(" ")
      const parts = [best.length ? `best=${fmt(best)}` : "", busy.length ? `busy=${fmt(busy)}` : "", avoid.length ? `avoid=${fmt(avoid)}` : ""].filter(Boolean)
      return `recommendation: ${parts.join(" | ") || "no hosts"}`
    }

    async function refresh() {
      states = await Promise.all(
        targets.map(async (h) => {
          try {
            const res = await fetch(`${h.baseUrl}/api/ps`, { signal: AbortSignal.timeout(1500) })
            const body = (await res.json()) as { models?: { name: string; context_length: number; size?: number }[] }
            return {
              label: h.label,
              provider: h.provider,
              ok: res.ok,
              models: (body.models ?? []).map((m) => ({ name: m.name, ctx: m.context_length, size: Number(m.size ?? 0) })),
            }
          } catch {
            return { label: h.label, provider: h.provider, ok: false, models: [] }
          }
        }),
      )

      const now = Date.now()
      const listed = rows(await ctx.session.list({ limit: 100 }))
      allSessions = listed.map((s: any) => ({
        id: String(s.id),
        parent: String(s.parentID ?? ""),
        project: String(s?.projectID ?? ""),
        updated: Number(s?.time?.updated ?? s?.time?.idle ?? 0),
      }))
      const sessions = listed
        .filter((s: any) => s?.time?.busy && s.time.busy >= (s.time.idle ?? 0))
        .map((s: any) => ({
          id: s.id as string,
          agent: String(s.agent ?? "?"),
          model: `${s.model?.providerID ?? "?"}/${s.model?.id ?? "?"}`,
          provider: String(s.model?.providerID ?? "?"),
          age: Math.round((now - s.time.busy) / 1000),
          parentID: String(s.parentID ?? ""),
        }))

      const agents = new Map<string, string[]>()
      const byProvider = new Map<string, string[]>()
      for (const s of sessions) {
        const a = agents.get(s.agent) ?? []
        a.push(s.id)
        agents.set(s.agent, a)
        const p = byProvider.get(s.provider) ?? []
        p.push(s.id)
        byProvider.set(s.provider, p)
      }

      const tokens = collectTokens(listed)
      sessionProjects.clear()
      for (const s of listed) {
        const pid = String(s?.projectID ?? "")
        if (!pid) continue
        sessionProjects.set(String(s.id), { id: pid, name: projectNames.get(pid) ?? pid.slice(0, 8) })
      }
      await loadLetters()
      await loadAuto()
      await loadComms()
      const liveIDs = new Set(allSessions.map((s) => s.id))
      let autoChanged = false
      for (const id of autoSessions) {
        if (!liveIDs.has(id)) {
          autoSessions.delete(id)
          autoChanged = true
        }
      }
      if (autoChanged) await saveAuto()
      snap = {
        updated: now,
        agents: [...agents].map(([id, ids]) => ({ id, sessions: ids })),
        hosts: states.map((h) => ({
          label: h.label,
          provider: h.provider,
          ok: h.ok,
          models: h.models.map((m) => ({ name: m.name, ctx: m.ctx, size: m.size })),
          sessions: byProvider.get(h.provider) ?? [],
        })),
        sessions,
        prefs: activePrefs(now),
        disabled: [...disabled],
        tokens,
        letters: [...letters].sort((a, b) => b.at - a.at),
        auto: [...autoSessions],
        comms: {
          channels: [...commsChannels],
          messages: [...commsMessages].sort((a, b) => b.at - a.at),
        },
        sessionProjects: [...sessionProjects].map(([session, p]) => ({ session, project: p.id, name: p.name })),
        metrics: metricsView(),
      }

      try {
        await checkWatches()
      } catch {}
      if (fleetReg) void fleetReg.events.emit("updated", { updated: now })
    }

    await loadPrefs()
    await loadDisabled()
    await loadLetters()
    await loadAuto()
    await loadAutoOff()
    await loadComms()
    await loadMetricsEnabled()
    providerReg = await ctx.provider.transform((editor) => {
      for (const provider of disabled) editor.remove(provider)
    })
    hookRegDisabled = await ctx.tool.hook("execute.before", (event) => {
      const e = event as { tool?: string; input?: Record<string, unknown>; sessionID?: string }
      execSessionID = String(e.sessionID ?? "")
      const name = String(e.tool ?? "").toLowerCase()
      if (name !== "task" && name !== "subagent" && !name.endsWith("/task") && !name.endsWith("/subagent")) return
      const input = (e.input ?? {}) as Record<string, unknown>
      const agentID = typeof input.agent === "string" ? input.agent : ""
      const modelRef = typeof input.model === "string" ? input.model : ""
      const provider = (agentID ? configs.get(agentID)?.provider : undefined) || (modelRef ? modelRef.split("/")[0] : "")
      if (!provider || !disabled.has(provider)) return
      const label = hostOf.get(provider) ?? provider
      throw new Error(`server ${label} (${provider}) is disabled; use another agent or re-enable with fleet_server`)
    })
    await refresh()
    const timer = setInterval(() => void refresh(), POLL)
    const metricsTimer = setInterval(() => void sampleMetrics(), METRICS_POLL)

    fleetReg = await ctx.rpc.register(Fleet, {
      agentConfig: async (input) => ({
        agents: [...configs.values()].filter(
          (c) => !(input as { agent?: string }).agent ||
            c.id === (input as { agent?: string }).agent ||
            c.id.includes((input as { agent?: string }).agent!),
        ),
      }),
      snapshot: async () => {
        await loadPrefs()
        await loadDisabled()
        await loadLetters()
        await loadAuto()
        await loadComms()
        return {
          ...snap,
          prefs: activePrefs(Date.now()),
          disabled: [...disabled],
          letters: [...letters].sort((a, b) => b.at - a.at),
          auto: [...autoSessions],
          comms: {
            channels: [...commsChannels],
            messages: [...commsMessages].sort((a, b) => b.at - a.at),
          },
          metrics: metricsView(),
        }
      },
      metrics: async (input) => {
        const value = input as { enabled?: boolean; active?: boolean }
        if (typeof value.enabled === "boolean") {
          metricsEnabled = value.enabled
          await saveMetricsEnabled()
        }
        if (typeof value.active === "boolean") metricsActiveUntil = value.active ? Date.now() + 30_000 : 0
        const active = Date.now() < metricsActiveUntil
        if (metricsEnabled && active) void sampleMetrics()
        return { enabled: metricsEnabled, active }
      },
      commsChannel: async (input) => {
        const value = input as { sessionID?: string; channel?: string; leave?: boolean; close?: boolean }
        const sid = String(value.sessionID ?? "").trim()
        if (!sid || !allSessions.some((s) => s.id === sid)) return { ok: false }
        const channelID = String(value.channel ?? "").trim()
        if (!COMMS_CHANNEL_IDS.includes(channelID)) return { ok: false }
        await loadComms()
        if (value.close) {
          commsChannels = commsChannels.filter((c) => c.id !== channelID)
          commsMessages = commsMessages.filter((m) => m.channel !== channelID)
          await saveCommsChannels()
          await saveCommsMessages()
          return { ok: true }
        }
        let room = commsChannels.find((c) => c.id === channelID)
        if (!room) {
          room = { id: channelID, label: channelID, members: [], openedAt: Date.now() }
          commsChannels.push(room)
        }
        if (value.leave) room.members = room.members.filter((id) => id !== sid)
        else if (!room.members.includes(sid)) room.members.push(sid)
        await saveCommsChannels()
        return { ok: true, channel: room }
      },
      mailAuto: async (input) => {
        const value = input as { sessionID?: string; enabled?: boolean }
        const sid = String(value.sessionID ?? "").trim()
        if (!sid || !allSessions.some((s) => s.id === sid)) return { ok: false, enabled: false }
        await loadAuto()
        if (typeof value.enabled === "boolean") {
          if (value.enabled) autoSessions.add(sid)
          else autoSessions.delete(sid)
          await saveAuto()
        }
        return { ok: true, enabled: autoSessions.has(sid) }
      },
      mailDeliver: async (input) => {
        const value = input as { sessionID?: string }
        const sid = String(value.sessionID ?? "").trim()
        const s = allSessions.find((x) => x.id === sid)
        if (!sid || !s?.project) return { ok: false, count: 0 }
        const name = projectNames.get(s.project) ?? s.project.slice(0, 8)
        await loadLetters()
        const pending = letters
          .filter(
            (l) =>
              !l.read &&
              letterTo(l, sid, s.project, name) &&
              !(l.delivered ?? []).some((d) => d.sessionID === sid),
          )
          .sort((a, b) => a.at - b.at)
        let count = 0
        for (const letter of pending) {
          if (await deliverToSession(letter, sid)) count++
        }
        return { ok: true, count }
      },
      setServer: async (input) => {
        const value = input as { server?: string; enabled?: boolean }
        const key = String(value.server ?? "").trim().toLowerCase()
        const host = targets.find((h) => h.provider === key || h.label.toLowerCase() === key)
        if (!host || typeof value.enabled !== "boolean") return { ok: false, label: key, enabled: false }
        await applyServer(host, value.enabled)
        return { ok: true, label: host.label, enabled: value.enabled }
      },
    })

    const hookReg = await ctx.session.hook("context", (event) => {
      // Fail open: a plugin error must never block a prompt.
      try {
        callerID = String((event as { sessionID?: string }).sessionID ?? "")
        callerProject = sessionProjects.get(callerID)
        event.system.push({ type: "text", text: render(snap, String(event.agent), callerProject, callerID) })
      } catch {
        // silencioso por design: o prompt segue sem o contexto do fleet-live
      }
    })

    const toolReg = await ctx.tool.transform((editor) => {
      editor.add({
        name: "fleet_status",
        description: "Consult before delegating. Live state of agents/sessions and hosts, plus ranked host recommendation (best/busy/avoid).",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { codemode: false },
        execute: async () => {
          await refresh()
          const sid = execSessionID || callerID
          const own = watches.filter((w) => w.sessionID === sid)
          const waiting = [...new Set(watches.map((w) => w.server))]
          const ownLine = own.length ? `\nyour-watch: ${own.map((w) => watchLabel(w.server)).join(", ")} (waiting)` : ""
          const waitingLine = waiting.length ? `\nwaiting: ${waiting.map((w) => watchLabel(w)).join(", ")}` : ""
          return {
            content: `${render(snap, undefined, callerProject, execSessionID || callerID)}\n${recommend(snap)}${ownLine}${waitingLine}`,
          }
        },
      })
      editor.add({
        name: "fleet_watch",
        description:
          "Watch for a server to become free (one-shot). Notifies this session when the server is idle/best. Use server label/provider or 'any'. Without args lists your watch. cancel:true removes your watch.",
        input: {
          type: "object",
          properties: {
            server: { type: "string", description: "Server label/provider, or 'any' for the first free host" },
            cancel: { type: "boolean", description: "Cancel your watch (for server, or all when server omitted)" },
          },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          const sid = execSessionID || callerID
          if (!sid) return { content: "refused: calling session unknown" }
          const value = input as { server?: string; cancel?: boolean }
          const raw = String(value.server ?? "").trim()
          await loadWatches()
          if (value.cancel) {
            const before = watches.length
            for (let i = watches.length - 1; i >= 0; i--) {
              const w = watches[i]
              if (w.sessionID !== sid) continue
              if (!raw) watches.splice(i, 1)
              else {
                const key = resolveServerKey(raw)
                if (!key) return { content: `unknown server: ${raw}` }
                if (w.server.toLowerCase() === key.toLowerCase()) watches.splice(i, 1)
              }
            }
            const removed = before - watches.length
            if (removed) await saveWatches()
            return { content: removed ? `watch removed (${removed})` : "no watch to remove" }
          }
          if (!raw) {
            const own = watches.filter((w) => w.sessionID === sid)
            return { content: own.length ? `your-watch: ${own.map((w) => watchLabel(w.server)).join(", ")} (waiting)` : "no watch" }
          }
          const key = resolveServerKey(raw)
          if (!key) return { content: `unknown server: ${raw}. Use ${targets.map((h) => h.label).join("/")} or any` }
          await refresh()
          const dis = new Set(snap.disabled)
          const freeHosts = snap.hosts.filter((h) => isFreeHost(h, dis))
          const hit = key === "any" ? freeHosts[0] : freeHosts.find((h) => h.label.toLowerCase() === key.toLowerCase())
          if (hit) return { content: `server already free: ${hit.label} (idle). No watch needed.` }
          const exists = watches.some((w) => w.sessionID === sid && w.server.toLowerCase() === key.toLowerCase())
          if (!exists) {
            watches.push({ sessionID: sid, server: key, createdAt: Date.now() })
            await saveWatches()
          }
          return { content: `watch set: ${watchLabel(key)} (one-shot). You will be notified when it is free.` }
        },
      })
      editor.add({
        name: "agent_config",
        description: "Model, weights and context configured for one agent (or all when omitted).",
        input: {
          type: "object",
          properties: { agent: { type: "string", description: "Agent ID or substring" } },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => ({ content: configText((input as { agent?: string }).agent) }),
      })
      editor.add({
        name: "fleet_agents",
        description:
          "List available agents and which server/host each runs on (grouped by server). Loaded on OpenCode start/restart. Use to pick the right agent for delegation.",
        input: {
          type: "object",
          properties: {
            filter: {
              type: "string",
              description: "Optional agent id/substring, server label/provider, or model substring",
            },
          },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => ({ content: agentsText((input as { filter?: string }).filter) }),
      })
      editor.add({
        name: "fleet_prefer",
        description:
          "Declare which project prefers one server, with optional TTL (default 6h). One project per server: locked until TTL expires or the owner clears it. Advisory only; never blocks delegation.",
        input: {
          type: "object",
          properties: {
            server: { type: "string", description: "Server label from opencode.json hosts, or provider id" },
            project: { type: "string", description: "Project name. Required to declare or clear" },
            ttl: { type: "string", description: "Lifetime: 30m, 6h, 1d or seconds. Default 6h, max 7d" },
            clear: { type: "boolean", description: "Remove the preference; project must match the current owner" },
          },
          required: ["server"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          const value = input as { server?: string; project?: string; ttl?: string; clear?: boolean }
          const key = String(value.server ?? "").trim().toLowerCase()
          if (!key) return { content: "server required" }
          const label = hostOf.get(key) ?? targets.find((h) => h.label.toLowerCase() === key)?.label ?? key.toUpperCase()
          const now = Date.now()
          await loadPrefs()
          const current = prefs.get(label)
          const owner = current && current.expires > now ? current : undefined
          const requested = String(value.project ?? "").trim()
          if (value.clear) {
            if (!owner) {
              if (current) {
                prefs.delete(label)
                await savePrefs()
                snap.prefs = activePrefs(Date.now())
              }
              return { content: current ? `preference removed: ${label}` : `no active preference: ${label}` }
            }
            if (!requested) return { content: `specify project ${owner.project} to remove: ${label}` }
            if (requested !== owner.project) {
              return { content: `preference locked: ${label}=${owner.project}. Only ${owner.project} can remove.` }
            }
            prefs.delete(label)
            await savePrefs()
            snap.prefs = activePrefs(Date.now())
            return { content: `preference removed: ${label}` }
          }
          if (!requested) {
            return owner
              ? { content: `specify project ${owner.project} to renew, or use clear with that project` }
              : { content: `no active preference: ${label}` }
          }
          if (owner && owner.project !== requested) {
            return {
              content: `preference locked: ${label}=${owner.project} (${remaining(owner.expires - now)}). Only ${owner.project} can renew or remove.`,
            }
          }
          const ttl = parseTtl(value.ttl)
          prefs.set(label, { server: label, project: requested, expires: now + ttl })
          await savePrefs()
          snap.prefs = activePrefs(Date.now())
          return { content: `preference: ${label}=${requested} expires in ${remaining(ttl)}` }
        },
      })
      editor.add({
        name: "fleet_server",
        description:
          "Enable or disable one server for this opencode instance. Disabled servers are removed from the model picker and task delegation to their agents is refused. Persists across restarts. Omit enabled to report status.",
        input: {
          type: "object",
          properties: {
            server: { type: "string", description: "Server label from opencode.json hosts, or provider id" },
            enabled: { type: "boolean", description: "true to allow, false to block; omit to report current state" },
          },
          required: ["server"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          const value = input as { server?: string; enabled?: boolean }
          const key = String(value.server ?? "").trim().toLowerCase()
          if (!key) return { content: "server required" }
          const host = targets.find((h) => h.provider === key || h.label.toLowerCase() === key)
          if (!host) return { content: `unknown server: ${key}. Use ${targets.map((h) => h.label).join("/")}` }
          await loadDisabled()
          const isOff = disabled.has(host.provider)
          if (typeof value.enabled !== "boolean") {
            return { content: `${host.label} (${host.provider}) ${isOff ? "DISABLED" : "enabled"}` }
          }
          return { content: await applyServer(host, value.enabled) }
        },
      })
      editor.add({
        name: "fleet_interrupt",
        description:
          "Interrupt (stop) a running agent session by sessionID or agent ID. Accepts the 6-char ID shown in fleet_status. Only sessions descended from the caller can be interrupted — agents created by someone else are refused. Use only for a stuck or superseded run.",
        input: {
          type: "object",
          properties: {
            sessionID: { type: "string", description: "Full session ID or its last 6 characters" },
            agent: { type: "string", description: "Agent ID or substring; resolves to its active session" },
          },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          await refresh()
          const value = input as { sessionID?: string; agent?: string }
          const needle = String(value.sessionID ?? "").trim().toLowerCase()
          const agentNeedle = String(value.agent ?? "").trim().toLowerCase()
          if (!needle && !agentNeedle) return { content: "sessionID or agent required" }
          let hits = snap.sessions.filter((s) => {
            if (needle) return s.id.toLowerCase() === needle || s.id.toLowerCase().endsWith(needle)
            return s.agent.toLowerCase() === agentNeedle || s.agent.toLowerCase().includes(agentNeedle)
          })
          if (!hits.length) return { content: "no active session found" }
          if (!callerID) return { content: "refused: calling session unknown" }
          const own = descendants(callerID, allSessions)
          hits = hits.filter((s) => own.has(s.id))
          if (!hits.length)
            return { content: "refused: session was not created by the caller (not a descendant)" }
          if (hits.length > 1)
            return { content: `ambiguous: ${hits.map((s) => `${s.agent}:${s.id.slice(-6)}`).join(" ")}` }
          const target = hits[0]
          try {
            const interrupt = (ctx.session as unknown as {
              interrupt: (args: Record<string, unknown>) => Promise<unknown>
            }).interrupt.bind(ctx.session)
            let res: unknown
            let last: unknown
            for (const args of [
              { sessionID: target.id, resume: false },
              { path: { sessionID: target.id }, query: { resume: false } },
              { sessionID: target.id },
            ]) {
              try {
                res = await interrupt(args)
                break
              } catch (error) {
                last = error
              }
            }
            if (res === undefined) throw last ?? new Error("interrupt got no response")
            const interruptedFlag = (res as { interrupted?: boolean })?.interrupted ?? (res as { data?: { interrupted?: boolean } })?.data?.interrupted
            return {
              content: `interrupted: ${target.agent} ${target.id.slice(-6)}${interruptedFlag === false ? " (no confirmation)" : ""}`,
            }
          } catch (error) {
            return { content: `failed to interrupt ${target.id.slice(-6)}: ${(error as Error)?.message ?? String(error)}` }
          }
        },
      })
      editor.add({
        name: "fleet_mail_send",
        description:
          "Send a letter to another project (id or name) or to one specific session of a project (toSession, full or last 6 chars). Sender is inferred from the session. Max 8000 chars. LLM-to-LLM: keep it terse.",
        input: {
          type: "object",
          properties: {
            to: { type: "string", description: "Recipient project id or name (optional when toSession is given)" },
            toName: { type: "string", description: "Recipient display name (optional)" },
            toSession: { type: "string", description: "Recipient session id (full or last 6 chars); targets that session only" },
            body: { type: "string", description: "Letter text (max 8000 chars)" },
          },
          required: ["body"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          const from = callerOf()
          if (!from) return { content: "refused: calling session's project unknown" }
          const value = input as { to?: string; toName?: string; toSession?: string; body?: string }
          const body = String(value.body ?? "")
          if (!body.trim()) return { content: "letter body empty" }
          if (body.length > MAIL_MAX_CHARS)
            return { content: `letter exceeds ${MAIL_MAX_CHARS} characters` }
          const needle = String(value.toSession ?? "").trim().toLowerCase()
          let toSession: string | undefined
          let to = String(value.to ?? "").trim()
          let toName = value.toName?.trim() || ""
          if (needle) {
            const hit = allSessions.find((s) => s.id.toLowerCase() === needle || s.id.toLowerCase().endsWith(needle))
            if (!hit) return { content: "session not found" }
            toSession = hit.id
            const project = sessionProjects.get(hit.id)
            to = project?.id ?? to
            toName = toName || `${project?.name ?? to} · ${hit.id.slice(-6)}`
          }
          if (!to) return { content: "recipient required (to or toSession)" }
          const known = [...projectNames].find(([id, name]) => id === to || name.toLowerCase() === to.toLowerCase())
          const letter = await sendLetter(from.id, from.name, known?.[0] ?? to, toName || known?.[1] || to, body, toSession)
          return {
            content: `letter sent: ${from.name} → ${letter.toName}${toSession ? ` [session ${toSession.slice(-6)}]` : ""} (${letter.id})`,
          }
        },
      })
      editor.add({
        name: "fleet_mail_read",
        description:
          "Read letters addressed to the calling agent's project or session. By default returns only unread ones and marks them read; pass all: true to see the full history (read and unread). Letters arrive only when you call this tool — nothing is injected into the prompt.",
        input: {
          type: "object",
          properties: { all: { type: "boolean", description: "Include already-read letters (history)" } },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          const project = callerOf()
          if (!project) return { content: "refused: calling session's project unknown" }
          const all = (input as { all?: boolean }).all === true
          const sid = execSessionID || callerID
          await loadLetters()
          const addressed = letters.filter((l) => letterTo(l, sid, project.id, project.name))
          const selected = all ? addressed : addressed.filter((l) => !l.read)
          const lines = selected.map((l) => {
            const state = l.read ? "read" : "new"
            const scope = l.toSession ? ` · session ${l.toSession.slice(-6)}` : ""
            return `[${state}${scope} · from ${l.fromName} (${l.from}) · ${new Date(l.at).toLocaleString()}] ${l.body}`
          })
          const fresh = selected.filter((l) => !l.read)
          for (const l of fresh) l.read = true
          if (fresh.length) await saveLetters()
          return {
            content: lines.length
              ? lines.join("\n---\n")
              : `no letter ${all ? "" : "pending "}for ${project.name} (${project.id})`,
          }
        },
      })
      editor.add({
        name: "fleet_mail_clear",
        description:
          "Delete letters addressed to the calling agent's project. Pass id to remove one letter, or omit it to clear all of your project's letters. Only letters addressed to your own project are affected.",
        input: {
          type: "object",
          properties: { id: { type: "string", description: "Letter id; omit to clear all addressed letters" } },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          const project = callerOf()
          if (!project) return { content: "refused: calling session's project unknown" }
          const id = String((input as { id?: string }).id ?? "").trim()
          const sid = execSessionID || callerID
          await loadLetters()
          const addressed = (l: Letter) => letterTo(l, sid, project.id, project.name)
          const before = letters.length
          letters = letters.filter((l) => !(addressed(l) && (!id || l.id === id)))
          const removed = before - letters.length
          if (removed) await saveLetters()
          return { content: removed ? `${removed} letter(s) removed` : "no letter found to remove" }
        },
      })
      editor.add({
        name: "fleet_mail_auto",
        description:
          "Turn automatic mail delivery on or off in the calling session. Only the caller's own session is affected. Pass global: true for a global kill switch. Omit enabled to report status. Default is off: without the toggle, letters stay pending and must be read with fleet_mail_read.",
        input: {
          type: "object",
          properties: {
            enabled: { type: "boolean", description: "true to enable, false to disable" },
            global: { type: "boolean", description: "Apply to the global kill switch instead of this session" },
          },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          const sid = execSessionID || callerID
          if (!sid) return { content: "refused: calling session unknown" }
          const value = input as { enabled?: boolean; global?: boolean }
          await loadAuto()
          await loadAutoOff()
          if (value.global) {
            autoOff = value.enabled === false ? true : value.enabled === true ? false : !autoOff
            await saveAutoOff()
            return { content: `global auto delivery ${autoOff ? "OFF" : "on"}` }
          }
          if (typeof value.enabled !== "boolean") {
            return {
              content: `session ${sid.slice(-6)}: auto delivery ${autoSessions.has(sid) ? "ON" : "off"} · global ${autoOff ? "OFF" : "on"}`,
            }
          }
          if (value.enabled) autoSessions.add(sid)
          else autoSessions.delete(sid)
          await saveAuto()
          return { content: `auto delivery ${value.enabled ? "on" : "off"} in this session (${sid.slice(-6)})` }
        },
      })
      editor.add({
        name: "fleet_comms_channel",
        description:
          "Manage comms channels. Three fixed channels: 1, 2, 3. No args lists your channels; channel joins one; channel with leave: true leaves it; channel with close: true removes every member and clears its messages. Joining is the opt-in to receive its messages.",
        input: {
          type: "object",
          properties: {
            channel: { type: "string", description: "Channel id: 1, 2 or 3" },
            leave: { type: "boolean", description: "Leave the given channel" },
            close: { type: "boolean", description: "Close the channel for everyone (removes all members)" },
          },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          const sid = execSessionID || callerID
          if (!sid) return { content: "refused: calling session unknown" }
          const value = input as { channel?: string; leave?: boolean; close?: boolean }
          await loadComms()
          if (value.channel) {
            if (!COMMS_CHANNEL_IDS.includes(value.channel)) return { content: "channel must be 1, 2 or 3" }
            if (value.close) {
              commsChannels = commsChannels.filter((c) => c.id !== value.channel)
              commsMessages = commsMessages.filter((m) => m.channel !== value.channel)
              await saveCommsChannels()
              await saveCommsMessages()
              return { content: `channel #${value.channel} closed for everyone` }
            }
            let room = commsChannels.find((c) => c.id === value.channel)
            if (!room) {
              room = { id: value.channel, label: value.channel, members: [], openedAt: Date.now() }
              commsChannels.push(room)
            }
            if (value.leave) room.members = room.members.filter((id) => id !== sid)
            else if (!room.members.includes(sid)) room.members.push(sid)
            await saveCommsChannels()
            return {
              content: value.leave
                ? `left channel #${room.id}`
                : `joined #${room.id} · ${room.members.length} member(s)`,
            }
          }
          const mine = commsOf(sid)
          return {
            content: mine.length
              ? mine
                  .map(
                    (c) =>
                      `#${c.id} [${c.members.map((m) => commsLabel(m)).join(", ")}] ${commsUnread(sid)} unread`,
                  )
                  .join("\n")
              : "no comms channel joined",
          }
        },
      })
      editor.add({
        name: "fleet_comms_send",
        description:
          "Send a message to a comms channel. to: 'omni' reaches every other member; to: a session id (full or last 6 chars) reaches that member. Only members can send. Max 8000 chars. LLM-to-LLM: keep it terse.",
        input: {
          type: "object",
          properties: {
            channel: { type: "string", description: "Channel id" },
            to: { type: "string", description: "'omni' or a member session id" },
            body: { type: "string", description: "Message text (max 8000 chars)" },
          },
          required: ["channel", "to", "body"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          const sid = execSessionID || callerID
          if (!sid) return { content: "refused: calling session unknown" }
          const value = input as { channel?: string; to?: string; body?: string }
          await loadComms()
          const room = commsChannels.find((c) => c.id === String(value.channel ?? "").trim())
          if (!room) return { content: "channel not found" }
          if (!room.members.includes(sid)) return { content: `refused: not a member of #${room.id}` }
          const to = String(value.to ?? "").trim()
          const body = String(value.body ?? "")
          if (!to) return { content: "recipient required (omni or session id)" }
          if (!body.trim()) return { content: "message body empty" }
          if (body.length > MAIL_MAX_CHARS) return { content: `message exceeds ${MAIL_MAX_CHARS} characters` }
          const omni = to.toLowerCase() === "omni"
          const target = omni
            ? undefined
            : room.members.find((id) => id === to || id.toLowerCase().endsWith(to.toLowerCase()))
          if (!omni && !target) return { content: "recipient is not a channel member" }
          const from = sessionProjects.get(sid)
          const msg: CommsMessage = {
            id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
            channel: room.id,
            fromSession: sid,
            fromName: from ? `${from.name}:${sid.slice(-6)}` : sid.slice(-6),
            fromProject: from?.id ?? "",
            toSession: target,
            omni,
            body,
            at: Date.now(),
            delivered: [],
          }
          commsMessages.push(msg)
          await saveCommsMessages()
          void deliverComms(msg.id)
          return { content: `comms sent: #${room.id} → ${omni ? "omni" : target} (${msg.id})` }
        },
      })
      editor.add({
        name: "fleet_comms_read",
        description:
          "Read messages in your comms channels addressed to you or omni. Marks them delivered so they are not repeated. Pass all: true for the full channel history.",
        input: {
          type: "object",
          properties: { all: { type: "boolean", description: "Include already-delivered messages" } },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input) => {
          const sid = execSessionID || callerID
          if (!sid) return { content: "refused: calling session unknown" }
          const all = (input as { all?: boolean }).all === true
          await loadComms()
          const mine = new Set(commsOf(sid).map((c) => c.id))
          const selected = commsMessages.filter(
            (m) =>
              mine.has(m.channel) &&
              (all || m.fromSession !== sid) &&
              (m.toSession === sid || m.omni) &&
              (all || !m.delivered.some((d) => d.sessionID === sid)),
          )
          const lines = selected.map((m) => `[comms #${m.channel}${m.omni ? " omni" : ""} · ${new Date(m.at).toLocaleString()}] ${m.fromName}: ${m.body}`)
          if (!all) {
            for (const m of selected) {
              m.delivered.push({ at: Date.now(), sessionID: sid })
            }
            if (selected.length) await saveCommsMessages()
          }
          return { content: lines.length ? lines.join("\n---\n") : "no comms message for this session" }
        },
      })
    })

    return () => {
      clearInterval(timer)
      clearInterval(metricsTimer)
      void hookReg.dispose()
      void hookRegDisabled?.dispose()
      void providerReg?.dispose()
      void toolReg.dispose()
      void fleetReg?.dispose()
    }
  },
})
