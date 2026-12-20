// Match Node's lack of browser workers. Worker pool tests inject their own workers.
Reflect.deleteProperty(globalThis, "Worker");
