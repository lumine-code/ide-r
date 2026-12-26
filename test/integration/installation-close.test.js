const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { promisify } = require("node:util");
const originalExec = childProcess.execFile;
const originalPromiseAPI = originalExec[promisify.custom];

describe("R installation process retirement", () => {
  let server, directory, child, complete;
  beforeEach(async (t) => {
    await lumine.packages.deactivatePackage("ide-r");
    if (lumine.packages.isPackageLoaded("ide-r")) await lumine.packages.unloadPackage("ide-r");
    child = new EventEmitter();
    // The installer uses the callback and close event. The method proxy forwards
    // property writes to the original function, including promisify.custom.
    t.mock.method(childProcess, "execFile", (_command, _args, _options, callback) => {
      complete = callback;
      return child;
    });
    await lumine.packages.activatePackage("ide-r");
    server = require("../../lib/server");
    t.mock.method(server, "resolveRuntime", async () => ({ path: "controlled-rscript" }));
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "r-install-close-")));
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-r");
    // server.js captures execFile at import. Discard that generation before the live suite.
    await lumine.packages.unloadPackage("ide-r");
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), directory);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      throw new Error("Unsafe R fixture cleanup");
    await fs.promises.rm(directory, { recursive: true, force: true });
  });
  it("keeps the staging operation pending until a cancelled process closes", async () => {
    const controller = new AbortController();
    const reason = new Error("R installation cancelled");
    let settled = false;
    const pending = server.installServer({
      storagePath: directory,
      signal: controller.signal,
      api: { signal: controller.signal, resolver: {}, setServerInstallationStatus() {} },
    });
    const observed = pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await conditionPromise(() => childProcess.execFile.mock.callCount() > 0);
    controller.abort(reason);
    complete(reason, "", "");
    try {
      await new Promise(setImmediate);
      assert.equal(settled, false);
      assert.equal(fs.existsSync(path.join(directory, "library")), true);
    } finally {
      child.emit("close", null, "SIGTERM");
      await observed;
    }
    await assert.rejects(pending, (error) => isDeepStrictEqual(error, reason));
  });
  it("preserves the live process failure and its stdout and stderr diagnostics", async () => {
    const pending = server.installServer({
      storagePath: directory,
      api: { resolver: {}, setServerInstallationStatus() {} },
    });
    await conditionPromise(() => childProcess.execFile.mock.callCount() > 0);
    const failure = Object.assign(new Error("R install failed"), { code: 2 });
    complete(failure, "Controlled output", "Controlled diagnostic");
    child.emit("close", 2, null);
    let rejected;
    try {
      await pending;
    } catch (error) {
      rejected = error;
    }
    assert.equal(rejected, failure);
    assert.equal(rejected?.stdout, "Controlled output");
    assert.equal(rejected?.stderr, "Controlled diagnostic");
    assert.equal(rejected?.code, 2);
  });
  for (const [name, report] of [
    ["server-only", "LUMINE_SERVER_VERSION=0.3.20\n"],
    [
      "unverified minimum",
      "LUMINE_BACKENDS_VERIFIED=styler>=1.5.1;lintr>=3.3.0\nLUMINE_SERVER_VERSION=0.3.20\n",
    ],
  ]) {
    it(`refuses a ${name} installation report`, async () => {
      const pending = server.installServer({
        storagePath: directory,
        api: { resolver: {}, setServerInstallationStatus() {} },
      });
      await conditionPromise(() => childProcess.execFile.mock.callCount() > 0);
      complete(null, report, "");
      child.emit("close", 0, null);
      await assert.rejects(pending, { message: /verifying the styler and lintr/ });
    });
  }
  it("accepts a closed installation with the exact verified feature backends", async () => {
    const pending = server.installServer({
      storagePath: directory,
      api: { resolver: {}, setServerInstallationStatus() {} },
    });
    await conditionPromise(() => childProcess.execFile.mock.callCount() > 0);
    complete(
      null,
      "LUMINE_BACKENDS_VERIFIED=styler>=1.5.1;lintr>=3.3.0-1\nLUMINE_SERVER_VERSION=0.3.20\n",
      "",
    );
    child.emit("close", 0, null);
    assert.deepEqual(await pending, {
      version: "0.3.20",
      module: path.join("library", "languageserver", "DESCRIPTION"),
    });
  });
});

it("restores the native child process API after controlled installations", () => {
  assert.equal(childProcess.execFile, originalExec);
  assert.equal(childProcess.execFile[promisify.custom], originalPromiseAPI);
});
