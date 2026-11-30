---
name: learn
description: "使用者要求記住某件事、否決或更正了你的做法或結論，或做出會影響後續任務的決定時使用；把未來任務仍適用的結論存到專案文件或共用記憶。"
---

# learn

Capture only a conclusion that is reusable across turns or projects.

## When to capture

- Capture immediately when the user explicitly says remember, save, or learn.
- When the same kind of correction appears a second time, write it as a project document or rule (see [remedies](../root-cause/remedies.md)) instead of another memory entry.
- Capture a correction, settled decision, confirmed fix, or durable preference when it changes future work.
- Leave out one-off choices, transient context and unconfirmed guesses. Secrets, credentials and personal data are never written.

## Where it goes

| Conclusion | Destination |
|---|---|
| Project decision, business rule, or a correction of how a feature must behave | The project's `docs/`: a `decision` document, or the module/flow document that owns the behavior ([project-docs](../project-docs/SKILL.md)). Set `covers` to the affected paths so `task-init --paths` returns it. |
| Rejection or correction of a project coding pattern | The owning module document's [規範條目](../project-docs/references/doc-types.md#規範條目) |
| Reusable project pitfall or fix (hidden second entrypoint, shared table writer, missing test infrastructure) | Project memory, below |
| Personal preference or a correction of how the agent works | Project memory; Global only for a cross-project preference with explicit user consent |

## Capture to memory

1. Search the current project entries first. Reuse the existing topic and keep the current entry when it already covers the same conclusion.
2. Save one concise conclusion with `kind` set to `explicit`, `correction`, `decision`, `error`, `preference`, or `pitfall`. Classify it with `--tags` (feature, module or business term) and `--paths` (the repo-relative files or directory prefixes ending in `/` it is about), so `task-init --paths` returns it when related work starts.

```text
agent-workflow learn --action Capture --cwd <cwd> --state-root <state-root> --scope Project --kind <kind> --topic <topic> --tags <tag1,tag2> --paths <path1,dir/> --content <durable conclusion> --source-event <event>
```

3. If an existing entry is wrong, use `--supersedes` for a narrower replacement or `--forget` only when the user has said it is wrong. Keep complementary entries.
4. Tell the user briefly what was recorded only after a write succeeds.
5. Promote an entry to `verified` only when the user confirms it is still correct: `agent-workflow knowledge --action Verify --id <content_sha256 or an 8+ character prefix> --approved-by-user`.

## Shared memory

The writable store is `~/.agent-workflow` (override with `AGENT_WORKFLOW_STATE_ROOT`). An entry needs no verification step: on Claude and Codex the prompt hook injects it when a later prompt matches it, and Antigravity shows a bounded sample of topics at session start, so look an entry up there with an explicit query. Each platform's native memory is loaded only by that platform; the hook does not inject it.

Read the [memory procedure](../workflow/memory.md) when searching existing entries before a capture, writing to Global scope (evidence and approval requirements), or capturing a pitfall from a review blocker.
