const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { resolveLiveRuntime } = require("../../spec/helpers/live-runtime");
const path = require("node:path");
const { LiveLspClient } = require("../../spec/helpers/live-lsp-client");
const { createProject, removeProject } = require("../../spec/helpers/project");
const {
  exerciseIntelligence,
  exerciseDiagnosticEdits,
  exerciseUnicodeRename,
} = require("../../spec/helpers/exercise-server");

describe("ide-r real languageserver protocol", () => {
  let runtime, fixture, client, registration;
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
      const main = (await lumine.packages.activatePackage("ide-r")).mainModule;
      lumine.config.set("ide-r.serverPath", runtime);
      if (process.env.R_LSP_LIBRARY)
        lumine.config.set("ide-r.libraryPath", process.env.R_LSP_LIBRARY);
      lumine.config.set("ide-r.parseDelay", 0);
      lumine.config.set("ide-r.diagnosticsDelay", 0);
      registration = main.consumeIde({
        registerAdapter(adapter) {
          client = new LiveLspClient(adapter, fixture.rootPath);
          return { dispose() {} };
        },
        reportMissingServer() {
          throw new Error("The real R server is missing.");
        },
      });
      const launch = await client.adapter.resolveServer(
        resolutionContext({ rootPath: fixture.rootPath }),
      );
      if (process.env.R_LSP_VERSION) assert.equal(launch.version, process.env.R_LSP_VERSION);
      await client.start();
    },
    { timeout: 90000 },
  );
  afterEach(
    async () => {
      if (!fixture) return;
      await client?.stop();
      registration?.dispose();
      for (const key of ["serverPath", "libraryPath", "parseDelay", "diagnosticsDelay"])
        lumine.config.unset(`ide-r.${key}`);
      await lumine.packages.deactivatePackage("ide-r");
      removeProject(fixture.rootPath);
    },
    { timeout: 90000 },
  );

  it(
    "serves intelligence, navigation, formatting, hints, colours, links and hierarchies",
    { timeout: 90000 },
    async (t) => {
      if (!runtime) return t.skip("The R languageserver prerequisites are not available.");
      const covered = await exerciseIntelligence(client, fixture);
      assert.ok(covered.includes("type subtypes"));
      assert.ok(covered.includes("resolved document links"));
    },
  );
  it(
    "updates and clears diagnostics and applies a real code action",
    { timeout: 90000 },
    async (t) => {
      if (!runtime) return t.skip("The R languageserver prerequisites are not available.");
      const covered = await exerciseDiagnosticEdits(client, fixture);
      assert.ok(covered.includes("quick-fix edits"));
      assert.ok(covered.includes("diagnostics after applying edits"));
    },
  );
  it(
    "initiates references and rename after an astral character using UTF-16 ranges",
    { timeout: 90000 },
    async (t) => {
      if (!runtime) return t.skip("The R languageserver prerequisites are not available.");
      const covered = await exerciseUnicodeRename(client, fixture);
      assert.ok(covered.includes("UTF-16 rename edits"));
    },
  );

  it(
    "installs CRAN languageserver into fresh staging and launches the managed copy",
    {
      timeout: 600000,
      skip:
        !process.env.REQUIRE_R_MANAGED_INSTALL &&
        process.env.LUMINE_TEST_MANAGED_INSTALL !== "1" &&
        "Set LUMINE_TEST_MANAGED_INSTALL=1 to download and install the R languageserver package from CRAN.",
    },
    async (t) => {
      if (!runtime) return t.skip("The R languageserver prerequisites are not available.");
      await client.stop();
      const server = require("../../lib/server");
      const staging = createProject();
      const storagePath = path.join(staging.rootPath, "managed");
      try {
        const installed = await server.installServer(
          {
            storagePath,
            api: { resolver: resolutionContext().resolver, setServerInstallationStatus() {} },
          },
          { serverPath: runtime, downloadMethod: process.env.R_LSP_DOWNLOAD_METHOD || "auto" },
        );
        assert.match(installed.version, /^\d+(?:\.\d+)+$/);
        assert.equal(installed.module, path.join("library", "languageserver", "DESCRIPTION"));
        lumine.config.set("ide-r.libraryPath", "");
        await client.start({
          modulePath: path.join(storagePath, installed.module),
          version: installed.version,
        });
        client.open(fixture.uri, "r", fixture.text);
        await client.waitFor(
          () =>
            client
              .messages("textDocument/publishDiagnostics")
              .some(({ params }) => params.uri === fixture.uri),
          "managed R document parsing",
        );
        const formatted = await client.request("textDocument/formatting", {
          textDocument: { uri: fixture.uri },
          options: { tabSize: 2, insertSpaces: true },
        });
        assert.ok(formatted.length > 0);
      } finally {
        await client.stop();
        removeProject(staging.rootPath);
      }
    },
  );
});
const { resolutionContext } = require("../../spec/helpers/server-resolution");
