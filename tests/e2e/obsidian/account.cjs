// This companion runs only in an empty test profile. Sign in independently on
// each device so no session or vault key needs to travel in a fixture file.
const { Plugin, Notice, requestUrl } = require("obsidian");
const {
  ObsidianAuthSessionTokenStore,
} = require("../../../apps/obsidian-plugin/src/adapters/auth-session-storage");

module.exports = class extends Plugin {
  async onload() {
    try {
      const { baseUrl, email } = await this.loadData();
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl))
        throw new Error("Expected a local test server");
      const response = await requestUrl({
        url: baseUrl + "/v1/auth/sign-in/email",
        method: "POST",
        headers: { origin: baseUrl, "content-type": "application/json" },
        body: JSON.stringify({ email, password: "sync e2e account password" }),
      });
      const token = response.json.token;
      if (!token) throw new Error("Missing local test session");
      await new ObsidianAuthSessionTokenStore(this).write(token);
      await this.app.plugins.enablePlugin("synch");
    } catch (error) {
      new Notice("Test login failed: " + error.message, 0);
    }
  }
};
