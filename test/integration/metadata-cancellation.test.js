const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { promisify } = require("node:util");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");

describe("R metadata and installer lifetime", () => {
  let server, controller, execute, nativeJob;
  const marker = path.join(specDirectory, "controlled-rscript");
  const originalRun = promisify(childProcess.execFile);
  const result = { stdout: "0.3.20\n" };
  const installed = {
    stdout: "LUMINE_BACKENDS_VERIFIED=styler>=1.5.1;lintr>=3.3.0-1\nLUMINE_SERVER_VERSION=0.3.20\n",
  };
  function deferred() {
    let resolve;
    const promise = new Promise((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const context = () => ({ signal: controller.signal, resolver: {} });
  const installation = () => ({
    api: {
      signal: controller.signal,
      resolver: {},
      setServerInstallationStatus: mock.fn(),
    },
    storagePath: path.join(lumine.getConfigDirPath(), "controlled-r-stage"),
  });
  beforeEach(async (t) => {
    const loaded = lumine.packages.getLoadedPackage("ide-r");
    const packagePath = path.resolve(specDirectory, "..");
    await lumine.packages.deactivatePackage("ide-r");
    if (loaded) await lumine.packages.unloadPackage("ide-r");
    const serverPath = path.join(packagePath, "lib", "server.js");
    execute = mock.fn(async () => result);
    controller = new AbortController();
    nativeJob = null;
    const originalLoad = Module._load;
    const controlledExec = (command, args, options, callback) => {
      if (command !== marker) throw new Error("Unexpected external executable");
      const child = new EventEmitter();
      execute(args, options).then(
        (value) => {
          callback(null, value.stdout, value.stderr || "");
          child.emit("close", 0, null);
        },
        (error) => {
          callback(error, "", "");
          child.emit("close", null, null);
        },
      );
      return child;
    };
    controlledExec[promisify.custom] = (command, args, options) => {
      if (command !== marker) throw new Error("Unexpected external executable");
      return execute(args, options);
    };
    // Substitute only this module's process boundary, leaving Core and all
    // other modules on the real Node loader and child_process implementation.
    t.mock.method(Module, "_load", function (name, parent, ...rest) {
      const value = originalLoad.call(this, name, parent, ...rest);
      return name === "child_process" && parent?.filename === serverPath
        ? { ...value, execFile: controlledExec }
        : value;
    });
    await lumine.packages.loadPackage(packagePath);
    await lumine.packages.activatePackage("ide-r");
    server = require("../../lib/server");
  });
  afterEach(async () => {
    if (nativeJob) {
      if (!nativeJob.closed) nativeJob.child.kill();
      await nativeJob.finished;
    }
    await lumine.packages.deactivatePackage("ide-r");
    await lumine.packages.deactivatePackage("ide");
  });
  it("does not resolve or launch a lookup for an already cancelled API", async (t) => {
    const resolve = t.mock.method(
      server,
      "resolveRuntime",
      (
        (value) => async () =>
          value
      )({ path: marker }),
    );
    controller.abort(new Error("cancelled lookup"));
    await assert.rejects(server.latestServerVersion(context()), { message: "cancelled lookup" });
    assert.equal(resolve.mock.callCount(), 0);
    assert.equal(execute.mock.callCount(), 0);
  });
  it("does not launch after cancelled runtime resolution", async (t) => {
    const held = deferred();
    t.mock.method(
      server,
      "resolveRuntime",
      (
        (value) => () =>
          value
      )(held.promise),
    );
    const pending = server.latestServerVersion(context());
    controller.abort(new Error("cancelled resolution"));
    held.resolve({ path: marker });
    await assert.rejects(pending, { message: "cancelled resolution" });
    assert.equal(execute.mock.callCount(), 0);
  });
  it("rejects a lookup process completing after cancellation", async (t) => {
    const held = deferred();
    t.mock.method(
      server,
      "resolveRuntime",
      (
        (value) => async () =>
          value
      )({ path: marker }),
    );
    execute.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(held.promise),
    );
    const pending = server.latestServerVersion(context());
    await conditionPromise(() => execute.mock.callCount() > 0);
    controller.abort(new Error("cancelled metadata"));
    held.resolve(result);
    await assert.rejects(pending, { message: "cancelled metadata" });
  });
  it("preserves current process failures, missing runtime and timeout options", async (t) => {
    const resolve = t.mock.method(
      server,
      "resolveRuntime",
      (
        (value) => async () =>
          value
      )({ path: marker }),
    );
    execute.mock.mockImplementation(
      ((error) => async () => {
        throw error;
      })(new Error("CRAN unavailable")),
    );
    await assert.rejects(server.latestServerVersion(context()), { message: "CRAN unavailable" });
    execute.mock.mockImplementation(async () => result);
    assert.equal(await server.latestServerVersion(context()), "0.3.20");
    const options = execute.mock.calls.at(-1).arguments[1];
    assert.equal(options.timeout, 60000);
    assert.equal(options.maxBuffer, 256 * 1024);
    assert.equal(options.windowsHide, true);
    resolve.mock.mockImplementation(async () => null);
    assert.equal(await server.latestServerVersion(context()), null);
  });
  it("does not start staging or a process for an already cancelled installer", async (t) => {
    const resolve = t.mock.method(
      server,
      "resolveRuntime",
      (
        (value) => async () =>
          value
      )({ path: marker }),
    );
    const mkdir = t.mock.method(fs.promises, "mkdir", async () => {});
    execute.mock.mockImplementation(async () => installed);
    const task = installation();
    controller.abort(new Error("cancelled installation"));
    await assert.rejects(server.installServer(task), { message: "cancelled installation" });
    assert.equal(resolve.mock.callCount(), 0);
    assert.equal(mkdir.mock.callCount(), 0);
    assert.equal(task.api.setServerInstallationStatus.mock.callCount(), 0);
    assert.equal(execute.mock.callCount(), 0);
  });
  it("forwards installer lifetime to resolution and refuses later staging", async (t) => {
    const held = deferred();
    const resolve = t.mock.method(
      server,
      "resolveRuntime",
      (
        (value) => () =>
          value
      )(held.promise),
    );
    const mkdir = t.mock.method(fs.promises, "mkdir", async () => {});
    execute.mock.mockImplementation(async () => installed);
    const task = installation();
    const pending = server.installServer(task);
    assert.equal(resolve.mock.calls.at(-1).arguments[0].signal, controller.signal);
    controller.abort(new Error("cancelled installer resolution"));
    held.resolve({ path: marker });
    await assert.rejects(pending, { message: "cancelled installer resolution" });
    assert.equal(mkdir.mock.callCount(), 0);
    assert.equal(execute.mock.callCount(), 0);
  });
  it("does not launch an installer after a delayed staging write is cancelled", async (t) => {
    const held = deferred();
    t.mock.method(
      server,
      "resolveRuntime",
      (
        (value) => async () =>
          value
      )({ path: marker }),
    );
    const mkdir = t.mock.method(
      fs.promises,
      "mkdir",
      (
        (value) => () =>
          value
      )(held.promise),
    );
    execute.mock.mockImplementation(async () => installed);
    const task = installation();
    const pending = server.installServer(task);
    await conditionPromise(() => mkdir.mock.callCount() > 0);
    controller.abort(new Error("cancelled staging"));
    held.resolve();
    await assert.rejects(pending, { message: "cancelled staging" });
    assert.equal(task.api.setServerInstallationStatus.mock.callCount(), 0);
    assert.equal(execute.mock.callCount(), 0);
  });
  it("does not launch when a status callback cancels the installer", async (t) => {
    t.mock.method(
      server,
      "resolveRuntime",
      (
        (value) => async () =>
          value
      )({ path: marker }),
    );
    t.mock.method(fs.promises, "mkdir", async () => {});
    execute.mock.mockImplementation(async () => installed);
    const task = installation();
    task.api.setServerInstallationStatus.mock.mockImplementation(() => {
      controller.abort(new Error("cancelled status callback"));
    });
    await assert.rejects(server.installServer(task), { message: "cancelled status callback" });
    assert.equal(execute.mock.callCount(), 0);
  });
  it("does not return an installation record after process cancellation", async (t) => {
    const held = deferred();
    t.mock.method(
      server,
      "resolveRuntime",
      (
        (value) => async () =>
          value
      )({ path: marker }),
    );
    t.mock.method(fs.promises, "mkdir", async () => {});
    execute.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(held.promise),
    );
    const pending = server.installServer(installation());
    await conditionPromise(() => execute.mock.callCount() > 0);
    assert.equal(execute.mock.calls.at(-1).arguments[1].signal, controller.signal);
    assert.equal(execute.mock.calls.at(-1).arguments[1].timeout, 600000);
    controller.abort(new Error("cancelled installer process"));
    held.resolve(installed);
    await assert.rejects(pending, { message: "cancelled installer process" });
  });
  for (const mode of ["caller cancellation", "adapter withdrawal"]) {
    it(`cancels an actual Node child through ManagedServers on ${mode}`, async (t) => {
      await lumine.packages.deactivatePackage("ide-r");
      const ide = (await lumine.packages.activatePackage("ide")).mainModule;
      await lumine.packages.activatePackage("ide-r");
      server = require("../../lib/server");
      t.mock.method(
        server,
        "resolveRuntime",
        (
          (value) => async () =>
            value
        )({ path: marker }),
      );
      execute.mock.mockImplementation((_args, options) => {
        const promise = originalRun(
          process.execPath,
          ["-e", 'process.stdout.write("STARTED");setInterval(() => {}, 1000)'],
          {
            ...options,
            env: { ...options.env, ELECTRON_RUN_AS_NODE: "1" },
          },
        );
        promise.catch(() => {});
        nativeJob = { child: promise.child, options, started: false, closed: false };
        nativeJob.finished = new Promise((resolve) => {
          nativeJob.child.once("close", () => {
            nativeJob.closed = true;
            resolve();
          });
        });
        nativeJob.child.stdout.on("data", () => {
          nativeJob.started = true;
        });
        return promise;
      });
      const managed = ide.ensureManagedServers();
      const pending = managed.latestVersion(managed.adapterFor("ide-r"), {
        force: true,
        signal: controller.signal,
      });
      await conditionPromise(() => nativeJob?.started);
      if (mode === "caller cancellation") controller.abort();
      else await lumine.packages.deactivatePackage("ide-r");
      await assert.rejects(pending);
      assert.equal(nativeJob.options.signal?.aborted, true);
      if (nativeJob.options.signal?.aborted) await nativeJob.finished;
      assert.equal(nativeJob.closed, true);
      assert.equal(managed.latest.has("ide-r"), false);
    });
  }
});
