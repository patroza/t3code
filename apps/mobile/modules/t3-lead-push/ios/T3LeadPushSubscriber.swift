import ExpoModulesCore
import UIKit

public final class T3LeadPushSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    let ids = T3HandledNotifications.ids(in: userInfo)
    guard !ids.isEmpty else {
      completionHandler(.noData)
      return
    }
    T3HandledNotifications.remove(ids) { completionHandler(.newData) }
  }
}
