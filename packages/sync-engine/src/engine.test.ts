import { describe } from "vitest";
import { SyncEngine } from "./index";
import { runEngineTests, withJsonBoundary } from "./testing/index";

describe("SyncEngine", () => runEngineTests(() => new SyncEngine()));
describe("JSON round trip", () => runEngineTests(() => withJsonBoundary(new SyncEngine())));
