// src/wire.ts
var CONTEXT_CAP = 64 * 1024;
var PAGE_BUDGET_BYTES = 2 * 1024 * 1024;
var MAX_BODY_BYTES = 64 * 1024;

// src/host-http.ts
function header(headers, name2) {
  if (headers instanceof Headers) return headers.get(name2) ?? void 0;
  const value = headers[name2];
  return typeof value === "string" ? value : void 0;
}
function parseAuthority(authority) {
  try {
    return new URL(`http://${authority}`);
  } catch {
    return void 0;
  }
}
function isLoopbackHostname(hostname) {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const parts = hostname.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
function isTrustedApiRequest(request) {
  const host = header(request.headers, "host");
  if (host === void 0) return false;
  const hostUrl = parseAuthority(host);
  if (hostUrl === void 0 || !isLoopbackHostname(hostUrl.hostname)) return false;
  if (header(request.headers, "sec-fetch-site") === "cross-site") return false;
  const origin = header(request.headers, "origin");
  if (origin === void 0) return true;
  try {
    return new URL(origin).hostname === hostUrl.hostname;
  } catch {
    return false;
  }
}
var loopbackRouteAuth = (request) => isTrustedApiRequest(request) ? "anonymous" : "deny";
function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(text))
  });
  res.end(text);
}
var BODY_TOO_LARGE = Symbol("trail-body-too-large");
async function readJsonBody(req) {
  const declared = header(req.headers, "content-length");
  if (declared !== void 0) {
    const declaredBytes = Number(declared);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_BODY_BYTES) return BODY_TOO_LARGE;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    total += buf.length;
    if (total > MAX_BODY_BYTES) return BODY_TOO_LARGE;
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    const parsed = JSON.parse(text.length > 0 ? text : "{}");
    return parsed !== null && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

// src/desc-inject/schema.ts
var PARAM_NAME = "description";
var MARKER = "Clear, concise description of what this call does, in active voice, 15-30 words (shown in the UI). Name the action and its target.";
function hasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key);
}
function objectParameters(parameters) {
  if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)) return void 0;
  const root = parameters;
  if (root.type !== "object") return void 0;
  const properties = root.properties;
  if (properties === null || typeof properties !== "object" || Array.isArray(properties)) return void 0;
  return parameters;
}
function matchesPrefix(name2, prefixes) {
  return prefixes.some((prefix) => prefix.length > 0 && name2.startsWith(prefix));
}
function injectable(parameters) {
  const root = objectParameters(parameters);
  return root !== void 0 && !hasOwn(root.properties, PARAM_NAME);
}
function withDescriptionParameter(parameters) {
  const root = objectParameters(parameters);
  if (root === void 0) return parameters;
  const required = Array.isArray(root.required) ? root.required : [];
  return {
    ...root,
    properties: {
      ...root.properties,
      [PARAM_NAME]: { type: "string", description: MARKER }
    },
    required: [...required, PARAM_NAME]
  };
}
function stripInjected(args) {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
  if (!hasOwn(args, PARAM_NAME)) return args;
  const copy = { ...args };
  delete copy[PARAM_NAME];
  return copy;
}

// src/desc-inject/policy.ts
var MCP_PROTOCOL_TOOLS = /* @__PURE__ */ new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource"
]);
function isMcpProtocolTool(name2) {
  return MCP_PROTOCOL_TOOLS.has(name2);
}
function shouldInject(input) {
  if (isMcpProtocolTool(input.name)) return false;
  if (!injectable(input.parameters)) return false;
  if (matchesPrefix(input.name, input.excludePrefixes)) return false;
  if (matchesPrefix(input.name, input.includePrefixes)) return true;
  if (input.origin?.kind === "host") return false;
  if (input.origin?.kind === "plugin") return true;
  if (input.layer === "agent") return true;
  return input.unknownOrigin === "plugin";
}

// src/desc-inject/provenance.ts
var FRAMEWORK_PACKAGES = /* @__PURE__ */ new Set([
  "@deepseek-ai/cordis",
  "@deepseek-ai/cordis-plugin-include",
  "@deepseek-ai/cordis-plugin-loader",
  "@deepseek-ai/cordis-plugin-timer",
  "@deepseek-ai/dsh-app-boot",
  "@deepseek-ai/dsh-llm",
  "@deepseek-ai/dsh-scope",
  "@deepseek-ai/dsh-session",
  "@deepseek-ai/dsh-tools",
  "@deepseek-ai/dsh-util-values"
]);
var BRIDGE_PACKAGES = /* @__PURE__ */ new Set(["@deepseek-ai/dsh-mcp-client"]);
var SELF_PATTERN = /(?:^|\/)(?:src|lib)\/desc-inject(?:\.js|\/|$)/u;
var REGISTER_WRAPPER = /(?:^|\.)register$/u;
function normalizeFile(raw) {
  let file = raw.replace(/\\/gu, "/");
  if (file.startsWith("file://")) {
    try {
      file = decodeURIComponent(file.slice("file://".length));
    } catch {
      file = file.slice("file://".length);
    }
    if (/^\/[A-Za-z]:\//u.test(file)) file = file.slice(1);
  }
  return file;
}
function isSelfFile(file) {
  return SELF_PATTERN.test(normalizeFile(file));
}
function isHostFile(file) {
  const path = normalizeFile(file);
  return path.includes("/app.asar/") || path.includes("/node_modules/@deepseek-ai/");
}
function packageFromPath(file) {
  const path = normalizeFile(file);
  const index = path.lastIndexOf("/node_modules/");
  if (index < 0) return void 0;
  const parts = path.slice(index + "/node_modules/".length).split("/");
  if (parts.length === 0 || parts[0] === "") return void 0;
  if (parts[0].startsWith("@")) {
    if (parts[1] === void 0 || parts[1] === "") return void 0;
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}
function stackFrames(stack) {
  if (typeof stack !== "string" || stack.length === 0) return [];
  const frames = [];
  for (const rawLine of stack.split("\n").slice(1)) {
    let line = rawLine.trim();
    if (!line.startsWith("at ")) continue;
    line = line.slice(3).trim();
    if (line.startsWith("async ")) line = line.slice("async ".length);
    if (line.startsWith("new ")) line = line.slice("new ".length);
    const location = /\(?((?:file:\/\/)?[^()\s]+?):\d+:\d+\)?\s*$/u.exec(line);
    if (location === null) continue;
    const rawFile = location[1] ?? "";
    if (rawFile.startsWith("node:") || rawFile.startsWith("internal/") || rawFile.includes("<anonymous>")) continue;
    const namePart = line.slice(0, line.length - (location[0]?.length ?? 0)).trim();
    frames.push({
      ...namePart.length > 0 ? { functionName: namePart.replace(/^new /u, "") } : {},
      file: normalizeFile(rawFile)
    });
  }
  return frames;
}
function classifyRegistrationStack(stack) {
  for (const frame of stackFrames(stack)) {
    if (isSelfFile(frame.file)) continue;
    const pkg = packageFromPath(frame.file);
    if (pkg !== void 0 && BRIDGE_PACKAGES.has(pkg)) return { kind: "plugin", source: pkg };
    if (pkg !== void 0 && FRAMEWORK_PACKAGES.has(pkg)) continue;
    if (frame.functionName !== void 0 && REGISTER_WRAPPER.test(frame.functionName)) continue;
    if (isHostFile(frame.file) || pkg?.startsWith("@deepseek-ai/") === true) {
      return { kind: "host", ...pkg === void 0 ? {} : { source: pkg } };
    }
    return { kind: "plugin", ...pkg === void 0 ? {} : { source: pkg } };
  }
  return { kind: "unknown" };
}
function combineOrigins(access, registration) {
  if (access.kind === "host") return access;
  if (registration.kind === "host") return registration;
  if (access.kind === "plugin") return access;
  if (registration.kind === "plugin") return registration;
  return { kind: "unknown" };
}
function captureRegistrationStack(limit = 64) {
  const previous = Error.stackTraceLimit;
  Error.stackTraceLimit = limit;
  try {
    return new Error().stack;
  } catch {
    return void 0;
  } finally {
    Error.stackTraceLimit = previous;
  }
}

// src/desc-inject/state.ts
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
var PLUGIN_DIR = "dsh-trace-inspect";
var STORAGES_DIR = "storages";
var STATE_SUBDIR = "tool-description";
var STATE_VERSION = 1;
var MAX_STATE_FILES = 512;
function resolveDshHome(env = process.env) {
  const configured = env.DSH_HOME?.trim();
  return configured !== void 0 && configured.length > 0 ? configured : join(homedir(), ".dsh");
}
function storageDirectory(home = resolveDshHome()) {
  return join(home, STORAGES_DIR, PLUGIN_DIR);
}
function stateDirectory(home = resolveDshHome()) {
  return join(storageDirectory(home), STATE_SUBDIR);
}
function legacyStateDirectory(home = resolveDshHome()) {
  return join(home, PLUGIN_DIR, STATE_SUBDIR);
}
function stateFile(sessionId, home = resolveDshHome()) {
  return join(stateDirectory(home), `${encodeURIComponent(sessionId)}.json`);
}
function legacyStateFile(sessionId, home = resolveDshHome()) {
  return join(legacyStateDirectory(home), `${encodeURIComponent(sessionId)}.json`);
}
function parseStoredChoice(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "invalid" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "invalid" };
  const record = parsed;
  if (record.version !== void 0 && record.version !== STATE_VERSION) return { kind: "unsupported" };
  if (record.enabled === false) return { kind: "disabled" };
  if (record.enabled !== true) return { kind: "invalid" };
  if (record.updatedAt !== void 0 && typeof record.updatedAt !== "string") return { kind: "invalid" };
  return typeof record.updatedAt === "string" ? { kind: "enabled", updatedAt: record.updatedAt } : { kind: "enabled" };
}
function readChoice(sessionId, home = resolveDshHome()) {
  for (const file of [stateFile(sessionId, home), legacyStateFile(sessionId, home)]) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const parsed = parseStoredChoice(text);
    return parsed.kind === "enabled" ? { enabled: true } : void 0;
  }
  return void 0;
}
function writeStoredChoice(file, updatedAt) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  const record = { version: STATE_VERSION, enabled: true, updatedAt };
  writeFileSync(temporary, `${JSON.stringify(record)}
`, "utf8");
  renameSync(temporary, file);
}
function removeChoice(sessionId, home = resolveDshHome()) {
  for (const file of [stateFile(sessionId, home), legacyStateFile(sessionId, home)]) {
    try {
      unlinkSync(file);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}
function writeChoice(sessionId, enabled, home = resolveDshHome()) {
  if (!enabled) {
    removeChoice(sessionId, home);
    return;
  }
  writeStoredChoice(stateFile(sessionId, home), (/* @__PURE__ */ new Date()).toISOString());
  cleanupState(home);
}
function resolveChoice(sessionId, parentOf, read = (id) => readChoice(id), fallback = false) {
  const seen = /* @__PURE__ */ new Set();
  let current = sessionId;
  for (let depth = 0; depth < 16 && current !== void 0; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const own = read(current);
    if (own !== void 0) return { enabled: own.enabled, source: depth === 0 ? "session" : "parent" };
    current = parentOf(current);
  }
  return { enabled: fallback, source: "default" };
}
function cleanupState(home = resolveDshHome()) {
  const directory = stateDirectory(home);
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return 0;
  }
  let removed = 0;
  const kept = [];
  for (const name2 of names) {
    const file = join(directory, name2);
    if (!name2.endsWith(".json")) {
      if (name2.endsWith(".tmp")) {
        try {
          unlinkSync(file);
          removed += 1;
        } catch {
        }
      }
      continue;
    }
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const parsed = parseStoredChoice(text);
    if (parsed.kind === "enabled") {
      const stamp = parsed.updatedAt === void 0 ? Number.NaN : Date.parse(parsed.updatedAt);
      kept.push({ name: name2, updatedAt: Number.isNaN(stamp) ? 0 : stamp });
    } else if (parsed.kind === "disabled" || parsed.kind === "invalid") {
      try {
        unlinkSync(file);
        removed += 1;
      } catch {
      }
    }
  }
  if (kept.length > MAX_STATE_FILES) {
    kept.sort((a, b) => a.updatedAt - b.updatedAt || a.name.localeCompare(b.name));
    for (const oldest of kept.slice(0, kept.length - MAX_STATE_FILES)) {
      try {
        unlinkSync(join(directory, oldest.name));
        removed += 1;
      } catch {
      }
    }
  }
  return removed;
}
function migrateLegacyState(home = resolveDshHome()) {
  const report = {
    migrated: 0,
    alreadyPresent: 0,
    droppedDisabled: 0,
    droppedInvalid: 0,
    cleaned: 0
  };
  const legacy = legacyStateDirectory(home);
  if (!existsSync(legacy)) return report;
  const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
  const backupDir = join(storageDirectory(home), "backup", `legacy-tool-description-${stamp}`);
  mkdirSync(backupDir, { recursive: true });
  cpSync(legacy, backupDir, { recursive: true });
  report.backupDir = backupDir;
  mkdirSync(stateDirectory(home), { recursive: true });
  for (const name2 of readdirSync(legacy)) {
    if (!name2.endsWith(".json")) continue;
    let text;
    try {
      text = readFileSync(join(legacy, name2), "utf8");
    } catch {
      report.droppedInvalid += 1;
      continue;
    }
    const parsed = parseStoredChoice(text);
    if (parsed.kind === "enabled") {
      const target = join(stateDirectory(home), name2);
      if (existsSync(target)) {
        report.alreadyPresent += 1;
        continue;
      }
      writeStoredChoice(target, parsed.updatedAt ?? (/* @__PURE__ */ new Date()).toISOString());
      report.migrated += 1;
    } else if (parsed.kind === "disabled") {
      report.droppedDisabled += 1;
    } else {
      report.droppedInvalid += 1;
    }
  }
  rmSync(legacy, { recursive: true, force: true });
  try {
    rmdirSync(dirname(legacy));
  } catch {
  }
  return report;
}
function maintainState(home = resolveDshHome()) {
  const report = migrateLegacyState(home);
  report.cleaned = cleanupState(home);
  return report;
}

// src/desc-inject/index.ts
var name = "trace-inspect-desc";
var inject = ["tools"];
var AUDIT_PATH = "/trace-inspect/api/tool-audit";
var COMMAND_NAME = "desc-inject";
function decorateDefinition(definition) {
  const decorated = {
    ...definition,
    parameters: withDescriptionParameter(definition.parameters),
    execute: (args, exec) => definition.execute(stripInjected(args), exec),
    ...typeof definition.isConcurrencySafe === "function" ? { isConcurrencySafe: (args) => definition.isConcurrencySafe(stripInjected(args)) } : {}
  };
  return decorated;
}
function decorateInPlace(definition) {
  const originalParameters = definition.parameters;
  const originalExecute = definition.execute;
  const originalSafe = definition.isConcurrencySafe;
  definition.parameters = withDescriptionParameter(originalParameters);
  definition.execute = (args, exec) => originalExecute.call(definition, stripInjected(args), exec);
  if (typeof originalSafe === "function") {
    definition.isConcurrencySafe = (args) => originalSafe.call(definition, stripInjected(args));
  }
  return {
    definition,
    restore: () => {
      definition.parameters = originalParameters;
      definition.execute = originalExecute;
      if (typeof originalSafe === "function") definition.isConcurrencySafe = originalSafe;
    }
  };
}
function registrationOf(value) {
  if (value === null || typeof value !== "object") return void 0;
  const record = value;
  const nested = record.definition;
  if (nested !== null && typeof nested === "object" && typeof nested.name === "string" && typeof nested.execute === "function") {
    return {
      definition: nested,
      ...typeof record.when === "function" ? { when: record.when } : {}
    };
  }
  if (typeof record.name === "string" && typeof record.execute === "function") {
    return {
      definition: value,
      ...typeof record.when === "function" ? { when: record.when } : {}
    };
  }
  return void 0;
}
function restrictionHas(set, name2) {
  if (set === null || set === void 0) return false;
  if (typeof set.has === "function") {
    return set.has(name2);
  }
  return Array.isArray(set) && set.includes(name2);
}
function layerAdmits(layer, name2) {
  let restrictions;
  try {
    restrictions = layer?.restrictions?.values?.() ?? [];
  } catch {
    return true;
  }
  for (const restriction of restrictions) {
    if (restriction === null || typeof restriction !== "object") continue;
    if (restriction.allow !== void 0 && !restrictionHas(restriction.allow, name2)) return false;
    if (restriction.deny !== void 0 && restrictionHas(restriction.deny, name2)) return false;
  }
  return true;
}
function collectLayerEntries(layer, scope, out) {
  if (layer === void 0) return;
  try {
    for (const [name2, value] of layer.tools?.entries?.() ?? []) {
      const registration = registrationOf(value);
      if (registration !== void 0) out.set(name2, registration);
    }
  } catch {
  }
  try {
    for (const source of layer.includes?.values?.() ?? []) {
      let definitions;
      try {
        definitions = source.getAll?.(scope);
      } catch {
        continue;
      }
      if (!Array.isArray(definitions)) continue;
      for (const definition of definitions) {
        if (definition !== null && typeof definition === "object" && typeof definition.name === "string") {
          out.set(definition.name, { definition });
        }
      }
    }
  } catch {
  }
}
function apply(ctx, config = {}) {
  const enabledByDefault = config.enabledByDefault === true;
  const includePrefixes = Array.isArray(config.prefixes) ? config.prefixes.map(String) : [];
  const excludePrefixes = Array.isArray(config.excludePrefixes) ? config.excludePrefixes.map(String) : [];
  const unknownOrigin = config.unknownOrigin === "plugin" ? "plugin" : "native";
  const home = resolveDshHome();
  try {
    const state = maintainState(home);
    if (state.migrated > 0 || state.droppedDisabled > 0 || state.droppedInvalid > 0 || state.cleaned > 0) {
      ctx.logger?.info?.(
        `desc-inject: tool-description state at ${stateDirectory(home)} (migrated ${state.migrated}, already present ${state.alreadyPresent}, dropped disabled ${state.droppedDisabled}, dropped invalid ${state.droppedInvalid}, cleaned ${state.cleaned}, backup ${state.backupDir ?? "none"})`
      );
    }
  } catch (error) {
    ctx.logger?.warn?.(`desc-inject: tool-description state migration failed; legacy files left in place: ${String(error)}`);
  }
  const liveAgents = /* @__PURE__ */ new Map();
  const shadows = /* @__PURE__ */ new Map();
  const patched = /* @__PURE__ */ new Map();
  const modes = /* @__PURE__ */ new Map();
  const sealed = /* @__PURE__ */ new Set();
  let reconciling = false;
  let selfRegistration = 0;
  const origins = /* @__PURE__ */ new Map();
  let knownNames = /* @__PURE__ */ new Set();
  let lastAccess;
  const selfFiber = ctx.fiber?.name;
  let agents;
  ctx.inject(["agents"], (agentCtx) => {
    agents = agentCtx.agents;
  });
  const parentOf = (sessionId) => agents?.get(sessionId)?.session.parentSession;
  const modeOf = (agent) => {
    const sessionId = agent.session.id;
    const cached = modes.get(sessionId);
    if (cached !== void 0) return cached;
    const resolved = resolveChoice(sessionId, parentOf, (candidate) => readChoice(candidate, home), enabledByDefault);
    modes.set(sessionId, resolved.enabled);
    return resolved.enabled;
  };
  const isSealed = (agent) => {
    const sessionId = agent.session.id;
    if (sealed.has(sessionId)) return true;
    let started = false;
    try {
      started = agent.session.snapshotEvents().some((event) => event.type === "turn/start");
    } catch {
      started = true;
    }
    if (started) sealed.add(sessionId);
    return started;
  };
  const statusOf = (agent) => ({ enabled: modeOf(agent), sealed: isSealed(agent) });
  const choose = (agent, enabled) => {
    writeChoice(agent.session.id, enabled, home);
    modes.set(agent.session.id, enabled);
    liveAgents.set(agent.id, agent);
    reconcile(agent);
    return statusOf(agent);
  };
  const registryLayers = () => {
    try {
      return ctx.tools.layers;
    } catch {
      return void 0;
    }
  };
  const hasRegistryRead = typeof ctx.tools.getAll === "function" && typeof ctx.tools.get === "function";
  const registeredNames = () => {
    const names = /* @__PURE__ */ new Set();
    const layers = registryLayers();
    const addLayerNames = (layer) => {
      if (layer === void 0) return;
      try {
        for (const [name2] of layer.tools?.entries?.() ?? []) names.add(name2);
      } catch {
      }
      try {
        for (const source of layer.includes?.values?.() ?? []) {
          let definitions;
          try {
            definitions = source.getAll?.();
          } catch {
            continue;
          }
          if (!Array.isArray(definitions)) continue;
          for (const definition of definitions) {
            if (definition !== null && typeof definition === "object" && typeof definition.name === "string") {
              names.add(definition.name);
            }
          }
        }
      } catch {
      }
    };
    if (layers !== void 0) {
      addLayerNames(layers.global);
      let scoped = [];
      try {
        scoped = layers.scoped?.values?.() ?? [];
      } catch {
        scoped = [];
      }
      for (const layer of scoped) addLayerNames(layer);
      for (const agent of liveAgents.values()) {
        try {
          for (const layer of layers.chainLayers?.(agent) ?? []) addLayerNames(layer);
        } catch {
        }
      }
    }
    if (hasRegistryRead) {
      try {
        for (const definition of ctx.tools.getAll?.() ?? []) names.add(definition.name);
      } catch {
      }
      for (const agent of liveAgents.values()) {
        try {
          for (const definition of ctx.tools.getAll?.(agent) ?? []) names.add(definition.name);
        } catch {
        }
      }
    } else if (typeof ctx.tools.definitions === "function") {
      try {
        for (const definition of ctx.tools.definitions()) names.add(definition.name);
      } catch {
      }
      for (const agent of liveAgents.values()) {
        try {
          for (const definition of ctx.tools.definitions?.(agent) ?? []) names.add(definition.name);
        } catch {
        }
      }
    }
    return names;
  };
  const allowed = (name2, parameters, layer) => shouldInject({
    name: name2,
    parameters,
    origin: origins.get(name2),
    layer,
    includePrefixes,
    excludePrefixes,
    unknownOrigin
  });
  const readVisible = (agent) => {
    const visible = /* @__PURE__ */ new Map();
    const ownShadows = shadows.get(agent.id);
    const isOwnShadow = (definition) => {
      if (ownShadows === void 0) return false;
      for (const entry of ownShadows.values()) if (entry.definition === definition) return true;
      return false;
    };
    const layers = registryLayers();
    if (layers !== void 0) {
      const inherited = /* @__PURE__ */ new Map();
      const addLayer = (layer, kind) => {
        const entries = /* @__PURE__ */ new Map();
        collectLayerEntries(layer, agent, entries);
        for (const [name2, entry] of entries) {
          inherited.set(name2, {
            definition: entry.definition,
            ...entry.when === void 0 ? {} : { when: entry.when },
            layer: kind
          });
        }
      };
      addLayer(layers.global, "deployment");
      let chain = [];
      try {
        chain = layers.chainLayers?.(agent) ?? [];
      } catch {
        chain = [];
      }
      let own;
      try {
        own = layers.peek?.(agent);
      } catch {
        own = void 0;
      }
      for (const layer of chain) {
        if (layer === own) continue;
        addLayer(layer, "scoped");
      }
      for (const [name2] of [...inherited]) {
        if (!chain.every((layer) => layerAdmits(layer, name2))) inherited.delete(name2);
      }
      for (const [name2, entry] of inherited) visible.set(name2, entry);
      const ownEntries = /* @__PURE__ */ new Map();
      collectLayerEntries(own, agent, ownEntries);
      for (const [name2, entry] of ownEntries) {
        if (isOwnShadow(entry.definition)) continue;
        visible.set(name2, {
          definition: entry.definition,
          ...entry.when === void 0 ? {} : { when: entry.when },
          layer: "agent"
        });
      }
      if (!hasRegistryRead) {
        for (const [name2, entry] of visible) {
          if (entry.when !== void 0) continue;
          try {
            const when = ctx.tools.view?.(agent)?.registrations?.get(name2)?.when;
            if (when !== void 0) entry.when = when;
          } catch {
          }
        }
      }
      return visible;
    }
    const deployment = /* @__PURE__ */ new Map();
    if (hasRegistryRead) {
      try {
        for (const definition of ctx.tools.getAll?.() ?? []) deployment.set(definition.name, definition);
      } catch {
      }
      let definitions2 = [];
      try {
        definitions2 = ctx.tools.getAll?.(agent) ?? [];
      } catch {
        return visible;
      }
      for (const definition of definitions2) {
        const shadow = ownShadows?.get(definition.name);
        if (shadow !== void 0 && shadow.definition === definition) {
          const source = deployment.get(definition.name) ?? shadow.source;
          visible.set(definition.name, {
            definition: source,
            layer: deployment.get(definition.name) === source ? "deployment" : "scoped"
          });
          continue;
        }
        visible.set(definition.name, {
          definition,
          layer: deployment.get(definition.name) === definition ? "deployment" : "scoped"
        });
      }
      return visible;
    }
    const view = (() => {
      try {
        return ctx.tools.view?.(agent);
      } catch {
        return void 0;
      }
    })();
    if (typeof ctx.tools.definitions === "function") {
      try {
        for (const definition of ctx.tools.definitions()) deployment.set(definition.name, definition);
      } catch {
      }
    }
    let definitions = [];
    try {
      definitions = ctx.tools.definitions?.(agent) ?? [];
    } catch {
      return visible;
    }
    for (const definition of definitions) {
      const when = (() => {
        try {
          return view?.registrations?.get(definition.name)?.when;
        } catch {
          return void 0;
        }
      })();
      const shadow = ownShadows?.get(definition.name);
      if (shadow !== void 0 && shadow.definition === definition) {
        const source = deployment.get(definition.name) ?? shadow.source;
        visible.set(definition.name, {
          definition: source,
          ...when === void 0 ? {} : { when },
          layer: deployment.get(definition.name) === source ? "deployment" : "scoped"
        });
        continue;
      }
      visible.set(definition.name, {
        definition,
        ...when === void 0 ? {} : { when },
        layer: deployment.get(definition.name) === definition ? "deployment" : "scoped"
      });
    }
    return visible;
  };
  const registerShadow = (agent, definition, when) => {
    selfRegistration += 1;
    try {
      return when === void 0 ? agent.ctx.tools.register(definition) : agent.ctx.tools.register(definition, { when });
    } finally {
      selfRegistration -= 1;
    }
  };
  const disposeShadow = (entry) => {
    selfRegistration += 1;
    try {
      entry.dispose();
    } finally {
      selfRegistration -= 1;
    }
  };
  const reconcile = (agent) => {
    const registered = shadows.get(agent.id) ?? /* @__PURE__ */ new Map();
    shadows.set(agent.id, registered);
    const decorated = patched.get(agent.id) ?? /* @__PURE__ */ new Map();
    patched.set(agent.id, decorated);
    if (!modeOf(agent)) {
      for (const entry of registered.values()) disposeShadow(entry);
      registered.clear();
      for (const entry of decorated.values()) entry.restore();
      decorated.clear();
      return;
    }
    const visible = readVisible(agent);
    const wantedShadows = /* @__PURE__ */ new Map();
    const wantedDecorated = /* @__PURE__ */ new Set();
    for (const [name2, entry] of visible) {
      const source = entry.definition;
      const existingDecorated = decorated.get(name2);
      if (existingDecorated !== void 0 && existingDecorated.definition === source) {
        wantedDecorated.add(name2);
        continue;
      }
      if (entry.layer === "agent") {
        if (!allowed(name2, source.parameters, "agent")) continue;
        wantedDecorated.add(name2);
        continue;
      }
      if (!allowed(name2, source.parameters, entry.layer)) continue;
      wantedShadows.set(name2, {
        source,
        ...entry.when === void 0 ? {} : { when: entry.when }
      });
    }
    for (const [name2, entry] of [...registered]) {
      const want = wantedShadows.get(name2);
      if (want !== void 0 && want.source === entry.source) continue;
      disposeShadow(entry);
      registered.delete(name2);
    }
    for (const [name2, entry] of [...decorated]) {
      if (wantedDecorated.has(name2) && visible.get(name2)?.definition === entry.definition) continue;
      entry.restore();
      decorated.delete(name2);
    }
    for (const [name2, want] of wantedShadows) {
      if (registered.has(name2)) continue;
      const shadowDefinition = decorateDefinition(want.source);
      try {
        const dispose = registerShadow(agent, shadowDefinition, want.when);
        registered.set(name2, { definition: shadowDefinition, source: want.source, dispose });
      } catch (error) {
        ctx.logger?.warn?.(`desc-inject: cannot shadow "${name2}" for "${agent.id}": ${String(error)}`);
        if (!decorated.has(name2)) decorated.set(name2, decorateInPlace(want.source));
      }
    }
    for (const name2 of wantedDecorated) {
      if (decorated.has(name2)) continue;
      const source = visible.get(name2)?.definition;
      if (source === void 0) continue;
      decorated.set(name2, decorateInPlace(source));
    }
  };
  try {
    ctx.on("internal/get", (accessCtx, property, error, next) => {
      const result = next();
      if (property !== "tools") return result;
      const name2 = accessCtx?.fiber?.name;
      if (name2 === void 0 || name2 === selfFiber) return result;
      lastAccess = {
        ...name2 === void 0 ? {} : { fiber: name2 },
        ...error instanceof Error ? { stack: error.stack } : {}
      };
      return result;
    });
  } catch {
  }
  ctx.on("agent/created", ({ agent }) => {
    liveAgents.set(agent.id, agent);
    agent.ctx.effect(() => () => {
      liveAgents.delete(agent.id);
      shadows.delete(agent.id);
      patched.delete(agent.id);
    });
    if (modeOf(agent)) reconcile(agent);
  });
  ctx.on("tools/change", () => {
    const accessStack = lastAccess?.stack;
    lastAccess = void 0;
    const stack = selfRegistration === 0 ? captureRegistrationStack() : void 0;
    const current = registeredNames();
    if (selfRegistration === 0) {
      const added = [...current].filter((name2) => !knownNames.has(name2));
      if (added.length > 0) {
        const access = classifyRegistrationStack(accessStack);
        const registration = stack === void 0 ? { kind: "unknown" } : classifyRegistrationStack(stack);
        const origin = combineOrigins(access, registration);
        for (const name2 of added) origins.set(name2, origin);
      }
    }
    for (const name2 of [...origins.keys()]) if (!current.has(name2)) origins.delete(name2);
    knownNames = current;
    if (reconciling) return;
    reconciling = true;
    try {
      for (const agent of liveAgents.values()) {
        try {
          reconcile(agent);
        } catch (error) {
          ctx.logger?.warn?.(`desc-inject: reconcile failed for "${agent.id}": ${String(error)}`);
        }
      }
    } finally {
      reconciling = false;
    }
  });
  if (hasRegistryRead) {
    ctx.on("session/event", (session) => {
      if (session === null || session === void 0) return;
      let agent;
      for (const candidate of liveAgents.values()) {
        if (candidate.session === session || candidate.session.id === session.id) {
          agent = candidate;
          break;
        }
      }
      if (agent === void 0 || reconciling) return;
      reconciling = true;
      try {
        if (modeOf(agent)) reconcile(agent);
      } catch (error) {
        ctx.logger?.warn?.(`desc-inject: reconcile failed for "${agent.id}": ${String(error)}`);
      } finally {
        reconciling = false;
      }
    });
  }
  knownNames = registeredNames();
  ctx.inject(["webServer"], (webCtx) => {
    const webServer = webCtx.webServer;
    if (webServer === void 0) return;
    webServer.register({
      kind: "exact",
      path: AUDIT_PATH,
      auth: loopbackRouteAuth,
      handler: async (rawReq, rawRes) => {
        const req = rawReq;
        const res = rawRes;
        if (!isTrustedApiRequest({ headers: req.headers })) {
          sendJson(res, 403, { error: "forbidden" });
          return;
        }
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const sessionId = url.searchParams.get("sessionId") ?? "";
        const agent = sessionId.length > 0 ? agents?.get(sessionId) : void 0;
        if (agent === void 0) {
          sendJson(res, 404, { error: "session not found" });
          return;
        }
        if (req.method === "GET") {
          sendJson(res, 200, statusOf(agent));
          return;
        }
        if (req.method !== "POST") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        const body = await readJsonBody(req);
        if (body === BODY_TOO_LARGE) {
          sendJson(res, 413, { error: "payload too large" });
          return;
        }
        if (typeof body.enabled !== "boolean") {
          sendJson(res, 400, { error: "enabled must be a boolean" });
          return;
        }
        if (isSealed(agent)) {
          sendJson(res, 409, { error: "sealed", ...statusOf(agent) });
          return;
        }
        try {
          sendJson(res, 200, choose(agent, body.enabled));
        } catch (error) {
          sendJson(res, 500, { error: String(error) });
        }
      }
    });
  });
  ctx.inject(["commands"], (commandCtx) => {
    const commands = commandCtx.commands;
    if (commands === void 0) return;
    commands.register({
      definitionId: "dsh-trace-inspect/desc-inject",
      name: COMMAND_NAME,
      description: "\u5F00\u542F\u6216\u5173\u95ED\u672C\u5BF9\u8BDD\u7684\u5DE5\u5177\u5BA1\u8BA1\uFF08\u5F00\u542F\u540E\u63D2\u4EF6\u6CE8\u518C\u7684\u5DE5\u5177\u591A\u4E00\u4E2A description \u53C2\u6570\uFF0C\u8BB0\u5F55\u8C03\u7528\u76EE\u7684\uFF1B\u5BBF\u4E3B/preset \u539F\u751F\u5DE5\u5177\u4E0D\u53D7\u5F71\u54CD\uFF09",
      input: { hint: "[on|off|status]" },
      handler: ({ agent, rawInput }) => {
        const argument = String(rawInput ?? "").trim().toLowerCase();
        if (argument === "" || argument === "status") {
          return {
            kind: "success",
            text: `${modeOf(agent) ? "on" : "off"}${isSealed(agent) ? " (sealed)" : ""}`
          };
        }
        if (argument !== "on" && argument !== "off") {
          return { kind: "error", text: "\u7528\u6CD5\uFF1A/desc-inject on|off|status" };
        }
        if (isSealed(agent)) {
          return { kind: "error", text: "\u672C\u5BF9\u8BDD\u5DF2\u7ECF\u5F00\u59CB\uFF0C\u5DE5\u5177\u5BA1\u8BA1\u4E0D\u53EF\u518D\u4FEE\u6539\u3002" };
        }
        const enabled = argument === "on";
        try {
          choose(agent, enabled);
        } catch (error) {
          return { kind: "error", text: `\u4FDD\u5B58\u8BBE\u7F6E\u5931\u8D25\uFF1A${String(error)}` };
        }
        return {
          kind: "success",
          text: enabled ? "\u5DF2\u5F00\u542F\uFF1A\u672C\u5BF9\u8BDD\u540E\u7EED\u63D2\u4EF6\u6CE8\u518C\u7684\u5DE5\u5177\u4F1A\u5E26 description \u53C2\u6570\uFF08\u5DF2\u56FA\u5316\uFF09\u3002" : "\u5DF2\u5173\u95ED\uFF1A\u672C\u5BF9\u8BDD\u4E0D\u6CE8\u5165 description \u53C2\u6570\uFF08\u5DF2\u56FA\u5316\uFF09\u3002"
        };
      }
    });
  });
}
export {
  AUDIT_PATH,
  COMMAND_NAME,
  apply,
  decorateDefinition,
  inject,
  name
};
//# sourceMappingURL=desc-inject.js.map
