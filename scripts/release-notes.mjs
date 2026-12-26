import { readFileSync } from "node:fs";

const tag = process.argv[2];
if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error("Expected a vX.Y.Z tag");
const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
const section = changelog.split(/^## /m).find(part => part.startsWith(`[${tag.slice(1)}] `));
const notes = section?.split("\n").slice(1).join("\n").trim();
if (!notes) throw new Error(`Missing changelog entry for ${tag}`);
console.log(notes);
