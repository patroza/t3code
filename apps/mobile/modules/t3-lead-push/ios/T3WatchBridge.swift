import Foundation
import WatchConnectivity

final class T3WatchBridge: NSObject, WCSessionDelegate {
  private static let shared = T3WatchBridge()

  static func start() {
    guard WCSession.isSupported() else { return }
    WCSession.default.delegate = shared
    WCSession.default.activate()
  }

  func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {}
  func sessionDidBecomeInactive(_ session: WCSession) {}
  func sessionDidDeactivate(_ session: WCSession) { session.activate() }

  func session(_ session: WCSession, didReceiveMessage message: [String: Any],
               replyHandler: @escaping ([String: Any]) -> Void) {
    guard let environment = message["environment"] as? String,
      let ref = message["ref"] as? String,
      let server = T3AnswerStore.servers().first(where: { $0.environmentId == environment })
    else { replyHandler(["status": "unavailable"]); return }

    var request: [String: Any] = ["watch": ref, "nonce": UUID().uuidString]
    if let choice = message["choice"] as? Int { request["answer"] = ["choice": choice] }
    if let text = message["text"] as? String { request["answer"] = ["text": text] }
    guard let body = try? JSONSerialization.data(withJSONObject: request) else {
      replyHandler(["status": "unavailable"])
      return
    }
    Task {
      let reply = await T3LeadAnswer.exchange(body, server: server, until: Date().addingTimeInterval(8))
      var result: [String: Any] = ["status": reply?.outcome ?? "unavailable"]
      if let data = reply?.question { result["content"] = data }
      replyHandler(result)
    }
  }
}
