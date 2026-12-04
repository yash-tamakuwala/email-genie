/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
//
// Executes the two places that turn a categorization into Gmail mutations —
// the poller (lib/background-jobs.ts) and the manual route
// (app/api/categorize/route.ts) — plus rule persistence, with every external
// boundary replaced by an in-memory fake:
//
//   googleapis            -> fake Gmail client that records each API call
//   @aws-sdk/*-dynamodb   -> in-memory table store
//   ai (generateObject)   -> canned model output, or a thrown error
//   lib/email-poller      -> hands back one fixed email
//
// Everything in between (lib/ai, lib/gmail, lib/dynamodb, the route, the job)
// is the real code. Nothing here can reach the network: unknown cloud SDK
// imports and fetch() throw.
//
// Run: npx tsx scripts/verify-actions.ts  (also chained from verify-categorization)

import Module from "node:module";

let pass = 0;
let fail = 0;

function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}\n         expected ${e}\n         actual   ${a}`);
  }
}

// ---------------------------------------------------------------- fakes

interface GmailCall {
  op: string;
  add?: string[];
  remove?: string[];
}
let gmailCalls: GmailCall[] = [];
let failUnreadRemoval = false;

const fakeGmail = {
  users: {
    messages: {
      modify: async (p: { requestBody: { addLabelIds: string[]; removeLabelIds: string[] } }) => {
        const { addLabelIds, removeLabelIds } = p.requestBody;
        if (failUnreadRemoval && removeLabelIds.includes("UNREAD")) {
          throw new Error("gmail 500 (simulated)");
        }
        gmailCalls.push({ op: "modify", add: addLabelIds, remove: removeLabelIds });
        return { data: {} };
      },
      get: async (p: { id: string }) => {
        gmailCalls.push({ op: "get" });
        return { data: { id: p.id, threadId: "t", labelIds: [], snippet: "", payload: { headers: [] } } };
      },
    },
    labels: {
      list: async () => ({ data: { labels: [] } }),
      create: async (p: { requestBody: { name: string } }) => {
        gmailCalls.push({ op: "labelCreate" });
        return { data: { id: `Label_${p.requestBody.name}` } };
      },
    },
    settings: {
      filters: {
        create: async () => {
          gmailCalls.push({ op: "filterCreate" });
          return { data: { id: "filter-1" } };
        },
      },
    },
  },
};

class FakeOAuth2 {
  setCredentials() {}
  async refreshAccessToken(): Promise<never> {
    throw new Error("unexpected token refresh in harness");
  }
}

// In-memory DynamoDB: just enough of Put/Get/Query/Update/Delete for lib/dynamodb.
type Item = Record<string, unknown>;
const tables = new Map<string, Map<string, Item>>();
const tableOf = (name: string) => {
  if (!tables.has(name)) tables.set(name, new Map());
  return tables.get(name)!;
};
const keyOf = (k: Item) => `${k.pk}|${k.sk}`;

class Cmd {
  constructor(public input: any) {}
}
class PutCommand extends Cmd {}
class GetCommand extends Cmd {}
class QueryCommand extends Cmd {}
class DeleteCommand extends Cmd {}
class UpdateCommand extends Cmd {}
class ScanCommand extends Cmd {}

const fakeDocClient = {
  send: async (cmd: Cmd) => {
    const i = cmd.input;
    const t = tableOf(i.TableName);
    if (cmd instanceof PutCommand) {
      // Round-trip through JSON like the wire does, so nothing survives by reference.
      t.set(keyOf(i.Item), JSON.parse(JSON.stringify(i.Item)));
      return {};
    }
    if (cmd instanceof GetCommand) return { Item: t.get(keyOf(i.Key)) };
    if (cmd instanceof DeleteCommand) {
      t.delete(keyOf(i.Key));
      return {};
    }
    if (cmd instanceof QueryCommand) {
      const pk = i.ExpressionAttributeValues[":pk"];
      return { Items: [...t.values()].filter((it) => it.pk === pk) };
    }
    if (cmd instanceof UpdateCommand) {
      const item = t.get(keyOf(i.Key)) ?? { ...i.Key };
      const set = /SET (.*)$/.exec(i.UpdateExpression)?.[1] ?? "";
      for (const part of set.split(",").map((s) => s.trim()).filter(Boolean)) {
        const [lhs, rhs] = part.split("=").map((s) => s.trim());
        const name = i.ExpressionAttributeNames?.[lhs] ?? lhs;
        item[name] = JSON.parse(JSON.stringify(i.ExpressionAttributeValues[rhs]));
      }
      t.set(keyOf(i.Key), item);
      return {};
    }
    throw new Error(`fake dynamodb: unsupported ${cmd.constructor.name}`);
  },
};

// Model stub: null => generateObject throws (AI outage).
let modelObject: Record<string, unknown> | null = null;
let lastSchemaKeys: string[] = [];

interface PolledEmail {
  messageId: string;
  from: string;
  subject: string;
  body: string;
  snippet: string;
}
let polledEmails: PolledEmail[] = [];

const packageStubs: Record<string, unknown> = {
  googleapis: { google: { auth: { OAuth2: FakeOAuth2 }, gmail: () => fakeGmail } },
  "google-auth-library": {},
  "@aws-sdk/client-dynamodb": { DynamoDBClient: class {} },
  "@aws-sdk/lib-dynamodb": {
    DynamoDBDocumentClient: { from: () => fakeDocClient },
    PutCommand, GetCommand, QueryCommand, DeleteCommand, UpdateCommand, ScanCommand,
  },
  ai: {
    generateObject: async (p: { schema: { shape: Record<string, unknown> } }) => {
      lastSchemaKeys = Object.keys(p.schema.shape);
      if (!modelObject) throw new Error("gateway down (simulated)");
      return { object: modelObject };
    },
  },
  "@/lib/email-poller": {
    pollAccountForEmails: async () => ({ emails: polledEmails, accessToken: "at", refreshToken: "rt" }),
  },
  "@/lib/email-notifier": { sendSyncErrorNotification: async () => {} },
  "@/lib/financial-document-processor": {
    processFinancialDocument: async () => {
      throw new Error("unexpected financial processing in harness");
    },
  },
};

const M = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const realLoad = M._load;
M._load = function (this: unknown, request: string, ...rest: unknown[]) {
  if (request in packageStubs) return packageStubs[request];
  if (/^(@aws-sdk\/|googleapis|google-auth-library|@ai-sdk\/)/.test(request)) {
    throw new Error(`harness tripwire: refusing to load ${request}`);
  }
  return realLoad.call(this, request, ...rest);
};
globalThis.fetch = (async () => {
  throw new Error("harness tripwire: fetch() is not allowed");
}) as typeof fetch;

process.env.API_SECRET_KEY = "harness-key";

// Real code under test, loaded only after the fakes are in place.
const db = require("@/lib/dynamodb");
const { runEmailProcessingJob } = require("@/lib/background-jobs");
const categorizeRoute = require("@/app/api/categorize/route");
const rulesRoute = require("@/app/api/rules/route");
const { NextRequest } = require("next/server");

// ---------------------------------------------------------------- helpers

const USER = "default-user";
const ACCOUNT = "acct1";
const quiet = { on: false };
const realError = console.error;
console.error = (...a: unknown[]) => {
  if (!quiet.on) realError(...a);
};

type Actions = Record<string, unknown>;

async function reset(rules: { name: string; actions: Actions; enabled?: boolean; conditions?: object }[]) {
  tables.clear();
  gmailCalls = [];
  failUnreadRemoval = false;
  await db.createGmailAccount({
    accountId: ACCOUNT, userId: USER, email: "me@example.com",
    accessToken: "at", refreshToken: "rt", tokenExpiry: Date.now() + 3600_000,
  });
  let n = 0;
  for (const r of rules) {
    await db.createCategorizationRule({
      ruleId: `rule${n++}`, userId: USER, accountIds: [ACCOUNT], name: r.name,
      type: "hybrid", conditions: r.conditions ?? {}, actions: r.actions,
      priority: 100 + n, enabled: r.enabled ?? true,
    });
  }
}

// A model that names `ruleName` and says yes to every action field it is asked about.
function eagerModel(ruleName: string, labels: string[] = []) {
  return {
    reasoning: "matches", matchedRuleName: ruleName,
    shouldMarkImportant: true, shouldPinConversation: true, shouldSkipInbox: true,
    shouldMarkReadAndLabel: true, shouldBlockAndUnsubscribe: true,
    suggestedLabels: labels, isFinancialDocument: false, financialDocumentType: "none",
    financialDocumentDescription: "", confidence: 0.9,
  };
}

const unreadRemovals = () => gmailCalls.filter((c) => c.op === "modify" && c.remove?.includes("UNREAD"));
const inboxRemovals = () => gmailCalls.filter((c) => c.op === "modify" && c.remove?.includes("INBOX"));
const modifies = () => gmailCalls.filter((c) => c.op === "modify");

function loggedEmails(): { appliedActions: string[]; categorization: string }[] {
  const out: any[] = [];
  for (const [name, t] of tables) if (name.endsWith("email-logs")) out.push(...t.values());
  return out;
}

let seq = 0;
async function runPoller(from = "Sender <s@news.com>") {
  polledEmails = [{ messageId: `m${++seq}`, from, subject: "hello", body: "body", snippet: "snip" }];
  quiet.on = true;
  const summary = await runEmailProcessingJob();
  quiet.on = false;
  const log = loggedEmails()[0];
  return {
    summary,
    applied: (log?.appliedActions ?? null) as string[] | null,
    categorization: log ? JSON.parse(log.categorization) : null,
  };
}

async function runManual(apiKey: string | null = "harness-key") {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers["x-api-key"] = apiKey;
  const req = new NextRequest("http://localhost/api/categorize", {
    method: "POST", headers,
    body: JSON.stringify({
      accountId: ACCOUNT, messageId: `m${++seq}`, from: "Sender <s@news.com>",
      subject: "hello", body: "body", snippet: "snip",
    }),
  });
  quiet.on = true;
  const res = await categorizeRoute.POST(req);
  quiet.on = false;
  return { status: res.status as number, json: await res.json() };
}

// ---------------------------------------------------------------- cases

async function main() {
  console.log("\n[A] poller (runEmailProcessingJob) — Gmail calls per rule shape");

  await reset([{ name: "R", actions: { markAsRead: true } }]);
  modelObject = eagerModel("R");
  {
    const r = await runPoller();
    check("markAsRead only: exactly one UNREAD removal", unreadRemovals().length, 1);
    check("markAsRead only: it is the only Gmail mutation", modifies(), [{ op: "modify", add: [], remove: ["UNREAD"] }]);
    check("markAsRead only: appliedActions", r.applied, ["marked_read"]);
    check("markAsRead only: logged categorization carries shouldMarkAsRead=true", r.categorization.shouldMarkAsRead, true);
    check("markAsRead only: job succeeded", [r.summary.status, r.summary.processedCount, r.summary.errorCount], ["success", 1, 0]);
    check("model was not asked about mark-as-read (schema keys)", lastSchemaKeys.includes("shouldMarkAsRead"), false);
  }

  await reset([{ name: "R", actions: { markAsRead: true, skipInbox: true } }]);
  {
    const r = await runPoller();
    check("markAsRead + skipInbox: one archive, one UNREAD removal", [inboxRemovals().length, unreadRemovals().length], [1, 1]);
    check("markAsRead + skipInbox: appliedActions", r.applied, ["archived", "marked_read"]);
  }

  await reset([{ name: "R", actions: { markAsRead: true, markReadAndLabel: true, applyLabels: ["News"] } }]);
  modelObject = eagerModel("R", ["News"]);
  {
    const r = await runPoller();
    check("markAsRead + markReadAndLabel + labels: exactly one UNREAD removal", unreadRemovals().length, 1);
    check("markAsRead + markReadAndLabel + labels: that call is the labelling one", unreadRemovals()[0].add, ["Label_News"]);
    check("markAsRead + markReadAndLabel + labels: no duplicate marked_read", r.applied, ["marked_read_and_labeled:News"]);
  }

  await reset([{ name: "R", actions: { markAsRead: true, markReadAndLabel: true } }]);
  modelObject = eagerModel("R");
  {
    const r = await runPoller();
    check("markAsRead + markReadAndLabel, no labels: standalone UNREAD removal happens", modifies(), [{ op: "modify", add: [], remove: ["UNREAD"] }]);
    check("markAsRead + markReadAndLabel, no labels: appliedActions", r.applied, ["marked_read"]);
  }

  await reset([{ name: "R", actions: { markAsRead: true, applyLabels: ["News"] } }]);
  modelObject = eagerModel("R", ["News"]);
  {
    const r = await runPoller();
    check("markAsRead + applyLabels: label call then separate UNREAD removal", modifies(), [
      { op: "modify", add: ["Label_News"], remove: [] },
      { op: "modify", add: [], remove: ["UNREAD"] },
    ]);
    check("markAsRead + applyLabels: appliedActions", r.applied, ["applied_labels:News", "marked_read"]);
  }

  await reset([{ name: "R", actions: { markAsRead: true, markImportant: true } }]);
  modelObject = eagerModel("R");
  {
    const r = await runPoller();
    check("markAsRead + markImportant: appliedActions", r.applied, ["marked_important", "marked_read"]);
  }

  await reset([{ name: "R", actions: { markAsRead: true, blockAndUnsubscribe: true } }]);
  {
    const r = await runPoller();
    check("markAsRead + blockAndUnsubscribe: exactly one UNREAD removal", unreadRemovals().length, 1);
    check("markAsRead + blockAndUnsubscribe: marked_read logged once, last",
      [r.applied?.filter((a) => a === "marked_read").length, r.applied?.at(-1)], [1, "marked_read"]);
    check("markAsRead + blockAndUnsubscribe: block path still ran (some block_/blocked_ action logged)",
      r.applied?.some((a) => /^(blocked_sender|already_blocked|block_error)/.test(a)), true);
    console.log(`       (info) appliedActions = ${JSON.stringify(r.applied)}`);
  }

  console.log("\n[B] poller — rules without markAsRead behave as before");

  await reset([{ name: "R", actions: { skipInbox: true } }]);
  modelObject = eagerModel("R");
  {
    const r = await runPoller();
    check("skipInbox rule: no UNREAD removal", unreadRemovals().length, 0);
    check("skipInbox rule: appliedActions unchanged", r.applied, ["archived"]);
    check("skipInbox rule: shouldMarkAsRead is a definite false", r.categorization.shouldMarkAsRead, false);
  }

  await reset([{ name: "R", actions: { markReadAndLabel: true, applyLabels: ["News"] } }]);
  modelObject = eagerModel("R", ["News"]);
  {
    const r = await runPoller();
    check("legacy markReadAndLabel rule: one combined call, as before", modifies(), [{ op: "modify", add: ["Label_News"], remove: ["UNREAD"] }]);
    check("legacy markReadAndLabel rule: appliedActions unchanged", r.applied, ["marked_read_and_labeled:News"]);
  }

  await reset([{ name: "R", actions: { markReadAndLabel: true } }]);
  modelObject = eagerModel("R");
  {
    const r = await runPoller();
    check("legacy markReadAndLabel without labels: still a no-op (not promoted to mark-read)", [modifies().length, r.applied], [0, []]);
  }

  await reset([{ name: "R", actions: { markAsRead: false, skipInbox: true } }]);
  {
    const r = await runPoller();
    check("explicit markAsRead:false: no UNREAD removal", [unreadRemovals().length, r.applied], [0, ["archived"]]);
  }

  console.log("\n[C] poller — match / no-match / outage paths");

  await reset([{ name: "R", actions: { markAsRead: true } }]);
  modelObject = { ...eagerModel(""), shouldSkipInbox: false };
  {
    const r = await runPoller();
    check("no rule matched: nothing touched", [modifies().length, r.applied, r.categorization.shouldMarkAsRead], [0, [], false]);
  }

  await reset([{ name: "R", actions: { markAsRead: true, skipInbox: true }, conditions: { senderDomain: ["news.com"] } }]);
  modelObject = { ...eagerModel(""), shouldSkipInbox: false, shouldMarkImportant: false };
  {
    const r = await runPoller();
    check("condition match while the model names no rule: mark-read still applied (rule-derived)",
      [unreadRemovals().length, r.applied], [1, ["marked_read"]]);
  }

  await reset([{ name: "R", actions: { markAsRead: true }, enabled: false }]);
  modelObject = eagerModel("R");
  {
    const r = await runPoller();
    check("disabled markAsRead rule: nothing touched", [modifies().length, r.applied, r.categorization.shouldMarkAsRead], [0, [], false]);
  }

  await reset([{ name: "R", actions: { markAsRead: true }, conditions: { senderDomain: ["news.com"] } }]);
  modelObject = null;
  {
    const r = await runPoller();
    check("AI outage, conditions match: fallback still marks read once", [unreadRemovals().length, r.applied], [1, ["marked_read"]]);
    check("AI outage is reported", [r.summary.status, r.summary.aiFailureCount], ["partial", 1]);
  }
  {
    await reset([{ name: "R", actions: { markAsRead: true }, conditions: { senderDomain: ["news.com"] } }]);
    const r = await runPoller("Other <o@elsewhere.com>");
    check("AI outage, conditions do not match: nothing touched", [modifies().length, r.applied], [0, []]);
  }

  await reset([{ name: "R", actions: { markAsRead: true } }]);
  modelObject = eagerModel("R");
  failUnreadRemoval = true;
  {
    const r = await runPoller();
    check("Gmail failure on mark-read: counted as an error, not logged as marked",
      [r.summary.errorCount, r.summary.processedCount, r.applied], [1, 0, null]);
  }

  console.log("\n[D] poller — two emails in one run do not share dedupe state");
  await reset([{ name: "R", actions: { markAsRead: true, markReadAndLabel: true, applyLabels: ["News"] } }]);
  modelObject = eagerModel("R", ["News"]);
  {
    // First email takes the combined path; then the model drops the labels for the second.
    polledEmails = [
      { messageId: "d1", from: "a@news.com", subject: "s", body: "b", snippet: "" },
      { messageId: "d2", from: "a@news.com", subject: "s", body: "b", snippet: "" },
    ];
    let n = 0;
    (packageStubs.ai as any).generateObject = async () => ({ object: eagerModel("R", n++ === 0 ? ["News"] : []) });
    await runEmailProcessingJob();
    const byMsg = Object.fromEntries(loggedEmails().map((l: any) => [l.messageId, l.appliedActions]));
    check("email 1 combined, email 2 standalone", byMsg, { d1: ["marked_read_and_labeled:News"], d2: ["marked_read"] });
    check("two UNREAD removals in total, one per email", unreadRemovals().length, 2);
    (packageStubs.ai as any).generateObject = async () => {
      if (!modelObject) throw new Error("gateway down (simulated)");
      return { object: modelObject };
    };
  }

  console.log("\n[E] manual route (POST /api/categorize)");

  await reset([{ name: "R", actions: { markAsRead: true } }]);
  modelObject = eagerModel("R");
  {
    const r = await runManual();
    check("markAsRead only: 200 + one UNREAD removal", [r.status, modifies()], [200, [{ op: "modify", add: [], remove: ["UNREAD"] }]]);
    check("markAsRead only: appliedActions", r.json.appliedActions, ["marked_read"]);
    check("markAsRead only: response carries shouldMarkAsRead", r.json.categorization.shouldMarkAsRead, true);
    check("markAsRead only: log written with the action", loggedEmails()[0].appliedActions, ["marked_read"]);
  }

  await reset([{ name: "R", actions: { markAsRead: true, skipInbox: true } }]);
  {
    const r = await runManual();
    check("markAsRead + skipInbox", [inboxRemovals().length, unreadRemovals().length, r.json.appliedActions], [1, 1, ["archived", "marked_read"]]);
  }

  await reset([{ name: "R", actions: { markAsRead: true, markReadAndLabel: true, applyLabels: ["News"] } }]);
  modelObject = eagerModel("R", ["News"]);
  {
    const r = await runManual();
    check("markAsRead + markReadAndLabel + labels: exactly one UNREAD removal", unreadRemovals().length, 1);
    check("markAsRead + markReadAndLabel + labels: marked_read appears once",
      r.json.appliedActions, ["applied_labels:News", "marked_read"]);
  }

  await reset([{ name: "R", actions: { markAsRead: true, markReadAndLabel: true } }]);
  modelObject = eagerModel("R");
  {
    const r = await runManual();
    check("markAsRead + markReadAndLabel, no labels", [unreadRemovals().length, r.json.appliedActions], [1, ["marked_read"]]);
  }

  await reset([{ name: "R", actions: { skipInbox: true } }]);
  {
    const r = await runManual();
    check("rule without markAsRead: no UNREAD removal", [unreadRemovals().length, r.json.appliedActions], [0, ["archived"]]);
    check("rule without markAsRead: definite false in response", r.json.categorization.shouldMarkAsRead, false);
  }

  await reset([{ name: "R", actions: { markAsRead: true, blockAndUnsubscribe: true } }]);
  {
    const r = await runManual();
    check("markAsRead + blockAndUnsubscribe: one UNREAD removal, marked_read once",
      [unreadRemovals().length, r.json.appliedActions.filter((a: string) => a === "marked_read").length], [1, 1]);
    console.log(`       (info) appliedActions = ${JSON.stringify(r.json.appliedActions)}`);
  }

  await reset([]);
  {
    const r = await runManual();
    check("no rules at all: definite false, nothing touched",
      [r.json.categorization.shouldMarkAsRead, modifies().length, r.json.appliedActions], [false, 0, []]);
  }

  await reset([{ name: "R", actions: { markAsRead: true } }]);
  failUnreadRemoval = true;
  {
    const r = await runManual();
    check("Gmail failure on mark-read: reported, not claimed", [r.status, r.json.appliedActions], [200, ["error_applying_actions"]]);
  }

  await reset([{ name: "R", actions: { markAsRead: true } }]);
  {
    const r = await runManual(null);
    check("no API key: 401 and no Gmail call", [r.status, gmailCalls.length], [401, 0]);
  }

  console.log("\n[F] rule persistence (/api/rules handlers -> lib/dynamodb -> fake table)");
  await reset([]);
  {
    const post = (body: object, method = "POST") =>
      new NextRequest("http://localhost/api/rules", {
        method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
    const list = async () =>
      (await (await rulesRoute.GET(new NextRequest("http://localhost/api/rules"))).json()).rules as any[];

    const created = await (await rulesRoute.POST(post({
      accountIds: [ACCOUNT], name: "Reader", type: "condition",
      conditions: { senderDomain: ["news.com"] }, actions: { markAsRead: true }, priority: 5,
    }))).json();
    check("POST echoes actions.markAsRead", created.rule.actions, { markAsRead: true });
    check("GET returns actions.markAsRead", (await list())[0].actions, { markAsRead: true });

    await rulesRoute.POST(post({
      accountIds: [ACCOUNT], name: "Legacy", type: "condition", actions: { skipInbox: true }, priority: 9,
    }));
    const legacy = (await list()).find((r) => r.name === "Legacy");
    check("rule created without the field has no markAsRead key", "markAsRead" in legacy.actions, false);

    await rulesRoute.PUT(post({ ruleId: created.rule.ruleId, actions: { markAsRead: false, skipInbox: true } }, "PUT"));
    check("PUT can switch it off", (await list()).find((r) => r.name === "Reader").actions, { markAsRead: false, skipInbox: true });

    await rulesRoute.PUT(post({ ruleId: legacy.ruleId, actions: { skipInbox: true, markAsRead: true } }, "PUT"));
    check("PUT can switch it on for an older rule", (await list()).find((r) => r.name === "Legacy").actions, { skipInbox: true, markAsRead: true });

    await rulesRoute.PUT(post({ ruleId: legacy.ruleId, enabled: false }, "PUT"));
    check("PUT of an unrelated field leaves actions alone", (await list()).find((r) => r.name === "Legacy").actions, { skipInbox: true, markAsRead: true });

    // And the persisted rule drives the poller end to end ("Reader" outranks it, so park it).
    await rulesRoute.PUT(post({ ruleId: created.rule.ruleId, enabled: false }, "PUT"));
    await rulesRoute.PUT(post({ ruleId: legacy.ruleId, enabled: true, conditions: { senderDomain: ["news.com"] } }, "PUT"));
    modelObject = null;
    gmailCalls = [];
    const r = await runPoller();
    check("persisted rule read back by the poller marks read", [unreadRemovals().length, r.applied], [1, ["archived", "marked_read"]]);
  }

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  realError(e);
  process.exit(1);
});
