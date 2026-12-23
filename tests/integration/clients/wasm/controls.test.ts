import { describe, expect, it, vi } from "bun:test";
import { NetworkControls } from "../../../harness/controls";

function setup() {
  const request = vi.fn(async () => ({ status: 200 }));
  const network = new NetworkControls({ request });
  const upload = () =>
    network.request({ method: "PUT", url: "/objects/block", body: new ArrayBuffer(1) });
  const download = () => network.request({ url: "/objects/block" });
  const commit = async () => {
    await network.beforeSend(JSON.stringify({ type: "commit_mutations" }));
    return "sent";
  };
  return { network, request, upload, download, commit };
}

describe("device network controls", () => {
  it("holds only the first commit and reports an early failure without timing out", async () => {
    const { network, commit } = setup();
    const action = vi.fn();
    const failed = new Error("sync could not start");
    await expect(
      network.during(
        "commit",
        async () => {
          throw failed;
        },
        action,
      ),
    ).rejects.toBe(failed);
    await expect(network.during("commit", async () => {}, action)).rejects.toThrow(
      "finished before commit",
    );
    expect(action).not.toHaveBeenCalled();
    const sent = await network.during("commit", commit, async () => {
      expect(await commit()).toBe("sent");
      await expect(network.during("commit", commit, action)).rejects.toThrow("Already waiting");
    });
    expect(sent).toBe("sent");
    expect(network.waiting).toBe(false);
  });

  it("unblocks all pending uploads after a failed assertion", async () => {
    const { network, request, upload } = setup();
    const failure = new Error("unexpected replica state");
    const work = () => Promise.all([upload(), upload()]);
    await expect(
      network.during(
        "upload",
        work,
        () => {
          expect(network.outstanding).toBe(2);
          expect(request).not.toHaveBeenCalled();
          throw failure;
        },
        { count: 2 },
      ),
    ).rejects.toBe(failure);
    expect(network.outstanding).toBe(0);
    expect(request).toHaveBeenCalledTimes(2);
    await upload();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("preserves the assertion failure even when the released operation has not settled", async () => {
    const { network, upload } = setup();
    const failure = new Error("unexpected replica state");
    const late = Promise.withResolvers<void>();
    try {
      await expect(
        network.during(
          "upload",
          async () => {
            await upload();
            await late.promise;
          },
          () => {
            throw failure;
          },
          { timeoutMs: 10 },
        ),
      ).rejects.toBe(failure);
      expect(network.waiting).toBe(false);
      expect(network.outstanding).toBe(0);
    } finally {
      late.reject(new Error("late transport failure"));
    }
  }, 1000);

  it("times out a missing boundary and releases the requests that arrived", async () => {
    const { network, upload } = setup();
    const action = vi.fn();
    const finished = Promise.withResolvers<void>();
    await expect(
      network.during(
        "upload",
        async () => {
          await upload();
          finished.resolve();
        },
        action,
        { count: 2, timeoutMs: 10 },
      ),
    ).rejects.toThrow("waiting for upload (1/2)");
    await finished.promise;
    expect(action).not.toHaveBeenCalled();
    expect(network.outstanding).toBe(0);
    expect(network.waiting).toBe(false);
  });

  it("does not send a held upload after closing the network", async () => {
    const { network, request, upload } = setup();
    await expect(network.during("upload", upload, () => network.close())).rejects.toThrow(
      "closed during upload",
    );
    expect(network.outstanding).toBe(0);
    expect(request).not.toHaveBeenCalled();
    await expect(upload()).rejects.toThrow("closed");
  });

  it("discards a held download when the network closes before delivery", async () => {
    const { network, request, download } = setup();
    await expect(network.during("download", download, () => network.close())).rejects.toThrow(
      "closed during download",
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(network.outstanding).toBe(0);
    expect(network.waiting).toBe(false);
  });

  it("fails a pending wait on close even when no request reached it", async () => {
    const { network } = setup();
    const action = vi.fn();
    const done = Promise.withResolvers<void>();
    const work = network.during("commit", () => done.promise, action);
    network.close();
    await expect(work).rejects.toThrow("closed before commit");
    done.resolve();
    expect(action).not.toHaveBeenCalled();
    expect(network.waiting).toBe(false);
  });

  it("rejects the chosen binary PUT once and never carries an unused fault forward", async () => {
    const { network, request, upload, download } = setup();
    await expect(network.failUpload("unavailable", download)).rejects.toThrow(
      "finished before upload",
    );
    const responses = await network.failUpload(
      "quota_exceeded",
      async () => {
        await network.request({ url: "/members/1", method: "PUT", body: "declaration" });
        return Promise.all([upload(), download(), upload(), upload()]);
      },
      1,
    );
    expect(responses.map((reply) => reply.status)).toEqual([200, 200, 413, 200]);
    expect(request).toHaveBeenCalledTimes(5);
    expect(network.uploadAttempts).toBe(3);
    expect(await network.failUpload("unavailable", upload)).toMatchObject({
      status: 503,
      json: { error: "unavailable" },
    });
    expect((await upload()).status).toBe(200);
  });

  it("loses only one accepted receipt and rejects an unused interruption", async () => {
    const { network } = setup();
    const reply = (...statuses: string[]) =>
      network.dropReply({
        type: "commit_mutations_committed",
        results: statuses.map((status) => ({ status })),
      });
    await expect(network.loseCommitReply(async () => reply("rejected"))).rejects.toThrow(
      "No commit accepted",
    );
    expect(reply("accepted")).toBe(false);
    const dropped = await network.loseCommitReply(async () => {
      expect(reply("accepted", "rejected")).toBe(false);
      expect(reply("accepted", "accepted")).toBe(true);
      expect(reply("accepted", "accepted")).toBe(false);
      return "closed";
    }, 2);
    expect(dropped).toEqual({ result: "closed", lost: 2 });
  });

  it("pauses a successful download before delivering it and removes observers independently", async () => {
    const { network, download } = setup();
    const events: string[] = [];
    const removeBefore = network.beforeRequest(() => {
      events.push("start");
    });
    const removeAfter = network.afterResponse(() => {
      events.push("response");
    });
    await network.during("download", download, () => {
      events.push("paused");
    });
    removeBefore();
    await download();
    removeAfter();
    await download();
    expect(events).toEqual(["start", "paused", "response", "response"]);
  });
});
