import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isMissingImageTag, promoteApiImage } from "./promote-api-image.mjs";

const repository = "hjinco/synch";
const ref = "refs/heads/main";
const versionPattern = /^\d{4}\.\d{2}\.\d{2}(?:\.[1-9]\d*)?$/;
const digestPattern = /^sha256:[a-f0-9]{64}$/;

// Both phases run under the same workflow lock. Git records the version before
// the registry alias is created, so a partial publication can resume tomorrow.
export function apiRelease({ image, revision, run = spawnSync }) {
	if (!image || !/^[a-f0-9]{40}$/.test(revision)) throw new Error("Invalid image or revision");
	const execute = (name, args, optionalTag) => {
		const result = run(name, args, { encoding: "utf8" });
		if (result.status === 0) return result.stdout;
		if (optionalTag && isMissingImageTag(result, optionalTag)) return null;
		throw new Error(`${name} failed: ${result.stderr || result.error || result.status}`);
	};
	const inspect = (tag) => {
		const reference = `${image}:${tag}`;
		const data = execute("docker", ["buildx", "imagetools", "inspect", reference, "--format", "{{json .Manifest}}"], reference);
		if (data === null) return null;
		const index = JSON.parse(data);
		if (index.annotations?.["org.opencontainers.image.revision"] !== revision || !digestPattern.test(index.digest)) {
			throw new Error(`Unexpected revision or digest for ${tag}`);
		}
		return index.digest;
	};
	const verifyProvenance = (digest) => {
		const verified = JSON.parse(execute("gh", [
			"attestation", "verify", `oci://${image}@${digest}`, "--repo", repository,
			"--signer-workflow", `${repository}/.github/workflows/api-image.yml`,
			"--source-ref", ref, "--deny-self-hosted-runners", "--format", "json",
		]));
		const matches = verified.some(({ verificationResult }) => {
			const dependencies = verificationResult.statement.predicate.buildDefinition.resolvedDependencies;
			return dependencies.some(({ uri, digest: source }) =>
				uri === `git+https://github.com/${repository}@${ref}` && source.gitCommit === revision);
		});
		if (!matches) throw new Error("Missing verified provenance for release revision");
	};
	const commitTag = `sha-${revision}`;
	return {
		prepare(version) {
			if (!versionPattern.test(version)) throw new Error("Invalid API version");
			const refs = execute("git", ["ls-remote", "--refs", "--tags", "origin", `refs/tags/api-${version}`]);
			const existing = refs.trim().split("\t")[0];
			if (existing && existing !== revision) throw new Error(`Conflicting tag api-${version}`);
			const digest = inspect(commitTag);
			if (existing && !digest) throw new Error(`Missing commit image for api-${version}`);
			return { version, digest };
		},
		publish(version, digest) {
			if (!versionPattern.test(version) || !digestPattern.test(digest)) {
				throw new Error("Invalid API version or digest");
			}
			// Verify both fresh and reused images before writing any release refs.
			verifyProvenance(digest);

			const commit = inspect(commitTag);
			if (commit && commit !== digest) throw new Error(`Refusing to overwrite ${commitTag}`);
			const current = inspect(version);
			if (current && current !== digest) throw new Error(`Refusing to overwrite ${version}`);
			const tag = (name) => execute("docker", ["buildx", "imagetools", "create", "--tag", `${image}:${name}`, `${image}@${digest}`]);
			if (!commit) tag(commitTag);
			execute("git", ["push", "origin", `${revision}:refs/tags/api-${version}`]);
			if (!current) tag(version);
			const status = promoteApiImage({ image, digest, revision, run });
			if (status === "promoted") {
				// A normal push creates the channel on first release and rejects rollbacks.
				execute("git", ["push", "origin", `${revision}:refs/heads/api-latest`]);
			}
			return status;
		},
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const release = apiRelease({ image: process.env.IMAGE, revision: process.env.IMAGE_REVISION });
	if (process.argv[2] === "prepare") {
		const { version, digest } = release.prepare(JSON.parse(readFileSync("apps/api/metadata.json", "utf8")).version);
		appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\ndigest=${digest ?? ""}\n`);
	} else if (process.argv[2] === "publish") {
		const { VERSION, IMAGE, IMAGE_DIGEST } = process.env;
		const status = release.publish(VERSION, IMAGE_DIGEST);
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Git tag \`api-${VERSION}\` · latest ${status}\n\n\`SYNCH_IMAGE=${IMAGE}:${VERSION}\`\n\n\`${IMAGE}@${IMAGE_DIGEST}\`\n`);
	} else {
		throw new Error("Expected prepare or publish");
	}
}
