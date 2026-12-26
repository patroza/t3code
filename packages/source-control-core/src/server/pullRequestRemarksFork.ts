/**
 * Fork: a pull request's comments and submitted reviews with what decides whose words count. All of
 * it is the host's own data about the account, never something read out of a text.
 */
import type * as Effect from "effect/Effect";

import type { ProviderRepositoryRef, PullRequestProviderError } from "./PullRequestProvider.ts";

export interface ProviderRemarkLine {
  readonly id: string;
  readonly url: string;
  readonly path: string;
  /** Null once the line has left the diff and the host no longer knows it. */
  readonly line: number | null;
  readonly body: string;
}

/** One conversation comment, or one submitted review with all its line comments. */
export interface ProviderRemark {
  readonly id: string;
  /** Null for a conversation comment. */
  readonly reviewState: string | null;
  /** `id` is the account's number, which outlives a rename. Bots have none here. */
  readonly author: {
    readonly id: number | null;
    readonly login: string;
    readonly isBot: boolean;
  } | null;
  /** Written by the account this server reads with, so perhaps by one of its agents. */
  readonly ownAccount: boolean;
  /** Somebody else changed a text of it, so it no longer has to be the author's words. */
  readonly editedByOther: boolean;
  /** When it became visible to others. */
  readonly at: string;
  readonly url: string;
  readonly body: string;
  readonly lines: ReadonlyArray<ProviderRemarkLine>;
  /** Line comments beyond `lines`. */
  readonly omittedLines: number;
  /** What a reaction goes on. A review without a text of its own shows none, so its first comment. */
  readonly reactTo: string;
}

export interface CheckedRemark extends ProviderRemark {
  /** The author's right on the repository. Null when it was not asked for or the host did not say. */
  readonly permission: string | null;
  /** Who reacted with 👀, when it was asked for: "viewer" is this server's own account. */
  readonly seenBy: ReadonlyArray<"viewer" | { readonly login: string; readonly isBot: boolean }>;
}

/** `asks` picks the remarks whose author's permission and 👀 are looked up, one request each. */
export type ReadRemarks = (
  input: ProviderRepositoryRef & { readonly number: number },
  asks: (remark: ProviderRemark) => { readonly permission: boolean; readonly seenBy: boolean },
) => Effect.Effect<ReadonlyArray<CheckedRemark>, PullRequestProviderError>;
