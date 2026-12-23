# Cross-client contracts

Add a representative guarantee shared by multiple implementations. Keep engine-specific
timing variants in Rust. Inspect [existing groups](../../../../tests/contracts/scenarios/)
and [supported actions and orderings](../../../../tests/contracts/schema/scenario-contract.json).

- Choose a unique case name. Register each new nonempty JSON group once in
  [index.json](../../../../tests/contracts/scenarios/index.json). Both runners use this order.
- Specify initial files, device actions and sync order. Set `changes` to the expected
  server cursor increase. Use `expected[].from` for retained identity and omit it
  for new history. Include unchanged files and check vacated paths.
- For a new action, update the [Zod schema](../../../../tests/contracts/typescript/schema.ts),
  execution rules and relevant adapters. Run
  `pnpm -C tests generate:actions` and check the generated Rust diff. JSON edits alone
  need no generation.
- Check the [coverage requirements](../../../../scripts/ci-sync-coverage.mjs) independently
  of test discovery. Review legacy eligibility, plugin support and the mixed pair.
  A new plugin-supported case may need an explicit coverage entry.

Use `together` for order-independent outcomes or list each device once in
publication order. In `automatic` mode use one write or an unnoticed write
optionally followed by manual sync on the same device. For an interrupted
download, publish on a different device first. For an interrupted upload,
queue a save on the device being interrupted. Require the transfer boundary
to be reached. See the [transfer cases](../../../../tests/contracts/scenarios/transfers.json).

For one case, use the same name across hosts.

```sh
cargo run --locked --profile simulation -p sync-contracts -- --case automatic-save
pnpm test:integration:wasm -t "shared sync / automatic-save"
```

Run `pnpm test:contracts` to check all host reports. Run `pnpm ci:automation`
when changing coverage, selection or catalog registration. Run the Wasm integration
suite for schema validation and generated action checks outside the shared-case filter.
