// Runs the Blood toolchain on the node: npm test, npm run check, npm run lint.
import { spawnSync } from "node:child_process";
import { linux } from "./wsl.mjs";

const verb = process.argv[2] ?? "test";
if (!/^[a-z]+$/.test(verb)) throw new Error(`not a Blood command: ${verb}`);
const [command, args] = linux(`exec bash "$1/node/blood.sh" ${verb}`);
process.exit(spawnSync(command, args, { stdio: "inherit" }).status ?? 1);
