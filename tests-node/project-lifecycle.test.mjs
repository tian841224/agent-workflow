import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { load, JSON_SCHEMA } from "js-yaml";

const validators = new Ajv2020({ strictTypes: false, strictRequired: false });
function contract(skill, name) {
  const base = join(".agents", "skills", skill, "references", name);
  const validate = validators.compile(JSON.parse(readFileSync(base + ".schema.json", "utf8")));
  return {
    example: (suffix = "example") => load(readFileSync(base + "." + suffix + ".yaml", "utf8"), { schema: JSON_SCHEMA }),
    accepts(value) { assert.ok(validate(value), validators.errorsText(validate.errors)); },
    rejects(value) { assert.equal(validate(value), false, JSON.stringify(value)); }
  };
}

const project = contract("project-bootstrap", "project");
const task = contract("project-management", "task");
const tracker = { provider: "youtrack", url: "https://example.youtrack.cloud", project_key: "INV" };
const digest = "a".repeat(64);

test("existing GitHub, Git, Penpot and Playwright projects and tasks still validate", () => {
  const old = project.example();
  project.accepts(old);
  task.accepts(task.example());
  project.rejects({ ...old, management: { provider: "github", owner: "example" } });
  project.rejects({ ...old, design: { provider: "penpot", file_id: "file" } });
  task.rejects({ ...task.example(), design: { provider: "penpot", revision: "1", snapshot: "ui.png" } });
});

test("tracker, nested GitLab repository, knowledge and design choices are independent", () => {
  const spec = {
    ...project.example(), management: tracker, knowledge: { provider: "youtrack" },
    repositories: {
      web: { provider: "gitlab", repository: "group/team/web", type: "frontend" },
      api: { provider: "git", repository: "internal/api", type: "backend" }
    },
    design: { provider: "image-generation", strategy: "auto" }
  };
  project.accepts(spec);
  project.accepts({ ...spec, management: { provider: "local" }, knowledge: project.example().knowledge, design: { provider: "existing" } });
  project.accepts({ ...spec, knowledge: { provider: "youtrack", url: "https://example.org/yt", project_key: "DOC" }, management: project.example().management });
  const crossPlatform = { ...spec, knowledge: project.example().knowledge,
    management: { provider: "github", owner: "example", project_number: 23, issue_repository: "example/inventory-issues" } };
  project.accepts(crossPlatform);
  project.rejects({ ...crossPlatform, management: { ...crossPlatform.management, issue_repository: "group/team/web" } });
  project.rejects({ ...spec, management: { ...tracker, issue_repository: "example/inventory-issues" } });
  project.rejects({ ...spec, management: project.example().management });
  project.rejects({ ...spec, management: undefined });
  project.rejects({ ...spec, knowledge: { provider: "youtrack", project_key: "INV" } });
  project.rejects({ ...spec, design: { ...spec.design, file_id: "old" } });
  project.rejects({ ...spec, repositories: { web: { ...spec.repositories.web, provider: "github" } } });
  for (const repository of ["abc/../api", "team//api", "https://me@example.org/repo"]) {
    project.rejects({ ...spec, repositories: { web: { ...spec.repositories.web, repository } } });
  }
  for (const url of ["https://person@example.org", "https://example.org/?token=x", "file:///example", "https://example.org/#key"]) {
    project.rejects({ ...spec, management: { ...tracker, url } });
  }
  for (const management of [{ ...tracker, owner: "x" }, { ...tracker, token: "x" }, { ...tracker, project_key: "" }, { provider: "other" }]) {
    project.rejects({ ...spec, management });
  }
});

test("article revisions and design evidence remain pinned when claiming tasks", () => {
  const base = task.example();
  const card = {
    ...base, dependencies: ["INV-7"],
    specification: { ...base.specification, revision: "INV-A-3@" + digest },
    design: { provider: "image-generation", revision: "v1", snapshot: "desktop.png" }
  };
  task.accepts(card);
  task.rejects({ ...card, design: { ...card.design, snapshot: "design/v1/desktop.png" } });
  task.accepts({ ...base, design: { ...base.design, snapshot: "design/v1/desktop.png" } });
  task.accepts({ ...card, dependencies: ["local#7"], design: { ...card.design, provider: "existing" } });
  for (const revision of ["latest", "INV-A-3", "INV-A-3@short", "INV-3@" + digest]) {
    task.rejects({ ...card, specification: { ...card.specification, revision } });
  }
  for (const dependencies of [["INV-0"], ["INV-2", "INV-2"], ["bad"], ["local#0"]]) task.rejects({ ...card, dependencies });
  task.rejects({ ...card, design: { ...card.design, board_id: "unexpected" } });
  task.rejects({ ...card, design: { ...card.design, snapshot: "../escape.png" } });
  task.rejects({ ...card, design: { provider: "existing", revision: "1" } });
  task.rejects({ ...card, verification: ["functional"] });
});

test("personal defaults can suggest providers but cannot set targets or credentials", () => {
  const prefs = contract("project-bootstrap", "preferences");
  prefs.accepts(prefs.example());
  prefs.accepts({ defaults: { management: "local" } });
  prefs.accepts({ defaults: { repository: "gitlab" } });
  prefs.rejects({ defaults: { repository: "group/team/api" } });
  prefs.rejects({ defaults: { repository: "youtrack" } });
  for (const defaults of [{ management: "unknown" }, { token: "x" }, { url: tracker.url }, { design: "github" }, {}]) {
    prefs.rejects({ defaults });
  }
});

test("YouTrack examples connect a GitLab component, approved index and UI attachment", () => {
  const manifest = project.example("youtrack");
  const issue = task.example("youtrack");
  const knowledge = contract("knowledge-management", "knowledge");
  const index = knowledge.example("youtrack");
  knowledge.accepts(knowledge.example());
  project.accepts(manifest);
  task.accepts(issue);
  knowledge.accepts(index);
  assert.equal(manifest.repositories[issue.component].provider, "gitlab");
  assert.equal(issue.project_id, manifest.project.id);
  assert.equal(index.project_id, issue.project_id);
  assert.ok(issue.specification.revision.startsWith(manifest.management.project_key + "-A-"));
  assert.equal(issue.design.provider, "image-generation");
  for (const id of issue.specification.references) {
    assert.equal(index.entries[id].status, "Approved");
    assert.match(index.entries[id].path, /^INV-A-\d+@[a-f0-9]{64}$/);
  }
});
