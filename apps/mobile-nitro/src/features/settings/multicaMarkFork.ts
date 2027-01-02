import type { ImageLoader } from "nitro-ui-renderer/hybrids";

import trackermultica from "./tracker-multica.svg";

/** Marks for fork-added standalone issue trackers on mobile-nitro. */
export const FORK_TRACKER_MARKS: Readonly<
  Record<string, { readonly image: ImageLoader; readonly tinted: boolean }>
> = {
  "tracker-multica": { image: trackermultica, tinted: true },
};
