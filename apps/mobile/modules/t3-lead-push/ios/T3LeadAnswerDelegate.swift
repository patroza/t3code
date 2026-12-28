import ExpoNotifications
import UIKit
import UserNotifications

/// Takes the buttons of a lead's notification. A plain tap stays with T3's own code.
final class T3LeadAnswerDelegate: NotificationDelegate, Sendable {
  static let shared = T3LeadAnswerDelegate()

  /// iOS gives an app about 30 seconds in the background.
  private static let sendsFor: TimeInterval = 24
  private static let reportsAfter: TimeInterval = 45

  func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
    let reply = (response as? UNTextInputNotificationResponse)?.userText
    guard let choice = T3LeadAnswerChoice(action: response.actionIdentifier, reply: reply) else { return false }
    let content = response.notification.request.content
    let started = Date()
    // First of all, so that not even a crash loses the answer without a word.
    let report = T3AnswerReport(content: content, choice: choice)
    report.schedule(.unconfirmed, after: Self.reportsAfter)

    let data = content.userInfo["body"] as? [String: Any]
    let asked = data?["leadAnswer"] as? [String: Any]
    let environmentId = (data?["leadNotify"] as? [String: Any])?["environmentId"] as? String
    guard let threadId = asked?["threadId"] as? String, let requestId = asked?["requestId"] as? String,
      let server = T3AnswerStore.servers().first(where: { $0.environmentId == environmentId })
    else {
      report.schedule(.unconfirmed)
      return true
    }
    let answer = T3LeadAnswer(threadId: threadId, requestId: requestId, choice: choice)
    Task { @MainActor in
      let background = T3BackgroundTime()
      let outcome = await answer.send(to: server, until: started.addingTimeInterval(Self.sendsFor))
      switch outcome {
      case .accepted: report.withdraw()
      case .over: report.schedule(.over)
      case .refused: report.schedule(.refused)
      case nil: report.schedule(.unconfirmed)
      }
      // The report has to be with the system before it may freeze the app.
      _ = await UNUserNotificationCenter.current().pendingNotificationRequests()
      background.end()
    }
    return true
  }
}

@MainActor
private final class T3BackgroundTime {
  private var task = UIBackgroundTaskIdentifier.invalid

  init() {
    task = UIApplication.shared.beginBackgroundTask(withName: "T3 answer") { [weak self] in
      MainActor.assumeIsolated { self?.end() }
    }
  }

  func end() {
    guard task != .invalid else { return }
    UIApplication.shared.endBackgroundTask(task)
    task = .invalid
  }
}
