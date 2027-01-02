import { msg } from "gt-react-native";

// The watch plugin reads these messages from the generated catalogs at prebuild.
export const watchStrings = {
  idle: msg("Open a question notification on your watch."),
  over: msg("Already answered or withdrawn."),
  overUnsent: msg("Not sent: this question was already answered or taken back."),
  close: msg("Close"),
  accepted: msg("Answer received."),
  unavailable: msg("Question unavailable. Check your iPhone connection."),
  openOnPhone: msg("Open this on your iPhone."),
  refused: msg("Could not send that answer. Open it on your iPhone."),
  retry: msg("Try again"),
  own: msg("Your answer"),
  send: msg("Send"),
  uncertain: msg("Answer unconfirmed. Check on your iPhone."),
  loadingFull: msg("Loading full card…"),
  shortenedPreview: msg("Shortened preview only. Connect your iPhone to load the full card."),
  messagesBefore: msg("Messages before this"),
  messagesUnavailable: msg("Messages couldn't be loaded. Check your iPhone connection."),
  selectAll: msg("Select all that apply"),
  next: msg("Next"),
  previous: msg("Previous"),
  previousQuestion: msg("Previous question"),
  optional: msg("Optional"),
  you: msg("You"),
  hasImage: msg("Includes an image. Open on iPhone to view."),
  hasImages: msg("Includes images. Open on iPhone to view."),
};
