import type { Icon } from "~/components/Icons";

/** Geometric M mark for the Multica issue tracker. */
export const MulticaIcon: Icon = (props) => (
  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
    <path d="M3 19.5V4.5h3.2L12 13.1l5.8-8.6H21v15h-3v-9.7l-4.9 7.2h-2.2L6 9.8v9.7H3Z" />
  </svg>
);

export const FORK_TRACKER_ICONS = {
  multica: MulticaIcon,
} as const;

export const FORK_STANDALONE_TRACKERS = {
  multica: { providerName: "Multica", Icon: MulticaIcon },
} as const;
