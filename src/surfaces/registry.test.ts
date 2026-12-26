import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { registerSurface, surfaceCanSchedule } from "./registry.js";

describe("surface registry", () => {
  it("lets registered surfaces turn scheduling off; Slack keeps it", () => {
    registerSurface({ id: "test-surface", name: "Test", scheduling: false });
    assert.equal(surfaceCanSchedule("test-surface"), false);
    assert.equal(surfaceCanSchedule("slack"), true);
  });
});
