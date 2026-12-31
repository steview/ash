import type { Exec } from "./exec.js";

/** Commands that copy their input, by system. The first that works is used. */
function copiers(platform: NodeJS.Platform): string[] {
  if (platform === "darwin") return ["pbcopy"];
  // clip.exe is there under WSL.
  return ["wl-copy", "xclip -selection clipboard", "xsel --clipboard --input", "clip.exe"];
}

/** Puts text on the clipboard. False where there is none, such as on a server. */
export async function copy(
  exec: Exec,
  text: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (platform === "win32")
    return exec("clip", [], { input: text }).then(
      (r) => r.code === 0,
      () => false,
    );
  for (const command of copiers(platform)) {
    // Some stay running to hold the clipboard, so they mustn't keep Ash's pipes open.
    const r = await exec("sh", ["-c", `${command} >/dev/null 2>&1`], {
      input: text,
      timeoutMs: 5000,
    }).catch(() => undefined);
    if (r?.code === 0) return true;
  }
  return false;
}
