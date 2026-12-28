import Foundation
import UserNotifications

/// Tells the user what became of an answer that did not simply go through.
struct T3AnswerReport {
  enum Reason: String {
    /// Nobody confirmed it. Its buttons are there again, and the server takes the same answer once.
    case unconfirmed
    case over, refused
  }

  static let textsKey = "t3code.lead-answer.texts"
  private static let english = [
    "unconfirmed": "Could not confirm that your answer arrived: {answer}",
    "over": "Not sent: this question was already answered or taken back.",
    "refused": "Not sent: this answer does not fit the question. Open it to answer.",
  ]

  let content: UNNotificationContent
  let choice: T3LeadAnswerChoice

  private var identifier: String {
    let data = content.userInfo["body"] as? [String: Any]
    let requestId = (data?["leadAnswer"] as? [String: Any])?["requestId"] as? String
    return "lead-answer:\(requestId ?? "")"
  }

  func schedule(_ reason: Reason, after seconds: TimeInterval? = nil) {
    guard let report = content.mutableCopy() as? UNMutableNotificationContent else { return }
    var data = content.userInfo["body"] as? [String: Any] ?? [:]
    let texts = UserDefaults.standard.dictionary(forKey: Self.textsKey) as? [String: String]
    let text = texts?[reason.rawValue] ?? Self.english[reason.rawValue] ?? ""
    let answer: String
    switch choice {
    case .option(let number): answer = "\(number)"
    case .text(let written): answer = "“\(written)”"
    }
    report.sound = .default
    if reason == .unconfirmed {
      report.body = "\(text.replacingOccurrences(of: "{answer}", with: answer))\n\n\(content.body)"
    } else {
      report.body = text
      report.categoryIdentifier = ""
      // Otherwise it would be cleared as handled before the user read it.
      data["leadNotify"] = nil
      data["leadAnswer"] = nil
    }
    // Expo reads a local notification's data here, and the server's under `body`.
    report.userInfo = data.merging(["body": data]) { $1 }
    let trigger = seconds.map { UNTimeIntervalNotificationTrigger(timeInterval: $0, repeats: false) }
    UNUserNotificationCenter.current().add(
      UNNotificationRequest(identifier: identifier, content: report, trigger: trigger)
    )
  }

  func withdraw() {
    let center = UNUserNotificationCenter.current()
    center.removePendingNotificationRequests(withIdentifiers: [identifier])
    center.removeDeliveredNotifications(withIdentifiers: [identifier])
  }
}
