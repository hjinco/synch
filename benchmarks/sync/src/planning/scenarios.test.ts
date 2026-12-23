import { expect, it } from "bun:test";
import { recipesFor } from "../runners/fixtures";
import {
  workloads,
  datasets,
  attachmentBytes,
  noteBytes,
  triggerAt,
} from "../../../../simulation/scenarios/catalog.ts";

it("keeps dataset recipes and scenario triggers independent of the environment", () => {
  for (const data of Object.values(datasets)) {
    const entries = recipesFor(data.fixture);
    expect(entries).toHaveLength(data.notes + data.attachments);
    expect(entries.filter((e) => e.path.endsWith(".md"))).toHaveLength(data.notes);
    expect(entries.reduce((sum, entry) => sum + entry.size, 0)).toBe(
      data.notes * noteBytes + data.attachments * attachmentBytes,
    );
  }
  for (const recipe of Object.values(workloads)) {
    expect(recipe.devices).toContain("client");
    expect(recipe.measure.length).toBeGreaterThan(0);
    expect(recipe.clients.length).toBeGreaterThan(0);
    expect(recipe).not.toHaveProperty("environment");
    if (recipe.clients.includes("rust-native"))
      expect([["push"], ["pull"]]).toContainEqual(recipe.measure);
  }
  expect(triggerAt("one-third", 241)).toBe(80);
  expect(triggerAt("spread", 980, 19, 20)).toBe(933);
  expect(workloads["initial-edit"]).toMatchObject({
    devices: ["source", "client"],
    setup: "seed",
    trigger: "first-note",
    measure: ["pull-with-edit", "push"],
    expect: "foreground",
  });
});
