import * as Effect from "effect/Effect";

import * as MulticaApi from "./MulticaApi.ts";
import * as MulticaIssueTracker from "./MulticaIssueTracker.ts";

/**
 * The Multica tracker over its REST client. Needs the platform HttpClient, and the server's
 * `IssueTrackerHost` for the server URL and personal access token saved in Settings.
 */
export const make = MulticaIssueTracker.make.pipe(
  Effect.provideServiceEffect(MulticaApi.MulticaApi, MulticaApi.make),
);
