import Foundation
import UIKit
import WatchConnectivity

final class T3WatchBridge: NSObject, WCSessionDelegate {
  private static let shared = T3WatchBridge()
  /// WatchConnectivity sendMessage caps dictionaries near 64 KiB; split larger payloads cleanly.
  private static let maxChunkBytes = 32 * 1024
  private let transfers = T3WatchTransferCache()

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
    if (message["action"] as? String) == "chunk" {
      guard let transferId = message["transferId"] as? String,
        let index = message["chunk"] as? Int,
        let data = transfers.chunk(id: transferId, index: index)
      else {
        replyHandler(["status": "unavailable"])
        return
      }
      replyHandler(["status": "chunk", "chunk": index, "content": data])
      return
    }

    guard let environment = message["environment"] as? String,
      let ref = message["ref"] as? String,
      let server = T3AnswerStore.servers().first(where: { $0.environmentId == environment })
    else { replyHandler(["status": "unavailable"]); return }

    var request: [String: Any] = ["watch": ref, "nonce": UUID().uuidString]
    if (message["action"] as? String) == "messages" {
      request["action"] = "messages"
    } else if let answers = message["answers"] as? [String: Any] {
      request["answers"] = answers
    } else if let choice = message["choice"] as? Int {
      request["answer"] = ["choice": choice]
    } else if let text = message["text"] as? String {
      request["answer"] = ["text": text]
    } else if (message["full"] as? Bool) == true {
      request["full"] = true
    }
    guard let body = try? JSONSerialization.data(withJSONObject: request) else {
      replyHandler(["status": "unavailable"])
      return
    }
    let allowChunked = (message["chunked"] as? Bool) == true
    Task {
      let task = await MainActor.run { T3WatchBackgroundTask() }
      let reply = await T3LeadAnswer.exchange(body, server: server, until: Date().addingTimeInterval(10))
      var result: [String: Any] = ["status": reply?.outcome ?? "unavailable"]
      if let data = reply?.question {
        if allowChunked && data.count > Self.maxChunkBytes {
          let stored = self.transfers.store(data, chunkSize: Self.maxChunkBytes)
          result["content"] = stored.first
          result["transferId"] = stored.id
          result["chunk"] = 0
          result["chunks"] = stored.count
        } else {
          result["content"] = data
        }
      }
      replyHandler(result)
      await MainActor.run { task.end() }
    }
  }
}

private final class T3WatchTransferCache: @unchecked Sendable {
  private struct Entry {
    let chunks: [Data]
    let expiresAt: Date
  }

  private let lock = NSLock()
  private var entries: [String: Entry] = [:]

  func store(_ data: Data, chunkSize: Int) -> (id: String, first: Data, count: Int) {
    var parts: [Data] = []
    var offset = 0
    while offset < data.count {
      let end = min(offset + chunkSize, data.count)
      parts.append(data.subdata(in: offset..<end))
      offset = end
    }
    let id = UUID().uuidString
    let now = Date()
    lock.lock()
    defer { lock.unlock() }
    entries = entries.filter { $0.value.expiresAt > now }
    if entries.count >= 8, let oldest = entries.min(by: { $0.value.expiresAt < $1.value.expiresAt })?.key {
      entries.removeValue(forKey: oldest)
    }
    entries[id] = Entry(chunks: parts, expiresAt: now.addingTimeInterval(120))
    return (id, parts[0], parts.count)
  }

  func chunk(id: String, index: Int) -> Data? {
    let now = Date()
    lock.lock()
    defer { lock.unlock() }
    guard let entry = entries[id], entry.expiresAt > now, index >= 0, index < entry.chunks.count else {
      return nil
    }
    return entry.chunks[index]
  }
}

@MainActor
private final class T3WatchBackgroundTask {
  private var task = UIBackgroundTaskIdentifier.invalid

  init() {
    task = UIApplication.shared.beginBackgroundTask(withName: "T3 watch") { [weak self] in
      MainActor.assumeIsolated { self?.end() }
    }
  }

  func end() {
    guard task != .invalid else { return }
    UIApplication.shared.endBackgroundTask(task)
    task = .invalid
  }
}
