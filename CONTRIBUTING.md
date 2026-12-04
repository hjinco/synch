# Contributing to Synch

Thanks for your interest in Synch. Bug reports, fixes, documentation, ideas,
and pull requests are all welcome.

There is no strict contribution format. Follow the conventions that already
exist in the part of the repository you are changing, and explain enough
context for someone else to understand the change.

## Issues or pull requests?

For small, well-understood changes—such as fixing a bug, correcting a typo, or
making a focused improvement—feel free to open a pull request directly.

For new features or changes that could significantly affect the user
experience, API, authentication, encryption, or sync behavior, opening an
issue first is usually the better choice. It gives us a chance to discuss the
problem, the desired behavior, and the general direction before you spend time
implementing something that may not fit the project.

This is a preference, not a gate. If you already have a feature implemented,
you are welcome to open a pull request directly. It will be reviewed in good
faith, and we can discuss adjustments or alternatives as part of the review.

If you are unsure, open an issue or a draft pull request—either is a good way
to start a conversation.

Changes involving encryption, authentication, vault files, or sync behavior
deserve extra care. Please avoid including real vault contents, credentials,
tokens, or other sensitive information in issues and pull requests.

## Pull requests

There is no required PR template. A useful description usually covers:

- what changed and why;
- how the change was tested; and
- anything that may need special review or follow-up.

Small, focused pull requests are easier to review, but unfinished work and
drafts are welcome when sharing an approach or getting early feedback.

Thanks for helping make Synch better.

## Prepare the Obsidian release source

Use Node 24, the pnpm version in `package.json`, Git and tar.
Run these commands from the monorepo root after committing the changes you
want to review. Both commands read the source at `HEAD`. Local edits, ignored
files and the plugin's local `.env` stay out of the export.

```sh
pnpm check:release
pnpm release:source dist/obsidian-source
```

Both commands build the plugin twice in temporary directories. One build uses
the original workspace. The other uses the plugin and its transitive workspace
dependencies. The exporter keeps the full lockfile to preserve exact dependency
versions. Entries for omitted projects can therefore still appear in the lockfile.

The commands compare the SHA-256 hashes of `main.js`, `manifest.json` and
`styles.css`. The check also runs lint, type checks and tests in the reduced
workspace. The export writes the verified source to a new directory of your
choice. Neither command creates a branch, tag or GitHub release.

The default public endpoint is `https://api.synch.run`. To reproduce a release
with a different endpoint, set `API_BASE_URL` to the same public HTTPS origin
used for that release. The export records this value and the source commit in
`release-source.json`.

### Build an exported copy

From the exported root, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm build
```

The build writes all three distribution files to the root and uses the recorded
endpoint even when local environment variables differ. You can also run
`pnpm lint`, `pnpm typecheck` and `pnpm test` here. Obsidian's own review
still needs a separate preview scan.
