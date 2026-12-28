// Runs the AMM's commands in Linux: npm run amm test, build, chain, figures, serve. See amm/amm.sh.
import { spawnSync } from "node:child_process";
import { linux } from "./wsl.mjs";

const words = process.argv.slice(2);
if (!words.every((word) => /^[a-z*]+$/.test(word))) throw new Error(`not a command of the AMM: ${words.join(" ")}`);
const [command, args] = linux(`exec bash "$1/amm/amm.sh" ${words.map((word) => `'${word}'`).join(" ")}`);
process.exit(spawnSync(command, args, { stdio: "inherit" }).status ?? 1);
