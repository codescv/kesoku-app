import Foundation
import Security

/// Keychain / secret store error with explicit `OSStatus` inspection (e.g. `-34018`
/// `errSecMissingEntitlement` in hostless `simctl spawn xctest`).
public struct SecretStoreError: Error, Equatable, Sendable, CustomStringConvertible {
  public let status: OSStatus
  public let message: String

  public init(status: OSStatus, message: String) {
    self.status = status
    self.message = message
  }

  /// `true` when running inside a hostless simulator test binary without Keychain entitlements.
  public var isMissingEntitlement: Bool { status == errSecMissingEntitlement }

  public var description: String { "\(message) (OSStatus \(status))" }
}

/// Validation constants shared by `KeychainSecretStore`, `InMemorySecretStore`, and `KesokuSecureStorePlugin`.
public enum KesokuSecureStoreLimits {
  public static let defaultService = "dev.kesoku.app.secure-store"
  public static let maxValueBytes = 64 * 1024
  public static let keyPattern = "^[A-Za-z0-9._:-]{1,128}$"

  private static let keyRegex: NSRegularExpression = {
    try! NSRegularExpression(pattern: keyPattern)
  }()

  public static func isValidKey(_ key: String) -> Bool {
    guard !key.isEmpty, key.utf8.count <= 128 else { return false }
    let range = NSRange(key.startIndex..<key.endIndex, in: key)
    return keyRegex.firstMatch(in: key, options: [], range: range) != nil
  }

  public static func isValidValue(_ value: String) -> Bool {
    value.count <= maxValueBytes && value.utf8.count <= maxValueBytes
  }
}

/// Credential store backing `KesokuSecureStore` (`get`, `set`, `remove`).
public protocol SecretStore: Sendable {
  func get(_ key: String) throws -> String?
  func set(_ value: String, for key: String) throws
  func remove(_ key: String) throws
}

/// iOS Keychain-backed credential store (`kSecClassGenericPassword`,
/// service `"dev.kesoku.app.secure-store"`, `kSecAttrAccessibleAfterFirstUnlock`).
public struct KeychainSecretStore: SecretStore {
  public static let defaultService = KesokuSecureStoreLimits.defaultService
  public let service: String

  public init(service: String = KeychainSecretStore.defaultService) {
    self.service = service
  }

  private func baseQuery(_ key: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: key,
    ]
  }

  /// Probes whether Keychain access is permitted in the current process (`-34018` in hostless XCTest).
  public func probeEntitlement() -> OSStatus {
    var query = baseQuery("__kesoku_entitlement_probe__")
    query[kSecReturnAttributes as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    return (status == errSecItemNotFound) ? errSecSuccess : status
  }

  public func get(_ key: String) throws -> String? {
    guard KesokuSecureStoreLimits.isValidKey(key) else {
      throw CapacitorPluginError("Invalid key", code: "INVALID_KEY")
    }
    var query = baseQuery(key)
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    switch status {
    case errSecSuccess:
      guard let data = item as? Data else { return nil }
      return String(data: data, encoding: .utf8)
    case errSecItemNotFound:
      return nil
    default:
      throw SecretStoreError(status: status, message: "Secure store unavailable")
    }
  }

  public func set(_ value: String, for key: String) throws {
    guard KesokuSecureStoreLimits.isValidKey(key) else {
      throw CapacitorPluginError("Invalid key", code: "INVALID_KEY")
    }
    guard KesokuSecureStoreLimits.isValidValue(value) else {
      throw CapacitorPluginError("Invalid value", code: "INVALID_VALUE")
    }
    let query = baseQuery(key)
    let attributes: [String: Any] = [
      kSecValueData as String: Data(value.utf8),
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
    ]
    var status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
    if status == errSecItemNotFound {
      var add = query
      add.merge(attributes) { _, new in new }
      status = SecItemAdd(add as CFDictionary, nil)
    }
    guard status == errSecSuccess else {
      throw SecretStoreError(status: status, message: "Write failed")
    }
  }

  public func remove(_ key: String) throws {
    guard KesokuSecureStoreLimits.isValidKey(key) else {
      throw CapacitorPluginError("Invalid key", code: "INVALID_KEY")
    }
    let status = SecItemDelete(baseQuery(key) as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw SecretStoreError(status: status, message: "Write failed")
    }
  }
}

/// Thread-safe in-memory `SecretStore` test double (used in hostless simulator tests where Keychain
/// returns `-34018` `errSecMissingEntitlement`).
public final class InMemorySecretStore: SecretStore, @unchecked Sendable {
  private let lock = NSLock()
  private var values: [String: String] = [:]

  public init(initial: [String: String] = [:]) {
    self.values = initial
  }

  public func get(_ key: String) throws -> String? {
    guard KesokuSecureStoreLimits.isValidKey(key) else {
      throw CapacitorPluginError("Invalid key", code: "INVALID_KEY")
    }
    lock.lock()
    defer { lock.unlock() }
    return values[key]
  }

  public func set(_ value: String, for key: String) throws {
    guard KesokuSecureStoreLimits.isValidKey(key) else {
      throw CapacitorPluginError("Invalid key", code: "INVALID_KEY")
    }
    guard KesokuSecureStoreLimits.isValidValue(value) else {
      throw CapacitorPluginError("Invalid value", code: "INVALID_VALUE")
    }
    lock.lock()
    defer { lock.unlock() }
    values[key] = value
  }

  public func remove(_ key: String) throws {
    guard KesokuSecureStoreLimits.isValidKey(key) else {
      throw CapacitorPluginError("Invalid key", code: "INVALID_KEY")
    }
    lock.lock()
    defer { lock.unlock() }
    values.removeValue(forKey: key)
  }
}
