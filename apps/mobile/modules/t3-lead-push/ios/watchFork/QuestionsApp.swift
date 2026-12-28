import SwiftUI
import UserNotifications
import WatchConnectivity
import WatchKit

struct Question: Decodable {
  struct Option: Decodable {
    let label: String
    let description: String?
  }
  let question: String
  let options: [Option]
  let allowCustomAnswer: Bool?
}

struct Destination: Equatable {
  let environment: String
  let ref: String

  init?(_ info: [AnyHashable: Any]) {
    guard let body = info["body"] as? [String: Any],
      let notice = body["leadNotify"] as? [String: Any],
      let environment = notice["environmentId"] as? String,
      let ref = body["leadWatch"] as? String else { return nil }
    self.environment = environment
    self.ref = ref
  }
}

final class QuestionsDelegate: NSObject, WKApplicationDelegate, UNUserNotificationCenterDelegate,
  WCSessionDelegate, ObservableObject {
  enum Screen {
    case idle, loading, question(Question), accepted, over, openOnPhone, refused, unavailable, uncertain
  }
  @Published private(set) var screen = Screen.idle
  private var destination: Destination?
  private var generation = UUID()

  override init() {
    super.init()
    UNUserNotificationCenter.current().delegate = self
    if WCSession.isSupported() {
      WCSession.default.delegate = self
      WCSession.default.activate()
    }
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .sound, .list])
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                              withCompletionHandler completion: @escaping () -> Void) {
    guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else {
      completion()
      return
    }
    let target = Destination(response.notification.request.content.userInfo)
    DispatchQueue.main.async {
      self.generation = UUID()
      self.waitingForSession = false
      self.waitingForReachability = false
      self.destination = target
      guard target != nil else {
        self.screen = .openOnPhone
        completion()
        return
      }
      self.screen = .idle
      self.load()
      completion()
    }
  }

  func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
    DispatchQueue.main.async {
      if case .loading = self.screen, self.waitingForSession {
        self.waitingForSession = false
        if state == .activated { self.load() } else { self.screen = .unavailable }
      }
    }
  }

  func sessionReachabilityDidChange(_ session: WCSession) {
    DispatchQueue.main.async {
      if case .loading = self.screen, self.waitingForReachability, session.isReachable {
        self.waitingForReachability = false
        self.request([:])
      }
    }
  }

  private var waitingForSession = false
  private var waitingForReachability = false

  func load() {
    guard destination != nil, WCSession.isSupported() else { screen = .unavailable; return }
    let session = WCSession.default
    if session.activationState != .activated {
      let id = UUID()
      generation = id
      waitingForSession = true
      waitingForReachability = false
      screen = .loading
      session.activate()
      DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
        guard let self, self.generation == id, self.waitingForSession, case .loading = self.screen else {
          return
        }
        self.waitingForSession = false
        self.screen = .unavailable
      }
      return
    }
    // Cold launches from a notification deliver didReceive before watchOS marks the UI active and
    // WCSession becomes reachable. Wait briefly for reachability before showing unavailable.
    if !session.isReachable {
      let id = UUID()
      generation = id
      waitingForReachability = true
      screen = .loading
      DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
        guard let self, self.generation == id, self.waitingForReachability, case .loading = self.screen else {
          return
        }
        self.waitingForReachability = false
        self.screen = .unavailable
      }
      return
    }
    waitingForReachability = false
    request([:])
  }

  func answer(_ value: [String: Any], for target: Destination?) {
    guard case .question = screen, target == destination else { return }
    request(value)
  }

  var current: Destination? { destination }

  private func request(_ value: [String: Any]) {
    guard let destination else { return }
    let id = UUID()
    generation = id
    screen = .loading
    let sending = !value.isEmpty
    let failure: Screen = sending ? .uncertain : .unavailable
    let finish: (Screen) -> Void = { result in
      DispatchQueue.main.async {
        guard self.generation == id, case .loading = self.screen else { return }
        self.screen = result
      }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 14) { finish(failure) }
    var message = value
    message["environment"] = destination.environment
    message["ref"] = destination.ref
    WCSession.default.sendMessage(message, replyHandler: { reply in
      switch reply["status"] as? String {
      case "accepted" where sending: finish(.accepted)
      case "over": finish(.over)
      case "refused" where sending: finish(.refused)
      case "refused" where !sending: finish(.openOnPhone)
      case "question" where !sending:
        guard let data = reply["content"] as? Data,
          let question = try? JSONDecoder().decode(Question.self, from: data)
        else { finish(.unavailable); return }
        finish(.question(question))
      default: finish(failure)
      }
    }, errorHandler: { _ in finish(failure) })
  }
}

@main struct QuestionsApp: App {
  @WKApplicationDelegateAdaptor(QuestionsDelegate.self) var delegate
  var body: some Scene {
    WindowGroup { QuestionView(model: delegate) }
  }
}

struct QuestionView: View {
  @ObservedObject var model: QuestionsDelegate
  @State private var draft = ""
  @Environment(\.locale) private var locale

  var body: some View {
    let copy = WatchCopy.localized(locale.language.languageCode?.identifier ?? "en")
    let target = model.current
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 10) {
          switch model.screen {
          case .idle:
            Text(copy.idle).font(.body).foregroundStyle(.secondary)
          case .loading:
            ProgressView().frame(maxWidth: .infinity).padding(.top, 24)
          case .question(let card):
            Text(verbatim: card.question)
              .font(.body)
              .fixedSize(horizontal: false, vertical: true)
              .padding(.bottom, 4)
            ForEach(card.options.indices, id: \.self) { index in
              let option = card.options[index]
              Button {
                model.answer(["choice": index + 1], for: target)
              } label: {
                VStack(alignment: .leading, spacing: 4) {
                  Text(verbatim: option.label).font(.body.bold())
                  if let detail = option.description, detail != option.label, !detail.isEmpty {
                    Text(verbatim: detail).font(.footnote).foregroundStyle(.secondary)
                  }
                }
                .multilineTextAlignment(.leading).lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .padding(10).background(.blue.opacity(0.23), in: RoundedRectangle(cornerRadius: 14))
              }.buttonStyle(.plain)
            }
            if card.allowCustomAnswer != false {
              TextField(copy.own, text: $draft)
              if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(verbatim: draft)
                  .font(.footnote)
                  .fixedSize(horizontal: false, vertical: true)
                Button(copy.send) { model.answer(["text": draft], for: target) }
                  .buttonStyle(.borderedProminent)
                  .tint(.blue)
              }
            }
          case .accepted:
            Label(copy.accepted, systemImage: "checkmark.circle.fill")
              .font(.body)
              .foregroundStyle(.green)
          case .over:
            Label(copy.over, systemImage: "info.circle")
              .font(.body)
              .foregroundStyle(.secondary)
          case .openOnPhone:
            Label(copy.openOnPhone, systemImage: "iphone")
              .font(.body)
          case .refused:
            Label(copy.refused, systemImage: "xmark.circle")
              .font(.body)
              .foregroundStyle(.orange)
          case .unavailable:
            Label(copy.unavailable, systemImage: "exclamationmark.circle")
              .font(.body)
            if target != nil { Button(copy.retry) { model.load() } }
          case .uncertain:
            Label(copy.uncertain, systemImage: "exclamationmark.triangle.fill")
              .font(.body)
              .foregroundStyle(.orange)
            if target != nil { Button(copy.retry) { model.load() } }
          }
        }
        .padding(.horizontal, 4)
        .padding(.bottom, 16)
      }
      .navigationTitle("T3 Code")
      .navigationBarTitleDisplayMode(.inline)
    }
    .id(target?.ref)
    .onChange(of: target) { draft = "" }
    .privacySensitive()
  }
}
