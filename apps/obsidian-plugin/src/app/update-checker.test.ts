import { describe, expect, it, vi } from "bun:test";

import {
  SYNCH_PLUGIN_COMMUNITY_RELEASE_FEED_URL,
  SynchPluginUpdateChecker,
} from "./update-checker";

function communityReleaseFeed(versions: string[]): string {
  const items = versions
    .map((version) => `<guid isPermaLink="false">release:plugin:synch:${version}</guid>`)
    .join("");
  return `<rss><channel>${items}</channel></rss>`;
}

function feedChecker(status: number, text: string) {
  const request = vi.fn(async () => ({ status, text }));
  return { checker: new SynchPluginUpdateChecker({ request }), request };
}

describe("SynchPluginUpdateChecker", () => {
  it("reports an available update from the community release feed", async () => {
    const { checker, request } = feedChecker(200, communityReleaseFeed(["0.0.2", "0.0.1"]));

    await expect(checker.check("0.0.1")).resolves.toEqual({
      state: "update_available",
      currentVersion: "0.0.1",
      latestVersion: "0.0.2",
    });
    expect(request).toHaveBeenCalledWith({
      url: SYNCH_PLUGIN_COMMUNITY_RELEASE_FEED_URL,
    });
  });

  it.each(["0.0.1", "0.0.2"])("reports up to date when the installed version is %s", async (currentVersion) => {
    const { checker } = feedChecker(200, communityReleaseFeed(["0.0.1"]));

    await expect(checker.check(currentVersion)).resolves.toEqual({
      state: "up_to_date",
      currentVersion,
      latestVersion: "0.0.1",
    });
  });

  it("fails on network errors and non-2xx responses", async () => {
    await expect(
      new SynchPluginUpdateChecker({
        request: vi.fn(async () => {
          throw new Error("offline");
        }),
      }).check("0.0.1"),
    ).rejects.toThrow("offline");

    await expect(feedChecker(404, "").checker.check("0.0.1")).rejects.toMatchObject({
      code: "feed_request_failed",
    });
  });

  it("fails on malformed feeds and versions", async () => {
    await expect(feedChecker(200, "<rss></rss>").checker.check("0.0.1")).rejects.toMatchObject({
      code: "feed_missing_version",
    });

    await expect(
      feedChecker(200, communityReleaseFeed(["0.0.2"])).checker.check("0.0"),
    ).rejects.toMatchObject({ code: "invalid_current_version" });
  });
});
