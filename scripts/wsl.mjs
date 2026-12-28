// The Blood compiler only runs on Linux, so on Windows the node lives inside WSL.
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The command and arguments that run a Bash line in Linux, with `$1` standing for the project folder. */
export function linux(line) {
  if (process.platform !== "win32") return ["bash", ["-c", line, "bash", ROOT]];
  const folder = ROOT.replace(/^([A-Za-z]):/, (_, drive) => `/mnt/${drive.toLowerCase()}`).replaceAll("\\", "/");
  return ["wsl.exe", ["-d", process.env.WSL_DISTRO ?? "Ubuntu", "-e", "bash", "-c", line, "bash", folder]];
}
