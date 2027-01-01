import Foundation
import UserNotifications

/// Fork: what LeadPushFork.ts sends once nothing in a notification waits any more.
enum T3HandledNotifications {
  /// The ids in a silent push. Expo puts the server's `data` under `body`.
  static func ids(in userInfo: [AnyHashable: Any]) -> Set<String> {
    let data = userInfo["body"] as? [String: Any]
    return Set(data?["leadHandled"] as? [String] ?? [])
  }

  static func remove(_ ids: Set<String>, then done: @escaping () -> Void) {
    let center = UNUserNotificationCenter.current()
    center.getDeliveredNotifications { delivered in
      let handled = delivered.map(\.request).filter { request in
        let data = request.content.userInfo["body"] as? [String: Any]
        let notice = data?["leadNotify"] as? [String: Any]
        return ids.contains(notice?["id"] as? String ?? "")
      }
      center.removeDeliveredNotifications(withIdentifiers: handled.map(\.identifier))
      // Removing returns before it is done, and the app may be suspended right after `done`.
      center.getDeliveredNotifications { _ in done() }
    }
  }
}
