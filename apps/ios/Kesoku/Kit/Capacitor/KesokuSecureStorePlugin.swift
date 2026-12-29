import Foundation

/// `KesokuSecureStore`: Keychain-backed credential plugin (`dev.kesoku.app.secure-store`,
/// `kSecAttrAccessibleAfterFirstUnlock`, key regex `^[A-Za-z0-9._:-]{1,128}$`, value <= 64 KiB).
///
/// JS contract (`apps/client/src/native/secureStore.ts`):
/// - `get({key}) -> {value: String | NSNull}`
/// - `set({key, value}) -> {}`
/// - `remove({key}) -> {}`
@MainActor
public final class KesokuSecureStorePlugin: CapacitorPlugin {
  public let store: SecretStore

  public init(store: SecretStore = KeychainSecretStore()) {
    self.store = store
    super.init(pluginId: "KesokuSecureStore")
  }

  public override var promiseMethods: [String] {
    ["get", "set", "remove"]
  }

  private func validatedKey(_ call: CapacitorPluginCall) -> String? {
    guard let key = call.options["key"] as? String, KesokuSecureStoreLimits.isValidKey(key) else {
      call.reject("Invalid key", code: "INVALID_KEY")
      return nil
    }
    return key
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "get":
      guard let key = validatedKey(call) else { return }
      do {
        let value = try store.get(key)
        call.resolve(["value": value ?? NSNull()])
      } catch let err as SecretStoreError {
        VibeDiagnosticLog.shared.log("SECURE", "get failed status=\(err.status)")
        call.reject(
          "Secure store unavailable", code: "UNAVAILABLE", data: ["status": Int(err.status)])
      } catch {
        call.reject(error)
      }

    case "set":
      guard let key = validatedKey(call) else { return }
      guard let value = call.options["value"] as? String,
        KesokuSecureStoreLimits.isValidValue(value)
      else {
        call.reject("Invalid value", code: "INVALID_VALUE")
        return
      }
      do {
        try store.set(value, for: key)
        call.resolve()
      } catch let err as SecretStoreError {
        VibeDiagnosticLog.shared.log("SECURE", "set failed status=\(err.status)")
        call.reject("Write failed", code: "WRITE_FAILED", data: ["status": Int(err.status)])
      } catch {
        call.reject(error)
      }

    case "remove":
      guard let key = validatedKey(call) else { return }
      do {
        try store.remove(key)
        call.resolve()
      } catch let err as SecretStoreError {
        VibeDiagnosticLog.shared.log("SECURE", "remove failed status=\(err.status)")
        call.reject("Write failed", code: "WRITE_FAILED", data: ["status": Int(err.status)])
      } catch {
        call.reject(error)
      }

    default:
      call.unimplemented()
    }
  }
}
