import { readFileSync } from "node:fs";

const tag = process.argv[2] ?? "";
const problems = [];

for (const path of ["package.json", "service/package.json"]) {
  const { version } = JSON.parse(readFileSync(path, "utf8"));
  if (tag !== `v${version}`) problems.push(`Release tag ${tag || "(none)"} must be v${version} (${path})`);
}

const version = tag.replace(/^v/, "");
const hasSection = readFileSync("CHANGELOG.md", "utf8")
  .split("\n")
  .some((line) => line.trimEnd() === `## ${version}`);
if (!hasSection) problems.push(`CHANGELOG.md has no "## ${version}" section`);

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log(`Release tag ${tag} matches package.json, service/package.json and CHANGELOG.md`);
