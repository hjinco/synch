import { vi } from "vitest";

// Import first in suites that drive individual operations. All handles,
// including store coordinators and byte reservations, must share one Wasm instance.
vi.mock("../bindings.js", () => import("../adapter-bindings.js"));
