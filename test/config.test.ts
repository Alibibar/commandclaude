import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_EXECUTOR_CHARTER, loadConfig } from "../src/config.js";

test("loadConfig supplies bounded log limits and worker configuration sources", () => {
  const defaults = loadConfig({});
  assert.equal(defaults.maxLogBytes, 50 * 1024 * 1024);

  assert.equal(loadConfig({ COMMANDCLAUDE_MAX_LOG_BYTES: "1" }).maxLogBytes, 4096);
  assert.equal(loadConfig({ COMMANDCLAUDE_MAX_LOG_BYTES: "9999999999" }).maxLogBytes, 500 * 1024 * 1024);
  assert.equal(loadConfig({ COMMANDCLAUDE_MAX_LOG_BYTES: "invalid" }).maxLogBytes, defaults.maxLogBytes);
  const custom = loadConfig({
    COMMANDCLAUDE_MAX_LOG_BYTES: "8192",

  });
  assert.equal(custom.maxLogBytes, 8192);

});

test("workspace-write and shared state-home configuration are explicit", () => {
  const config = loadConfig({ COMMANDCLAUDE_HOME: "/tmp/cc-home", COMMANDCLAUDE_PERMISSION_MODE: "workspace-write" });
  assert.equal(config.defaultPermissionMode, "workspace-write");
  assert.equal(config.bindingsFile, "/tmp/cc-home/bindings.json");
  assert.equal(config.runsDir, "/tmp/cc-home/runs");
});

test("v0.6 charter, maxBriefChars, and maxWaitSeconds (up to 300s) bounds", () => {
  const defaults = loadConfig({});
  assert.equal(defaults.executorCharter, DEFAULT_EXECUTOR_CHARTER);
  assert.equal(defaults.maxBriefChars, 6000);
  assert.equal(defaults.detachJobs, true);
  assert.equal(loadConfig({ COMMANDCLAUDE_DETACH_JOBS: "false" }).detachJobs, false);
  assert.equal(loadConfig({ COMMANDCLAUDE_DETACH_JOBS: "0" }).detachJobs, false);
  assert.equal(loadConfig({ COMMANDCLAUDE_DETACH_JOBS: "off" }).detachJobs, false);
  assert.equal(defaults.maxWaitSeconds, 55);

  for (const offVal of ["off", "FALSE", "none", "0", "   "]) {
    assert.equal(loadConfig({ COMMANDCLAUDE_EXECUTOR_CHARTER: offVal }).executorCharter, undefined);
  }

  const custom = loadConfig({
    COMMANDCLAUDE_EXECUTOR_CHARTER: "Keep diffs minimal.",
    COMMANDCLAUDE_MAX_BRIEF_CHARS: "1200",
    COMMANDCLAUDE_MAX_WAIT_SECONDS: "180",
    COMMANDCLAUDE_DEFAULT_WAIT_SECONDS: "120",
  });
  assert.equal(custom.executorCharter, "Keep diffs minimal.");
  assert.equal(custom.maxBriefChars, 1200);
  assert.equal(custom.maxWaitSeconds, 180);
  assert.equal(custom.defaultWaitSeconds, 120);

  const clamped = loadConfig({
    COMMANDCLAUDE_MAX_WAIT_SECONDS: "999",
    COMMANDCLAUDE_MAX_BRIEF_CHARS: "50",
  });
  assert.equal(clamped.maxWaitSeconds, 300);
  assert.equal(clamped.maxBriefChars, 500);
  assert.equal(loadConfig({ COMMANDCLAUDE_MAX_BRIEF_CHARS: "60000" }).maxBriefChars, 50000);
});

test("execution and idle timeout configuration accepts zero and bounds valid integers", () => {
  for (const [envName, field, fallback] of [
    ["COMMANDCLAUDE_DEFAULT_TIMEOUT_SECONDS", "defaultTimeoutSeconds", 3600],
    ["COMMANDCLAUDE_DEFAULT_IDLE_TIMEOUT_SECONDS", "defaultIdleTimeoutSeconds", 0],
  ] as const) {
    assert.equal(loadConfig({})[field], fallback);
    for (const raw of ["", " ", "invalid", "12s", "-1", "1.5", "Infinity"]) {
      assert.equal(loadConfig({ [envName]: raw })[field], fallback, raw);
    }
    for (const [raw, expected] of [["0", 0], ["1", 10], ["9", 10], ["10", 10], ["600", 600], ["86400", 86400], ["86401", 86400]] as const) {
      assert.equal(loadConfig({ [envName]: raw })[field], expected, raw);
    }
  }
});
