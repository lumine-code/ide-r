const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { resolutionContext, findOnPath } = require("../../spec/helpers/server-resolution");
const fs = require("node:fs");
const path = require("node:path");
const { createProject, removeProject } = require("../../spec/helpers/project");

describe("ide-r runtime discovery", () => {
  let fixture, server;
  beforeEach(async () => {
    fixture = createProject();
    await lumine.packages.activatePackage("ide-r");
    server = require("../../lib/server");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-r");
    removeProject(fixture.rootPath);
  });

  it("prefers an explicit runtime and rejects invalid files before switching servers", async () => {
    assert.equal(
      (await server.resolveRuntime(resolutionContext(), process.execPath, { PATH: "" }))?.path ??
        null,
      process.execPath,
    );
    await assert.rejects(
      server.resolveRuntime(resolutionContext(), path.join(fixture.rootPath, "missing")),
    );
    await assert.rejects(server.resolveRuntime(resolutionContext(), fixture.rootPath));
  });

  it("finds an executable on PATH and skips directories", async () => {
    const name = path.basename(process.execPath, path.extname(process.execPath));
    assert.ok(await findOnPath(name, { PATH: path.dirname(process.execPath) }));
    fs.mkdirSync(path.join(fixture.rootPath, "Rscript"));
    assert.equal(await findOnPath("Rscript", { PATH: fixture.rootPath }), null);
  });

  it("uses the first PATH runtime before searching standard installations", async (t) => {
    const rHome = path.join(fixture.rootPath, "R-home");
    const name = process.platform === "win32" ? "Rscript.exe" : "Rscript";
    const onPath = path.join(fixture.rootPath, "bin", name);
    const inHome = path.join(rHome, "bin", name);
    for (const filename of [onPath, inHome]) {
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, "Rscript fixture", { mode: 0o755 });
    }
    const installed = t.mock.method(server, "runtimeCandidates");
    const context = resolutionContext({ rootPath: fixture.rootPath });
    const selection = await server.resolveRuntime(context, "", { PATH: "bin", R_HOME: rHome });
    assert.equal(selection.path, onPath);
    assert.equal(installed.mock.callCount(), 0);

    const fallback = await server.resolveRuntime(context, "", { PATH: "missing", R_HOME: rHome });
    assert.equal(fallback.path, inHome);
    assert.deepEqual(
      installed.mock.calls.map((call) => call.arguments),
      [[{ PATH: "missing", R_HOME: rHome }]],
    );
  });

  it("describes current and historical R_HOME layouts on Windows and macOS", () => {
    const home = path.join(fixture.rootPath, "Rhome");
    const windows = server.runtimeCandidates({ R_HOME: home }, "win32");
    assert.ok(windows.includes(path.join(home, "bin", "Rscript.exe")));
    assert.ok(windows.includes(path.join(home, "bin", "x64", "Rscript.exe")));
    assert.ok(
      server
        .runtimeCandidates({}, "darwin")
        .includes("/Library/Frameworks/R.framework/Resources/bin/Rscript"),
    );
  });

  it("tries newest standard Windows installations first", () => {
    for (const version of ["R-4.6.1", "R-4.5.2", "R-4.10.0"])
      fs.mkdirSync(path.join(fixture.rootPath, "R", version), { recursive: true });
    const candidates = server.runtimeCandidates({ ProgramFiles: fixture.rootPath }, "win32");
    assert.equal(candidates[0], path.join(fixture.rootPath, "R", "R-4.10.0", "bin", "Rscript.exe"));
  });

  it("adds a selected library without replacing existing user libraries", () => {
    assert.deepEqual(server.libraryEnvironment("/selected", { R_LIBS: "existing" }), {
      R_LIBS: `/selected${path.delimiter}existing`,
    });
    assert.deepEqual(server.libraryEnvironment("", {}), {});
  });
  it("rejects a broken selected library before probing a different installed package", async (t) => {
    t.mock.method(
      server,
      "resolveRuntime",
      (
        (value) => async () =>
          value
      )({ path: process.execPath, kind: "executable" }),
    );
    await assert.rejects(
      server.resolveServer(resolutionContext(), {
        libraryPath: path.join(fixture.rootPath, "missing-library"),
      }),
    );
    const library = path.join(fixture.rootPath, "managed", "library");
    fs.mkdirSync(library, { recursive: true });
    await assert.rejects(
      server.resolveServer(
        resolutionContext({
          managedServer: { modulePath: path.join(library, "languageserver", "DESCRIPTION") },
        }),
      ),
    );
  });

  it("repairs only unsupported POSIX UTF-8 locales for native Windows R children", () => {
    const env = {
      LANG: "C.UTF-8",
      LC_ALL: "C.utf8",
      LC_CTYPE: "English_United Kingdom.utf8",
      LC_TIME: "C",
      R_LIBS: "existing",
    };
    const snapshot = { ...env };
    assert.deepEqual(server.libraryEnvironment("", env, "win32"), { LANG: "", LC_ALL: "" });
    assert.deepEqual(server.libraryEnvironment("", env, "linux"), {});
    assert.deepEqual(server.libraryEnvironment("", env, "darwin"), {});
    assert.deepEqual(env, snapshot);
  });

  it("does not mutate the process environment while selecting R child libraries and locales", () => {
    const snapshot = {
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      LC_CTYPE: process.env.LC_CTYPE,
      R_LIBS: process.env.R_LIBS,
    };
    server.libraryEnvironment("/selected", process.env, "win32");
    for (const [key, value] of Object.entries(snapshot)) assert.equal(process.env[key], value);
  });

  it("returns null when R is unavailable", async (t) => {
    t.mock.method(server, "resolveRuntime", async () => null);
    assert.equal(
      await server.resolveServer(resolutionContext({ managedServer: null }), {
        serverPath: "",
        libraryPath: "",
      }),
      null,
    );
  });
  it("uses an explicit library without reading a corrupt managed installation", async (t) => {
    const getManagedServer = mock.fn(() => {
      throw new Error("Corrupt managed record");
    });
    const resolver = resolutionContext().resolver;
    const select = resolver.select;
    t.mock.method(resolver, "select", async (options) => {
      const selected = await select(options);
      assert.equal(selected.source, "configured");
      throw new Error("Selected configured library");
    });
    t.mock.method(
      server,
      "resolveRuntime",
      (
        (value) => async () =>
          value
      )({ path: process.execPath, kind: "executable" }),
    );
    const context = resolutionContext({ ...fixture, getManagedServer, resolver });
    await assert.rejects(
      server.resolveServer(context, {
        serverPath: process.execPath,
        libraryPath: fixture.rootPath,
      }),
      { message: "Selected configured library" },
    );
    assert.equal(getManagedServer.mock.callCount(), 0);
    await assert.rejects(server.resolveServer(context, { serverPath: process.execPath }), {
      message: "Corrupt managed record",
    });
  });

  it("refuses CRAN mirror schemes that cannot serve package downloads", async (t) => {
    t.mock.method(
      server,
      "resolveRuntime",
      (
        (value) => async () =>
          value
      )({ path: process.execPath, kind: "executable" }),
    );
    await assert.rejects(
      server.installServer(
        { storagePath: fixture.rootPath, api: { setServerInstallationStatus() {} } },
        { cranMirror: "file:///tmp/cran" },
      ),
      { message: /HTTP or HTTPS/ },
    );
  });
});

describe("ide-r adapter services and configuration", () => {
  let main, adapter, disposable, cleanup;
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-r")).mainModule;
    cleanup = mock.fn();
    disposable = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return { dispose: cleanup };
      },
      reportMissingServer() {},
    });
  });
  afterEach(async () => {
    disposable.dispose();
    for (const key of [
      "parseDelay",
      "diagnosticsDelay",
      "maxCompletions",
      "richDocumentation",
      "indexMode",
      "inlayHintsMinimumArguments",
    ])
      lumine.config.unset(`ide-r.${key}`);
    await lumine.packages.deactivatePackage("ide-r");
  });

  it("registers only R and returns cleanup for the exact consumed-service edge", () => {
    assert.equal(adapter.id, "ide-r");
    assert.deepEqual(adapter.grammarScopes, ["source.r"]);
    assert.deepEqual(adapter.restartKeyPaths, ["ide-r.serverPath", "ide-r.libraryPath"]);
    disposable.dispose();
    assert.notEqual(cleanup.mock.callCount(), 0);
  });

  it("keeps provider edges independent and reacquires the module after reload", async () => {
    const secondCleanup = mock.fn();
    const second = main.consumeIde({
      registerAdapter() {
        return { dispose: secondCleanup };
      },
    });
    disposable.dispose();
    assert.equal(secondCleanup.mock.callCount(), 0);
    second.dispose();
    const packagePath = lumine.packages.getActivePackage("ide-r").path;
    await lumine.packages.deactivatePackage("ide-r");
    await lumine.packages.unloadPackage("ide-r");
    await lumine.packages.loadPackage(packagePath);
    const current = (await lumine.packages.activatePackage("ide-r")).mainModule;
    assert.notEqual(current, main);
    assert.equal(current.provideBackgroundTips().packageName, "ide-r");
    main = current;
  });

  it("provides the settings shape requested by the R server", () => {
    lumine.config.set("ide-r.diagnosticsDelay", 0);
    lumine.config.set("ide-r.parseDelay", 0);
    lumine.config.set("ide-r.maxCompletions", 80);
    lumine.config.set("ide-r.richDocumentation", false);
    lumine.config.set("ide-r.indexMode", "off");
    lumine.config.set("ide-r.inlayHintsMinimumArguments", 1);
    const expected = {
      diagnostics_delay: 0,
      parse_delay: 0,
      max_completions: 80,
      rich_documentation: false,
      index_mode: "off",
      inlay_hints_minimum_arguments: 1,
    };
    assert.deepEqual(adapter.getSettings(), { r: { lsp: expected } });
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
  });

  it("suppresses reference lenses that require VS Code client commands", () => {
    const original = { codeLensProvider: { resolveProvider: true }, hoverProvider: true };
    const transformed = adapter.transformServerCapabilities(original);
    assert.equal(transformed.codeLensProvider, false);
    assert.equal(original.codeLensProvider.resolveProvider, true);
    assert.equal(transformed.hoverProvider, true);
    assert.equal(adapter.features.codeLens, false);
    assert.equal(
      require("../../package.json").configSchema.features.properties.codeLens,
      undefined,
    );
  });

  it("reports missing R or languageserver through the shared hub", async (t) => {
    const server = require("../../lib/server");
    t.mock.method(server, "resolveServer", async () => null);
    let registered;
    const missing = mock.fn();
    const edge = main.consumeIde({
      registerAdapter(value) {
        registered = value;
        return { dispose() {} };
      },
      reportMissingServer: missing,
    });
    try {
      assert.equal(await registered.resolveServer({ rootPath: "/project" }), null);
      const args = missing.mock.calls.at(-1).arguments;
      assert.equal(args[0], "ide-r");
      assert.equal(typeof args[1].description, "string");
    } finally {
      edge.dispose();
    }
  });
});
