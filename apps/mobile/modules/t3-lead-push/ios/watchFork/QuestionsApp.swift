import SwiftUI
import UserNotifications
import WatchConnectivity
import WatchKit

struct WatchBlock: Decodable, Equatable {
  let kind: String
  let text: String
  let language: String?
}

struct WatchOption: Decodable, Equatable {
  let label: String
  let value: String?
  let description: String?
  let descriptionBlocks: [WatchBlock]?
  let preview: String?
  let previewBlocks: [WatchBlock]?
  let imageCount: Int?

  var resolvedValue: String {
    value ?? label.trimmingCharacters(in: .whitespacesAndNewlines)
  }
}

struct WatchQuestion: Decodable, Equatable {
  let id: String
  let header: String?
  let question: String
  let blocks: [WatchBlock]?
  let imageCount: Int?
  let options: [WatchOption]
  let multiSelect: Bool?
  let minSelections: Int?
  let allowCustomAnswer: Bool?
  let initialAnswer: String?
  let required: Bool?

  var isMultiSelect: Bool { multiSelect == true }
  var allowsCustomAnswer: Bool { allowCustomAnswer != false }
  var isOptional: Bool { required == false }
  var selectionsRequired: Bool { isMultiSelect && required == true && minSelections != nil }
}

struct WatchCard: Decodable, Equatable {
  let version: Int
  let questions: [WatchQuestion]
  let hasContext: Bool
  let contextCount: Int

  var isSimpleSingleChoice: Bool {
    guard questions.count == 1, let first = questions.first else { return false }
    return !first.isMultiSelect && !first.isOptional && first.initialAnswer == nil
  }

  private enum CodingKeys: String, CodingKey {
    case version, questions, hasContext, contextCount
    case question, options, allowCustomAnswer
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    if let items = try container.decodeIfPresent([WatchQuestion].self, forKey: .questions) {
      version = try container.decodeIfPresent(Int.self, forKey: .version) ?? 2
      questions = items
      hasContext = try container.decodeIfPresent(Bool.self, forKey: .hasContext) ?? false
      contextCount = try container.decodeIfPresent(Int.self, forKey: .contextCount) ?? 0
    } else {
      version = 1
      let text = try container.decode(String.self, forKey: .question)
      let options = try container.decode([WatchOption].self, forKey: .options)
      let allowCustom = try container.decodeIfPresent(Bool.self, forKey: .allowCustomAnswer)
      questions = [
        WatchQuestion(
          id: "answer",
          header: nil,
          question: text,
          blocks: nil,
          imageCount: nil,
          options: options,
          multiSelect: nil,
          minSelections: nil,
          allowCustomAnswer: allowCustom,
          initialAnswer: nil,
          required: nil
        )
      ]
      hasContext = false
      contextCount = 0
    }
  }
}

struct WatchContextMessage: Decodable, Equatable {
  let role: String
  let text: String
  let blocks: [WatchBlock]?
  let imageCount: Int?
}

struct WatchContextResponse: Decodable {
  let messages: [WatchContextMessage]
}

struct NotificationPreview: Equatable {
  let title: String
  let subtitle: String
  let body: String

  var hasQuestionText: Bool {
    let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
    return !trimmed.isEmpty && trimmed != "Needs you" && trimmed != "A lead needs you"
  }
}

struct Destination: Equatable {
  let environment: String
  let ref: String

  init(environment: String, ref: String) {
    self.environment = environment
    self.ref = ref
  }

  init?(_ info: [AnyHashable: Any]) {
    guard let body = info["body"] as? [String: Any],
      let notice = body["leadNotify"] as? [String: Any],
      let environment = notice["environmentId"] as? String,
      let ref = body["leadWatch"] as? String else { return nil }
    self.environment = environment
    self.ref = ref
  }
}

struct QuestionDraft: Equatable {
  var selectedValues: [String] = []
  var customText: String = ""
}

/// The question on the screen, and what the user entered for it.
struct OpenQuestion {
  let destination: Destination
  var drafts: [String: QuestionDraft] = [:]
  /// Sent, and nobody has said yet whether it counted.
  var unconfirmed: [String: Any]?
  /// That answer in words.
  var said: String?
}

extension OpenQuestion {
  init?(stored: [String: Any]) {
    guard let environment = stored["environment"] as? String, let ref = stored["ref"] as? String else { return nil }
    destination = Destination(environment: environment, ref: ref)
    drafts = (stored["drafts"] as? [String: [String: Any]] ?? [:]).mapValues {
      QuestionDraft(selectedValues: $0["selected"] as? [String] ?? [], customText: $0["text"] as? String ?? "")
    }
    unconfirmed = stored["unconfirmed"] as? [String: Any]
    said = stored["said"] as? String
  }

  var stored: [String: Any] {
    var stored: [String: Any] = [
      "environment": destination.environment,
      "ref": destination.ref,
      "drafts": drafts.mapValues { ["selected": $0.selectedValues, "text": $0.customText] as [String: Any] },
    ]
    stored["unconfirmed"] = unconfirmed
    stored["said"] = said
    return stored
  }
}

/// What has to outlive the app: watchOS ends it soon after the wrist goes down.
enum WatchMemory {
  private static let asideKey = "t3code.watch.aside"
  private static let openKey = "t3code.watch.open"
  private static let overKey = "t3code.watch.over"
  private static let unsentKey = "t3code.watch.unsent"

  /// Only for when nobody can be asked. The server's word always comes first.
  static func isOver(_ ref: String) -> Bool { refs.contains(ref) }
  static func setOver(_ ref: String, _ over: Bool) {
    var next = refs.filter { $0 != ref }
    if over { next.append(ref) }
    if next.count > 100 { next.removeFirst() }
    UserDefaults.standard.set(next, forKey: overKey)
  }
  private static var refs: [String] { UserDefaults.standard.stringArray(forKey: overKey) ?? [] }

  static var unsent: String? {
    get { UserDefaults.standard.string(forKey: unsentKey) }
    set { UserDefaults.standard.set(newValue, forKey: unsentKey) }
  }

  static var open: OpenQuestion? {
    get { UserDefaults.standard.dictionary(forKey: openKey).flatMap { OpenQuestion(stored: $0) } }
    set { UserDefaults.standard.set(newValue?.stored, forKey: openKey) }
  }

  /// Left for another question before they were settled. The last one is the next to go back to.
  static var aside: [OpenQuestion] {
    get {
      (UserDefaults.standard.array(forKey: asideKey) as? [[String: Any]] ?? []).compactMap { OpenQuestion(stored: $0) }
    }
    set { UserDefaults.standard.set(newValue.map(\.stored), forKey: asideKey) }
  }
}

struct WatchChunkAssembler {
  let total: Int
  private var parts: [Int: Data] = [:]

  init?(total: Int) {
    guard total > 0 else { return nil }
    self.total = total
  }

  /// Stores a chunk at its exact index. Repeated indices are deduplicated; invalid or conflicting
  /// indices are rejected so lost, repeated, or swapped chunks can never corrupt the payload.
  mutating func accept(index: Int, data: Data) -> Bool {
    guard index >= 0, index < total else { return false }
    if let existing = parts[index] {
      return existing == data
    }
    parts[index] = data
    return true
  }

  var nextMissingIndex: Int? {
    (0..<total).first { parts[$0] == nil }
  }

  func assemble() -> Data? {
    guard parts.count == total else { return nil }
    var combined = Data()
    for idx in 0..<total {
      guard let piece = parts[idx] else { return nil }
      combined.append(piece)
    }
    return combined
  }
}

protocol WatchPhoneTransport {
  var isSupported: Bool { get }
  var isActivated: Bool { get }
  var isReachable: Bool { get }
  func configure(delegate: WCSessionDelegate)
  func activate()
  func sendMessage(
    _ message: [String: Any],
    replyHandler: @escaping ([String: Any]) -> Void,
    errorHandler: @escaping () -> Void
  )
}

private final class WCSessionPhoneTransport: WatchPhoneTransport {
  var isSupported: Bool { WCSession.isSupported() }
  var isActivated: Bool { WCSession.default.activationState == .activated }
  var isReachable: Bool { WCSession.default.isReachable }
  func configure(delegate: WCSessionDelegate) {
    guard WCSession.isSupported() else { return }
    WCSession.default.delegate = delegate
    WCSession.default.activate()
  }
  func activate() {
    guard WCSession.isSupported() else { return }
    WCSession.default.activate()
  }
  func sendMessage(
    _ message: [String: Any],
    replyHandler: @escaping ([String: Any]) -> Void,
    errorHandler: @escaping () -> Void
  ) {
    WCSession.default.sendMessage(message, replyHandler: replyHandler, errorHandler: { _ in errorHandler() })
  }
}

final class QuestionsDelegate: NSObject, WKApplicationDelegate, UNUserNotificationCenterDelegate,
  WCSessionDelegate, ObservableObject {
  static var makeTransport: () -> WatchPhoneTransport = { WCSessionPhoneTransport() }
  static weak var shared: QuestionsDelegate?

  enum Screen: Equatable {
    case idle, loading, question(WatchCard), accepted, over, openOnPhone, refused, unavailable, uncertain
  }
  enum ContextState: Equatable {
    case idle, loading, loaded([WatchContextMessage]), unavailable
  }

  @Published private(set) var screen = Screen.idle
  @Published private(set) var contextState = ContextState.idle
  @Published private(set) var preview: NotificationPreview?
  @Published private(set) var drafts: [String: QuestionDraft] = [:]
  /// What the user said and the server did not take, to be read until they close it.
  @Published private(set) var unsent: String? { didSet { WatchMemory.unsent = unsent } }
  /// What was sent last, in words.
  @Published private(set) var said: String?
  private let transport: WatchPhoneTransport
  private var destination: Destination?
  private var generation = UUID()
  private var contextGeneration = UUID()
  private var waitingForSession = false
  private var waitingForReachability = false
  /// The question shown last. Its text field stays in the view when the question is over: watchOS
  /// closes the system's input with the field, and what is being dictated would be lost.
  @Published private(set) var card: WatchCard?
  /// Opened while the unsent text was shown. It follows when the user closes that.
  private var next: (destination: Destination?, preview: NotificationPreview)?
  /// The answer that the server did not take, once the question is over.
  private var turnedDown: String?
  /// Sent, and nobody has said yet whether it counted.
  private var unconfirmed: [String: Any]?
  /// Questions to go back to: they were left with text or an answer that is not settled.
  @Published private var aside = WatchMemory.aside { didSet { WatchMemory.aside = aside } }
  private var checkStarted: Date?
  private var checks: Timer?
  /// Keeps a question that fails to load from loading again at every check.
  private var hasReloaded = false

  override init() {
    self.transport = Self.makeTransport()
    super.init()
    Self.shared = self
    UNUserNotificationCenter.current().delegate = self
    transport.configure(delegate: self)
    let open = WatchMemory.open.flatMap { WatchMemory.isOver($0.destination.ref) ? nil : $0 }
    if let kept = WatchMemory.unsent {
      unsent = kept
      screen = .over
      next = open.map { ($0.destination, NotificationPreview(title: "", subtitle: "", body: "")) }
    } else if let open {
      destination = open.destination
      drafts = open.drafts
      unconfirmed = open.unconfirmed
      said = open.said
      // The server is asked first, so a question that is over does not come back.
      load()
    } else {
      openPrevious()
    }
  }

  var hasPrevious: Bool {
    if case .loading = screen { return false }
    return unsent == nil && !aside.isEmpty
  }

  func openPrevious() {
    guard let previous = aside.last else { return }
    // The way back to the one on the screen stays too. It goes first, so that all get their turn.
    if isAsking, let destination { aside.insert(current(at: destination), at: 0) }
    open(destination: previous.destination, preview: NotificationPreview(title: "", subtitle: "", body: ""))
  }

  private func current(at destination: Destination) -> OpenQuestion {
    OpenQuestion(
      destination: destination, drafts: drafts, unconfirmed: unconfirmed, said: unconfirmed == nil ? nil : said)
  }

  private func keep(isOpen: Bool = true) {
    if let next {
      WatchMemory.open = next.destination.map { OpenQuestion(destination: $0) }
    } else {
      WatchMemory.open = isOpen ? destination.map(current) : nil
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
    let content = response.notification.request.content
    let target = Destination(content.userInfo)
    let noticePreview = NotificationPreview(
      title: content.title,
      subtitle: content.subtitle,
      body: content.body
    )
    open(destination: target, preview: noticePreview, completion: completion)
  }

  func open(destination target: Destination?, preview noticePreview: NotificationPreview, completion: (() -> Void)? = nil) {
    DispatchQueue.main.async {
      if self.unsent != nil {
        self.next = target == self.destination ? nil : (target, noticePreview)
        self.keep(isOpen: false)
        completion?()
        return
      }
      self.generation = UUID()
      self.contextGeneration = UUID()
      self.waitingForSession = false
      self.waitingForReachability = false
      if target != self.destination {
        if let left = self.destination, !self.aside.contains(where: { $0.destination == left }),
          self.unconfirmed != nil || !self.typed(besides: nil).isEmpty {
          self.aside.append(self.current(at: left))
        }
        let earlier = self.aside.first { $0.destination == target }
        self.aside.removeAll { $0.destination == target }
        self.drafts = earlier?.drafts ?? [:]
        self.said = earlier?.said
        self.unconfirmed = earlier?.unconfirmed
        self.card = nil
      }
      self.hasReloaded = false
      self.turnedDown = nil
      self.checkStarted = nil
      self.destination = target
      self.preview = noticePreview
      self.contextState = .idle
      self.keep()
      guard target != nil else {
        self.screen = .openOnPhone
        completion?()
        return
      }
      self.screen = .idle
      self.load()
      completion?()
    }
  }

  func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
    DispatchQueue.main.async {
      if case .loading = self.screen, self.waitingForSession {
        self.waitingForSession = false
        if state == .activated { self.load() } else { self.screen = self.unreachable }
      }
      self.check()
    }
  }

  func sessionReachabilityDidChange(_ session: WCSession) {
    DispatchQueue.main.async {
      if case .loading = self.screen, self.waitingForReachability, session.isReachable {
        self.waitingForReachability = false
        self.request([:])
      }
      self.check()
    }
  }

  func applicationDidBecomeActive() {
    checks?.invalidate()
    checks = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in self?.check() }
    if transport.isSupported, !transport.isActivated { transport.activate() }
    check()
  }

  func applicationWillResignActive() {
    checks?.invalidate()
    checks = nil
  }

  func applicationDidEnterBackground() {
    if case .over = screen, unsent == nil { screen = .idle }
  }

  /// Shows a question, or what is left of one, whose end the server has not confirmed.
  private var isAsking: Bool {
    switch screen {
    case .question, .unavailable, .uncertain, .refused, .openOnPhone: destination != nil
    case .idle, .loading, .accepted, .over: false
    }
  }

  private var unreachable: Screen {
    if unconfirmed != nil { return .uncertain }
    return destination.map { WatchMemory.isOver($0.ref) } == true ? .over : .unavailable
  }

  /// Nothing tells the watch that a question was answered elsewhere, so it asks while it shows one.
  /// The message also wakes an iPhone app that is not running. Only the word "over" ends a question.
  private func check() {
    guard isAsking else { return }
    guard let destination, transport.isActivated, transport.isReachable else { return }
    if let checkStarted, Date().timeIntervalSince(checkStarted) < 15 { return }
    checkStarted = Date()
    let id = generation
    transport.sendMessage(
      ["environment": destination.environment, "ref": destination.ref],
      replyHandler: { reply in
        let status = reply["status"] as? String
        DispatchQueue.main.async {
          guard self.generation == id else { return }
          self.checkStarted = nil
          if status == "over", self.isAsking { return self.ended() }
          guard status == "question" else { self.hasReloaded = false; return }
          if case .unavailable = self.screen, !self.hasReloaded {
            self.hasReloaded = true
            self.load()
          }
        }
      },
      errorHandler: {
        DispatchQueue.main.async { if self.generation == id { self.checkStarted = nil } }
      }
    )
  }

  private func ended() {
    if let unconfirmed {
      // It was perhaps this answer that counted. The server takes the same one only once and says so.
      request(unconfirmed)
      return
    }
    if case .refused = screen { close(turnedDown: said) } else { close() }
  }

  private func close(turnedDown answer: String? = nil) {
    if let destination { WatchMemory.setOver(destination.ref, true) }
    generation = UUID()
    turnedDown = answer
    unsent = words(with: answer)
    unconfirmed = nil
    keep(isOpen: false)
    screen = .over
  }

  /// What the user said so far and would lose with the question.
  var entered: String? {
    if case .refused = screen { return words(with: said) }
    return words(with: unconfirmed == nil ? nil : said)
  }

  private func words(with answer: String?) -> String? {
    let texts = (answer.map { [$0] } ?? []) + typed(besides: answer)
    return texts.isEmpty ? nil : texts.joined(separator: "\n")
  }

  private func typed(besides answer: String?) -> [String] {
    // After a restart there is no card yet.
    (card?.questions.map(\.id) ?? drafts.keys.sorted()).compactMap { id -> String? in
      let text = drafts[id]?.customText.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return text.isEmpty || answer?.contains(text) == true ? nil : text
    }
  }

  func setDraft(_ draft: QuestionDraft, for question: WatchQuestion) {
    drafts[question.id] = draft
    switch screen {
    // The input was still open when the question ended.
    case .over, .idle:
      if !typed(besides: turnedDown).isEmpty { close(turnedDown: turnedDown) }
    case .accepted:
      // The system may hand in once more what the accepted answer already carried.
      if typed(besides: said).isEmpty { drafts = [:] } else { close() }
    default: keep()
    }
  }

  func dismiss() {
    generation = UUID()
    unsent = nil
    unconfirmed = nil
    said = nil
    card = nil
    drafts = [:]
    destination = nil
    checkStarted = nil
    screen = .idle
    keep(isOpen: false)
    if let next {
      self.next = nil
      open(destination: next.destination, preview: next.preview)
    }
  }

  func load() {
    guard destination != nil, transport.isSupported else { screen = .unavailable; return }
    if !transport.isActivated {
      let id = UUID()
      generation = id
      waitingForSession = true
      waitingForReachability = false
      screen = .loading
      transport.activate()
      DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
        guard let self, self.generation == id, self.waitingForSession, case .loading = self.screen else {
          return
        }
        self.waitingForSession = false
        self.screen = self.unreachable
      }
      return
    }
    // Cold launches from a notification deliver didReceive before watchOS marks the UI active and
    // WCSession becomes reachable. Wait briefly for reachability before showing unavailable.
    if !transport.isReachable {
      let id = UUID()
      generation = id
      waitingForReachability = true
      screen = .loading
      DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
        guard let self, self.generation == id, self.waitingForReachability, case .loading = self.screen else {
          return
        }
        self.waitingForReachability = false
        self.screen = self.unreachable
      }
      return
    }
    waitingForReachability = false
    request([:])
  }

  func loadContext() {
    guard let destination, transport.isSupported else {
      contextState = .unavailable
      return
    }
    guard transport.isActivated, transport.isReachable else {
      contextState = .unavailable
      return
    }
    let id = UUID()
    contextGeneration = id
    contextState = .loading
    let finish: (ContextState) -> Void = { state in
      DispatchQueue.main.async {
        guard self.contextGeneration == id, case .loading = self.contextState else { return }
        self.contextState = state
      }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 20) { finish(.unavailable) }
    let message: [String: Any] = [
      "action": "messages",
      "chunked": true,
      "environment": destination.environment,
      "ref": destination.ref,
    ]
    sendChunked(message, timeoutCheck: { [weak self] in self?.contextGeneration == id }) { status, data in
      guard status == "messages", let data,
        let parsed = try? JSONDecoder().decode(WatchContextResponse.self, from: data)
      else {
        finish(.unavailable)
        return
      }
      finish(.loaded(parsed.messages))
    }
  }

  func answer(_ value: [String: Any], for target: Destination?) {
    guard case .question(let card) = screen, target == destination else { return }
    said = Self.words(value, in: card)
    unconfirmed = value
    keep()
    request(value)
  }

  private static func words(_ value: [String: Any], in card: WatchCard) -> String? {
    if let choice = value["choice"] as? Int {
      let options = card.questions.first?.options ?? []
      return options.indices.contains(choice - 1) ? options[choice - 1].label : nil
    }
    if let text = value["text"] as? String { return text }
    let answers = value["answers"] as? [String: Any] ?? [:]
    let lines = card.questions.compactMap { question -> String? in
      let values = answers[question.id] as? [String] ?? [answers[question.id] as? String ?? ""]
      let labels = values.filter { !$0.isEmpty }.map { value in
        question.options.first { $0.resolvedValue == value }?.label ?? value
      }
      return labels.isEmpty ? nil : labels.joined(separator: ", ")
    }
    return lines.isEmpty ? nil : lines.joined(separator: "\n")
  }

  var current: Destination? { destination }

  private func request(_ value: [String: Any]) {
    guard let destination else { return }
    let id = UUID()
    generation = id
    screen = .loading
    let sending = !value.isEmpty
    let failure: Screen = sending ? .uncertain : unreachable
    let finish: (Screen) -> Void = { result in
      DispatchQueue.main.async {
        guard self.generation == id, case .loading = self.screen else { return }
        switch result {
        case .accepted:
          WatchMemory.setOver(destination.ref, true)
          self.unconfirmed = nil
          // Entered after that answer went out, so it does not carry it.
          let left = self.typed(besides: self.said)
          self.drafts = self.drafts.filter { left.contains($0.value.customText.trimmingCharacters(in: .whitespacesAndNewlines)) }
          if !left.isEmpty { return self.close() }
          self.keep(isOpen: false)
        case .refused:
          self.unconfirmed = nil
          self.keep()
        case .over where sending:
          self.unconfirmed = nil
          self.close(turnedDown: self.said)
          return
        case .question(let card):
          WatchMemory.setOver(destination.ref, false)
          self.card = card
        default: break
        }
        self.screen = result
        if case .question(let card) = result, card.hasContext {
          self.loadContext()
        }
      }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 20) { finish(failure) }
    var message = value
    message["environment"] = destination.environment
    message["ref"] = destination.ref
    if !sending {
      message["full"] = true
      message["chunked"] = true
    }
    sendChunked(message, timeoutCheck: { [weak self] in self?.generation == id }) { status, data in
      switch status {
      case "accepted" where sending: finish(.accepted)
      case "over" where sending: finish(.over)
      case "over":
        DispatchQueue.main.async {
          guard self.generation == id, case .loading = self.screen else { return }
          self.ended()
        }
      case "refused" where sending: finish(.refused)
      case "refused" where !sending: finish(.openOnPhone)
      case "question" where !sending:
        guard let data, let card = try? JSONDecoder().decode(WatchCard.self, from: data) else {
          finish(.unavailable)
          return
        }
        finish(.question(card))
      default: finish(failure)
      }
    }
  }

  private func sendChunked(
    _ message: [String: Any],
    timeoutCheck: @escaping () -> Bool,
    completion: @escaping (String?, Data?) -> Void
  ) {
    transport.sendMessage(message, replyHandler: { reply in
      let status = reply["status"] as? String
      guard let first = reply["content"] as? Data else {
        completion(status, nil)
        return
      }
      guard let transferId = reply["transferId"] as? String,
        let total = reply["chunks"] as? Int,
        total > 1,
        let firstIndex = reply["chunk"] as? Int,
        var assembler = WatchChunkAssembler(total: total),
        assembler.accept(index: firstIndex, data: first)
      else {
        completion(status, first)
        return
      }
      self.pullChunks(
        transferId: transferId,
        assembler: assembler,
        status: status,
        timeoutCheck: timeoutCheck,
        completion: completion
      )
    }, errorHandler: { completion(nil, nil) })
  }

  private func pullChunks(
    transferId: String,
    assembler: WatchChunkAssembler,
    status: String?,
    timeoutCheck: @escaping () -> Bool,
    completion: @escaping (String?, Data?) -> Void
  ) {
    guard timeoutCheck() else { return }
    guard let nextIndex = assembler.nextMissingIndex else {
      completion(status, assembler.assemble())
      return
    }
    let request: [String: Any] = [
      "action": "chunk",
      "transferId": transferId,
      "chunk": nextIndex,
    ]
    transport.sendMessage(request, replyHandler: { reply in
      guard reply["status"] as? String == "chunk",
        let part = reply["content"] as? Data
      else {
        completion(nil, nil)
        return
      }
      let reportedIndex = (reply["chunk"] as? Int) ?? nextIndex
      var nextAssembler = assembler
      guard reportedIndex == nextIndex, nextAssembler.accept(index: reportedIndex, data: part) else {
        completion(nil, nil)
        return
      }
      self.pullChunks(
        transferId: transferId,
        assembler: nextAssembler,
        status: status,
        timeoutCheck: timeoutCheck,
        completion: completion
      )
    }, errorHandler: { completion(nil, nil) })
  }
}

@main struct QuestionsApp: App {
  @WKApplicationDelegateAdaptor(QuestionsDelegate.self) var delegate
  var body: some Scene {
    WindowGroup { QuestionView(model: delegate) }
  }
}

struct BlocksView: View {
  let blocks: [WatchBlock]?
  let fallback: String
  let imageCount: Int?
  let proseFont: Font
  let proseStyle: Color
  let copy: WatchCopy

  private var resolvedBlocks: [WatchBlock] {
    if let blocks, !blocks.isEmpty { return blocks }
    return fallback.isEmpty ? [] : [WatchBlock(kind: "text", text: fallback, language: nil)]
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      ForEach(Array(resolvedBlocks.enumerated()), id: \.offset) { _, block in
        if block.kind == "code" {
          VStack(alignment: .leading, spacing: 2) {
            if let lang = block.language, !lang.isEmpty {
              Text(verbatim: lang)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
            }
            Text(verbatim: block.text)
              .font(.system(.caption2, design: .monospaced))
              .foregroundStyle(.primary)
              .multilineTextAlignment(.leading)
              .lineLimit(nil)
              .fixedSize(horizontal: false, vertical: true)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
          .padding(8)
          .background(.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
        } else {
          Text(verbatim: block.text)
            .font(proseFont)
            .foregroundStyle(proseStyle)
            .multilineTextAlignment(.leading)
            .lineLimit(nil)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      if let count = imageCount, count > 0 {
        Label(count == 1 ? copy.hasImage : copy.hasImages, systemImage: "photo")
          .font(.footnote)
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.leading)
          .lineLimit(nil)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

struct SaidView: View {
  let text: String

  var body: some View {
    Text(verbatim: text)
      .font(.body)
      .multilineTextAlignment(.leading)
      .lineLimit(nil)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(8)
      .background(.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
  }
}

struct ContextMessagesView: View {
  @ObservedObject var model: QuestionsDelegate
  let copy: WatchCopy
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 10) {
        switch model.contextState {
        case .idle, .loading:
          ProgressView().frame(maxWidth: .infinity).padding(.top, 24)
        case .unavailable:
          Label(copy.messagesUnavailable, systemImage: "exclamationmark.circle")
            .font(.body)
            .multilineTextAlignment(.leading)
            .lineLimit(nil)
            .fixedSize(horizontal: false, vertical: true)
          Button(copy.retry) { model.loadContext() }
        case .loaded(let messages):
          ForEach(Array(messages.enumerated()), id: \.offset) { _, entry in
            VStack(alignment: .leading, spacing: 4) {
              if entry.role == "user" {
                Text(copy.you)
                  .font(.caption2.bold())
                  .foregroundStyle(.blue)
                  .lineLimit(nil)
                  .fixedSize(horizontal: false, vertical: true)
              }
              BlocksView(
                blocks: entry.blocks,
                fallback: entry.text,
                imageCount: entry.imageCount,
                proseFont: .body,
                proseStyle: .primary,
                copy: copy
              )
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(8)
            .background(
              entry.role == "user" ? Color.blue.opacity(0.18) : Color.white.opacity(0.08),
              in: RoundedRectangle(cornerRadius: 12)
            )
          }
        }
      }
      .padding(.horizontal, 4)
      .padding(.bottom, 16)
    }
    .navigationTitle(copy.messagesBefore)
    .navigationBarTitleDisplayMode(.inline)
    // watchOS keeps this view open when the link that opened it is gone.
    .onChange(of: model.screen) {
      if case .question = model.screen { return }
      dismiss()
    }
    .onAppear {
      if case .idle = model.contextState {
        model.loadContext()
      }
    }
  }
}

struct QuestionView: View {
  @ObservedObject var model: QuestionsDelegate
  @State private var questionIndex = 0
  @Environment(\.locale) private var locale
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private func draft(for question: WatchQuestion) -> QuestionDraft {
    if let existing = model.drafts[question.id] { return existing }
    if let initial = question.initialAnswer {
      return QuestionDraft(selectedValues: [], customText: initial)
    }
    return QuestionDraft()
  }

  private func setDraft(_ next: QuestionDraft, for question: WatchQuestion) {
    model.setDraft(next, for: question)
  }

  private func resolvedAnswer(for question: WatchQuestion) -> Any? {
    let current = draft(for: question)
    let custom = current.customText.trimmingCharacters(in: .whitespacesAndNewlines)
    if question.allowsCustomAnswer && !question.selectionsRequired && !custom.isEmpty {
      return custom
    }
    if question.isMultiSelect {
      if current.selectedValues.isEmpty {
        return question.required == true ? nil : [String]()
      }
      let minCount = question.minSelections ?? 1
      return current.selectedValues.count >= minCount ? current.selectedValues : nil
    }
    if let picked = current.selectedValues.first { return picked }
    return question.isOptional ? "" : nil
  }

  private func buildAnswers(for card: WatchCard) -> [String: Any]? {
    var result: [String: Any] = [:]
    for question in card.questions {
      guard let value = resolvedAnswer(for: question) else { return nil }
      if let text = value as? String, text.isEmpty && question.isOptional && !question.options.isEmpty {
        continue
      }
      result[question.id] = value
    }
    return result.isEmpty ? nil : result
  }

  private func toggleOption(_ option: WatchOption, in question: WatchQuestion) {
    var next = draft(for: question)
    let value = option.resolvedValue
    next.customText = ""
    if question.isMultiSelect {
      if let idx = next.selectedValues.firstIndex(of: value) {
        next.selectedValues.remove(at: idx)
      } else {
        next.selectedValues.append(value)
      }
    } else {
      next.selectedValues = [value]
    }
    setDraft(next, for: question)
  }

  private func isSelected(_ option: WatchOption, in question: WatchQuestion) -> Bool {
    let current = draft(for: question)
    if question.allowsCustomAnswer && !current.customText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return false
    }
    return current.selectedValues.contains(option.resolvedValue)
  }

  var body: some View {
    let copy = WatchCopy.localized(locale.language.languageCode?.identifier ?? "en")
    let target = model.current
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 10) {
          switch model.screen {
          case .idle:
            Text(copy.idle)
              .font(.body)
              .foregroundStyle(.secondary)
              .multilineTextAlignment(.leading)
              .lineLimit(nil)
              .fixedSize(horizontal: false, vertical: true)
          case .loading:
            VStack(spacing: 8) {
              ProgressView()
              Text(copy.loadingFull)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 20)
          case .question: EmptyView()
          case .accepted:
            Label(copy.accepted, systemImage: "checkmark.circle.fill")
              .font(.body)
              .foregroundStyle(.green)
              .multilineTextAlignment(.leading)
              .lineLimit(nil)
              .fixedSize(horizontal: false, vertical: true)
          case .over:
            Label(model.unsent == nil ? copy.over : copy.overUnsent, systemImage: "info.circle")
              .font(.body)
              .foregroundStyle(.secondary)
              .multilineTextAlignment(.leading)
              .lineLimit(nil)
              .fixedSize(horizontal: false, vertical: true)
            if let unsent = model.unsent {
              SaidView(text: unsent)
              Button(copy.close) { model.dismiss() }
            }
          case .openOnPhone:
            Label(copy.openOnPhone, systemImage: "iphone")
              .font(.body)
              .multilineTextAlignment(.leading)
              .lineLimit(nil)
              .fixedSize(horizontal: false, vertical: true)
            if let entered = model.entered { SaidView(text: entered) }
          case .refused:
            Label(copy.refused, systemImage: "xmark.circle")
              .font(.body)
              .foregroundStyle(.orange)
              .multilineTextAlignment(.leading)
              .lineLimit(nil)
              .fixedSize(horizontal: false, vertical: true)
            if let entered = model.entered { SaidView(text: entered) }
          case .unavailable:
            if let notice = model.preview, notice.hasQuestionText {
              Label(copy.shortenedPreview, systemImage: "exclamationmark.triangle.fill")
                .font(.footnote)
                .foregroundStyle(.orange)
                .multilineTextAlignment(.leading)
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
              if let entered = model.entered { SaidView(text: entered) }
              if target != nil {
                Button(copy.retry) { model.load() }
                  .buttonStyle(.borderedProminent)
                  .tint(.blue)
              }
              VStack(alignment: .leading, spacing: 4) {
                if !notice.subtitle.isEmpty {
                  Text(verbatim: notice.subtitle)
                    .font(.footnote.bold())
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.leading)
                    .lineLimit(nil)
                    .fixedSize(horizontal: false, vertical: true)
                }
                Text(verbatim: notice.body)
                  .font(.footnote)
                  .foregroundStyle(.secondary)
                  .multilineTextAlignment(.leading)
                  .lineLimit(nil)
                  .fixedSize(horizontal: false, vertical: true)
              }
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(8)
              .background(.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
            } else {
              Label(copy.unavailable, systemImage: "exclamationmark.circle")
                .font(.body)
                .multilineTextAlignment(.leading)
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
              if let entered = model.entered { SaidView(text: entered) }
              if target != nil { Button(copy.retry) { model.load() } }
            }
          case .uncertain:
            Label(copy.uncertain, systemImage: "exclamationmark.triangle.fill")
              .font(.body)
              .foregroundStyle(.orange)
              .multilineTextAlignment(.leading)
              .lineLimit(nil)
              .fixedSize(horizontal: false, vertical: true)
            if let entered = model.entered { SaidView(text: entered) }
            if target != nil { Button(copy.retry) { model.load() } }
          }
          switch model.screen {
          // The server may never say that such a question is over.
          case .unavailable, .uncertain, .openOnPhone, .refused:
            if target != nil { Button(copy.close) { model.dismiss() } }
          default: EmptyView()
          }
          if let card = model.card {
            let isAsked = model.screen == .question(card)
            let safeIndex = min(questionIndex, max(0, card.questions.count - 1))
            if let question = card.questions.indices.contains(safeIndex) ? card.questions[safeIndex] : nil {
              if isAsked {
                if card.questions.count > 1 {
                  HStack(spacing: 6) {
                    Text(verbatim: "\(safeIndex + 1)/\(card.questions.count)")
                      .font(.caption2.bold())
                      .foregroundStyle(.blue)
                    if let header = question.header, !header.isEmpty {
                      Text(verbatim: header)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(nil)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                  }
                }
                BlocksView(
                  blocks: question.blocks,
                  fallback: question.question,
                  imageCount: question.imageCount,
                  proseFont: .body,
                  proseStyle: .primary,
                  copy: copy
                )
                .padding(.bottom, 4)

                if card.hasContext {
                  NavigationLink {
                    ContextMessagesView(model: model, copy: copy)
                  } label: {
                    HStack(spacing: 6) {
                      if dynamicTypeSize < .xxLarge {
                        Image(systemName: "text.bubble")
                          .foregroundStyle(.secondary)
                      }
                      Text(verbatim: "\(copy.messagesBefore) (\(card.contextCount))")
                        .font(.footnote)
                        .multilineTextAlignment(.leading)
                        .lineLimit(nil)
                        .fixedSize(horizontal: false, vertical: true)
                      Spacer(minLength: 4)
                      Image(systemName: "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
                  }
                  .buttonStyle(.plain)
                }

                if question.isMultiSelect {
                  Text(copy.selectAll)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.leading)
                    .lineLimit(nil)
                    .fixedSize(horizontal: false, vertical: true)
                }
                if question.isOptional {
                  Text(copy.optional)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(nil)
                    .fixedSize(horizontal: false, vertical: true)
                }

                ForEach(question.options.indices, id: \.self) { index in
                  let option = question.options[index]
                  let selected = isSelected(option, in: question)
                  Button {
                    // Also drops text typed before, as the option replaces it.
                    toggleOption(option, in: question)
                    if card.isSimpleSingleChoice {
                      if card.version >= 2 {
                        model.answer(["answers": [question.id: option.resolvedValue]], for: target)
                      } else {
                        model.answer(["choice": index + 1], for: target)
                      }
                    }
                  } label: {
                    HStack(alignment: .top, spacing: 6) {
                      if !card.isSimpleSingleChoice {
                        Image(
                          systemName: question.isMultiSelect
                            ? (selected ? "checkmark.square.fill" : "square")
                            : (selected ? "checkmark.circle.fill" : "circle")
                        )
                        .foregroundStyle(selected ? .blue : .secondary)
                        .padding(.top, 2)
                      }
                      VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: option.label)
                          .font(.body.bold())
                          .multilineTextAlignment(.leading)
                          .lineLimit(nil)
                          .fixedSize(horizontal: false, vertical: true)
                        if let detail = option.description, detail != option.label, !detail.isEmpty {
                          BlocksView(
                            blocks: option.descriptionBlocks,
                            fallback: detail,
                            imageCount: nil,
                            proseFont: .footnote,
                            proseStyle: .secondary,
                            copy: copy
                          )
                        }
                        if let preview = option.preview, !preview.isEmpty {
                          BlocksView(
                            blocks: option.previewBlocks,
                            fallback: preview,
                            imageCount: nil,
                            proseFont: .caption2,
                            proseStyle: .secondary,
                            copy: copy
                          )
                        }
                        if let count = option.imageCount, count > 0 {
                          Label(count == 1 ? copy.hasImage : copy.hasImages, systemImage: "photo")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.leading)
                            .lineLimit(nil)
                            .fixedSize(horizontal: false, vertical: true)
                        }
                      }
                      .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .padding(10)
                    .background(
                      selected ? Color.blue.opacity(0.42) : Color.blue.opacity(0.23),
                      in: RoundedRectangle(cornerRadius: 14)
                    )
                  }.buttonStyle(.plain)
                }
              }

              if question.allowsCustomAnswer && !question.selectionsRequired {
                let textBinding = Binding<String>(
                  get: { draft(for: question).customText },
                  set: { newValue in
                    var next = draft(for: question)
                    next.customText = newValue
                    if !newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                      next.selectedValues = []
                    }
                    setDraft(next, for: question)
                  }
                )
                TextField(copy.own, text: textBinding)
                  .opacity(isAsked ? 1 : 0)
                  .allowsHitTesting(isAsked)
                  .accessibilityHidden(!isAsked)
                let trimmed = draft(for: question).customText.trimmingCharacters(in: .whitespacesAndNewlines)
                if isAsked, !trimmed.isEmpty {
                  Text(verbatim: draft(for: question).customText)
                    .font(.footnote)
                    .multilineTextAlignment(.leading)
                    .lineLimit(nil)
                    .fixedSize(horizontal: false, vertical: true)
                  if card.isSimpleSingleChoice {
                    Button(copy.send) {
                      if card.version >= 2 {
                        model.answer(["answers": [question.id: trimmed]], for: target)
                      } else {
                        model.answer(["text": trimmed], for: target)
                      }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(.blue)
                  }
                }
              }

              if isAsked {
                if !card.isSimpleSingleChoice {
                  let isLast = safeIndex == card.questions.count - 1
                  let currentReady = resolvedAnswer(for: question) != nil
                  let allAnswers = isLast ? buildAnswers(for: card) : nil
                  VStack(spacing: 8) {
                    if isLast {
                      Button(copy.send) {
                        if let answers = allAnswers {
                          model.answer(["answers": answers], for: target)
                        }
                      }
                      .buttonStyle(.borderedProminent)
                      .tint(.blue)
                      .disabled(allAnswers == nil)
                    } else {
                      Button(copy.next) {
                        questionIndex = safeIndex + 1
                      }
                      .buttonStyle(.borderedProminent)
                      .tint(.blue)
                      .disabled(!currentReady)
                    }
                    if safeIndex > 0 {
                      Button(copy.previous) {
                        questionIndex = safeIndex - 1
                      }
                      .buttonStyle(.bordered)
                    }
                  }
                  .padding(.top, 4)
                }
              }
            }
          }
          if model.hasPrevious { Button(copy.previousQuestion) { model.openPrevious() } }
        }
        .padding(.horizontal, 4)
        .padding(.bottom, 16)
      }
      .navigationTitle("T3 Code")
      .navigationBarTitleDisplayMode(.inline)
    }
    .id(target?.ref)
    .onChange(of: target) { questionIndex = 0 }
    .privacySensitive()
  }
}
