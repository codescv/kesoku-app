import CoreGraphics
import Foundation
import UIKit

/// `KesokuSelection`: native companion plugin for Kesoku's custom chat-message selection toolbar.
///
/// JS contract (`apps/client/src/native/selection.ts`):
/// - `setSystemMenuSuppressed({ suppressed }) -> { suppressed: Bool }`
/// - `copyText({ text }) -> { copied: true }`
/// - `shareText({ text, title?, rect? }) -> { shared: Bool }`
/// - `lookupTerm({ text }) -> { presented: Bool, hasDefinition?: Bool }`
@MainActor
public final class KesokuSelectionPlugin: CapacitorPlugin {
  /// Upper bound on normalized lookup term length (in Unicode scalars) passed to iOS's dictionary.
  public nonisolated static let maxLookupScalars = 200

  /// Optional test hook overriding `KesokuWebView.suppressSystemEditMenu` updates.
  public var onSetSystemMenuSuppressed: ((Bool) -> Void)?
  /// Optional test hook overriding `UIPasteboard.general.string` writes.
  public var copyHandler: ((String) -> Void)?
  /// Optional test hook overriding `UIActivityViewController` presentation.
  public var shareHandler: ((String, String?, CGRect?) -> Void)?
  /// Optional test hook overriding `UIReferenceLibraryViewController` lookup & presentation.
  public var lookupHandler: ((String) -> Bool)?

  public init() {
    super.init(pluginId: "KesokuSelection")
  }

  public override var promiseMethods: [String] {
    ["setSystemMenuSuppressed", "copyText", "shareText", "lookupTerm"]
  }

  /// Trims leading/trailing whitespace & newlines, collapses internal whitespace runs into a single
  /// space, and truncates safely at `maxLookupScalars` (200) Unicode scalars.
  public nonisolated static func normalizeLookupTerm(_ raw: String?) -> String {
    guard let raw else { return "" }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    let collapsed =
      trimmed
      .components(separatedBy: .whitespacesAndNewlines)
      .filter { !$0.isEmpty }
      .joined(separator: " ")
    if collapsed.unicodeScalars.count <= maxLookupScalars {
      return collapsed
    }
    let prefix = collapsed.unicodeScalars.prefix(maxLookupScalars)
    return String(String.UnicodeScalarView(prefix)).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// Clamps an optional popover anchor `rect` inside `bounds`, falling back to a centered 1x1 rect
  /// so iPad `UIPopoverPresentationController` never crashes on missing or out-of-bounds rects.
  public nonisolated static func clampedPopoverRect(_ rect: CGRect?, in bounds: CGRect) -> CGRect {
    guard bounds.width > 0, bounds.height > 0 else {
      return CGRect(x: bounds.midX, y: bounds.midY, width: 1, height: 1)
    }
    guard let rect,
      rect.origin.x.isFinite, rect.origin.y.isFinite,
      rect.size.width.isFinite, rect.size.height.isFinite
    else {
      return CGRect(x: bounds.midX, y: bounds.midY, width: 1, height: 1)
    }
    let maxX = max(bounds.minX, bounds.maxX - 1)
    let maxY = max(bounds.minY, bounds.maxY - 1)
    let x = min(max(rect.origin.x, bounds.minX), maxX)
    let y = min(max(rect.origin.y, bounds.minY), maxY)
    let width = min(max(rect.size.width, 1), max(1, bounds.maxX - x))
    let height = min(max(rect.size.height, 1), max(1, bounds.maxY - y))
    return CGRect(x: x, y: y, width: width, height: height)
  }

  private nonisolated static func parseRect(_ dict: [String: Any]?) -> CGRect? {
    guard let dict,
      let x = KesokuJSON.double(dict["x"]),
      let y = KesokuJSON.double(dict["y"]),
      let width = KesokuJSON.double(dict["width"]),
      let height = KesokuJSON.double(dict["height"])
    else {
      return nil
    }
    return CGRect(x: x, y: y, width: max(0, width), height: max(0, height))
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "setSystemMenuSuppressed":
      let suppressed = call.bool("suppressed") ?? false
      if let onSetSystemMenuSuppressed {
        onSetSystemMenuSuppressed(suppressed)
      } else if let webView = bridge?.webView as? KesokuWebView {
        webView.suppressSystemEditMenu = suppressed
      }
      call.resolve(["suppressed": suppressed])

    case "copyText":
      guard let text = call.string("text"), !text.isEmpty else {
        call.reject("copyText requires non-empty text", code: "INVALID_TEXT")
        return
      }
      if let copyHandler {
        copyHandler(text)
      } else {
        UIPasteboard.general.string = text
      }
      call.resolve(["copied": true])

    case "shareText":
      guard let text = call.string("text"), !text.isEmpty else {
        call.reject("shareText requires non-empty text", code: "INVALID_TEXT")
        return
      }
      let title = call.string("title").flatMap { $0.isEmpty ? nil : $0 }
      let rect = Self.parseRect(call.object("rect"))
      if let shareHandler {
        shareHandler(text, title, rect)
        call.resolve(["shared": true])
        return
      }
      guard let vc = bridge?.presentingViewController() else {
        call.resolve(["shared": false])
        return
      }
      let activity = UIActivityViewController(activityItems: [text], applicationActivities: nil)
      if let pop = activity.popoverPresentationController, let sourceView = vc.view {
        pop.sourceView = sourceView
        pop.sourceRect = Self.clampedPopoverRect(rect, in: sourceView.bounds)
        if rect == nil {
          pop.permittedArrowDirections = []
        }
      }
      vc.present(activity, animated: true)
      call.resolve(["shared": true])

    case "lookupTerm":
      let normalized = Self.normalizeLookupTerm(call.string("text"))
      guard !normalized.isEmpty else {
        call.resolve(["presented": false])
        return
      }
      if let lookupHandler {
        let hasDef = lookupHandler(normalized)
        call.resolve(["presented": true, "hasDefinition": hasDef])
        return
      }
      guard let vc = bridge?.presentingViewController() else {
        call.resolve(["presented": false])
        return
      }
      let hasDef = UIReferenceLibraryViewController.dictionaryHasDefinition(forTerm: normalized)
      let refVC = UIReferenceLibraryViewController(term: normalized)
      refVC.modalPresentationStyle = .pageSheet
      vc.present(refVC, animated: true)
      call.resolve(["presented": true, "hasDefinition": hasDef])

    default:
      call.unimplemented()
    }
  }
}
