import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isMissingImageTag, promoteApiImage } from "./promote-api-image.mjs";

const digestPattern = /^sha256:[a-f0-9]{64}$/;

export function releaseVersion(refs, revision, now) {
	const day = now.toISOString().slice(0, 10).replaceAll("-", ".");
	let next = 0;
	for (const line of refs.split("\n")) {
		const match = /^([a-f0-9]{40})\s+refs\/tags\/api-(\d{4}\.\d{2}\.\d{2})(?:\.([1-9]\d*))?$/.exec(line);
		if (!match) continue;
		const [, sha, date, suffix] = match;
		if (sha === revision) return { version: suffix ? `${date}.${suffix}` : date, existing: true };
		if (date === day) next = Math.max(next, Number(suffix ?? 0) + 1);
	}
	return { version: next ? `${day}.${next}` : day, existing: false };
}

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
	const commitTag = `sha-${revision}`;
	return {
		prepare(now = new Date()) {
			const refs = execute("git", ["ls-remote", "--refs", "--tags", "origin", "refs/tags/api-*"]);
			const { version, existing } = releaseVersion(refs, revision, now);
			const digest = inspect(commitTag);
			if (existing && !digest) throw new Error(`Missing commit image for api-${version}`);
			return { version, digest };
		},
		publish(version, digest) {
			if (!/^\d{4}\.\d{2}\.\d{2}(?:\.[1-9]\d*)?$/.test(version) || !digestPattern.test(digest)) {
				throw new Error("Invalid API version or digest");
			}
			const current = inspect(version);
			if (current && current !== digest) throw new Error(`Refusing to overwrite ${version}`);
			execute("git", ["push", "origin", `${revision}:refs/tags/api-${version}`]);
			if (!current) {
				execute("docker", ["buildx", "imagetools", "create", "--tag", `${image}:${version}`, `${image}@${digest}`]);
			}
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
	const release = apiRelease({ image: process.env.IMAGE, revision: process.env.GITHUB_SHA });
	if (process.argv[2] === "prepare") {
		const { version, digest } = release.prepare();
		appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\ndigest=${digest ?? ""}\n`);
	} else if (process.argv[2] === "publish") {
		const { VERSION, IMAGE, IMAGE_DIGEST } = process.env;
		const status = release.publish(VERSION, IMAGE_DIGEST);
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Git tag \`api-${VERSION}\` · latest ${status}\n\n\`SYNCH_IMAGE=${IMAGE}:${VERSION}\`\n\n\`${IMAGE}@${IMAGE_DIGEST}\`\n`);
	} else {
		throw new Error("Expected prepare or publish");
	}
}
