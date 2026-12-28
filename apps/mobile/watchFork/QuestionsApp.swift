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
    case idle, loading, question(Question), accepted, over, unavailable, uncertain
  }
  @Published private(set) var screen = Screen.idle
  private var destination: Destination?
  private var generation = UUID()

  override init() {
    super.init()
    UNUserNotificationCenter.current().delegate = self
    WCSession.default.delegate = self
    WCSession.default.activate()
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                              withCompletionHandler completion: @escaping () -> Void) {
    let target = Destination(response.notification.request.content.userInfo)
    DispatchQueue.main.async {
      self.generation = UUID()
      self.destination = target
      self.screen = .idle
      self.load()
      completion()
    }
  }

  func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
    DispatchQueue.main.async {
      if case .loading = self.screen, self.waitingForActivation {
        self.waitingForActivation = false
        if state == .activated { self.load() } else { self.screen = .unavailable }
      }
    }
  }

  private var waitingForActivation = false

  func load() {
    guard destination != nil else { screen = .unavailable; return }
    if WCSession.default.activationState != .activated {
      waitingForActivation = true
      screen = .loading
      WCSession.default.activate()
      return
    }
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
    var message = value
    message["environment"] = destination.environment
    message["ref"] = destination.ref
    WCSession.default.sendMessage(message, replyHandler: { reply in
      switch reply["status"] as? String {
      case "accepted" where sending: finish(.accepted)
      case "over": finish(.over)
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
    ScrollView {
      VStack(alignment: .leading, spacing: 10) {
        switch model.screen {
        case .idle: Text(copy.idle)
        case .loading: ProgressView().frame(maxWidth: .infinity)
        case .question(let card):
          Text(verbatim: card.question).font(.headline).fixedSize(horizontal: false, vertical: true)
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
          TextField(copy.own, text: $draft)
          if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Text(verbatim: draft)
            Button(copy.send) { model.answer(["text": draft], for: target) }.tint(.blue)
          }
        case .accepted: Label(copy.accepted, systemImage: "checkmark.circle.fill").foregroundStyle(.green)
        case .over: Text(copy.over)
        case .unavailable, .uncertain:
          if case .uncertain = model.screen { Text(copy.uncertain) } else { Text(copy.unavailable) }
          if target != nil { Button(copy.retry) { model.load() } }
        }
      }.padding(.horizontal, 4)
    }
    .id(target?.ref)
    .onChange(of: target) { draft = "" }
    .privacySensitive()
  }
}
