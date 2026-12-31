// GLM 额度 dock 插件的 Host 半部(进程内 Harness 插件)。
//
// 注册以下经 /api 信任栅栏与浏览器鉴权后的路由:
//   GET  /api/glm-quota          缓存的额度数据(client 轮询)
//   GET  /api/glm-quota/config   当前配置快照(插件页「配置」表单读取,不回显 apiKey)
//   POST /api/glm-quota/config   以 set/unset 提交改动,经 configEditor 写回并重载
//
// API Key 不会离开 Host 进程:它从凭据服务解析(config.apiKeyRef,未配置时按
// ZAI_CODING_CN_API_KEY → ZAI_API_KEY 依次尝试),或取 config.apiKey——与
// dsh-llm-pi-ai 为 GLM 路由读取同一凭据引用的方式一致。
//
// 上游端点(官方 glm-plan-usage / ZCode 监控接口),Authorization 为裸 key 无 Bearer 前缀,
// 响应统一为 { code: 200, success: true, data: ... }。
//
// 个人版:
//   GET {endpoint}/api/monitor/usage/quota/limit
//   GET {endpoint}/api/monitor/usage/model-usage?startTime=...&endTime=...
//
// 团队版 Coding Plan(组织/项目维度,配置 organizationId + projectId 即启用):
//   GET {endpoint}/api/monitor/usage/quota/limit?type=2
//   GET {endpoint}/api/monitor/credit-usage/usage-detail?startTime=...&endTime=...&type=3&usageType=MODEL
// 两条都要附带 Bigmodel-Organization / Bigmodel-Project 头,额度接口缺 type=2 会返回
// {"code":500,"msg":"当前用户不存在coding plan"}。明细接口是另一条路径,type=3 为当前
// key 所属项目维度(type=2 是企业汇总,仅主账号 Web 登录态可查,API key 会 500),
// 时间窗不超过 24 小时返回 HOUR 粒度,更长为 DAY。

import Schema from "@deepseek-ai/schemastery";

const DEFAULT_REFS = ["ZAI_CODING_CN_API_KEY", "ZAI_API_KEY"];
const DEFAULT_ENDPOINT = "https://open.bigmodel.cn";
const QUOTA_PATH = "/api/monitor/usage/quota/limit";
const MODEL_USAGE_PATH = "/api/monitor/usage/model-usage";
const CREDIT_USAGE_PATH = "/api/monitor/credit-usage/usage-detail";
const MIN_INTERVAL_MS = 30_000;
const DEFAULT_INTERVAL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
// 手动强制刷新的最短间隔:连点刷新不再逐个打上游
const FORCE_MIN_INTERVAL_MS = 5_000;

// 客户端轮询参数(随 payload 下发,避免 client 侧再硬编码一套周期)。
const CLIENT_IDLE_AFTER_MS = 5 * 60_000;
const CLIENT_IDLE_POLL_MS = 5 * 60_000;

/**
 * 配置 schema(官方要求 Host 插件导出 Schemastery schema):加载时校验类型,并让
 * 设置页与 agent 工具通过 Config.listConfigs 读到可渲染的结构。默认值不写在这里,
 * 仍由 DEFAULT_ENDPOINT 等常量在使用处兜底,保证只有一处真源。
 */
export const Config = Schema.object({
  endpoint: Schema.string()
    .pattern(/^https?:\/\/\S+$/i)
    .description("上游 API 地址，留空用 https://open.bigmodel.cn，全球站用户改为 https://api.z.ai"),
  minIntervalSec: Schema.number().min(1).description("上游最小请求间隔（秒），留空用 60，下限 30"),
  apiKeyRef: Schema.string().description(
    "凭据引用名，与模型页里 GLM 供应商的一致。留空则保存时依次测试 ZAI_CODING_CN_API_KEY、ZAI_API_KEY 和模型页里 API 地址属于当前站点的引用，采用第一个能调通的",
  ),
  apiKey: Schema.string().role("secret").description("直接内联 key，不推荐，优先用凭据引用名"),
  organizationId: Schema.string().description("团队版组织 ID（org- 开头），与 projectId 同时配置即启用团队模式"),
  projectId: Schema.string().description("团队版项目 ID（proj_ 开头）"),
});

const CONFIG_KEYS = ["endpoint", "minIntervalSec", "apiKeyRef", "apiKey", "organizationId", "projectId"];

/** 声明依赖顺序:排在这些服务之后激活,保证 ctx.get 一定能取到。 */
export const inject = ["connection", "credentials"];

/** @type {{ payload: object, fetchedAt: number } | null} */
let cached = null;
let inflight = null;
/** 上一次强制刷新打上游的时刻(节流用) */
let lastForceAt = 0;

function fail(message) {
  return new Error(`glm-quota-dock: ${message}`);
}

function errorMessage(error) {
  if (error && typeof error.message === "string") return error.message;
  return String(error);
}

function endpointBase(config) {
  const raw = typeof config?.endpoint === "string" ? config.endpoint.trim() : "";
  return (raw.length > 0 ? raw : DEFAULT_ENDPOINT).replace(/\/+$/, "");
}

/** URL 的协议 + 主机(端口省略时按协议默认),用于判断 provider 与当前站点是否同源。 */
function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/**
 * 模型页(dsh-llm-pi-ai)各 provider 的凭据引用与 API 地址。凭据服务的引用空间没有
 * 枚举接口(配置界面靠各插件 schema 得知引用),所以只能从模型页配置里收集。
 * 返回 [{ ref, baseURL }],按引用名去重。
 */
function modelPageProviders(ctx) {
  const editor = ctx.get("configEditor");
  const byRef = new Map();
  if (typeof editor?.configuration === "function") {
    for (const row of editor.configuration()) {
      const providers = { ...(row.inherited?.providers ?? {}), ...(row.override?.providers ?? {}) };
      for (const provider of Object.values(providers)) {
        const ref = typeof provider?.apiKeyEnv === "string" ? provider.apiKeyEnv.trim() : "";
        if (ref !== "" && !byRef.has(ref)) {
          byRef.set(ref, typeof provider?.baseURL === "string" ? provider.baseURL.trim() : "");
        }
      }
    }
  }
  return [...byRef].map(([ref, baseURL]) => ({ ref, baseURL }));
}

/**
 * 凭据引用的尝试顺序:内联 key 不走引用;显式引用只试它自己;留空时先试两个默认
 * 名字,再试模型页里 API 地址与当前站点同域的 provider 引用(按字母序)。非同源的
 * provider 是别的服务商的 key,不该发给 GLM 上游,所以不进候选。
 */
function candidateRefs(config, providers) {
  const explicit = typeof config?.apiKeyRef === "string" ? config.apiKeyRef.trim() : "";
  if (explicit) return [explicit];
  const sameOrigin = providers
    .filter((item) => item.baseURL !== "" && originOf(item.baseURL) === originOf(endpointBase(config)))
    .map((item) => item.ref)
    .sort((a, b) => a.localeCompare(b));
  return [...new Set([...DEFAULT_REFS, ...sameOrigin])];
}

// 解析上游鉴权 key:优先 config.apiKey,否则按候选引用依次从凭据服务解析。
async function resolveKey(ctx, config) {
  const literal = typeof config?.apiKey === "string" ? config.apiKey.trim() : "";
  if (literal.length > 0) return literal;
  const credentials = ctx.get("credentials");
  if (!credentials || typeof credentials.resolve !== "function") {
    throw fail("credentials service is unavailable");
  }
  const refs = candidateRefs(config, modelPageProviders(ctx));
  for (const ref of refs) {
    const resolved = await credentials.resolve(ref);
    const value = typeof resolved?.value === "string" ? resolved.value.trim() : "";
    if (value.length > 0) return value;
  }
  throw fail(`凭据 ${refs.join("、")} 均未配置，请在插件配置里填写凭据引用名或内联 API Key`);
}

// 改动这些字段才需要保存前探测:它们决定上游地址与鉴权,其余字段与能否取数无关
const PROBE_KEYS = new Set(["apiKey", "apiKeyRef", "endpoint", "organizationId", "projectId"]);

/**
 * 保存前用合并后的配置真打一次额度接口,确认能取到数据再落盘。
 * 内联 key 直接测;引用按 candidateRefs 的顺序逐个真打,取第一个有效的。
 * 返回 { ok: true, ref }:ref 是实际有效的引用名(内联 key 时为 null);
 * 失败返回 { ok: false, error },逐条列出试过的引用与原因。
 */
async function probeQuota(ctx, config) {
  const credentials = ctx.get("credentials");
  if (!credentials || typeof credentials.resolve !== "function") {
    return { ok: false, error: "凭据服务不可用，无法验证" };
  }
  const literal = typeof config?.apiKey === "string" ? config.apiKey.trim() : "";
  const candidates = literal
    ? [{ ref: null, value: literal }]
    : candidateRefs(config, modelPageProviders(ctx)).map((ref) => ({ ref, value: null }));
  const base = endpointBase(config);
  const team = teamContext(config);
  const url = team ? `${base}${QUOTA_PATH}?type=2` : base + QUOTA_PATH;
  const failures = [];
  for (const candidate of candidates) {
    if (candidate.value === null) {
      const resolved = await credentials.resolve(candidate.ref);
      candidate.value = typeof resolved?.value === "string" ? resolved.value.trim() : "";
      if (candidate.value === "") {
        failures.push(`${candidate.ref} 未配置`);
        continue;
      }
    }
    try {
      await getJson(url, candidate.value, team?.headers);
      return { ok: true, ref: candidate.ref };
    } catch (error) {
      failures.push(`${candidate.ref ?? "内联 Key"}：${errorMessage(error)}`);
    }
  }
  return { ok: false, error: `无法获取额度数据，未保存。${failures.join("，")}` };
}

/** 与官方 glm-plan-usage 相同的时间窗:昨天同一小时 -> 今天当前小时结束。 */
function usageWindow() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, now.getHours(), 0, 0, 0);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), 59, 59, 999);
  const fmt = (d) =>
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return `startTime=${encodeURIComponent(fmt(start))}&endTime=${encodeURIComponent(fmt(end))}`;
}

async function getJson(url, key, extraHeaders) {
  let res;
  try {
    res = await fetch(url, {
      headers: {
        Authorization: key,
        "Accept-Language": "en-US,en",
        accept: "application/json",
        ...(extraHeaders ?? {}),
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw fail(`请求上游失败：${error?.cause ? String(error.cause) : String(error)}`);
  }
  if (!res.ok) throw fail(`上游返回 HTTP ${res.status}`);
  const json = await res.json().catch(() => null);
  if (json && json.code === 200 && json.success !== false) return json;
  throw fail(`上游返回错误 ${json?.code ?? "?"}：${json?.msg ?? "unknown"}`);
}

/** 客户端轮询参数;成功/降级/未配置三条路径都下发,避免错误态丢配置。 */
function clientInfo(config) {
  return {
    pollMs: minPollMs(config),
    idleAfterMs: CLIENT_IDLE_AFTER_MS,
    idlePollMs: CLIENT_IDLE_POLL_MS,
  };
}

/**
 * 团队版 Coding Plan 上下文:organizationId + projectId 同时配置即启用。
 * 团队版监控接口必须带 ?type=2 与 Bigmodel-Organization / Bigmodel-Project
 * 两个请求头(只给 key 时返回 data:{} 空对象;不传 type 则按个人套餐解析,
 * 团队版 key 会报「当前用户不存在coding plan」)。
 */
function teamContext(config) {
  const organizationId = typeof config?.organizationId === "string" ? config.organizationId.trim() : "";
  const projectId = typeof config?.projectId === "string" ? config.projectId.trim() : "";
  if (organizationId.length === 0 || projectId.length === 0) return null;
  return {
    organizationId,
    projectId,
    headers: {
      "Bigmodel-Organization": organizationId,
      "Bigmodel-Project": projectId,
    },
  };
}

/**
 * 团队版 credit-usage 响应归一化为个人版 model-usage 的形状,Client 只消费一种结构。
 * 个人版 tokensUsage 等是顶层等长数组,团队版则按模型各带一串逐点序列,这里按点
 * 求和还原成总量曲线。团队版没有逐小时调用次数,不给 modelCallCount 与
 * totalModelCallCount,Client 据此省略调用次数段。
 */
function normalizeTeamUsage(data) {
  const mu = data?.modelUsage;
  const xTime = Array.isArray(mu?.xTime) ? mu.xTime : [];
  const rows = Array.isArray(mu?.modelDataList) ? mu.modelDataList : [];
  if (xTime.length === 0 || rows.length === 0) return null;
  const sumSeries = (pick) => xTime.map((_, i) => rows.reduce((sum, row) => sum + (Number(pick(row)?.[i]) || 0), 0));
  return {
    // 个人版把总量与模型明细一起放在 totalUsage 下,且总量字段叫 totalTokensUsage;团队版
    // 的 totalTokens 与顶层 modelSummaryList 按此形状并进去,Client 只认一种结构
    totalUsage: {
      ...(mu.totalUsage ?? {}),
      totalTokensUsage: mu.totalUsage?.totalTokens,
      modelSummaryList: Array.isArray(mu.modelSummaryList) ? mu.modelSummaryList : [],
    },
    x_time: xTime,
    tokensUsage: sumSeries((row) => row.totalTokensUsage),
  };
}

// 拉取并缓存:先解析 key(失败 = 未配置,configured:false);额度主请求失败
// 则整体失败;用量明细为辅,失败不阻塞。已有缓存时降级为 stale 数据。
async function refresh(ctx, config) {
  let key;
  try {
    key = await resolveKey(ctx, config);
  } catch (error) {
    return {
      ok: false,
      configured: false,
      error: errorMessage(error),
      fetchedAt: Date.now(),
      client: clientInfo(config),
    };
  }
  try {
    const base = endpointBase(config);
    const team = teamContext(config);
    const quotaUrl = team ? `${base}${QUOTA_PATH}?type=2` : base + QUOTA_PATH;
    const usageUrl = team
      ? `${base}${CREDIT_USAGE_PATH}?${usageWindow()}&type=3&usageType=MODEL`
      : `${base}${MODEL_USAGE_PATH}?${usageWindow()}`;
    const [quotaResult, usageResult] = await Promise.allSettled([
      getJson(quotaUrl, key, team?.headers),
      getJson(usageUrl, key, team?.headers),
    ]);
    if (quotaResult.status !== "fulfilled") throw quotaResult.reason;
    const payload = {
      ok: true,
      configured: true,
      planType: team ? "team" : "personal",
      quota: quotaResult.value.data ?? null,
      modelUsage:
        usageResult.status === "fulfilled"
          ? team
            ? normalizeTeamUsage(usageResult.value.data)
            : (usageResult.value.data ?? null)
          : null,
      modelUsageError: usageResult.status === "rejected" ? errorMessage(usageResult.reason) : null,
      fetchedAt: Date.now(),
      // 下发客户端轮询参数与能力开关,client 不再各自硬编码
      client: clientInfo(config),
    };
    cached = { payload, fetchedAt: payload.fetchedAt };
    return { ...payload, cached: false };
  } catch (error) {
    const message = errorMessage(error);
    if (cached) {
      return { ...cached.payload, stale: true, lastError: message };
    }
    return {
      ok: false,
      configured: true,
      error: message,
      fetchedAt: Date.now(),
      client: clientInfo(config),
    };
  }
}

// 带最小间隔的缓存读取:缓存足够新时直接返回;force 绕过缓存;
// 并发请求共享同一个进行中的 refresh(inflight 去重)。
function minPollMs(config) {
  const configured = Number(config?.minIntervalSec);
  return Number.isFinite(configured) && configured > 0
    ? Math.max(MIN_INTERVAL_MS, configured * 1000)
    : DEFAULT_INTERVAL_MS;
}

async function getQuota(ctx, config, force) {
  const minMs = minPollMs(config);
  const now = Date.now();
  const fresh = cached !== null && now - cached.fetchedAt < minMs;
  if (force) {
    // 在途请求本身就是一次真实上游拉取:强制刷新搭车即可,不另起一次
    if (inflight) return inflight;
    // 连点刷新:节流窗口内直接给缓存;没有缓存时才放行一次真实请求
    if (cached && now - lastForceAt < FORCE_MIN_INTERVAL_MS) {
      return { ...cached.payload, cached: true, throttled: true };
    }
    lastForceAt = now;
  } else if (fresh) {
    return { ...cached.payload, cached: true };
  }
  if (!inflight) {
    inflight = refresh(ctx, config).finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

/** 只接受 ?force=1(而非子串匹配,`?force=10` 不再误命中)。 */
function wantsForce(request) {
  try {
    const url = new URL(String(request?.url ?? "/api/glm-quota"), "http://localhost");
    return url.searchParams.get("force") === "1";
  } catch {
    return false;
  }
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** 表单读用的配置快照:字符串字段缺省为空串,apiKey 只告知是否已配置、绝不回显。 */
function configSnapshot(config) {
  const out = {};
  for (const key of CONFIG_KEYS) {
    if (key === "apiKey") continue;
    out[key] = typeof config?.[key] === "string" ? config[key] : "";
  }
  out.minIntervalSec = Number.isFinite(config?.minIntervalSec) ? config.minIntervalSec : null;
  out.hasApiKey = typeof config?.apiKey === "string" && config.apiKey.trim().length > 0;
  return out;
}

/**
 * 下拉用的引用列表:模型页各 provider 填过的凭据引用,附带是否已配置。
 */
async function collectApiKeyRefs(ctx) {
  const credentials = ctx.get("credentials");
  const providers = modelPageProviders(ctx);
  const out = [];
  for (const { ref } of providers) {
    let configured = false;
    if (credentials && typeof credentials.describe === "function") {
      try {
        configured = Boolean((await credentials.describe(ref))?.configured);
      } catch {
        // describe 失败只影响标注,不让整个表单读不到
        configured = false;
      }
    }
    out.push({ ref, configured });
  }
  return out.sort((a, b) => a.ref.localeCompare(b.ref));
}

async function readConfig(ctx, config) {
  const editor = ctx.get("configEditor");
  const entry = ctx.fiber?.entry;
  // entry 是 Loader 的 entry 对象而非字符串,含 ctx/loader 引用,不可 JSON 序列化,不下发
  return json({
    ok: true,
    writable: Boolean(editor && entry !== undefined),
    config: configSnapshot(config),
    apiKeyRefs: await collectApiKeyRefs(ctx),
  });
}

/**
 * 把表单提交的 set/unset 合并到当前配置,先过 Config 校验;改动涉及上游地址或鉴权时
 * 再真打一次额度接口,取不到数据就拒绝保存;留空的 apiKeyRef 以探测命中的引用写回。
 */
async function writeConfig(ctx, body, current) {
  const editor = ctx.get("configEditor");
  const entry = ctx.fiber?.entry;
  if (!editor || typeof editor.edit !== "function" || entry === undefined) {
    return json({ ok: false, error: "configuration cannot be saved in this profile" }, 400);
  }
  const patch = {};
  const set = body && typeof body.set === "object" && body.set !== null ? body.set : {};
  for (const key of Object.keys(set)) {
    if (CONFIG_KEYS.includes(key)) patch[key] = set[key];
  }
  const unset = new Set((Array.isArray(body?.unset) ? body.unset : []).filter((key) => CONFIG_KEYS.includes(key)));
  if (body?.clearApiKey === true) unset.add("apiKey");
  const compute = (base) => {
    const merged = { ...(base && typeof base === "object" ? base : {}) };
    for (const key of unset) delete merged[key];
    Object.assign(merged, patch);
    // 先在本地过一遍 schema,非法值当场拒绝,不把错误留到 Loader 重载时才暴露
    Config(merged);
    return merged;
  };
  let merged;
  try {
    // 探测用当前生效的完整配置算合并结果(含默认值),写入时才用补丁层的 current
    const probed = compute(current);
    if ([...Object.keys(patch), ...unset].some((key) => PROBE_KEYS.has(key))) {
      const probe = await probeQuota(ctx, probed);
      if (!probe.ok) return json({ ok: false, error: probe.error }, 400);
      const refEmpty = typeof probed.apiKeyRef !== "string" || probed.apiKeyRef.trim() === "";
      if (probe.ref && refEmpty) patch.apiKeyRef = probe.ref;
    }
    const saved = await editor.edit(entry, (row) => {
      merged = compute(row);
      return merged;
    });
    return json({ ok: true, config: configSnapshot(saved ?? merged) });
  } catch (error) {
    return json({ ok: false, error: errorMessage(error) }, 400);
  }
}

/** Host 插件:注册经过鉴权的 /api/glm-quota* 精确 Fetch 路由。 */
export function apply(ctx, config) {
  const connection = ctx.get("connection");
  if (!connection?.fetch || typeof connection.fetch.register !== "function") {
    throw fail("connection service is unavailable; cannot serve /api/glm-quota");
  }
  const dispose = connection.fetch.register({
    path: "/api/glm-quota",
    methods: ["GET"],
    requestBody: "buffered",
    fetch: async (request) => {
      const payload = await getQuota(ctx, config, wantsForce(request));
      return json(payload);
    },
  });

  // 配置读写:插件页「配置」按钮打开的表单经这条路由维护 entry config。GET 不回显
  // apiKey;POST 以 set/unset 描述改动,合并后先过 Config 校验再交给 configEditor 写回
  // profile 补丁层,保存后本插件随之重载。
  const disposeConfig = connection.fetch.register({
    path: "/api/glm-quota/config",
    methods: ["GET", "POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      if (request.method !== "POST") return readConfig(ctx, config);
      return writeConfig(ctx, await request.json().catch(() => null), config);
    },
  });
  return [dispose, disposeConfig];
}
