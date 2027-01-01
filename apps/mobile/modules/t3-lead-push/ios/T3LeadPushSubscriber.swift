import ExpoModulesCore
import ExpoNotifications
import UIKit

public final class T3LeadPushSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    NotificationCenterManager.shared.addDelegate(T3LeadAnswerDelegate.shared)
    T3WatchBridge.start()
    return true
  }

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
