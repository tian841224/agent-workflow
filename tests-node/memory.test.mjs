import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fixtureTemp } from "./helpers/temp.mjs";
import { sourceModule } from "./source-module.mjs";

// Cross-platform memory injection, observed through the CLI against fixture home directories laid
// out the way each platform writes its own memory.
const cli = join(process.cwd(), "dist", "agent-workflow.mjs");
const hookBundle = join(process.cwd(), "dist", "agent-workflow-hook.mjs");
const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_NOSYSTEM: "1" };
const chars = (value) => Array.from(value).length;
// Fixtures lay out Claude's store with the runtime's own slug function; the slug rule itself is
// pinned to literal paths in its own test below.
const { claudeProjectSlug } = await sourceModule("src/native-memory.ts");

function world() {
  const base = realpathSync.native(fixtureTemp("agent-workflow-memory-"));
  const home = join(base, "home");
  const repo = join(base, "work", "my.app");
  const env = { ...process.env, ...GIT_ENV, HOME: home, USERPROFILE: home };
  delete env.CODEX_HOME; delete env.CLAUDE_CONFIG_DIR;
  const write = (path, content) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
  mkdirSync(repo, { recursive: true });
  spawnSync("git", ["-C", repo, "init", "-q"], { env });
  const memory = (args, payload) => {
    const result = spawnSync(process.execPath, [cli, "memory-context", ...args], { encoding: "utf8", env, input: payload === undefined ? "" : JSON.stringify({ cwd: repo, ...payload }) });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
  };
  const prompt = (platform, text, session = "s1") => memory(["--platform", platform, "--event", "UserPromptSubmit"], { prompt: text, session_id: session })?.hookSpecificOutput.additionalContext || "";
  const query = (terms, platform) => memory(["--query", terms, "--cwd", repo, ...(platform ? ["--platform", platform] : [])]).results;
  return { base, home, repo, env, write, memory, prompt, query };
}

function seedClaude(box) {
  const project = join(box.home, ".claude", "projects", claudeProjectSlug(box.repo), "memory");
  box.write(join(project, "MEMORY.md"), "- [Deploy](deploy.md) — index line\n");
  box.write(join(project, "deploy.md"), "---\nname: deploy-window\ndescription: when deploys run\ntype: project\n---\nDeploys run only on Thursday afternoons.\n");
  box.write(join(box.home, ".claude", "agent-memory", "reviewer", "MEMORY.md"), "Reviewer prefers small diffs.\n");
  box.write(join(box.home, ".claude", "CLAUDE.md"), "Instruction file, not memory: claude-instruction-marker\n");
  box.write(join(box.home, ".claude", "rules", "style.md"), "claude-rule-marker\n");
  box.write(join(box.home, ".claude", "memory", "old.md"), "claude-legacy-marker\n");
}

function seedCodex(box, root = join(box.home, ".codex")) {
  box.write(join(root, "memories", "memory_summary.md"), "v1\n\n## User Profile\nBackend engineer.\n\n## User preferences\nPrefers pnpm over npm.\n\n## General Tips\nRun linters first.\n\n## What's in Memory\ncodex-index-marker\n");
  box.write(join(root, "memories", "MEMORY.md"), [
    "# Task Group: my.app billing",
    "",
    "scope: billing fixes",
    `applies_to: cwd=${box.repo}; reuse_rule=same checkout`,
    "",
    "## Task 1: invoice rounding",
    "",
    "### keywords",
    "",
    "- invoice, rounding",
    "",
    "## Reusable knowledge",
    "",
    "- Invoices round half-even.",
    "",
    "# Task Group: other repo",
    "",
    "scope: unrelated",
    "applies_to: cwd=/srv/other; reuse_rule=never",
    "",
    "## Task 1: other-task-marker",
    "",
    "## User preferences",
    "",
    "- Always answer in Traditional Chinese.",
    ""
  ].join("\n"));
  box.write(join(root, "memories", "raw_memories.md"), "codex-raw-marker\n");
  box.write(join(root, "memories", "phase2_workspace_diff.md"), "codex-diff-marker\n");
  box.write(join(root, "memories", "rollout_summaries", "a.md"), "codex-rollout-marker\n");
  box.write(join(root, "memories", "skills", "x", "SKILL.md"), "codex-skill-marker\n");
  box.write(join(root, "memory", "old.md"), "codex-legacy-marker\n");
}

function seedGemini(box) {
  box.write(join(box.home, ".gemini", "GEMINI.md"), [
    "# My rules",
    "gemini-instruction-marker",
    "",
    "<!-- agent-workflow v8 managed:start -->",
    "## Gemini Added Memories",
    "- managed-block-marker",
    "<!-- agent-workflow v8 managed:end -->",
    "",
    "## Gemini Added Memories",
    "- The staging cluster is called aurora.",
    ""
  ].join("\n"));
  box.write(join(box.home, ".gemini", "antigravity", "knowledge", "k1", "artifacts", "overview.md"), "# Payment gateway\nThe payment gateway retries three times.\n");
  box.write(join(box.home, ".gemini", "antigravity", "brain", "c1", "scratch.md"), "gemini-brain-marker\n");
}

test("each platform's memory is read from its own store, and instruction files and pipeline intermediates are not", () => {
  const box = world();
  seedClaude(box); seedCodex(box); seedGemini(box);
  const stopWords = spawnSync(process.execPath, [cli, "memory-context", "--query", "the fix", "--cwd", box.repo], { encoding: "utf8", env: box.env });
  assert.notEqual(stopWords.status, 0, "stop words alone are no query");
  assert.match(stopWords.stderr, /needs --query/);
  const found = (terms) => box.query(terms).map((entry) => `${entry.platform}:${entry.scope}:${entry.title}`);
  assert.deepEqual(found("thursday"), ["claude:project:deploy-window"]);
  assert.deepEqual(found("diffs"), ["claude:general:agent-memory/reviewer"]);
  assert.deepEqual(found("pnpm"), ["codex:general:User preferences"]);
  assert.deepEqual(found("half-even"), ["codex:project:my.app billing"]);
  assert.deepEqual(found("traditional chinese"), ["codex:other-project:other repo：User preferences"]);
  assert.deepEqual(found("aurora"), ["gemini:general:The staging cluster is called aurora."]);
  assert.deepEqual(found("gateway"), ["gemini:general:Payment gateway"]);
  for (const marker of ["claude-instruction-marker", "claude-rule-marker", "claude-legacy-marker", "codex-index-marker", "codex-raw-marker", "codex-diff-marker", "codex-rollout-marker", "codex-skill-marker", "codex-legacy-marker", "other-task-marker", "gemini-instruction-marker", "managed-block-marker", "gemini-brain-marker", "index line"]) {
    assert.deepEqual(box.query(marker), [], marker);
  }
});

test("Claude's project directory is the repository root with every non-alphanumeric character replaced by -", () => {
  const cases = process.platform === "win32"
    ? [["C:\\Users\\u\\my.app", "C--Users-u-my-app"], ["D:\\src\\a_b c\\x-1", "D--src-a-b-c-x-1"]]
    : [["/home/u/my.app", "-home-u-my-app"], ["/srv/a_b c/x-1", "-srv-a-b-c-x-1"]];
  for (const [root, slug] of cases) assert.equal(claudeProjectSlug(root), slug, root);
});

test("CLAUDE_CONFIG_DIR and CODEX_HOME relocate the stores, and memories_v2 is read too", () => {
  const box = world();
  const claude = join(box.base, "claude-config");
  box.write(join(claude, "projects", claudeProjectSlug(box.repo), "memory", "note.md"), "# relocated-claude\nMoved config dir.\n");
  const codex = join(box.base, "codex-home");
  box.write(join(codex, "memories_v2", "memory_summary.md"), "v1\n\n## User preferences\nrelocated-codex preference\n");
  const result = spawnSync(process.execPath, [cli, "memory-context", "--query", "relocated", "--cwd", box.repo], { encoding: "utf8", env: { ...box.env, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex } });
  assert.deepEqual(JSON.parse(result.stdout).results.map((entry) => entry.platform).sort(), ["claude", "codex"]);
});

test("a linked worktree reads the main checkout's Claude project memory", () => {
  const box = world();
  spawnSync("git", ["-C", box.repo, "commit", "-q", "--allow-empty", "-m", "init"], { env: box.env });
  const worktree = join(box.base, "work", "feature");
  assert.equal(spawnSync("git", ["-C", box.repo, "worktree", "add", "-q", worktree], { env: box.env }).status, 0);
  seedClaude(box);
  const result = spawnSync(process.execPath, [cli, "memory-context", "--query", "thursday", "--cwd", worktree], { encoding: "utf8", env: box.env });
  assert.deepEqual(JSON.parse(result.stdout).results.map((entry) => entry.title), ["deploy-window"]);
});

test("the hook never injects the current platform's own memory", () => {
  const box = world();
  seedCodex(box); seedClaude(box); seedGemini(box);
  const fromClaude = box.prompt("Claude", "thursday deploy and pnpm and aurora");
  assert.doesNotMatch(fromClaude, /\[claude\]|Thursday/);
  assert.match(fromClaude, /\[codex\]/);
  const fromCodex = box.prompt("Codex", "thursday deploy and pnpm", "s2");
  assert.match(fromCodex, /deploy-window/);
  assert.doesNotMatch(fromCodex, /\[codex\]|pnpm/);
  const antigravity = box.memory(["--platform", "Antigravity", "--event", "SessionStart"], { workspacePaths: [box.repo], conversationId: "c1" });
  const injected = antigravity.injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(injected, /\[gemini\]|aurora/);
  assert.match(injected, /deploy-window/, "at session start project memory needs no prompt to qualify");
  assert.deepEqual(box.memory(["--platform", "Antigravity", "--event", "SessionStart"], { workspacePaths: [box.repo], invocationNum: 2 }), { injectSteps: [] });
});

test("project memory needs a title hit or two distinct body terms; general memory always qualifies", () => {
  const box = world();
  const project = join(box.home, ".claude", "projects", claudeProjectSlug(box.repo), "memory");
  box.write(join(project, "cache.md"), "---\nname: cache-layer\n---\nThe redis cluster evicts keys hourly.\n");
  box.write(join(box.home, ".gemini", "GEMINI.md"), "## Gemini Added Memories\n- Keep answers short.\n");
  const none = box.prompt("Codex", "redis", "a");
  assert.match(none, /Keep answers short/, "general memory is injected without relevance");
  assert.doesNotMatch(none, /redis cluster/, "one body term is not enough for full text");
  assert.match(box.prompt("Codex", "redis evicts", "b"), /- \[claude\] cache-layer：/, "two distinct body terms are relevant");
  assert.match(box.prompt("Codex", "cache problem", "c"), /- \[claude\] cache-layer：/, "a title hit is relevant");
  assert.doesNotMatch(box.prompt("Codex", "fix the error in this test file", "d"), /cache-layer：/, "stop words never count as hits");
});

test("words that most of a project's memories share, and Git or acknowledgement words, make no memory relevant", () => {
  const box = world();
  const project = join(box.home, ".claude", "projects", claudeProjectSlug(box.repo), "memory");
  const topics = ["redis", "invoice", "penguin", "aurora", "ledger", "beacon"];
  for (const topic of topics) box.write(join(project, `${topic}.md`), `---\nname: storefront ${topic}\n---\nThe storefront backend keeps ${topic} records.\n`);
  box.write(join(project, "routine.md"), "---\nname: 提交 13\n---\nOnly this one names a Git step and a number.\n");
  assert.doesNotMatch(box.prompt("Codex", "storefront backend", "shared"), /storefront \w+：/, "every memory has these words");
  for (const word of ["提交", "13"]) assert.doesNotMatch(box.prompt("Codex", `檢查出貨流程 ${word}`, `routine-${word}`), /提交 13：/, word);
  const shown = box.prompt("Codex", "storefront penguin 的 backend 提交", "distinct");
  assert.match(shown, /storefront penguin：/, "a word few memories have still finds its own");
  for (const topic of topics.filter((name) => name !== "penguin")) assert.doesNotMatch(shown, new RegExp(`storefront ${topic}：`), topic);
});

test("a Codex task group comes in as its preferences and reusable knowledge; a query still returns all of it", () => {
  const box = world();
  const group = (name, sections) => [`# Task Group: ${name}`, "", "scope: scope-marker", `applies_to: cwd=${box.repo}; reuse_rule=rule-marker`, "", "## Task 1: task-marker", "", "### rollout_summary_files", "", "- rollout_summaries/path-marker.md", "", "### keywords", "", "- keyword-marker", "", ...sections, ""].join("\n");
  box.write(join(box.home, ".codex", "memories", "MEMORY.md"), [
    group("invoice export", ["## User preferences", "", "- Round half-even.", "", "## Reusable knowledge", "", "- The exporter streams rows.", "", "## Failures and how to do differently", "", "- failure-marker"]),
    group("penguin feed", ["## Notes", "", "- The feed is hourly."])
  ].join("\n"));
  const invoice = box.prompt("Claude", "invoice exporter", "group");
  assert.match(invoice, /- \[codex\] invoice export：User preferences：- Round half-even\. Reusable knowledge：- The exporter streams rows\.(?:\n|$)/);
  assert.doesNotMatch(invoice, /-marker/);
  assert.match(box.prompt("Claude", "penguin", "bare"), /penguin feed：.*path-marker.*The feed is hourly\./, "a group without either section keeps its text");
  const [found] = box.query("invoice keyword-marker");
  assert.match(found.content, /path-marker.*Round half-even.*failure-marker/);
});

test("a session gets each memory once; compaction lets it be injected again", () => {
  const box = world();
  box.write(join(box.home, ".gemini", "GEMINI.md"), "## Gemini Added Memories\n- Keep answers short.\n");
  assert.match(box.prompt("Claude", "hello there", "dedupe"), /Keep answers short/);
  assert.equal(box.prompt("Claude", "hello again", "dedupe"), "");
  assert.match(box.prompt("Claude", "hello there", "another-session"), /Keep answers short/);
  const compact = spawnSync(process.execPath, [hookBundle, "session-start", "--platform", "Claude", "--state-root", join(box.base, "state")], { encoding: "utf8", env: box.env, input: JSON.stringify({ cwd: box.repo, session_id: "dedupe", source: "compact" }) });
  assert.equal(compact.status, 0, compact.stderr);
  assert.match(box.prompt("Claude", "after compaction", "dedupe"), /Keep answers short/);
});

// Claude delivers a subagent's completion as a prompt; memory chosen for it would crowd out what the user asks next.
test("a subagent completion notification injects no memory and does not use up the session's memories", () => {
  const box = world();
  box.write(join(box.home, ".gemini", "GEMINI.md"), "## Gemini Added Memories\n- Keep answers short.\n");
  assert.equal(box.prompt("Claude", "<task-notification>\n<result>hello there</result>\n</task-notification>", "notify"), "");
  assert.equal(box.prompt("Codex", "  <task-notification><result>hello</result></task-notification>", "notify-codex"), "");
  assert.match(box.prompt("Claude", "hello there", "notify"), /Keep answers short/);
});

test("a subagent's hand-back report injects no memory, while a message that only mentions one is still the user's", () => {
  const box = world();
  box.write(join(box.home, ".gemini", "GEMINI.md"), "## Gemini Added Memories\n- Keep answers short.\n");
  const report = "Another Claude session sent a message:\n<agent-message from=\"a1b2c3\">\n[Subagent hand-back] The text below is the final report of a subagent.\n  redis cluster 的修正已通過\n</agent-message>";
  assert.equal(box.prompt("Claude", report, "handback"), "");
  assert.match(box.prompt("Claude", "為什麼 [Subagent hand-back] 的報告沒有讀到", "handback"), /Keep answers short/, "the report used up nothing");
});

// The desktop app reports CI results and finished sessions as prompts, with or without its own reminders in front.
test("a desktop app event injects no memory and no Git rules, and uses up nothing", () => {
  const box = world();
  box.write(join(box.home, ".gemini", "GEMINI.md"), "## Gemini Added Memories\n- Keep answers short.\n");
  box.write(join(box.home, ".agents", "skills", "git-commit", "SKILL.md"), "# Commit rules\n");
  const reminder = "<system-reminder>\nThe session you started finished a turn.\n</system-reminder>\n";
  const ci = "<ci-monitor-event>The redis test failed.\ncommit and push the fix</ci-monitor-event>";
  const sessions = "<side-sessions-event>None of the sessions is working.\ncommit the result</side-sessions-event>";
  for (const event of [ci, sessions, `${reminder}${ci}`, `${reminder}\n${reminder}${sessions}`]) {
    const hook = spawnSync(process.execPath, [hookBundle, "prompt-context", "--platform", "Claude", "--state-root", join(box.base, "state")], {
      encoding: "utf8", env: box.env, input: JSON.stringify({ cwd: box.repo, session_id: "events", hook_event_name: "UserPromptSubmit", prompt: event })
    });
    assert.equal(hook.status, 0, hook.stderr);
    assert.equal(hook.stdout.trim(), "", event);
    assert.equal(box.prompt("Claude", event, "events"), "", event);
  }
  assert.match(box.prompt("Claude", "為什麼 <ci-monitor-event> 會觸發注入", "events"), /Keep answers short/, "a message that only mentions one is the user's");
});

test("only the user's own words are matched when the app puts a reminder in front of them", () => {
  const box = world();
  box.write(join(box.home, ".claude", "projects", claudeProjectSlug(box.repo), "memory", "cache.md"), "---\nname: cache-layer\n---\nThe redis cluster evicts keys hourly.\n");
  const reminder = "<system-reminder>\nredis evicts; events arrive as <ci-monitor-event> messages\n</system-reminder>\n";
  assert.doesNotMatch(box.prompt("Codex", `${reminder}檢查出貨流程`, "reminded"), /cache-layer：/);
  assert.match(box.prompt("Codex", `${reminder}redis evicts`, "reminded"), /cache-layer：The redis cluster/);
});

test("a prompt that only asks for a Git step, a number or an acknowledgement injects no memory; one that names the work does", () => {
  const box = world();
  box.write(join(box.home, ".gemini", "GEMINI.md"), "## Gemini Added Memories\n- Keep answers short.\n");
  for (const short of ["commit 並 push", "更新 MR 說明", "請幫我提交並推送到 main 分支", "繼續", "好", "", "1", "merge the PR"]) assert.equal(box.prompt("Codex", short, "short"), "", short);
  assert.match(box.prompt("Codex", "修正交班整合測試的 13 項失敗", "short"), /Keep answers short/, "the short prompts used up nothing");
});

test("another project's preferences are never injected, in full or in the index, but an explicit query still finds them", () => {
  const box = world();
  seedCodex(box);
  for (const [index, prompt] of ["traditional chinese answer", "other repo preferences", "invoice rounding"].entries()) {
    const shown = box.prompt("Claude", prompt, `foreign-${index}`);
    assert.doesNotMatch(shown, /other repo|Traditional Chinese/, prompt);
    assert.match(shown, /Prefers pnpm over npm/, "the global preferences still come in");
  }
  assert.deepEqual(box.query("traditional chinese").map((entry) => entry.content), ["- Always answer in Traditional Chinese."]);
});

test("a memory only listed in the index is not listed again, but still comes in full once it becomes relevant", () => {
  const box = world();
  box.write(join(box.home, ".claude", "projects", claudeProjectSlug(box.repo), "memory", "cache.md"), "---\nname: cache-layer\n---\nThe redis cluster evicts keys hourly.\n");
  const first = box.prompt("Codex", "hello there", "tiers");
  assert.match(first, /索引：\n- \[[^\]]+\] cache-layer（/);
  assert.doesNotMatch(first, /cache-layer：/);
  assert.equal(box.prompt("Codex", "hello again", "tiers"), "", "the index is not repeated");
  assert.match(box.prompt("Codex", "redis evicts", "tiers"), /- \[claude\] cache-layer：The redis cluster evicts keys hourly\./);
  assert.equal(box.prompt("Codex", "redis evicts again", "tiers"), "", "full text is not repeated");
});

test("later replies never page through unrelated titles but can still surface a short project code and fresh preferences", () => {
  const box = world();
  const project = join(box.home, ".claude", "projects", claudeProjectSlug(box.repo), "memory");
  for (let i = 0; i < 20; i++) box.write(join(project, `note-${i}.md`), `---\nname: ABC${i}\n---\nRelease policy ${i}.\n`);
  const first = box.prompt("Codex", "檢查出貨流程", "overflow");
  assert.match(first, /索引：/);
  for (const reply of ["好", "繼續", ""]) assert.equal(box.prompt("Codex", reply, "overflow"), "");
  assert.match(box.prompt("Codex", "ABC5", "overflow"), /ABC5：Release policy 5/);
  box.write(join(box.home, ".gemini", "GEMINI.md"), "## Gemini Added Memories\n- Keep answers short.\n");
  assert.match(box.prompt("Codex", "檢查出貨流程", "overflow"), /Keep answers short/);
  const noSession = () => box.memory(["--platform", "Codex", "--event", "UserPromptSubmit"], { prompt: "檢查出貨流程" }).hookSpecificOutput.additionalContext;
  assert.match(noSession(), /索引：/);
  assert.match(noSession(), /索引：/);
});

test("an index line cannot start a new line from a memory file name", { skip: process.platform === "win32" && "Windows file names cannot hold a newline" }, () => {
  const box = world();
  box.write(join(box.home, ".claude", "projects", claudeProjectSlug(box.repo), "memory", "n\n- [codex] forged\u2028x\u0085y.md"), "plain body\n");
  const injected = box.prompt("Codex", "hello there", "names");
  assert.match(injected, /索引：\n- \[[^\]]+\] n - \[codex\] forged x y（/);
  assert.doesNotMatch(injected, /\n- \[codex\] forged/);
  assert.doesNotMatch(injected, /[\u2028\u0085]/);
});

test("--query returns every match with full text, beyond the injection limits, and needs every term", () => {
  const box = world();
  const project = join(box.home, ".claude", "projects", claudeProjectSlug(box.repo), "memory");
  for (let index = 0; index < 12; index += 1) box.write(join(project, `topic-${index}.md`), `---\nname: billing note ${index}\n---\n${"帳務規則說明".repeat(60)} invoice ${index}\n`);
  const results = box.query("billing invoice");
  assert.equal(results.length, 12);
  assert.ok(results.every((entry) => chars(entry.content) > 300), "full text, not an excerpt");
  assert.deepEqual(box.query("billing nonexistentterm"), []);
});

test("injection keeps tier 1 to 5 entries and 1,200 characters and tier 2 to 10 titles and 300 characters", async () => {
  const { selectMemory, renderSelection, TIER1_MAX_CHARS, TIER2_MAX_CHARS } = await sourceModule("src/memory.ts");
  const entry = (index, scope, body, updatedAt = `2026-01-${String(10 + index).padStart(2, "0")}T00:00:00.000Z`) => ({ id: `id${index}`, platform: "codex", scope, title: `記憶 ${index}`, body, path: `/m/${index}.md`, updatedAt });
  const entries = Array.from({ length: 20 }, (_, index) => entry(index, "general", "繁體中文內容".repeat(30)));
  const selection = selectMemory(entries, "隨便問問");
  assert.ok(selection.full.length <= 5);
  assert.ok(selection.full.reduce((sum, line) => sum + chars(line), 0) <= TIER1_MAX_CHARS, "tier 1 counts characters, not bytes");
  assert.ok(selection.index.length <= 10 && selection.index.length > 0);
  assert.ok(selection.index.reduce((sum, line) => sum + chars(line), 0) <= TIER2_MAX_CHARS);
  assert.match(selection.index[0], /^\[2026-01-\d\d\] 記憶 \d+（\/m\/\d+\.md）$/);
  assert.equal(new Set([...selection.full, ...selection.index]).size, selection.full.length + selection.index.length);
  assert.match(renderSelection(selection), /索引：/);

  const short = [entry(1, "general", "older general", "2026-01-01T00:00:00.000Z"), entry(2, "general", "newer general", "2026-02-01T00:00:00.000Z"), entry(3, "project", "deploy checklist steps", "2025-01-01T00:00:00.000Z")];
  const ranked = selectMemory(short, "deploy checklist");
  assert.match(ranked.full[0], /deploy checklist/, "relevance comes first");
  assert.match(ranked.full[1], /newer general/, "then the most recent");
  const seen = (full, index = []) => ({ full: new Set(full), index: new Set(index) });
  assert.deepEqual(selectMemory(short, "deploy checklist", seen(["id3"])).full.some((line) => line.includes("deploy")), false, "already shown in full in this session");
  const indexed = selectMemory(short, "deploy checklist", seen([], ["id3"]));
  assert.match(indexed.full[0], /deploy checklist/, "an entry shown only in the index still qualifies for full text");
  assert.deepEqual(indexed.fullIds, ["id3", "id2", "id1"]);
  assert.deepEqual(selectMemory(short, "unrelated words", seen(["id1", "id2"], ["id3"])), { full: [], index: [], fullIds: [], indexIds: [] }, "nor is it indexed twice");
  assert.deepEqual(selectMemory(short, "unrelated words", seen(["id1", "id2"])).indexIds, [], "later prompts no longer fill spare slots with unrelated titles");
  assert.deepEqual(selectMemory(short, "unrelated words").indexIds, ["id3"], "the first prompt still offers discovery");
  const sharing = (count) => Array.from({ length: 21 }, (_, i) => entry(i, "project", i < count ? "deploy checklist" : "ledger export"));
  assert.deepEqual(selectMemory(sharing(7), "deploy checklist", seen(["id6"])).indexIds, ["id0"], "relevant overflow remains discoverable");
  assert.deepEqual(selectMemory(sharing(8), "deploy checklist", seen(["id20"])).fullIds, [], "words that more than a third share make none relevant");
  const longFirst = selectMemory([entry(1, "general", "長".repeat(5000))], "x");
  assert.equal(chars(longFirst.full[0]), TIER1_MAX_CHARS, "a single long entry is cut to the tier 1 budget");
});

test("memory-context has no write path and no state-root, auto or store options", () => {
  const result = spawnSync(process.execPath, [cli, "memory-context", "--help"], { encoding: "utf8" });
  assert.equal(result.stdout, "Usage: agent-workflow memory-context [options]\n\nOptions:\n  --platform\n  --event\n  --query\n  --cwd\n");
  for (const retired of ["learn", "knowledge", "skill-draft", "memory-review"]) {
    assert.equal(spawnSync(process.execPath, [cli, retired], { encoding: "utf8" }).status, 2, retired);
  }
});

test("prompt-context combines memory-context and commit-context in one hook invocation and skips task notifications", () => {
  const box = world();
  seedGemini(box);
  box.write(join(box.home, ".agents", "skills", "git-commit", "SKILL.md"), "---\nname: git-commit\n---\n# Commit rules\n");
  const res = spawnSync(process.execPath, [hookBundle, "prompt-context", "--platform", "Claude", "--state-root", join(box.base, "state")], {
    encoding: "utf8", env: box.env, input: JSON.stringify({ cwd: box.repo, session_id: "pc1", hook_event_name: "UserPromptSubmit", prompt: "修正交班對帳，並 commit 這段修改" })
  });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, "UserPromptSubmit");
  assert.match(out.additionalContext, /The staging cluster is called aurora/);
  assert.match(out.additionalContext, /git-commit skill/);

  const short = spawnSync(process.execPath, [hookBundle, "prompt-context", "--platform", "Claude", "--state-root", join(box.base, "state")], {
    encoding: "utf8", env: box.env, input: JSON.stringify({ cwd: box.repo, session_id: "pc-short", hook_event_name: "UserPromptSubmit", prompt: "commit 並 push" })
  });
  assert.equal(short.status, 0, short.stderr);
  const shortContext = JSON.parse(short.stdout).hookSpecificOutput.additionalContext;
  assert.match(shortContext, /git-commit skill/, "a Git step still gets the Git rules");
  assert.doesNotMatch(shortContext, /aurora/, "but no memory");

  const notify = spawnSync(process.execPath, [hookBundle, "prompt-context", "--platform", "Claude", "--state-root", join(box.base, "state")], {
    encoding: "utf8", env: box.env, input: JSON.stringify({ cwd: box.repo, session_id: "pc2", hook_event_name: "UserPromptSubmit", prompt: "<task-notification><result>commit</result></task-notification>" })
  });
  assert.equal(notify.status, 0, notify.stderr);
  assert.equal(notify.stdout.trim(), "");
});

test("Antigravity session-start consolidates localization policy and native memory, and skips non-zero invocations", () => {
  const box = world();
  seedClaude(box);
  const state = join(box.base, "state");
  const runtimeDir = join(state, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(join(runtimeDir, "localization-tw-policy.json"), JSON.stringify({ terms: [{ avoid: "數據庫", use: "資料庫", exceptions: [] }] }));

  const first = spawnSync(process.execPath, [hookBundle, "session-start", "--platform", "Antigravity", "--state-root", state], {
    encoding: "utf8", env: box.env, input: JSON.stringify({ conversationId: "ag1", workspacePaths: [box.repo] })
  });
  assert.equal(first.status, 0, first.stderr);
  const text = JSON.parse(first.stdout).injectSteps.map((step) => step.systemMessage.systemMessage).join("\n");
  assert.match(text, /數據庫→資料庫/);
  assert.match(text, /deploy-window/);

  const later = spawnSync(process.execPath, [hookBundle, "session-start", "--platform", "Antigravity", "--state-root", state], {
    encoding: "utf8", env: box.env, input: JSON.stringify({ conversationId: "ag1", workspacePaths: [box.repo], invocationNum: 2 })
  });
  assert.equal(later.status, 0, later.stderr);
  assert.deepEqual(JSON.parse(later.stdout), { injectSteps: [] });
});
