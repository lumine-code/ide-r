const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const path = require("node:path");

describe("ide-r live server prerequisites", () => {
  let resolveLiveRuntime;
  beforeEach(() => {
    ({ resolveLiveRuntime } = require("../../spec/helpers/live-runtime"));
  });

  it("does not run optional integration when R has no languageserver package", async (t) => {
    const probe = t.mock.method(
      childProcess,
      "spawnSync",
      (
        (value) => () =>
          value
      )({ status: 20 }),
    );
    assert.equal(await resolveLiveRuntime({ R_LSP_PATH: "/Rscript" }), null);
    assert.ok(
      probe.mock.calls
        .at(-1)
        .arguments[1].includes(
          "if (!requireNamespace('languageserver', quietly=TRUE)) quit(status=20L)",
        ),
    );
  });

  it("requires both the runtime and languageserver when integration CI requests them", async (t) => {
    t.mock.method(
      childProcess,
      "spawnSync",
      (
        (value) => () =>
          value
      )({ status: 20 }),
    );
    for (const requirement of ["REQUIRE_R_LSP", "REQUIRE_R_MANAGED_INSTALL"]) {
      await assert.rejects(resolveLiveRuntime({ PATH: "", [requirement]: "1" }), {
        message: /CI requires Rscript and the real R languageserver package/,
      });
      await assert.rejects(resolveLiveRuntime({ R_LSP_PATH: "/Rscript", [requirement]: "1" }), {
        message: /CI requires Rscript and the real R languageserver package/,
      });
    }
  });

  it("checks the selected server library without discarding existing user libraries", async (t) => {
    const probe = t.mock.method(
      childProcess,
      "spawnSync",
      (
        (value) => () =>
          value
      )({ status: 0 }),
    );
    assert.equal(
      await resolveLiveRuntime({
        R_LSP_PATH: "/Rscript",
        R_LSP_LIBRARY: "/selected",
        R_LIBS: "existing",
      }),
      "/Rscript",
    );
    assert.equal(
      probe.mock.calls.at(-1).arguments[2].env.R_LIBS,
      `/selected${path.delimiter}existing`,
    );
  });

  it("fails unexpected prerequisite probe errors instead of skipping integration", async (t) => {
    const probe = t.mock.method(
      childProcess,
      "spawnSync",
      (
        (value) => () =>
          value
      )({
        status: 1,
        stderr: "R initialization failed",
      }),
    );
    await assert.rejects(resolveLiveRuntime({ R_LSP_PATH: "/Rscript" }), {
      message: /R initialization failed/,
    });
    probe.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ status: null, error: new Error("probe timed out") }),
    );
    await assert.rejects(resolveLiveRuntime({ R_LSP_PATH: "/Rscript" }), {
      message: /probe timed out/,
    });
  });
});
