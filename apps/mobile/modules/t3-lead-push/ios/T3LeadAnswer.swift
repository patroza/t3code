import CryptoKit
import Foundation

/// Fork: sends an answer given on a notification. The server's side is LeadAnswerFork.ts.
struct T3AnswerServer: Codable, Equatable {
  let environmentId: String
  let phoneId: String
  /// Can only answer questions this server announced. Base64.
  let key: String
  let urls: [String]
}

enum T3LeadAnswerChoice: Equatable {
  case option(Int)
  case text(String)

  /// From the id of the button, which T3's app code gives it. See leadAnswer.ts.
  init?(action: String, reply: String?) {
    if action == "lead-answer-reply" {
      self = .text(reply ?? "")
    } else if action.hasPrefix("lead-answer-"), let number = Int(action.dropFirst("lead-answer-".count)) {
      self = .option(number)
    } else {
      return nil
    }
  }
}

enum T3LeadAnswerOutcome: String {
  case accepted, over, refused
}

struct T3LeadAnswer {
  let threadId: String
  let requestId: String
  let choice: T3LeadAnswerChoice

  func body() throws -> Data {
    let answer: [String: Any]
    switch choice {
    case .option(let number): answer = ["choice": number]
    case .text(let text): answer = ["text": text]
    }
    return try JSONSerialization.data(
      withJSONObject: ["threadId": threadId, "requestId": requestId, "answer": answer]
    )
  }

  /// Repeats the same signed answer until the server gives its word or time is up. The server takes
  /// it once, however often and over however many addresses it arrives. Nil when nobody confirmed it.
  func send(to server: T3AnswerServer, until deadline: Date) async -> T3LeadAnswerOutcome? {
    guard let body = try? body(),
      let reply = await Self.exchange(body, server: server, until: deadline)
    else { return nil }
    return T3LeadAnswerOutcome(rawValue: reply.outcome)
  }

  struct Response: Sendable {
    let outcome: String
    let question: Data?
  }

  static func exchange(_ body: Data, server: T3AnswerServer, until deadline: Date) async -> Response? {
    guard let keyData = Data(base64Encoded: server.key) else { return nil }
    let key = SymmetricKey(data: keyData)
    let signature = Self.hex(HMAC<SHA256>.authenticationCode(for: body, using: key))
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = 8
    let session = URLSession(configuration: configuration)
    defer { session.invalidateAndCancel() }
    let requests = server.urls.compactMap { address -> URLRequest? in
      guard let url = URL(string: "/api/lead-notify/answer", relativeTo: URL(string: address)) else { return nil }
      var request = URLRequest(url: url)
      request.httpMethod = "POST"
      request.httpBody = body
      request.setValue("application/json", forHTTPHeaderField: "content-type")
      request.setValue(server.phoneId, forHTTPHeaderField: "x-t3-phone")
      request.setValue(signature, forHTTPHeaderField: "x-t3-signature")
      return request
    }
    // By the clock on the wall: the system may freeze the app, and a late answer must not go out
    // after the user was told that it did not.
    while !requests.isEmpty {
      let remaining = deadline.timeIntervalSinceNow
      guard remaining > 0.2 else { break }
      let attemptTimeout = min(8, remaining)
      let outcome: Response? = await withTaskGroup(of: Response?.self) { group -> Response? in
        for base in requests {
          var request = base
          request.timeoutInterval = attemptTimeout
          let attempt = request
          group.addTask { await Self.outcome(of: attempt, in: session, key: key, signature: signature) }
        }
        group.addTask {
          try? await Task.sleep(for: .seconds(remaining))
          return nil
        }
        var pending = requests.count
        for await outcome in group {
          if let outcome {
            group.cancelAll()
            return outcome
          }
          if deadline.timeIntervalSinceNow <= 0 {
            group.cancelAll()
            return nil
          }
          pending -= 1
          if pending == 0 {
            group.cancelAll()
            return nil
          }
        }
        return nil
      }
      if let outcome { return outcome }
      let wait = min(2, deadline.timeIntervalSinceNow)
      guard wait > 0.2 else { break }
      try? await Task.sleep(for: .seconds(wait))
    }
    return nil
  }

  private static func outcome(
    of request: URLRequest, in session: URLSession, key: SymmetricKey, signature: String
  ) async -> Response? {
    struct Reply: Decodable {
      let outcome: String
      let proof: String
      let sealed: Data?
    }
    guard let (data, response) = try? await session.data(for: request),
      (response as? HTTPURLResponse)?.statusCode == 200,
      let reply = try? JSONDecoder().decode(Reply.self, from: data)
    else { return nil }
    // Another machine may have this address by now, so only the holder of the key is believed.
    let expected = HMAC<SHA256>.authenticationCode(for: Data("\(signature):\(reply.outcome)".utf8), using: key)
    guard reply.proof == hex(expected) else { return nil }
    if reply.outcome == "question" || reply.outcome == "messages" {
      let info = reply.outcome == "messages" ? "t3-watch-messages" : "t3-watch-question"
      let secret = HKDF<SHA256>.deriveKey(inputKeyMaterial: key, info: Data(info.utf8), outputByteCount: 32)
      guard let sealed = reply.sealed, let box = try? AES.GCM.SealedBox(combined: sealed),
        let data = try? AES.GCM.open(box, using: secret, authenticating: Data(signature.utf8))
      else { return nil }
      return Response(outcome: reply.outcome, question: data)
    }
    return Response(outcome: reply.outcome, question: nil)
  }

  private static func hex(_ code: HMAC<SHA256>.MAC) -> String {
    code.map { String(format: "%02x", $0) }.joined()
  }
}
