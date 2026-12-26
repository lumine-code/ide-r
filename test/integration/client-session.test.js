const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { createProject, removeProject, position } = require("../../spec/helpers/project");
const { resolveLiveRuntime } = require("../../spec/helpers/live-runtime");

const until = async (check, label) => {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${label} timed out`);
};

describe("ide-r actual editor service routing", () => {
  let runtime, fixture, editor, paths, service;
  before(
    async () => {
      runtime = await resolveLiveRuntime();
    },
    { timeout: 30000 },
  );

  beforeEach(
    async () => {
      if (!runtime) return;

      fixture = createProject();
      paths = lumine.project.getPaths();
      for (const name of ["language-r", "ide", "ide-r"])
        await lumine.packages.activatePackage(name);
      lumine.config.set("ide-r.serverPath", runtime);
      if (process.env.R_LSP_LIBRARY)
        lumine.config.set("ide-r.libraryPath", process.env.R_LSP_LIBRARY);
      lumine.config.set("ide-r.parseDelay", 0);
      lumine.config.set("ide-r.diagnosticsDelay", 0);
      service = lumine.packages.getActivePackage("ide").mainModule.provideIde();
      lumine.project.setPaths([fixture.rootPath]);
      editor = await lumine.workspace.open(fixture.filePath);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.r"));
    },
    { timeout: 90000 },
  );
  afterEach(
    async () => {
      if (!fixture) return;
      editor?.destroy();
      await lumine.packages.deactivatePackage("ide-r");
      await lumine.packages.deactivatePackage("ide");
      await lumine.packages.deactivatePackage("language-r");
      for (const key of [
        "serverPath",
        "libraryPath",
        "parseDelay",
        "diagnosticsDelay",
        "features.format",
      ])
        lumine.config.unset(`ide-r.${key}`);
      lumine.project.setPaths(paths);
      await lumine.fileWatchClient.settlePendingTeardown();
      removeProject(fixture.rootPath);
    },
    { timeout: 90000 },
  );
  const sessionFor = () =>
    until(
      async () =>
        (await service.activeSessionsForEditor(editor)).find(
          ({ adapter }) => adapter.id === "ide-r",
        ),
      "R session",
    );

  it(
    "routes actual completion and formatting, respects switches and disables VS Code lenses",
    { timeout: 90000 },
    async (t) => {
      if (!runtime) return t.skip("The R languageserver prerequisites are not available.");
      const session = await sessionFor();
      const clientMain = lumine.packages.getActivePackage("ide").mainModule;
      assert.equal(session.capabilities.codeLensProvider, false);
      assert.equal(session.supports("textDocument/codeLens", editor), false);
      const point = position(fixture.text, "add(1, 2)", 2);
      const suggestions = await clientMain.provideAutocomplete().getSuggestions({
        editor,
        bufferPosition: new (require("lumine").Point)(point.line, point.character),
        prefix: "ad",
        activatedManually: true,
      });
      assert.equal(
        suggestions.some((item) =>
          (item.displayText || item.text || item.snippet || "").startsWith("add"),
        ),
        true,
      );
      const formatter = clientMain.provideCodeFormatFile();
      assert.ok((await formatter.formatEntireFile(editor)).length > 0);
      lumine.config.set("ide-r.features.format", false);
      assert.equal(await service.activeSessionForFeature(editor, "textDocument/formatting"), null);
      assert.equal(await formatter.formatEntireFile(editor), null);
      lumine.config.set("ide-r.features.format", true);
      assert.equal(
        await service.activeSessionForFeature(editor, "textDocument/formatting"),
        session,
      );
    },
  );

  it(
    "stops an unloaded generation and acquires a fresh module and server on reactivation",
    { timeout: 90000 },
    async (t) => {
      if (!runtime) return t.skip("The R languageserver prerequisites are not available.");
      const previous = await sessionFor();
      const oldPackage = lumine.packages.getActivePackage("ide-r");
      const oldMain = oldPackage.mainModule;
      const packagePath = oldPackage.path;
      await lumine.packages.deactivatePackage("ide-r");
      await until(() => previous.state === "stopped", "R teardown");
      await lumine.packages.unloadPackage("ide-r");
      await lumine.packages.loadPackage(packagePath);
      const current = (await lumine.packages.activatePackage("ide-r")).mainModule;
      assert.notEqual(current, oldMain);
      const renewed = await sessionFor();
      assert.notEqual(renewed, previous);
      const hovered = await until(
        () =>
          renewed.request("textDocument/hover", {
            textDocument: { uri: fixture.uri },
            position: position(fixture.text, "add(1, 2)", 1),
          }),
        "hover after the reloaded server parses its document",
      );
      assert.ok(JSON.stringify(hovered).includes("add"));
    },
  );
});
