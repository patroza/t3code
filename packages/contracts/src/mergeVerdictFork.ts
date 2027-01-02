/**
 * Fork: whether the host itself would accept a merge now, by every rule of the repository. The
 * other fields cannot say that a required check never reported.
 */
import * as Schema from "effect/Schema";

export const MergeVerdictFields = {
  /** Absent when the host did not say or was still working it out. */
  mergeAllowed: Schema.optional(Schema.Boolean),
};

export interface MergeVerdict {
  readonly mergeAllowed?: boolean | undefined;
}

export const mergeVerdictOf = ({ mergeAllowed }: MergeVerdict): MergeVerdict =>
  mergeAllowed === undefined ? {} : { mergeAllowed };
