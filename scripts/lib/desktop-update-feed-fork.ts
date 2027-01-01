import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

/**
 * The feed of a build that is published outside GitHub. The address comes from whoever builds and
 * publishes, never from this public repository. electron-builder bakes it into app-update.yml and
 * writes the matching manifest beside the installer.
 */
export const resolveForkUpdateFeed = Effect.fn("resolveForkUpdateFeed")(function* (
  channel: "latest" | "nightly",
) {
  const url = yield* Config.String("T3CODE_DESKTOP_UPDATE_FEED_URL").pipe(Config.withDefault(""));
  if (url.trim() === "") return undefined;
  const feed = yield* Config.URL("T3CODE_DESKTOP_UPDATE_FEED_URL");
  // Without a channel, electron-builder names the manifest after the version: "-dir.7" → dir.yml.
  // One range per request: electron-updater 6.8.9 never finishes an answer with several ranges when the
  // blank line after a part's header is split between two chunks, and then downloads the whole file.
  return { provider: "generic" as const, url: feed.href, channel, useMultipleRangeRequest: false };
});
