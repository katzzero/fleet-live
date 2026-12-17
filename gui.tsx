/// <reference types="vite/client" />
import { Command, Panel, Plugin, Slot, Style } from "@opencode/plugin/gui"
import { Fleet, type Comms, type CommsChannel, type CommsMessage, type Letter, type Snapshot } from "./rpc"
import { For, Show, createSignal, onCleanup } from "solid-js"
import css from "./gui.css?inline"

type Host = Snapshot["hosts"][number]
type Agent = Snapshot["agents"][number]

const short = (id: string) => id.slice(-6)

const clock = (ts: number) => (ts ? new Date(ts).toLocaleTimeString() : "--:--:--")

const shortModel = (raw: string) => {
  const tag = raw.split("@")[0]!.split("/").pop()!
  const [name = "", variant = ""] = tag.split(":")
  const base = name.split(/[-._]/)[0]!.replace(/\d+$/, "").slice(0, 8) || "?"
  const size = variant.match(/^\d+(?:[.,]\d+)?b/i)?.[0] ?? variant.match(/^e\d+b/i)?.[0] ?? ""
  return size ? `${base}${/^e/i.test(size) ? " " : ""}${size}` : base
}

const tone = (h: Host) => (!h.ok ? "fl-off" : h.models.length ? "fl-on" : "fl-idle")

function HostCells(props: { hosts: Host[]; disabled?: string[]; onToggle?: (h: Host) => void; wrap?: boolean; limit?: number }) {
  const blocked = (h: Host) => (props.disabled ?? []).includes(h.provider)
  const state = (h: Host) => (blocked(h) ? "fl-blocked" : tone(h))
  const shown = () => (props.limit ? props.hosts.slice(0, props.limit) : props.hosts)
  const extra = () => Math.max(0, props.hosts.length - shown().length)
  return (
    <div class={`fl-hosts${props.wrap ? " fl-hosts-wrap" : ""}`}>
      <For each={shown()}>
        {(h) => (
          <div class="fl-host" title={`${h.label} · ${h.provider} · ${h.models.length} model(s) · ${h.sessions.length} session(s)${blocked(h) ? " · DISABLED" : ""}`}>
            <div class="fl-host-top">
              <span class="fl-label">{h.label}</span>
              <span class={`fl-model ${state(h)}`}>{blocked(h) ? "disabled" : h.models.length ? shortModel(h.models[0]!) : h.ok ? "free" : "offline"}</span>
              <Show when={props.onToggle !== undefined}>
                <button
                  type="button"
                  class={`fl-toggle ${blocked(h) ? "fl-toggle-off" : "fl-toggle-on"}`}
                  title={blocked(h) ? `Enable ${h.label}` : `Disable ${h.label}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    props.onToggle?.(h)
                  }}
                >
                  {blocked(h) ? "off" : "on"}
                </button>
              </Show>
            </div>
            <span class={`fl-models ${state(h)}`} title={`${h.models.length} resident model(s)`}>{h.models.length}</span>
          </div>
        )}
      </For>
      <Show when={extra() > 0}>
        <span
          class="fl-more"
          title={props.hosts.slice(props.limit).map((h) => `${h.label}: ${h.models.length} model(s)`).join(" · ")}
        >
          +{extra()}
        </span>
      </Show>
    </div>
  )
}

function AgentRows(props: { agents: Agent[] }) {
  return (
    <Show when={props.agents.length} fallback={<div class="fl-empty">no active agent</div>}>
      <For each={props.agents}>
        {(a) => (
          <div class="fl-agent">
            <span class="fl-name" title={a.id}>
              {a.id}
            </span>
            <span class="fl-meta">{a.sessions.length} session{String(a.sessions.length) === "1" ? "" : "s"}</span>
          </div>
        )}
      </For>
    </Show>
  )
}

const compact = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)}K` : String(n)

type Tokens = Snapshot["tokens"]
type ProjectTokens = Tokens["projects"][number]

function TokenView(props: { tokens: Tokens }) {
  const t = () => props.tokens
  const max = () => Math.max(1, ...t().projects.map((p) => p.input + p.output))
  const width = (p: ProjectTokens) => `${Math.round(((p.input + p.output) / max()) * 100)}%`
  return (
    <Show
      when={t().projects.length}
      fallback={
        <div class="fl-empty">
          new {compact(t().total.input)} · visible {compact(t().total.output)} · reasoning {compact(t().total.reasoning)} · cache-read {compact(t().total.cacheRead)}
        </div>
      }
    >
      <div class="fl-tok-total">
        <span>total</span>
        <span class="fl-meta">
          new {compact(t().total.input)} · visible {compact(t().total.output)} · reasoning {compact(t().total.reasoning)} · cache-read {compact(t().total.cacheRead)}
        </span>
      </div>
      <For each={t().projects}>
        {(p) => (
          <div class="fl-tok-row" title={`${p.id} · new ${p.input.toLocaleString()} · visible ${p.output.toLocaleString()} · reasoning ${p.reasoning.toLocaleString()} · cache-read ${p.cacheRead.toLocaleString()}`}>
            <div class="fl-tok-line">
              <span class="fl-tok-name">{p.name}</span>
              <span class="fl-meta">{compact(p.input + p.output)}</span>
            </div>
            <div class="fl-track">
              <div class="fl-fill fl-tok-fill" style={{ width: width(p) }} />
            </div>
          </div>
        )}
      </For>
    </Show>
  )
}

function PrefRows(props: { prefs: Snapshot["prefs"] }) {
  return (
    <Show when={props.prefs.length} fallback={<div class="fl-empty">no preference declared</div>}>
      <For each={props.prefs}>
        {(p) => (
          <div class="fl-pref">
            <span class="fl-pref-server">{p.server}</span>
            <span class="fl-pref-arrow">→</span>
            <span class="fl-pref-project">{p.project}</span>
            <span class="fl-meta">{p.ttl}</span>
          </div>
        )}
      </For>
    </Show>
  )
}

function MailView(props: {
  letters: Letter[]
  autoOn: boolean
  onToggleAuto: () => void
  myPending: number
  onReadAll: () => void
  onOpen: (id: string) => void
}) {
  const pending = () => props.letters.filter((l) => !l.read)
  return (
    <div class="fl-section">
      <div class="fl-heading">
        <span>pending mail</span>
        <span class="fl-mail-head-right">
          <Show when={props.myPending > 0}>
            <button
              type="button"
              class="fl-mail-read"
              title={`Inject ${props.myPending} pending letter(s) into this session, in order of receipt`}
              onClick={props.onReadAll}
            >
              ✉ read {props.myPending}
            </button>
          </Show>
          <button
            type="button"
            class={`fl-mail-toggle${props.autoOn ? " fl-mail-toggle-on" : ""}`}
            title={props.autoOn ? "Auto delivery on in this session — click to turn off" : "Off — letters stay pending; click to turn on"}
            onClick={props.onToggleAuto}
          >
            auto {props.autoOn ? "on" : "off"}
          </button>
          <span class="fl-meta">{pending().length}</span>
        </span>
      </div>
      <Show when={pending().length} fallback={<div class="fl-empty">no pending letter</div>}>
        <div class="fl-mail-list">
          <For each={pending()}>
            {(l) => (
              <button
                type="button"
                class="fl-mail-line"
                title={`${clock(l.at)} · ${l.body.slice(0, 160)}`}
                onClick={() => props.onOpen(l.id)}
              >
                <span class="fl-mail-name">{l.fromName}</span>
                <span class="fl-meta">({short(l.from)})</span>
                <span class="fl-mail-arrow">→</span>
                <span class="fl-mail-name">{l.toName}</span>
                <span class="fl-meta">({l.toSession ? `ses ${short(l.toSession)}` : short(l.to)})</span>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}

function CommsView(props: {
  channels: CommsChannel[]
  messages: CommsMessage[]
  sessionID: string
  onToggle: (id: string, enabled: boolean) => void
  onClose: (id: string) => void
}) {
  const ids = ["1", "2", "3"]
  const room = (id: string) => props.channels.find((c) => c.id === id)
  const joined = (id: string) => !!room(id)?.members.includes(props.sessionID)
  const unread = (id: string) =>
    props.messages.filter(
      (m) =>
        m.channel === id &&
        m.fromSession !== props.sessionID &&
        !m.delivered.some((d) => d.sessionID === props.sessionID) &&
        (m.toSession === props.sessionID || m.omni),
    ).length
  return (
    <div class="fl-section">
      <div class="fl-heading">
        <span>comms</span>
        <span class="fl-meta">{ids.filter(joined).length}/3</span>
      </div>
      <For each={ids}>
        {(id) => (
          <div class="fl-comms-row">
            <button
              type="button"
              class={`fl-comms-btn${joined(id) ? " fl-comms-btn-on" : ""}`}
              title={joined(id) ? `Leave channel ${id}` : `Join channel ${id}`}
              onClick={() => props.onToggle(id, !joined(id))}
            >
              {id}
            </button>
            <span class="fl-meta">
              {room(id)?.members.length ?? 0} member(s)
              <Show when={joined(id) && unread(id) > 0}> · {unread(id)} unread</Show>
            </span>
            <Show when={(room(id)?.members.length ?? 0) > 0}>
              <button
                type="button"
                class="fl-comms-x"
                title={`Close channel ${id} for everyone`}
                onClick={() => props.onClose(id)}
              >
                ✕
              </button>
            </Show>
          </div>
        )}
      </For>
    </div>
  )
}

function MailTab(props: { snap: () => Snapshot | undefined; id: () => string }) {
  const letter = () => props.snap()?.letters.find((l) => l.id === props.id())
  return (
    <Show when={letter()} fallback={<div class="fl-empty">letter not found</div>}>
      {(l) => (
        <div class="fl-mail-doc">
          <div class="fl-mail-doc-head">
            <span class="fl-mail-route">
              <span class="fl-meta">from</span> <span class="fl-mail-name">{l().fromName}</span>{" "}
              <span class="fl-meta">({l().from})</span>
              <span class="fl-mail-arrow">→</span>
              <span class="fl-meta">to</span> <span class="fl-mail-name">{l().toName}</span>{" "}
              <span class="fl-meta">({l().to})</span>
            </span>
            <span class="fl-meta">{new Date(l().at).toLocaleString()}</span>
          </div>
          <div class="fl-mail-doc-body">{l().body}</div>
        </div>
      )}
    </Show>
  )
}

function FleetView(props: {
  snap: () => Snapshot | undefined
  onToggle: (h: Host) => void
  onOpenMail: (id: string) => void
  autoOn: boolean
  onToggleAuto: () => void
  myPending: number
  onReadAll: () => void
  sessionID: string
  comms: Comms
  onCommsToggle: (id: string, enabled: boolean) => void
  onCommsClose: (id: string) => void
}) {
  const s = () => props.snap()
  const active = () => s()?.hosts.filter((h) => h.ok && h.models.length).length ?? 0
  return (
    <div class="fl-view">
      <div class="fl-heading">
        <span>fleet live</span>
        <span class="fl-meta">{clock(s()?.updated ?? 0)}</span>
      </div>

      <div class="fl-section">
        <div class="fl-heading">
          <span>servers</span>
          <span class="fl-meta">
            {active()}/{s()?.hosts.length ?? 0} with model{(s()?.disabled.length ?? 0) ? ` · ${s()!.disabled.length} disabled` : ""}
          </span>
        </div>
        <HostCells hosts={s()?.hosts ?? []} disabled={s()?.disabled ?? []} onToggle={props.onToggle} wrap />
      </div>

      <div class="fl-section">
        <div class="fl-heading">
          <span>agents in session</span>
          <span class="fl-meta">{s()?.agents.length ?? 0}</span>
        </div>
        <AgentRows agents={s()?.agents ?? []} />
      </div>

      <MailView
        letters={s()?.letters ?? []}
        autoOn={props.autoOn}
        onToggleAuto={props.onToggleAuto}
        myPending={props.myPending}
        onReadAll={props.onReadAll}
        onOpen={props.onOpenMail}
      />

      <CommsView
        channels={props.comms.channels}
        messages={props.comms.messages}
        sessionID={props.sessionID}
        onToggle={props.onCommsToggle}
        onClose={props.onCommsClose}
      />

      <div class="fl-section">
        <div class="fl-heading">
          <span>tokens by project</span>
          <span class="fl-meta">{s()?.tokens.projects.length ?? 0}</span>
        </div>
        <TokenView tokens={s()?.tokens ?? { total: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, projects: [] }} />
      </div>

      <div class="fl-section">
        <div class="fl-heading">
          <span>project preferences</span>
          <span class="fl-meta">{s()?.prefs.length ?? 0}</span>
        </div>
        <PrefRows prefs={s()?.prefs ?? []} />
      </div>

      <div class="fl-hint">auto-refresh every 3 s · source: /api/ps + local sessions · mail: plugin storage</div>
    </div>
  )
}

export default Plugin.define({
  setup(ctx) {
    ctx.add(Style, css)

    const [snap, setSnap] = createSignal<Snapshot | undefined>(undefined)
    const rpc = ctx.client.rpc(Fleet)
    let stopped = false

    const refresh = async () => {
      try {
        const value = (await rpc.snapshot({})) as Snapshot
        if (!stopped) setSnap(() => value)
      } catch {}
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 3_000)
    onCleanup(() => {
      stopped = true
      clearInterval(timer)
    })
    try {
      rpc.events.on("updated", () => void refresh())
    } catch {}

    const toggle = async (h: Host) => {
      try {
        const enabled = !(snap()?.disabled ?? []).includes(h.provider)
        await rpc.setServer({ server: h.provider, enabled })
        await refresh()
      } catch {}
    }

    const pendingCount = () => (snap()?.letters ?? []).filter((l) => !l.read).length
    const autoSession = () => ctx.sessions.current()?.id ?? ""
    const autoOn = () => {
      const id = autoSession()
      return !!id && (snap()?.auto.includes(id) ?? false)
    }
    const toggleAuto = async () => {
      const id = autoSession()
      if (!id) return
      try {
        await rpc.mailAuto({ sessionID: id, enabled: !autoOn() })
        await refresh()
      } catch {}
    }
    const myPending = () => {
      const p = ctx.sessions.current()?.project
      const sid = autoSession()
      if (!p || !sid) return 0
      const id = String(p.id)
      const name = String(p.name ?? "")
      return (snap()?.letters ?? []).filter(
        (l) =>
          !l.read &&
          !(l.delivered ?? []).some((d) => d.sessionID === sid) &&
          (l.toSession ? l.toSession === sid : l.to === id || l.toName.toLowerCase() === name.toLowerCase()),
      ).length
    }
    const readAll = async () => {
      const id = autoSession()
      if (!id) return
      try {
        await rpc.mailDeliver({ sessionID: id })
        await refresh()
      } catch {}
    }
    const commsToggle = async (id: string, enabled: boolean) => {
      const sessionID = autoSession()
      if (!sessionID) return
      try {
        await rpc.commsChannel({ sessionID, channel: id, leave: !enabled })
        await refresh()
      } catch {}
    }
    const commsClose = async (id: string) => {
      const sessionID = autoSession()
      if (!sessionID) return
      try {
        await rpc.commsChannel({ sessionID, channel: id, close: true })
        await refresh()
      } catch {}
    }
    const openMail = (id: string) => {
      const session = ctx.sessions.current() ?? ctx.sessions.list()[0]
      if (!session) return
      ctx.layout.open(`${ctx.id}:mail:${id}`, session, { background: true })
    }

    const open = () => {
      const session = ctx.sessions.current() ?? ctx.sessions.list()[0]
      if (session) ctx.layout.open(`${ctx.id}:fleet`, session, { background: true })
    }

    ctx.add(Slot, {
      at: "window.bottom",
      render: () => (
        <div class="fl-bar" onClick={open} title="Click to open the fleet panel">
          <span class="fl-title">FLEET</span>
          <HostCells hosts={snap()?.hosts ?? []} disabled={snap()?.disabled ?? []} limit={6} />
          <Show when={(snap()?.prefs.length ?? 0) > 0}>
            <span class="fl-prefbar">
              {snap()!.prefs.map((p) => `${p.server}=${p.project}`).join(" | ")}
            </span>
          </Show>
          <Show when={snap()?.tokens}>
            <span class="fl-tokbar" title="tokens: new (non-cached) + visible — cache-read excluded">
              {compact(snap()!.tokens.total.input + snap()!.tokens.total.output)}
            </span>
          </Show>
          <Show when={pendingCount() > 0}>
            <span class="fl-mailbar" title="pending letters between projects">✉ {pendingCount()}</span>
          </Show>
          <span class="fl-meta">{snap()?.agents.length ?? 0} ag</span>
          <span class="fl-clock">{clock(snap()?.updated ?? 0)}</span>
        </div>
      ),
    })

    ctx.add(Command, {
      id: "open",
      title: "Fleet: live status",
      description: "Agents in session and resident models on configured servers",
      keywords: "fleet agents servers models",
      section: "general",
      slash: { name: "fleet" },
      run: open,
    })

    ctx.add(Panel, {
      id: "fleet",
      region: "side",
      wide: true,
      list: (input) =>
        input.open.includes("fleet")
          ? [
              {
                id: "fleet",
                title: "Fleet",
                closable: "hover",
                fallback: true,
              },
            ]
          : [],
      render: () => (
        <FleetView
          snap={snap}
          onToggle={toggle}
          onOpenMail={openMail}
          autoOn={autoOn()}
          onToggleAuto={() => void toggleAuto()}
          myPending={myPending()}
          onReadAll={() => void readAll()}
          sessionID={autoSession()}
          comms={snap()?.comms ?? { channels: [], messages: [] }}
          onCommsToggle={(id, enabled) => void commsToggle(id, enabled)}
          onCommsClose={(id) => void commsClose(id)}
        />
      ),
    })

    ctx.add(Panel, {
      id: "mail",
      region: "side",
      width: "narrow",
      list: (input) =>
        input.open
          .filter((id) => id.startsWith("mail:"))
          .map((id) => {
            const letter = snap()?.letters.find((l) => l.id === id.slice(5))
            return { id, title: letter ? `${letter.fromName} → ${letter.toName}` : "letter", closable: "hover" as const }
          }),
      render: (props) => <MailTab snap={snap} id={() => props.tab.id.slice(5)} />,
    })
  },
})
