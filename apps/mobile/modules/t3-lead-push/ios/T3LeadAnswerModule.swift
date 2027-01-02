import ExpoModulesCore
import Foundation

public final class T3LeadAnswerModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3LeadAnswer")

    Function("setTexts") { (texts: [String: String]) in
      UserDefaults.standard.set(texts, forKey: T3AnswerReport.textsKey)
    }

    Function("putServer") { (environmentId: String, phoneId: String, key: String, urls: [String]) -> Bool in
      T3AnswerStore.put(T3AnswerServer(environmentId: environmentId, phoneId: phoneId, key: key, urls: urls))
    }

    Function("removeServer") { (environmentId: String) -> Bool in
      T3AnswerStore.remove(environmentId)
    }

    Function("removeAllServers") { () -> Bool in
      T3AnswerStore.removeAll()
    }
  }
}
