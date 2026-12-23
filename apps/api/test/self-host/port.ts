import { createServer } from "node:net";

// Both the app and the fake IdP need their public URL before startup.
export async function reserveFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => {
        if (!address || typeof address === "string") {
          reject(new Error("failed to reserve a free port"));
          return;
        }
        resolve(address.port);
      });
    });
  });
}
