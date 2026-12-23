import type { DriverCallbacks, DriverExitResult } from "../src/types.js";
import { claudeEvents } from "../src/drivers/claude-events.js";

export function finishTurn(callbacks: DriverCallbacks, exit: DriverExitResult) {
  const feed = claudeEvents(line => callbacks.onStdoutLine(line));
  feed(JSON.stringify({type:"result", subtype: "success"}));
  callbacks.onExit(exit);
}
