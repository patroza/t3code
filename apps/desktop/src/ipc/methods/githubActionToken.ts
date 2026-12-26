// oxlint-disable-next-line effecttsgo/node-builtin-import -- Restrict gh to a sanitized environment and discard stderr at the native boundary.
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
export const getGitHubActionToken = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_GITHUB_ACTION_TOKEN_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.githubActionToken")(function* () {
    const env = { ...process.env, GH_PROMPT_DISABLED: "1" };
    for (const key of Object.keys(env)) {
      if (/^(GH|GITHUB)_(ENTERPRISE_)?TOKEN$|^GH_DEBUG$/i.test(key))
        Reflect.deleteProperty(env, key);
    }
    return yield* Effect.promise(
      () =>
        new Promise<string | null>((resolve) => {
          NodeChildProcess.execFile(
            "gh",
            ["auth", "token", "--hostname", "github.com"],
            { env, timeout: 10000, windowsHide: true },
            (error, stdout) => resolve(error ? null : stdout.trim() || null),
          );
        }),
    );
  }),
});
