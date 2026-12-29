const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const CHANNELS = ["1", "2", "3"]
const SERIES = [
  "avatar-orange",
  "avatar-cyan",
  "avatar-green",
  "avatar-red",
  "avatar-pink",
  "avatar-blue",
  "avatar-purple",
  "avatar-yellow",
]

const short = (id) => String(id || "").slice(-6)
const clock = (ts) => (ts ? new Date(ts).toLocaleTimeString() : "--:--:--")
const compact = (n) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)}K` : String(n ?? 0)
const modelLabel = (m) => {
  if (!m || !m.name) return ""
  const base = String(m.name).split("/").pop().split(":")[0]
  const k = m.ctx ? ` ${Math.round(Number(m.ctx) / 1024)}K` : ""
  const g = m.size ? ` ${Math.round(Number(m.size) / 1e9)}G` : ""
  return `${base}${k}${g}`
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Dialog = ctx.GetService("Dialog")
  const Layout = ctx.GetService("Layout")
  const changed = ctx.CreateSignal()

  let snap
  let error
  let selected = ""

  const unwrap = (res) => {
    if (!res || !res.ok) return undefined
    const raw = res.json
    return raw && typeof raw === "object" && raw.output && typeof raw.output === "object" ? raw.output : raw
  }
  const rpc = async (method, input) => unwrap(await Server.RpcAsync("fleet-live", method, input ?? {}))

  const refresh = () =>
    task.spawn(async () => {
      try {
        const next = await rpc("snapshot")
        if (next) {
          snap = next
          error = undefined
        }
      } catch (err) {
        error = err && err.message ? err.message : String(err)
      }
      changed.Fire()
    })

  refresh()
  setInterval(refresh, 3000)

  const version = () => changed.Version()
  const openPanel = () => Layout.OpenPanel("fleet")
  const togglePanel = () => Layout.TogglePanel("fleet")

  // ---- data helpers -------------------------------------------------------

  const disabled = () => (snap && snap.disabled) || []
  const hostState = (h) => {
    if (disabled().includes(h.provider)) return { color: "text-muted", label: "off", models: [] }
    if (!h.ok) return { color: "status-danger", label: "offline", models: [] }
    if (!h.models.length) return { color: "status-warning", label: "free", models: [] }
    if (h.models.length > 1) return { color: "status-danger", label: "overloaded", models: h.models }
    return { color: "status-info", label: modelLabel(h.models[0]), models: h.models }
  }
  const dot = (color) => ui.text("●", { size: 9, color })
  const mySession = (sessionId) => sessionId || ""
  const myProject = (sessionId) => {
    const row = (snap?.sessionProjects ?? []).find((x) => x.session === mySession(sessionId))
    return row ? { id: row.project, name: row.name } : undefined
  }
  const mine = (letter, sessionId) => {
    const project = myProject(sessionId)
    if (!project) return false
    if (letter.toSession) return letter.toSession === sessionId
    return letter.to === project.id || String(letter.toName).toLowerCase() === project.name.toLowerCase()
  }
  const myPending = (sessionId) =>
    (snap?.letters ?? []).filter(
      (l) =>
        !l.read &&
        !(l.delivered ?? []).some((d) => d.sessionID === sessionId) &&
        mine(l, sessionId),
    ).length
  const commsUnread = (channelId, sessionId) =>
    (snap?.comms.messages ?? []).filter(
      (m) =>
        m.channel === channelId &&
        m.fromSession !== sessionId &&
        !m.delivered.some((d) => d.sessionID === sessionId) &&
        (m.toSession === sessionId || m.omni),
    ).length

  // ---- actions (RPC) ------------------------------------------------------

  const act = (method, input) =>
    task.spawn(async () => {
      await rpc(method, input)
      refresh()
    })
  let lastMetricsPing = 0
  const pingMetrics = (force, active) => {
    const now = Date.now()
    const gap = active ? 15_000 : 600_000
    if (!force && now - lastMetricsPing < gap) return
    lastMetricsPing = now
    task.spawn(async () => {
      await rpc("metrics", { active: true })
    })
  }
  const stopMetrics = () => {
    lastMetricsPing = 0
    task.spawn(async () => {
      await rpc("metrics", { active: false })
    })
  }
  const toggleServer = (h) => act("setServer", { server: h.provider, enabled: disabled().includes(h.provider) })
  const toggleAuto = (sessionId) =>
    act("mailAuto", { sessionID: sessionId, enabled: !(snap?.auto ?? []).includes(sessionId) })
  const readAll = (sessionId) => act("mailDeliver", { sessionID: sessionId })
  const toggleChannel = (sessionId, id, leave) => act("commsChannel", { sessionID: sessionId, channel: id, leave })
  const closeChannel = (sessionId, id) => act("commsChannel", { sessionID: sessionId, channel: id, close: true })

  const openLetter = (id) => {
    selected = id
    Dialog.Open("letter")
  }

  // ---- shared pieces ------------------------------------------------------

  const heading = (title, meta) =>
    ui.row({ justify: "between", align: "center" }, [
      ui.text(title.toUpperCase(), { size: 10, weight: "semibold", color: "text-weak" }),
      meta ? ui.text(meta, { size: 10, color: "text-faint" }) : null,
    ])

  const section = (title, meta, rows) => ui.col({ gap: 8 }, [heading(title, meta), ...rows])

  const chip = (view, label, active, onPress) =>
    ui.row(
      {
        align: "center",
        px: 8,
        py: 3,
        radius: 999,
        border: active ? "status-warning" : "border-weak",
        fill: active ? "status-warning-bg" : undefined,
        hover: active ? undefined : "surface-hover",
        cursor: "pointer",
        onPress: view.Handler(onPress),
      },
      [
        ui.text(label, {
          size: 11,
          weight: active ? "semibold" : "regular",
          color: active ? "status-warning" : "text-weak",
        }),
      ],
    )

  const serverRow = (view, h) => {
    const state = hostState(h)
    const multiple = state.models.length > 1
    const modelBits = state.models.length
      ? state.models.flatMap((m, i) => [
          i ? ui.text("·", { size: 11, color: "text-weaker" }) : null,
          ui.text(modelLabel(m), {
            size: 11,
            color: multiple ? "status-danger" : "text-weak",
            truncate: true,
          }),
        ])
      : [ui.text(state.label, { size: 11, color: "text-weak", truncate: true })]
    const met = (snap?.metrics?.hosts ?? []).find((m) => m.provider === h.provider)
    const stale = met ? Date.now() - met.at > 30000 : false
    const ours = h.models.reduce((n, m) => n + (m.size || 0), 0)
    const metricLine =
      snap?.metrics?.enabled && met
        ? ui.row({ gap: 8, wrap: true, pl: 15 }, [
            ui.text(`cpu ${met.cpu}%`, { size: 10, color: stale ? "text-weaker" : "text-weak" }),
            ui.text(`gpu ${met.gpu}%`, { size: 10, color: stale ? "text-weaker" : "text-weak" }),
            ui.text(`mem ${met.memUsed}/${met.memTotal}G`, { size: 10, color: stale ? "text-weaker" : "text-weak" }),
            met.memPressurePct >= 0
              ? ui.text(`pressure ${met.memPressurePct}%`, {
                  size: 10,
                  color: stale
                    ? "text-weaker"
                    : met.memPressurePct <= 50
                      ? "status-success"
                      : met.memPressurePct <= 80
                        ? "status-warning"
                        : "status-danger",
                })
              : null,
            ours ? ui.text(`ours ${Math.round(ours / 1e9)}G`, { size: 10, color: "status-info" }) : null,
            met.who.length
              ? ui.text(`who ${met.who.join(", ")}`, { size: 10, color: stale ? "text-weaker" : "text-weak", truncate: true })
              : null,
          ])
        : null
    return ui.col({ gap: 3 }, [
      ui.row({ justify: "between", align: "center", gap: 8 }, [
        ui.row({ align: "center", gap: 6, grow: 1, shrink: true, wrap: true }, [
          dot(state.color),
          ui.text(h.label, { weight: "semibold" }),
          ...modelBits,
        ]),
        ui.switch({
          checked: !disabled().includes(h.provider),
          onChange: view.Handler(() => toggleServer(h)),
        }),
      ]),
      metricLine,
    ])
  }

  const mailLine = (view, l) =>
    ui.box(
      {
        onPress: view.Handler(() => openLetter(l.id)),
        hover: "surface-hover",
        radius: 4,
        px: 6,
        py: 4,
      },
      [
        ui.row({ align: "center", gap: 5 }, [
          ui.text(l.fromName, { size: 11, weight: "semibold", truncate: true }),
          ui.text("→", { size: 11, color: "text-weak" }),
          ui.text(l.toName, { size: 11, truncate: true }),
          ui.text(l.toSession ? `ses ${short(l.toSession)}` : short(l.to), { size: 10, color: "text-faint" }),
        ]),
      ],
    )

  const tokenBar = () => {
    const projects = snap?.tokens.projects ?? []
    if (!projects.length) return ui.text("no tokens yet", { size: 11, color: "text-weak" })
    return ui.col({ gap: 6 }, [
      ui.row({ gap: 2, h: 8, w: "full" }, projects.map((p, i) =>
        ui.box({ grow: Math.max(1, p.input + p.output), fill: SERIES[i % SERIES.length], radius: 2 }),
      )),
      ...projects.slice(0, 6).map((p, i) =>
        ui.row({ align: "center", gap: 6 }, [
          dot(SERIES[i % SERIES.length]),
          ui.text(p.name, { size: 11, truncate: true, grow: 1 }),
          ui.text(compact(p.input + p.output), { size: 11, color: "text-weak" }),
          ui.text(`cache ${compact(p.cacheRead)}`, { size: 10, color: "text-faint" }),
        ]),
      ),
    ])
  }

  // ---- floating pill (window overlay) -------------------------------------

  ctx.AddSlot({
    id: "pill",
    at: "window.overlay",
    render: (view) =>
      view.Memo("pill", version(), () => {
        const hosts = snap?.hosts ?? []
        const pending = (snap?.letters ?? []).filter((l) => !l.read).length
        const total = snap?.tokens.total ?? { input: 0, output: 0 }
        return ui.row({ justify: "end", align: "end", pad: 10 }, [
          ui.row(
            {
              align: "center",
              gap: 7,
              px: 10,
              py: 4,
              fill: "surface-1",
              border: "border-weak",
              radius: 999,
              cursor: "pointer",
              hover: "surface-hover",
              onPress: view.Handler(openPanel),
            },
            [
              ui.text("FLEET", { size: 9, weight: "bold", color: "text-weak" }),
              ...hosts.map((h) => dot(hostState(h).color)),
              pending ? ui.text(`✉${pending}`, { size: 10, weight: "semibold", color: "status-warning" }) : null,
              ui.text(compact(total.input + total.output), { size: 10, color: "text-weak" }),
              error ? dot("status-danger") : null,
            ],
          ),
        ])
      }),
  })

  // ---- side panel ---------------------------------------------------------

  ctx.AddPanel({
    id: "fleet",
    title: "Fleet",
    description: "Servers, mail, comms and tokens",
    icon: "server",
    wide: true,
    fallback: true,
    mobile: { title: "Fleet", order: 10, kind: "tab" },
    onFocus: () => {
      pingMetrics(true, true)
    },
    onClose: () => {
      stopMetrics()
    },
    render: (view, props) =>
      view.Memo("panel", `${version()}:${props.sessionId}`, () => {
        if (!snap) return ui.col({ pad: 12, gap: 8 }, [ui.text(error || "loading…", { size: 12, color: error ? "status-danger" : "text-weak" })])
        const sid = props.sessionId
        pingMetrics(false, props.active)
        const active = (snap.hosts ?? []).filter((h) => h.ok && h.models.length).length
        const pending = (snap.letters ?? []).filter((l) => !l.read)
        const autoOn = (snap.auto ?? []).includes(sid)
        const rows = []

        rows.push(
          ui.row({ justify: "between", align: "center" }, [
            ui.text("fleet live", { size: 12, weight: "semibold" }),
            ui.text(clock(snap.updated), { size: 10, color: "text-faint" }),
          ]),
        )

        rows.push(
          section("servers", `${active}/${snap.hosts.length} with model`, [
            ui.row({ gap: 6, align: "center" }, [
              chip(view, `metrics ${snap?.metrics?.enabled ? "on" : "off"}`, !!snap?.metrics?.enabled, () =>
                act("metrics", { enabled: !snap?.metrics?.enabled }),
              ),
              ui.text("ssh: cpu · gpu · mem · who · 10 s while open", { size: 10, color: "text-weaker", truncate: true }),
            ]),
            ...(snap.hosts ?? []).map((h) => serverRow(view, h)),
          ]),
        )

        rows.push(
          section(
            "mail",
            `${pending.length} pending`,
            [
              ...(pending.length ? pending.slice(0, 8).map((l) => mailLine(view, l)) : [ui.text("no pending letter", { size: 11, color: "text-weak" })]),
              ui.row({ gap: 6 }, [
                myPending(sid) > 0
                  ? ui.button({
                      text: `✉ read ${myPending(sid)}`,
                      size: "small",
                      variant: "outline",
                      onPress: view.Handler(() => readAll(sid)),
                    })
                  : null,
                chip(view, `auto ${autoOn ? "on" : "off"}`, autoOn, () => toggleAuto(sid)),
              ]),
            ],
          ),
        )

        rows.push(
          section(
            "comms",
            CHANNELS.filter((id) => {
              const room = (snap.comms.channels ?? []).find((c) => c.id === id)
              return room && room.members.includes(sid)
            }).length + `/3 · ses ${short(sid)}`,
            CHANNELS.map((id) => {
              const room = (snap.comms.channels ?? []).find((c) => c.id === id)
              const joined = !!room && room.members.includes(sid)
              const unread = joined ? commsUnread(id, sid) : 0
              const names = room
                ? room.members
                    .map((m) => {
                      const p = (snap.sessionProjects ?? []).find((x) => x.session === m)
                      return p ? `${p.name}:${short(m)}` : short(m)
                    })
                    .join(", ")
                : ""
              return ui.row({ align: "center", gap: 6 }, [
                chip(view, joined ? `#${id} ✓` : `#${id}`, joined, () => toggleChannel(sid, id, joined)),
                ui.text(room && room.members.length ? names : "empty", {
                  size: 10,
                  color: joined ? "text-weak" : "text-weaker",
                  truncate: true,
                  grow: 1,
                }),
                unread ? ui.text(`${unread} unread`, { size: 10, color: "status-warning" }) : null,
                room && room.members.length
                  ? ui.button({
                      text: "✕",
                      size: "small",
                      variant: "ghost",
                      onPress: view.Handler(() => closeChannel(sid, id)),
                    })
                  : null,
              ])
            }),
          ),
        )

        rows.push(section("tokens", clock(snap.updated), [tokenBar()]))

        rows.push(
          section("preferences", String((snap.prefs ?? []).length), [
            (snap.prefs ?? []).length
              ? ui.row({ gap: 6, wrap: true }, (snap.prefs ?? []).map((p) => ui.pill({ text: `${p.server}=${p.project} ${p.ttl}` })))
              : ui.text("no preference declared", { size: 11, color: "text-weak" }),
          ]),
        )

        rows.push(ui.text("auto-refresh every 3 s · source: /api/ps + local sessions", { size: 10, color: "text-weaker" }))

        return ui.col({ pad: 12, gap: 16 }, rows)
      }),
  })

  // ---- letter dialog ------------------------------------------------------

  ctx.AddDialog({
    id: "letter",
    title: "Letter",
    size: "large",
    render: (view) =>
      view.Memo("letter", `${version()}:${selected}`, () => {
        const letter = (snap?.letters ?? []).find((l) => l.id === selected)
        if (!letter) return ui.text("letter not found", { size: 12, color: "text-weak" })
        return ui.col({ pad: 16, gap: 12 }, [
          ui.row({ gap: 6, wrap: true, align: "center" }, [
            ui.text(letter.fromName, { weight: "semibold" }),
            ui.text(`(${short(letter.from)})`, { size: 11, color: "text-weak" }),
            ui.text("→", { color: "text-weak" }),
            ui.text(letter.toName, { weight: "semibold" }),
            ui.text(`(${short(letter.to)})`, { size: 11, color: "text-weak" }),
            ui.text(new Date(letter.at).toLocaleString(), { size: 11, color: "text-weaker" }),
          ]),
          ui.text(letter.body, { wrap: true }),
        ])
      }),
  })

  // ---- entry points -------------------------------------------------------

  ctx.AddCommand({
    id: "open",
    title: "Fleet: live status",
    section: "general",
    slash: { name: "fleet" },
    run: openPanel,
  })

  ctx.AddComposerPill({
    id: "fleet",
    order: 10,
    show: () => ({ label: "Fleet", title: "Servers, mail, comms and tokens" }),
    run: togglePanel,
  })
})
