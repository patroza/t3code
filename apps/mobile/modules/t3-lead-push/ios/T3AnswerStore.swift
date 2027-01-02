import Foundation
import Security

/// The keys for answers. Readable while the phone is locked, because an answer from the watch comes
/// then, and never part of a backup.
enum T3AnswerStore {
  private static var query: [CFString: Any] {
    [
      kSecClass: kSecClassGenericPassword,
      kSecAttrService: "t3code.lead-answer",
      kSecAttrAccount: "servers",
    ]
  }

  static func servers() -> [T3AnswerServer] {
    var found: CFTypeRef?
    let read = query.merging([kSecReturnData: true]) { $1 }
    guard SecItemCopyMatching(read as CFDictionary, &found) == errSecSuccess, let data = found as? Data
    else { return [] }
    return (try? JSONDecoder().decode([T3AnswerServer].self, from: data)) ?? []
  }

  static func put(_ server: T3AnswerServer) -> Bool {
    let others = servers().filter { $0.environmentId != server.environmentId }
    return save(others + [server])
  }

  static func remove(_ environmentId: String) -> Bool {
    save(servers().filter { $0.environmentId != environmentId })
  }

  static func removeAll() -> Bool {
    [errSecSuccess, errSecItemNotFound].contains(SecItemDelete(query as CFDictionary))
  }

  private static func save(_ servers: [T3AnswerServer]) -> Bool {
    guard let data = try? JSONEncoder().encode(servers), removeAll() else { return false }
    let item = query.merging([
      kSecValueData: data,
      kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]) { $1 }
    return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
  }
}
