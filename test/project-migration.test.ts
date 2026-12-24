import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Layout, relocateHome } from "../src/core/config.ts";
import { knownProjects, resolveProject } from "../src/core/project.ts";
import { MemoryGraph } from "../src/memory/graph.ts";
import { runWorker } from "../src/worker/main.ts";
import { cleanupTmp, initRepo, node, openStore, sharedStore, testConfig, tmp, write } from "./helpers/fixtures.ts";

afterAll(cleanupTmp);

function open(layout: Layout, repo: string, trusted = true) {
  return MemoryGraph.open({ layout, cfg: testConfig(), project: resolveProject(repo, layout), trusted, actorId: "local" });
}

describe("realctx2 home migration", () => {
  // Some runtimes cache os.homedir() at startup. Never resolve the default in the test runner's home.
  function defaultHome(root: string, overrides: NodeJS.ProcessEnv = {}): string {
    const flags = process.versions.bun || process.features.typescript ? [] : ["--experimental-strip-types"];
    const probe = 'import("./src/core/config.ts").then(({ Layout }) => console.log(new Layout().home))';
    return execFileSync(process.execPath, [...flags, "-e", probe], {
      encoding: "utf8",
      env: { ...process.env, HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: "", REALCTX2_HOME: "", ...overrides },
    }).trim();
  }

  it("moves only the old realctx2 home on default startup, once", () => {
    const root = tmp();
    const old = join(root, ".pi/agents/realctx2");
    const home = join(root, ".pi/agent/realctx2");
    const unrelated = write(root, ".pi/agents/other", "keep");
    write(old, "machine.json", '{"actorId":"original"}');
    write(old, "global/store.json", "{}");
    expect(defaultHome(root)).toBe(home);
    expect(existsSync(old)).toBe(false);
    expect(readFileSync(join(home, "machine.json"), "utf8")).toBe('{"actorId":"original"}');
    expect(existsSync(join(home, "global/store.json"))).toBe(true);
    expect(readFileSync(unrelated, "utf8")).toBe("keep");
    expect(defaultHome(root)).toBe(home);
    expect(existsSync(old)).toBe(false);
  });

  it("respects explicit homes and agent directories without migrating the defaults", () => {
    const root = tmp();
    const config = write(root, ".pi/agents/realctx2/config.json", "{}");
    const agent = join(root, "custom-agent");
    const home = join(root, "custom-home");
    expect(defaultHome(root, { PI_CODING_AGENT_DIR: agent })).toBe(join(agent, "realctx2"));
    expect(defaultHome(root, { PI_CODING_AGENT_DIR: agent, REALCTX2_HOME: home })).toBe(home);
    expect(existsSync(config)).toBe(true);
    expect(existsSync(join(root, ".pi/agent/realctx2"))).toBe(false);
  });

  it("moves missing projects but never overwrites files, follows links or combines stores", () => {
    const root = tmp();
    const old = join(root, ".pi/agents/realctx2");
    const home = join(root, ".pi/agent/realctx2");
    write(old, "config.json", "old");
    write(home, "config.json", "current");
    write(old, "global/store.json", "{}");
    write(old, "global/updates/old.loro", "old");
    write(home, "global/store.json", "{}");
    write(old, "projects/previous/store.json", "{}");
    write(home, "projects/current/store.json", "{}");
    write(old, "machine.json", "old");
    symlinkSync("missing", join(home, "machine.json"));
    relocateHome(old, home);
    relocateHome(old, home);
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe("current");
    expect(readFileSync(join(old, "config.json"), "utf8")).toBe("old");
    expect(readlinkSync(join(home, "machine.json"))).toBe("missing");
    expect(existsSync(join(home, "global/updates/old.loro"))).toBe(false);
    expect(existsSync(join(old, "global/updates/old.loro"))).toBe(true);
    expect(existsSync(join(home, "projects/previous/store.json"))).toBe(true);
    expect(existsSync(join(home, "projects/current/store.json"))).toBe(true);
    expect(existsSync(join(old, "projects"))).toBe(false);
  });
});

describe("one local store per project root", () => {
  it("adopts old local keys, combines both documents, and safely handles a restored checkout", () => {
    const repo = initRepo();
    const base = tmp();
    const old = new Layout(join(base, "agents/realctx2"));
    const layout = new Layout(join(base, "agent/realctx2"));
    const key = "previous-key";
    const mine = openStore(old.projectDir(key), { storeJson: { scope: "project-personal", repoRootHint: repo } });
    mine.sd.insertNode(node({ id: "mine0001", text: "Local notes", sensitivity: "personal" }));
    mine.close();
    write(old.home, "config.json", "{}");
    write(layout.home, "run/server", "keep");
    relocateHome(old.home, layout.home);
    expect(existsSync(old.home)).toBe(false);
    expect(readFileSync(join(layout.home, "run/server"), "utf8")).toBe("keep");
    expect(readFileSync(layout.configFile, "utf8")).toBe("{}");
    const src = sharedStore(repo);
    const pathId = src.sd.ensurePath("lib/main.ts", "file");
    src.sd.insertNode(node({ id: "team0001", text: "Old library convention", anchors: [{ kind: "file", role: "about", pathId, status: "live" }] }));
    src.sd.incTurns(8);
    src.close();
    write(src.dir, "config.json", '{"janus":{}}');
    const saved = join(tmp(), "saved");
    cpSync(src.dir, saved, { recursive: true });
    const graph = open(layout, repo);
    expect(graph.project.projectKey).toBe(key);
    expect(graph.visible()).toEqual(["project", "global"]);
    expect(graph.get("mine0001")?.node.sensitivity).toBe("personal");
    const legacy = graph.get("team0001")!;
    expect(graph.anchorPath(legacy.scope, legacy.node.anchors[0]!)).toBe("lib/main.ts");
    expect(graph.sd("project").turns()).toBe(8);
    expect(existsSync(src.dir)).toBe(false);
    expect(existsSync(join(layout.projectDir(key), "config.json"))).toBe(true);
    expect(existsSync(join(layout.backupsDir, "legacy", "p-" + key))).toBe(true);
    graph.sd("project").patchNode("team0001", { status: "archived" });
    graph.close();
    cpSync(saved, src.dir, { recursive: true });
    const next = open(layout, repo);
    expect(next.get("team0001")?.node.status).toBe("archived");
    expect(next.sd("project").turns()).toBe(8);
    expect(existsSync(src.dir)).toBe(false);
    expect(knownProjects(layout)).toMatchObject([{ key, root: repo }]);
    next.close();
  });

  it("leaves unknown files, links, corrupt inputs, untrusted checkouts and collisions intact", () => {
    for (const issue of ["unexpected", "link", "corrupt", "cyclic", "untrusted", "collision"]) {
      const repo = initRepo();
      const layout = new Layout(tmp());
      if (issue === "collision") {
        const prior = open(layout, repo);
        prior.sd("project").insertNode(node({ id: "same0001", text: "Keep this local copy" }));
        prior.close();
      }
      const src = sharedStore(repo);
      src.sd.insertNode(node({ id: "same0001", text: "Other data" }));
      const update = src.flush().file!;
      src.close();
      if (issue === "unexpected") write(src.dir, "user-notes", "custom");
      if (issue === "link") symlinkSync(update, join(src.dir, "config.json"));
      if (issue === "corrupt") writeFileSync(update, "not a document");
      if (issue === "cyclic") {
        write(src.dir, "snapshots/test.json", JSON.stringify({ epoch: "test", head: [], parents: ["test"], covers: [] }));
        write(src.dir, "snapshots/test.loro", "incomplete");
      }
      const graph = open(layout, repo, issue !== "untrusted");
      expect(existsSync(update)).toBe(true);
      expect(existsSync(join(src.dir, "store.json"))).toBe(true);
      expect(graph.get("same0001")?.node.text).toBe(issue === "collision" ? "Keep this local copy" : undefined);
      if (issue !== "untrusted") expect(graph.handle("project").store.problems.some((p) => p.problem.includes("migration deferred"))).toBe(true);
      graph.close();
    }
  });

  it("the detached worker migrates and maintains other known roots without visiting untrusted projects", async () => {
    const layout = new Layout(tmp());
    const repo = initRepo();
    const trusted = initRepo();
    const hidden = initRepo();
    for (const root of [trusted, hidden]) {
      open(layout, root, root === trusted).close();
      const src = sharedStore(root);
      src.sd.insertNode(node({ id: "legacy01", pinned: true }));
      src.close();
    }
    const result = await runWorker({ cwd: repo, layout, trusted: true, embed: false });
    expect(result.maintainedRoots).toEqual([trusted]);
    expect(existsSync(Layout.legacyDir(trusted))).toBe(false);
    expect(existsSync(Layout.legacyDir(hidden))).toBe(true);
    const next = open(layout, trusted);
    expect(next.get("legacy01")?.node.pinned).toBe(true);
    next.close();
  });
});
