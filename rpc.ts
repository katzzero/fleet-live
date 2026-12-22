import { Rpc } from "@opencode/plugin/rpc"

/** Max characters per letter (~2k tokens). Enforced on the server, in the tool and in the GUI. */
export const MAIL_MAX_CHARS = 8_000

const session = {
  type: "object",
  properties: {
    id: { type: "string" },
    agent: { type: "string" },
    model: { type: "string" },
    provider: { type: "string" },
    age: { type: "number" },
    parentID: { type: "string" },
  },
  required: ["id", "agent", "model", "provider", "age", "parentID"],
  additionalProperties: false,
} as const

const agent = {
  type: "object",
  properties: {
    id: { type: "string" },
    sessions: { type: "array", items: { type: "string" } },
  },
  required: ["id", "sessions"],
  additionalProperties: false,
} as const

const cfg = {
  type: "object",
  properties: {
    id: { type: "string" },
    provider: { type: "string" },
    model: { type: "string" },
    params: { type: "string" },
    ctx: { type: "number" },
    host: { type: "string" },
  },
  required: ["id", "provider", "model", "params", "ctx", "host"],
  additionalProperties: false,
} as const

const pref = {
  type: "object",
  properties: {
    server: { type: "string" },
    project: { type: "string" },
    ttl: { type: "string" },
  },
  required: ["server", "project", "ttl"],
  additionalProperties: false,
} as const

const tokenCounts = {
  type: "object",
  properties: {
    input: { type: "number" },
    output: { type: "number" },
    reasoning: { type: "number" },
    cacheRead: { type: "number" },
    cacheWrite: { type: "number" },
  },
  required: ["input", "output", "reasoning", "cacheRead", "cacheWrite"],
  additionalProperties: false,
} as const

const projectTokens = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    input: { type: "number" },
    output: { type: "number" },
    reasoning: { type: "number" },
    cacheRead: { type: "number" },
    cacheWrite: { type: "number" },
  },
  required: ["id", "name", "input", "output", "reasoning", "cacheRead", "cacheWrite"],
  additionalProperties: false,
} as const

const tokens = {
  type: "object",
  properties: {
    total: tokenCounts,
    projects: { type: "array", items: projectTokens },
  },
  required: ["total", "projects"],
  additionalProperties: false,
} as const

const letter = {
  type: "object",
  properties: {
    id: { type: "string" },
    from: { type: "string" },
    fromName: { type: "string" },
    to: { type: "string" },
    toName: { type: "string" },
    body: { type: "string" },
    at: { type: "number" },
    read: { type: "boolean" },
    toSession: { type: "string" },
    delivered: {
      type: "array",
      items: {
        type: "object",
        properties: { at: { type: "number" }, sessionID: { type: "string" } },
        required: ["at", "sessionID"],
        additionalProperties: false,
      },
    },
  },
  required: ["id", "from", "fromName", "to", "toName", "body", "at", "read"],
  additionalProperties: false,
} as const

const commsChannel = {
  type: "object",
  properties: {
    id: { type: "string" },
    label: { type: "string" },
    members: { type: "array", items: { type: "string" } },
    openedAt: { type: "number" },
  },
  required: ["id", "label", "members", "openedAt"],
  additionalProperties: false,
} as const

const commsMessage = {
  type: "object",
  properties: {
    id: { type: "string" },
    channel: { type: "string" },
    fromSession: { type: "string" },
    fromName: { type: "string" },
    fromProject: { type: "string" },
    toSession: { type: "string" },
    omni: { type: "boolean" },
    body: { type: "string" },
    at: { type: "number" },
    delivered: {
      type: "array",
      items: {
        type: "object",
        properties: { at: { type: "number" }, sessionID: { type: "string" } },
        required: ["at", "sessionID"],
        additionalProperties: false,
      },
    },
  },
  required: ["id", "channel", "fromSession", "fromName", "fromProject", "body", "at", "delivered"],
  additionalProperties: false,
} as const

const comms = {
  type: "object",
  properties: {
    channels: { type: "array", items: commsChannel },
    messages: { type: "array", items: commsMessage },
  },
  required: ["channels", "messages"],
  additionalProperties: false,
} as const

const sessionProject = {
  type: "object",
  properties: {
    session: { type: "string" },
    project: { type: "string" },
    name: { type: "string" },
  },
  required: ["session", "project", "name"],
  additionalProperties: false,
} as const

const loadedModel = {
  type: "object",
  properties: {
    name: { type: "string" },
    ctx: { type: "number" },
    size: { type: "number" },
  },
  required: ["name", "ctx", "size"],
  additionalProperties: false,
} as const

const hostMetrics = {
  type: "object",
  properties: {
    provider: { type: "string" },
    at: { type: "number" },
    cpu: { type: "number" },
    gpu: { type: "number" },
    memUsed: { type: "number" },
    memTotal: { type: "number" },
    memPressurePct: { type: "number" },
    who: { type: "array", items: { type: "string" } },
  },
  required: ["provider", "at", "cpu", "gpu", "memUsed", "memTotal", "memPressurePct", "who"],
  additionalProperties: false,
} as const

const host = {
  type: "object",
  properties: {
    label: { type: "string" },
    provider: { type: "string" },
    ok: { type: "boolean" },
    models: { type: "array", items: loadedModel },
    sessions: { type: "array", items: { type: "string" } },
  },
  required: ["label", "provider", "ok", "models", "sessions"],
  additionalProperties: false,
} as const

export const Fleet = Rpc.define({
  id: "fleet-live",
  methods: {
    agentConfig: {
      input: {
        type: "object",
        properties: { agent: { type: "string" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { agents: { type: "array", items: cfg } },
        required: ["agents"],
        additionalProperties: false,
      },
    },
    snapshot: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          updated: { type: "number" },
          agents: { type: "array", items: agent },
          hosts: { type: "array", items: host },
          sessions: { type: "array", items: session },
          prefs: { type: "array", items: pref },
          disabled: { type: "array", items: { type: "string" } },
          tokens: tokens,
          letters: { type: "array", items: letter },
          auto: { type: "array", items: { type: "string" } },
          comms: comms,
          sessionProjects: { type: "array", items: sessionProject },
          metrics: {
            type: "object",
            properties: {
              enabled: { type: "boolean" },
              hosts: { type: "array", items: hostMetrics },
            },
            required: ["enabled", "hosts"],
            additionalProperties: false,
          },
        },
        required: ["updated", "agents", "hosts", "sessions", "prefs", "disabled", "tokens", "letters", "auto", "comms", "sessionProjects", "metrics"],
        additionalProperties: false,
      },
    },
    metrics: {
      input: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          active: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          active: { type: "boolean" },
        },
        required: ["enabled", "active"],
        additionalProperties: false,
      },
    },
    commsChannel: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          channel: { type: "string" },
          leave: { type: "boolean" },
          close: { type: "boolean" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          channel: commsChannel,
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    mailAuto: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          enabled: { type: "boolean" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          enabled: { type: "boolean" },
        },
        required: ["ok", "enabled"],
        additionalProperties: false,
      },
    },
    mailDeliver: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          count: { type: "number" },
        },
        required: ["ok", "count"],
        additionalProperties: false,
      },
    },
    setServer: {
      input: {
        type: "object",
        properties: {
          server: { type: "string" },
          enabled: { type: "boolean" },
        },
        required: ["server", "enabled"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          label: { type: "string" },
          enabled: { type: "boolean" },
        },
        required: ["ok", "label", "enabled"],
        additionalProperties: false,
      },
    },
  },
  events: {
    updated: {
      schema: {
        type: "object",
        properties: { updated: { type: "number" } },
        required: ["updated"],
        additionalProperties: false,
      },
    },
  },
})

export type Letter = {
  id: string
  from: string
  fromName: string
  to: string
  toName: string
  body: string
  at: number
  read: boolean
  toSession?: string
  delivered?: { at: number; sessionID: string }[]
}

export type CommsChannel = { id: string; label: string; members: string[]; openedAt: number }

export type CommsMessage = {
  id: string
  channel: string
  fromSession: string
  fromName: string
  fromProject: string
  toSession?: string
  omni?: boolean
  body: string
  at: number
  delivered: { at: number; sessionID: string }[]
}

export type Comms = { channels: CommsChannel[]; messages: CommsMessage[] }

export type LoadedModel = { name: string; ctx: number; size: number }

export type HostMetrics = {
  provider: string
  at: number
  cpu: number
  gpu: number
  memUsed: number
  memTotal: number
  memPressurePct: number
  who: string[]
}

export type Snapshot = {
  updated: number
  agents: { id: string; sessions: string[] }[]
  hosts: { label: string; provider: string; ok: boolean; models: LoadedModel[]; sessions: string[] }[]
  sessions: { id: string; agent: string; model: string; provider: string; age: number; parentID: string }[]
  prefs: { server: string; project: string; ttl: string }[]
  disabled: string[]
  tokens: {
    total: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }
    projects: {
      id: string
      name: string
      input: number
      output: number
      reasoning: number
      cacheRead: number
      cacheWrite: number
    }[]
  }
  letters: Letter[]
  auto: string[]
  comms: Comms
  sessionProjects: { session: string; project: string; name: string }[]
  metrics: { enabled: boolean; hosts: HostMetrics[] }
}


export type AgentConfig = {
  id: string
  provider: string
  model: string
  params: string
  ctx: number
  host: string
}
