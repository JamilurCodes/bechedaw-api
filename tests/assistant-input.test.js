import test from "node:test";
import assert from "node:assert/strict";
import { sanitizeAssistantText } from "../src/modules/aiAssistant/service.js";

test("assistant input is normalized, strips markup/control characters, and is length-bounded", () => {
  assert.equal(sanitizeAssistantText("  Used <b>phone</b>\u0000 under\n 25k  "), "Used phone under 25k");
  assert.equal(sanitizeAssistantText("phone".repeat(200), 12), "phonephoneph");
  assert.equal(sanitizeAssistantText(null), "");
});
