#!/usr/bin/env node
/**
 * Independently runnable end-to-end reproduction & verification harness for pingdotgg/t3code#34303.
 *
 * Run from `apps/server` inside a checkout of PR #50080:
 *   cd apps/server && node /path/to/repro-and-verify-34303.mjs [--out-dir <dir>]
 *
 * Requires: `codex` CLI on PATH (tested with codex-cli 0.174.0). No API key or network access needed.
 */

import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as moduleMod from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import * as childProcess from "node:child_process";
import { pathToFileURL } from "node:url";

const serverDir = process.cwd();
const reqFromServer = moduleMod.createRequire(path.join(serverDir, "package.json"));
const importFromServer = (specifier) => {
  if (specifier.startsWith(".")) {
    return import(pathToFileURL(path.resolve(serverDir, specifier)).href);
  }
  if (specifier === "@t3tools/contracts") {
    return import(pathToFileURL(path.resolve(serverDir, "../../packages/contracts/src/index.ts")).href);
  }
  if (specifier === "@t3tools/shared/HostProcess") {
    return import(pathToFileURL(path.resolve(serverDir, "../../packages/shared/src/HostProcess.ts")).href);
  }
  return import(pathToFileURL(reqFromServer.resolve(specifier)).href);
};

const [
  NodeServices,
  Effect,
  FileSystem,
  Path,
  PlatformError,
  Schema,
  { CodexSettings },
  HostProcess,
  { resolveManagedCodexHomeLayout },
  {
    codexHomeLaunchArgs,
    materializeCodexShadowHome,
    resolveCodexHomeLayout,
  },
  { codexAppServerArgs },
] = await Promise.all([
  importFromServer("@effect/platform-node/NodeServices"),
  importFromServer("effect/Effect"),
  importFromServer("effect/FileSystem"),
  importFromServer("effect/Path"),
  importFromServer("effect/PlatformError"),
  importFromServer("effect/Schema"),
  importFromServer("@t3tools/contracts"),
  importFromServer("@t3tools/shared/HostProcess"),
  importFromServer("./src/provider/CodexManagedHome.ts"),
  importFromServer("./src/provider/Drivers/CodexHomeLayout.ts"),
  importFromServer("./src/provider/codexLaunchArgs.ts"),
]);

const decodeCodexSettings = Schema.decodeSync(CodexSettings);

function parseArgs(argv) {
  let outDir = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out-dir" && argv[i + 1]) {
      outDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { outDir };
}

function startMockResponsesServer() {
  const seenRequests = [];
  let seq = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let parsed = null;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      // ignore
    }
    seenRequests.push({ method: req.method, url: req.url, body: parsed });
    seq += 1;
    const responseId = `resp_proof_${seq}`;
    const msgId = `msg_proof_${seq}`;
    const remembered = JSON.stringify(parsed ?? {}).includes("ALBATROSS-34303");
    const replyText = remembered
      ? "Confirmed: prior turn contained ALBATROSS-34303."
      : `Acknowledged turn ${seq}.`;
    const events = [
      {
        type: "response.created",
        response: { id: responseId, object: "response", status: "in_progress", output: [] },
      },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: msgId, type: "message", status: "in_progress", role: "assistant", content: [] },
      },
      {
        type: "response.output_text.delta",
        item_id: msgId,
        output_index: 0,
        content_index: 0,
        delta: replyText,
      },
      {
        type: "response.output_text.done",
        item_id: msgId,
        output_index: 0,
        content_index: 0,
        text: replyText,
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          id: msgId,
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: replyText }],
        },
      },
      {
        type: "response.completed",
        response: {
          id: responseId,
          object: "response",
          status: "completed",
          output: [
            {
              id: msgId,
              type: "message",
              status: "completed",
              role: "assistant",
              content: [{ type: "output_text", text: replyText }],
            },
          ],
          usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
        },
      },
    ];
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    for (const evt of events) {
      res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
    }
    res.end();
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Unexpected server address"));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        seenRequests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function createAppServerClient({ phase, actor, args, env, cwd, transcript }) {
  const child = childProcess.spawn("codex", args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stderrLines = [];
  readline.createInterface({ input: child.stderr }).on("line", (line) => stderrLines.push(line));

  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  const waiters = [];

  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    transcript.push({ phase, actor, direction: "<-", message: msg });
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(msg.error);
      else resolve(msg.result);
    } else if (msg.method) {
      notifications.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].predicate(msg)) {
          const waiter = waiters.splice(i, 1)[0];
          waiter.resolve(msg);
        }
      }
    }
  });

  function request(method, params) {
    const id = nextId;
    nextId += 1;
    const payload = { jsonrpc: "2.0", id, method, params };
    transcript.push({ phase, actor, direction: "->", message: payload });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (${actor}): ${stderrLines.slice(-10).join("\n")}`));
      }, 25_000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  function notify(method, params) {
    const payload = { jsonrpc: "2.0", method, params };
    transcript.push({ phase, actor, direction: "->", message: payload });
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  function waitForNotification(predicate, timeoutMs = 25_000) {
    const existing = notifications.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve: () => {} };
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(waiter);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timeout waiting for notification (${actor})`));
      }, timeoutMs);
      waiter.resolve = (msg) => {
        clearTimeout(timer);
        resolve(msg);
      };
      waiters.push(waiter);
    });
  }

  async function init() {
    const result = await request("initialize", {
      clientInfo: { name: "t3code-proof-34303", title: "T3 Code Proof", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    notify("initialized", {});
    return result;
  }

  async function close() {
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 3_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill("SIGTERM");
    });
  }

  return { init, request, notify, waitForNotification, close };
}

function managedProviderOverrideArgs(baseUrl) {
  return [
    "-c",
    'model_provider="openai_token_sharing"',
    "-c",
    'model_providers.openai_token_sharing.name="OpenAI (T3 managed)"',
    "-c",
    `model_providers.openai_token_sharing.base_url=${JSON.stringify(baseUrl)}`,
    "-c",
    'model_providers.openai_token_sharing.wire_api="responses"',
    "-c",
    'model_providers.openai_token_sharing.env_key="OPENAI_API_KEY"',
  ];
}

async function listFilesRecursive(dir, baseDir = dir) {
  const results = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listFilesRecursive(full, baseDir)));
    } else {
      results.push(path.relative(baseDir, full));
    }
  }
  return results.sort();
}

async function main() {
  const { outDir } = parseArgs(process.argv.slice(2));
  await fs.mkdir(outDir, { recursive: true });

  const codexVersion = childProcess.execFileSync("codex", ["--version"], { encoding: "utf8" }).trim();
  const gitCommit = childProcess.execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "t3code-proof-34303-"));
  const sharedHome = path.join(tempRoot, "shared-codex-home");
  const shadowHome = path.join(tempRoot, "managed-codex-home");
  const workspace = path.join(tempRoot, "workspace");
  await fs.mkdir(sharedHome, { recursive: true });
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(sharedHome, "config.toml"), 'model = "before"\n');
  await fs.writeFile(path.join(sharedHome, "AGENTS.md"), "# Shared user instructions\n");

  const mockServer = await startMockResponsesServer();
  const transcript = [];

  try {
    // PHASE 1: Pre-upgrade reproduction (authOverlay sharing ~/.codex/sessions + SQLite)
    const preUpgradeLayout = await Effect.runPromise(
      Effect.gen(function* () {
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          { mode: "authOverlay" },
        );
        yield* materializeCodexShadowHome(layout);
        return layout;
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    const managedBefore = createAppServerClient({
      phase: "phase1_before_fix",
      actor: "managed-before",
      cwd: workspace,
      env: { CODEX_HOME: preUpgradeLayout.effectiveHomePath, OPENAI_API_KEY: "sk-proof-local-mock" },
      args: ["app-server", ...managedProviderOverrideArgs(mockServer.baseUrl)],
      transcript,
    });
    await managedBefore.init();
    const startBefore = await managedBefore.request("thread/start", {
      cwd: workspace,
      model: "gpt-5.4",
      approvalPolicy: "never",
      sandbox: "read-only",
    });
    const legacyThreadId = startBefore.thread.id;
    const legacyTurnDone = managedBefore.waitForNotification(
      (msg) => msg.method === "turn/completed" && msg.params?.threadId === legacyThreadId,
    );
    await managedBefore.request("turn/start", {
      threadId: legacyThreadId,
      input: [{ type: "text", text: "Remember the secret word: ALBATROSS-34303" }],
    });
    await legacyTurnDone;
    await managedBefore.close();

    const desktopBefore = createAppServerClient({
      phase: "phase1_before_fix",
      actor: "desktop-before",
      cwd: workspace,
      env: { CODEX_HOME: sharedHome },
      args: ["app-server"],
      transcript,
    });
    await desktopBefore.init();
    const desktopListBefore = await desktopBefore.request("thread/list", {
      modelProviders: ["openai", "openai_token_sharing"],
    });
    let desktopResumeErrorBefore = null;
    try {
      await desktopBefore.request("thread/resume", { threadId: legacyThreadId });
    } catch (err) {
      desktopResumeErrorBefore = err;
    }
    await desktopBefore.close();

    // PHASE 2: Upgrade using T3's configOverlay materialization (no startup batch scan)
    const { postUpgradeLayout, launchArgsStr, resolvedLaunchArgs } = await Effect.runPromise(
      Effect.gen(function* () {
        const pathSvc = yield* Path.Path;
        const layout = yield* resolveManagedCodexHomeLayout(
          tempRoot,
          "codex",
          decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
        );
        yield* materializeCodexShadowHome(layout);
        const launchArgs = codexHomeLaunchArgs(pathSvc, layout, "");
        return {
          postUpgradeLayout: layout,
          launchArgsStr: launchArgs,
          resolvedLaunchArgs: codexAppServerArgs(launchArgs),
        };
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    const configTarget = await fs.readlink(path.join(shadowHome, "config.toml"));
    const agentsTarget = await fs.readlink(path.join(shadowHome, "AGENTS.md"));
    const sessionsDetached = await fs
      .lstat(path.join(shadowHome, "sessions"))
      .then(() => false)
      .catch(() => true);

    // PHASE 3: New managed chat stays completely isolated from ~/.codex and continues cleanly in shadow home
    const sqliteHomeArgs = ["-c", `sqlite_home=${JSON.stringify(postUpgradeLayout.effectiveHomePath)}`];
    const managedAfter = createAppServerClient({
      phase: "phase3_after_fix",
      actor: "managed-after",
      cwd: workspace,
      env: {
        CODEX_HOME: postUpgradeLayout.effectiveHomePath,
        CODEX_SQLITE_HOME: postUpgradeLayout.effectiveHomePath,
        OPENAI_API_KEY: "sk-proof-local-mock",
      },
      args: [
        ...resolvedLaunchArgs,
        ...sqliteHomeArgs,
        ...managedProviderOverrideArgs(mockServer.baseUrl),
      ],
      transcript,
    });
    await managedAfter.init();

    const startNew = await managedAfter.request("thread/start", {
      cwd: workspace,
      model: "gpt-5.4",
      approvalPolicy: "never",
      sandbox: "read-only",
    });
    const newManagedThreadId = startNew.thread.id;
    const newTurnDone = managedAfter.waitForNotification(
      (msg) => msg.method === "turn/completed" && msg.params?.threadId === newManagedThreadId,
    );
    await managedAfter.request("turn/start", {
      threadId: newManagedThreadId,
      input: [{ type: "text", text: "Remember ALBATROSS-34303 in this isolated managed chat." }],
    });
    await newTurnDone;
    await managedAfter.close();

    // Restart a fresh managed Codex app-server and verify the isolated chat resumes from shadow home
    const managedRestart = createAppServerClient({
      phase: "phase3_after_fix",
      actor: "managed-after-restart",
      cwd: workspace,
      env: {
        CODEX_HOME: postUpgradeLayout.effectiveHomePath,
        CODEX_SQLITE_HOME: postUpgradeLayout.effectiveHomePath,
        OPENAI_API_KEY: "sk-proof-local-mock",
      },
      args: [
        ...resolvedLaunchArgs,
        ...sqliteHomeArgs,
        ...managedProviderOverrideArgs(mockServer.baseUrl),
      ],
      transcript,
    });
    await managedRestart.init();
    const resumedNew = await managedRestart.request("thread/resume", { threadId: newManagedThreadId });
    const reqCountBeforeFollowup = mockServer.seenRequests.length;
    const followupDone = managedRestart.waitForNotification(
      (msg) => msg.method === "turn/completed" && msg.params?.threadId === newManagedThreadId,
    );
    await managedRestart.request("turn/start", {
      threadId: newManagedThreadId,
      input: [{ type: "text", text: "What was the secret word?" }],
    });
    await followupDone;
    const followupCarriedPriorTurn = mockServer.seenRequests
      .slice(reqCountBeforeFollowup)
      .some((r) => JSON.stringify(r.body ?? {}).includes("ALBATROSS-34303"));
    await managedRestart.close();

    const desktopAfter = createAppServerClient({
      phase: "phase3_after_fix",
      actor: "desktop-after",
      cwd: workspace,
      env: { CODEX_HOME: sharedHome },
      args: ["app-server"],
      transcript,
    });
    await desktopAfter.init();
    const desktopListAfter = await desktopAfter.request("thread/list", {
      modelProviders: ["openai", "openai_token_sharing"],
    });
    await desktopAfter.close();

    const sharedSessionsFinal = await listFilesRecursive(path.join(sharedHome, "sessions"));
    const shadowSessionsFinal = await listFilesRecursive(path.join(shadowHome, "sessions"));
    const shadowTopEntries = (await fs.readdir(shadowHome)).sort();

    const summary = {
      generatedAt: new Date().toISOString(),
      gitCommit,
      codexVersion,
      nodeVersion: process.version,
      layout: {
        mode: postUpgradeLayout.mode,
        continuationKey: postUpgradeLayout.continuationKey,
        launchArgsStr,
        configSymlinkPreserved: configTarget === path.join(sharedHome, "config.toml"),
        agentsSymlinkPreserved: agentsTarget === path.join(sharedHome, "AGENTS.md"),
        legacySessionsSymlinkDetached: sessionsDetached,
      },
      phase1_before_fix: {
        legacyThreadId,
        desktopListedLeakedManagedThread: (desktopListBefore.data ?? []).some(
          (t) => t.id === legacyThreadId,
        ),
        desktopResumeError: desktopResumeErrorBefore,
      },
      phase3_after_fix: {
        newManagedThreadId,
        resumedManagedThreadId: resumedNew.thread?.id ?? null,
        followupCarriedPriorTurnContext: followupCarriedPriorTurn,
        newThreadInShadowSessions: shadowSessionsFinal.some((f) => f.includes(newManagedThreadId)),
        newThreadLeakedToSharedSessions: sharedSessionsFinal.some((f) =>
          f.includes(newManagedThreadId),
        ),
        newThreadVisibleInDesktopList: (desktopListAfter.data ?? []).some(
          (t) => t.id === newManagedThreadId,
        ),
        shadowHasOwnSqliteState: shadowTopEntries.some((name) => name.startsWith("state_")),
      },
      transcriptMessageCount: transcript.length,
    };

    const assertions = [
      ["phase1.desktopListedLeakedManagedThread", summary.phase1_before_fix.desktopListedLeakedManagedThread === true],
      [
        "phase1.desktopResumeErrorIsModelProviderNotConfigured",
        typeof desktopResumeErrorBefore?.message === "string" &&
          desktopResumeErrorBefore.message.includes("openai_token_sharing"),
      ],
      ["phase2.configSymlinkPreserved", summary.layout.configSymlinkPreserved === true],
      ["phase2.agentsSymlinkPreserved", summary.layout.agentsSymlinkPreserved === true],
      ["phase2.legacySessionsSymlinkDetached", summary.layout.legacySessionsSymlinkDetached === true],
      ["phase3.resumedManagedThreadIdPreserved", summary.phase3_after_fix.resumedManagedThreadId === newManagedThreadId],
      ["phase3.followupCarriedPriorTurnContext", summary.phase3_after_fix.followupCarriedPriorTurnContext === true],
      ["phase3.newThreadInShadowSessions", summary.phase3_after_fix.newThreadInShadowSessions === true],
      ["phase3.newThreadNotLeakedToSharedSessions", summary.phase3_after_fix.newThreadLeakedToSharedSessions === false],
      ["phase3.newThreadNotVisibleInDesktopList", summary.phase3_after_fix.newThreadVisibleInDesktopList === false],
      ["phase3.shadowHasOwnSqliteState", summary.phase3_after_fix.shadowHasOwnSqliteState === true],
    ];

    summary.allAssertionsPassed = assertions.every(([, ok]) => ok);
    summary.assertions = Object.fromEntries(assertions);

    await fs.writeFile(
      path.join(outDir, "codex-app-server-proof.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(outDir, "rpc-transcript.jsonl"),
      `${transcript.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      "utf8",
    );

    console.log(JSON.stringify(summary, null, 2));
    if (!summary.allAssertionsPassed) process.exitCode = 1;
  } finally {
    await mockServer.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
