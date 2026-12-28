import { msg } from "gt-react-native";

// The watch plugin reads these messages from the generated catalogs at prebuild.
export const watchStrings = {
  idle: msg("Open a question notification on your watch."),
  over: msg("Already answered or withdrawn."),
  accepted: msg("Answer received."),
  unavailable: msg("Question unavailable. Check your iPhone connection."),
  retry: msg("Try again"),
  own: msg("Your answer"),
  send: msg("Send"),
  uncertain: msg("Answer unconfirmed. Check on your iPhone."),
};
