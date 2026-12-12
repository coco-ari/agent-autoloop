// The doors: every request the hub takes, which key it asks for, and which input it becomes. Nothing is decided here.
import { cardPage, PAGE_HEADERS, wordsPage } from "./card-page.ts";
import { whose, type Environment } from "./credentials.ts";
import { AuthError, Conflict, InputError, NotFound } from "./errors.ts";
import { rows, type Row, type View } from "./evolve.ts";
import {
  agentsOf,
  cancels,
  cardView,
  configuration,
  eventOutcome,
  taskView,
  taskDetails,
  taskCleanups,
  runOutput,
  workerOf,
} from "./query.ts";
import { isAsk } from "../protocol/validate.ts";

export type Services = {
  now(): number;
  view(): View;
  environment: Environment;
  commit: string;
  dispatch(type: string, args: any[], now: number): any;
  state(now: number, before?: number): unknown;
  why(id: number): unknown;
  card(token: string): Row | undefined;
  wait(until: number, signal: AbortSignal): Promise<void>;
  stream(after: number, signal: AbortSignal, key: string): ReadableStream;
  adapt(source: string, headers: Headers, body: string): Promise<unknown[]>;
  management?: {
    identity(): unknown;
    read(): unknown;
    check(input: unknown): unknown;
    apply(input: unknown): unknown;
    registerWorker(name: string, input: unknown): unknown;
  };
};

const MAX_BODY = 1024 * 1024;
const MAX_WAIT_SECONDS = 50;
const LINK_LIFETIME = 7 * 86400_000;
const CARD_LINK = /^\/c\/([A-Za-z0-9_-]{1,64})$/;
const POSITIVE_ID = /^[1-9][0-9]*$/;
const KEY_HOLDERS: Record<string, string> = { owner: "本人", worker: "接单程序", channel: "通道", source: "来源" };
const NO_STORE = { "cache-control": "no-store" };

class TooLarge extends Error {}

async function readText(request: Request) {
  if (!request.body) return "";
  // A little over the limit is read to its end: hanging up mid-upload can cost the client its 413.
  if (Number(request.headers.get("content-length")) > 8 * MAX_BODY) throw new TooLarge();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size <= MAX_BODY) chunks.push(value);
    if (size > 8 * MAX_BODY) throw new TooLarge();
  }
  if (size > MAX_BODY) throw new TooLarge();
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(request: Request) {
  const text = await readText(request);
  try {
    return JSON.parse(text);
  } catch {
    throw new InputError("不是 JSON");
  }
}

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: NO_STORE });
function statusOf(error: unknown) {
  if (error instanceof TooLarge) return 413;
  if (error instanceof InputError) return 400;
  if (error instanceof AuthError) return 401;
  if (error instanceof Conflict) return 409;
  if (error instanceof NotFound) return 404;
  return 500;
}

function callFrom(services: Services, request: Request) {
  const url = new URL(request.url);
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  const now = services.now();
  const view = services.view();
  return { services, request, url, token, now, view, rules: configuration(view) };
}
type Call = ReturnType<typeof callFrom>;

const keyHolder = (call: Call, kind: string) => whose(call.view, kind, call.token);
const act = (call: Call, type: string, ...args: any[]) => call.services.dispatch(type, args, call.services.now());

function requireKey(call: Call, kind: string) {
  const holder = keyHolder(call, kind);
  if (!holder) throw new AuthError(`要${KEY_HOLDERS[kind]}自己的密钥`);
  return holder;
}

function ownerAct(call: Call, type: string, ...args: any[]) {
  requireKey(call, "owner");
  act(call, type, ...args);
  return json({ ok: true });
}

/** When a long poll gives up: as long as it asked to wait, up to the most anyone gets. */
function waitUntil(call: Call) {
  const seconds = Number(call.url.searchParams.get("wait") ?? MAX_WAIT_SECONDS) || 0;
  return call.now + Math.min(Math.max(seconds, 0), MAX_WAIT_SECONDS) * 1000;
}

async function cardAtLink(call: Call, linkToken: string) {
  const { rules, request } = call;
  const { environment } = call.services;
  const card = call.services.card(linkToken);
  const linksInUse = Object.values(rules.channels).some((channel) => channel.links);
  if (!card || !linksInUse) throw new NotFound("没有这张卡片");
  if (call.now - Date.parse(card.created_at) > LINK_LIFETIME) {
    throw new AuthError("这个链接过期了。在装它的电脑上运行 agent-autoloop status，还没答的卡片都在那里，可以接着回答");
  }
  if (request.method === "GET") return new Response(cardPage(cardView(card, environment)), { headers: PAGE_HEADERS });
  const form = new URLSearchParams(await readText(request));
  const choice = form.has("choice") && { choice: Number(form.get("choice")) };
  act(call, "answer", card.id, { ...choice, text: form.get("text") ?? undefined, by: "链接" });
  return new Response(null, { status: 303, headers: { location: call.url.pathname, ...NO_STORE } });
}

async function webhook(call: Call, source: string) {
  if (!call.rules.sources[source]?.adapter) throw new NotFound("这个来源不收 Webhook");
  const events = await call.services.adapt(source, call.request.headers, await readText(call.request));
  return json({ events: events.map((event) => act(call, "ingest", source, event)) });
}

async function tell(call: Call) {
  const { rules } = call;
  const source = keyHolder(call, "source");
  const worker = source ? null : keyHolder(call, "worker");
  if (!source && !worker) throw new AuthError("要来源或接单程序的密钥");
  const input = await readJson(call.request);
  // A task elsewhere either tells you something or asks you, with a question just as a receipt's.
  if (worker && input && typeof input === "object" && "ask" in input) return askAsTask(call, worker, input);
  const expected = source ? ["key", "text"] : ["key", "task", "text"];
  const hasExpected = input && typeof input === "object" && Object.keys(input).sort().join() === expected.join();
  const keyIsValid = typeof input?.key === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(input.key);
  const text = typeof input?.text === "string" ? input.text.trim() : "";
  if (!hasExpected || !keyIsValid || !text || [...text].length > 20_000) {
    throw new InputError("要有正确的 key 和 text，接单程序还要写 task，text 最多 20000 字；问你的写 task 和 ask");
  }
  if (source) {
    return json(act(call, "tell", `source:${source}:${input.key}`, rules.sources[source]?.name ?? source, text));
  }
  const task = taskOf(call, worker!, input.task);
  return json(act(call, "tell", `elsewhere:${task.name}:${input.key}`, task.name, text));
}

function taskOf({ rules, view }: Call, worker: string, name: unknown) {
  const task = rules.elsewhere.find((task) => task.name === name && agentsOf(view, worker).includes(task.to));
  if (!task) throw new AuthError("这台接单程序没有这个定时任务");
  return task;
}

function askAsTask(call: Call, worker: string, input: Record<string, any>) {
  if (Object.keys(input).sort().join() !== "ask,task" || !isAsk(input.ask)) {
    throw new InputError("问你的只写 task 和 ask，ask 和回执里的一样：title、text、2 到 5 个 options");
  }
  return json(act(call, "ask", taskOf(call, worker, input.task).name, input.ask));
}

async function work(call: Call) {
  const { services, request, url, token } = call;
  const worker = requireKey(call, "worker");
  const claim = url.searchParams.get("claim") ?? "";
  if (!claim || claim.length > 200) throw new InputError("claim 是这次领活的编号，最多 200 字");
  const running = (url.searchParams.get("running") ?? "").split(",").filter((id) => POSITIVE_ID.test(id));
  act(call, "heartbeat", worker, running.map(Number));
  const until = waitUntil(call);
  for (;;) {
    if (!whose(services.view(), "worker", token)) throw new AuthError("密钥已失效");
    const limit = services.view().get("config", `worker:${worker}`)?.capacity;
    const held = rows(services.view(), "runs", { state: ["claimed", "unknown"] }).filter(
      (run) => workerOf(services.view(), run) === worker,
    );
    const wantsWork =
      !request.signal.aborted &&
      url.searchParams.get("capacity") !== "0" &&
      (limit === undefined || held.length < limit || held.some((run) => run.claim === claim));
    const job = wantsWork ? act(call, "claimNext", worker, claim) : null;
    const cancel = cancels(services.view(), worker);
    const cleanup = taskCleanups(services.view(), worker);
    if (job || cancel.length || cleanup.length || services.now() >= until || request.signal.aborted)
      return json({ job, cancel, ...(cleanup.length && { cleanup }), ...(limit !== undefined && { capacity: limit }) });
    await services.wait(until, request.signal);
  }
}

async function nextCard(call: Call) {
  const { services, request, token } = call;
  const channel = requireKey(call, "channel");
  const until = waitUntil(call);
  act(call, "channelSeen", channel);
  for (;;) {
    if (!whose(services.view(), "channel", token)) throw new AuthError("密钥已失效");
    const card = request.signal.aborted ? null : act(call, "nextCard", channel);
    if (card || services.now() >= until || request.signal.aborted) return json({ card });
    await services.wait(until, request.signal);
  }
}

async function cardAction(call: Call, id: number, action: string) {
  const channel = keyHolder(call, "channel");
  requireKey(call, action === "resolve" || (action === "answer" && !channel) ? "owner" : "channel");
  const given = await readJson(call.request);
  if (action === "resolve") {
    const reason = given?.reason;
    if (typeof reason !== "string" || !reason.trim() || reason.length > 1000) {
      throw new InputError("写一句处理结果，最多 1000 字");
    }
    return json({ changed: act(call, "resolve", id, reason.trim(), "本人") });
  }
  if (action === "answer") {
    const who = channel ? { by: given?.by, ref: given?.ref, channel } : { by: "本人" };
    return json(
      act(call, "answer", id, {
        choice: given?.choice,
        text: given?.text,
        ...(given?.renewChain !== undefined && { renewChain: given.renewChain }),
        ...who,
      }),
    );
  }
  if (!Number.isInteger(given?.version)) throw new InputError("要说明是哪个版本");
  const ref = typeof given.ref === "string" ? given.ref : null;
  act(call, action, channel, id, given.version, action === "delivered" ? ref : String(given.error ?? ""));
  return json({ ok: true });
}

const CONTROL_FIELDS: Record<string, string[]> = { pause: ["reason", "until"], resume: [], run: ["subject", "reason"] };
const CONTROL_INPUTS: Record<string, string> = { pause: "pauseRule", resume: "resumeRule", run: "runRule" };

/** Pause, resume or run a rule now: the owner's, kept in the log. */
async function control(call: Call, encoded: string, action: string) {
  const holder = requireKey(call, "owner");
  let name: string;
  try {
    name = decodeURIComponent(encoded);
  } catch {
    throw new InputError("名字不正确");
  }
  const text = await readText(call.request);
  let given: unknown = {};
  try {
    if (text.trim()) given = JSON.parse(text);
  } catch {
    throw new InputError("不是 JSON");
  }
  if (!given || typeof given !== "object" || Array.isArray(given)) throw new InputError("要是一个 JSON 对象");
  const unknown = Object.keys(given).filter((field) => !CONTROL_FIELDS[action].includes(field));
  if (unknown.length) throw new InputError(`不认识的字段：${unknown.join("、")}`);
  const type = CONTROL_INPUTS[action];
  return json(action === "resume" ? act(call, type, name) : act(call, type, name, holder, given));
}

function state(call: Call) {
  requireKey(call, "owner");
  const before = call.url.searchParams.get("before");
  if (before !== null && !POSITIVE_ID.test(before)) throw new InputError("编号不正确");
  return json(call.services.state(call.now, before === null ? undefined : Number(before)));
}

function stream(call: Call) {
  const { request, services, token } = call;
  requireKey(call, "owner");
  const after = call.url.searchParams.get("after") ?? request.headers.get("last-event-id") ?? "0";
  if (!/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))) throw new InputError("日志序号不正确");
  const headers = { "content-type": "text/event-stream", ...NO_STORE, "x-accel-buffering": "no" };
  return new Response(services.stream(Number(after), request.signal, token), { headers });
}

async function route(call: Call): Promise<Response> {
  const { request, services, token } = call;
  const { method } = request;
  const path = call.url.pathname;
  if (method === "GET" && path === "/healthz") return json({ ok: true, commit: services.commit });
  if (method === "GET" && path === "/v1/identity") {
    requireKey(call, "owner");
    if (!services.management) throw new NotFound("当前宿主未提供实例身份");
    return json(services.management.identity());
  }
  if (method === "POST" && path === "/v1/worker/report")
    return json(act(call, "reportWorker", requireKey(call, "worker"), await readJson(request)));
  if (method === "GET" && path === "/v1/workers") {
    requireKey(call, "owner");
    return json({
      items: rows(services.view(), "keys", { kind: "worker" }).map((key) => {
        const seen = services.view().get("seen", `worker:${key.name}`);
        const settings = services.view().get("config", `worker:${key.name}`);
        return {
          id: key.name,
          name: settings?.name ?? key.name,
          capacity: settings?.capacity ?? null,
          online: !!seen && services.now() - Date.parse(seen.seen_at) < 180000,
          seenAt: seen?.seen_at ?? null,
          reportedAt: seen?.reported_at ?? null,
          report: seen?.report ?? null,
        };
      }),
    });
  }
  const workerSettings = /^\/v1\/workers\/([a-z][a-z0-9-]{0,63})$/.exec(path);
  if (method === "PUT" && workerSettings) {
    requireKey(call, "owner");
    return json(act(call, "configureWorker", workerSettings[1], await readJson(request)));
  }
  const evidence = /^\/v1\/runs\/([1-9][0-9]*)\/evidence$/.exec(path);
  if (method === "POST" && evidence)
    return json(act(call, "evidence", Number(evidence[1]), token, await readJson(request)));
  if (path === "/v1/configuration" || path === "/v1/configuration/check") {
    requireKey(call, "owner");
    if (!services.management) throw new NotFound("当前宿主没有开放配置管理");
    if (method === "GET" && path === "/v1/configuration") return json(services.management.read());
    if (method === "POST" && path.endsWith("/check")) return json(services.management.check(await readJson(request)));
    if (method === "PUT" && path === "/v1/configuration")
      return json(services.management.apply(await readJson(request)));
  }
  // A key's name is whatever `key new` was given; it only has to stay one path segment when encoded.
  const key = /^\/v1\/keys\/(source|worker|channel|owner)\/([^/]+)$/.exec(path);
  if (method === "PUT" && key?.[1] === "worker") {
    requireKey(call, "owner");
    if (!services.management) throw new NotFound("当前宿主没有开放节点登记");
    return json(services.management.registerWorker(key[2], await readJson(request)));
  }
  if (method === "DELETE" && key) {
    requireKey(call, "owner");
    let name: string;
    try {
      name = decodeURIComponent(key[2]);
    } catch {
      throw new InputError("密钥名字不正确");
    }
    return json({ ok: true, changed: act(call, "removeKey", key[1], name) });
  }
  const link = CARD_LINK.exec(path);
  if (link && ["GET", "POST"].includes(method)) return cardAtLink(call, link[1]);
  const hook = /^\/v1\/in\/([a-z][a-z0-9-]*)$/.exec(path);
  if (method === "POST" && hook) return webhook(call, hook[1]);
  if (method === "POST" && path === "/v1/events") {
    return json(act(call, "ingest", requireKey(call, "source"), await readJson(request)));
  }
  const sent = /^\/v1\/events\/([1-9][0-9]*)$/.exec(path);
  if (method === "GET" && sent) {
    // Another source's event is as missing as one never sent: a source can't learn which numbers are taken.
    const found = eventOutcome(call.view, requireKey(call, "source"), Number(sent[1]));
    if (!found) throw new NotFound("没有这条事件");
    return json(found);
  }
  if (method === "POST" && path === "/v1/tasks") {
    requireKey(call, "owner");
    return json(act(call, "createTask", await readJson(request)));
  }
  if (method === "GET" && path === "/v1/tasks") {
    requireKey(call, "owner");
    const ids = new URL(request.url).searchParams.get("ids")?.split(",") ?? [];
    if (!ids.length || ids.length > 50 || ids.some((id) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)))
      throw new InputError("一次读取 1–50 个任务标识");
    const view = services.view();
    return json({
      items: [...new Set(ids)]
        .filter((id) => view.get("tasks", id))
        .map((id) => taskDetails(view, id, services.environment, services.now())),
    });
  }
  const task =
    /^\/v1\/tasks\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:\/(stop|delete|events|restart|cleanup|cleanup-problem|details|control))?$/.exec(
      path,
    );
  if (task && ["GET", "POST", "DELETE"].includes(method)) {
    if (method === "POST" && task[2] === "cleanup-problem") {
      const worker = requireKey(call, "worker");
      const body = await readJson(request);
      return json(act(call, "cleanupProblem", worker, task[1], body?.reason));
    }
    if (method === "POST" && task[2] === "cleanup")
      return json(act(call, "cleanupTask", requireKey(call, "worker"), task[1]));
    requireKey(call, "owner");
    if (method === "GET" && task[2] === "details")
      return json(taskDetails(services.view(), task[1], services.environment, services.now()));
    if (method === "DELETE" && !task[2]) return json(act(call, "deleteTask", task[1]));
    if (method === "POST" && task[2] === "control")
      return json(act(call, "controlTask", task[1], await readJson(request)));
    if (method === "POST" && task[2] === "restart")
      return json(act(call, "restartTask", task[1], await readJson(request)));
    if (method === "GET" && !task[2]) {
      const found = taskView(services.view(), task[1]);
      if (!found) throw new NotFound("没有这个任务");
      return json(found);
    }
    if (method === "POST" && (task[2] === "stop" || task[2] === "delete")) {
      const body = await readJson(request);
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).join() !== "attempt")
        throw new InputError("停止或删除请求只接受 attempt");
      if (task[2] === "delete") {
        if (!Number.isSafeInteger(body.attempt) || body.attempt < 1) throw new InputError("删除请求缺少有效的尝试编号");
        return json(act(call, "deleteTask", task[1], body.attempt));
      }
      return json(act(call, "stopTask", task[1], body.attempt));
    }
    if (method === "POST" && task[2] === "events") {
      const body = await readJson(request);
      if (!body || Object.keys(body).sort().join() !== "attempt,event")
        throw new InputError("追加事件只接受 attempt、event");
      return json(act(call, "taskEvent", task[1], body.event, body.attempt));
    }
  }
  if (method === "POST" && path === "/v1/tell") return tell(call);
  if (method === "GET" && path === "/v1/work") return work(call);
  const [, runPart, action] = /^\/v1\/runs\/([1-9][0-9]*)\/(started|result|cancel|why|output)$/.exec(path) ?? [];
  const runId = Number(runPart);
  if (method === "GET" && action === "output") {
    requireKey(call, "owner");
    const after = Number(call.url.searchParams.get("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) throw new InputError("输出游标不正确");
    return json(runOutput(services.view(), runId, after));
  }
  if (method === "POST" && action === "output") return json(act(call, "output", runId, token, await readJson(request)));
  if (method === "GET" && action === "why") {
    requireKey(call, "owner");
    return json(services.why(runId));
  }
  if (method === "POST" && action === "cancel") return ownerAct(call, "cancel", runId);
  if (method === "POST" && action === "started") {
    act(call, "started", runId, token, await readJson(request));
    return json({ ok: true });
  }
  if (method === "POST" && action === "result") return json(act(call, "finish", runId, token, await readJson(request)));
  if (method === "GET" && path === "/v1/cards/next") return nextCard(call);
  const card = /^\/v1\/cards\/([1-9][0-9]*)\/(delivered|failed|answer|resolve)$/.exec(path);
  if (method === "POST" && card) return cardAction(call, Number(card[1]), card[2]);
  const ruleControl = /^\/v1\/rules\/([^/]+)\/(pause|resume|run)$/.exec(path);
  if (method === "POST" && ruleControl) return control(call, ruleControl[1], ruleControl[2]);
  if (method === "GET" && path === "/v1/state") return state(call);
  if (method === "GET" && path === "/v1/stream") return stream(call);
  return json({ error: "没有这个地址" }, 404);
}

export function createHandler(services: Services) {
  return async function handle(request: Request): Promise<Response> {
    const call = callFrom(services, request);
    try {
      return await route(call);
    } catch (error) {
      const status = statusOf(error);
      if (status === 500) throw error;
      const message = error instanceof TooLarge ? "请求最多 1024 KB" : (error as Error).message;
      if (CARD_LINK.test(call.url.pathname)) return new Response(wordsPage(message), { status, headers: PAGE_HEADERS });
      return json({ error: message }, status);
    }
  };
}
