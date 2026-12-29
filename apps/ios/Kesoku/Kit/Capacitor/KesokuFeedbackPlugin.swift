import Foundation
import MessageUI
import UIKit

/// `KesokuFeedback`: native Settings "Feedback to Agent" bridge supporting optional screenshots and
/// recent 10-minute diagnostic logs via `VibeFeedbackPresenter` (`MFMailComposeViewController`,
/// Gmail-friendly `UIActivityViewController` Share Sheet with recipient pasteboard copy and iPad
/// popover safety, or `googlegmail://` → `mailto:` fallback).
@MainActor
public final class KesokuFeedbackPlugin: CapacitorPlugin {
  /// Maximum decoded image attachment payload allowed across the bridge (10 MiB).
  public nonisolated static let maxAttachmentBytes = 10 * 1024 * 1024

  /// Optional test hook overriding `MFMailComposeViewController.canSendMail()`.
  public var canSendMailProvider: () -> Bool = { MFMailComposeViewController.canSendMail() }

  /// Optional test hook overriding `MFMailComposeViewController` presentation. Return `true` when
  /// presentation succeeded and will invoke `completion(result, error)` asynchronously.
  public var presentMailHandler:
    (
      (
        _ email: String,
        _ subject: String,
        _ body: String,
        _ attachment: (data: Data, mimeType: String, fileName: String)?,
        _ completion: @escaping @MainActor (MFMailComposeResult, Error?) -> Void
      ) -> Bool
    )?

  /// Optional test hook overriding `UIApplication.shared.open(_:options:completionHandler:)`.
  public var openURLHandler: ((URL, @escaping @MainActor (Bool) -> Void) -> Void)?

  /// Feedback presenter (tests inject an isolated instance with mock hooks).
  public var feedbackPresenter: VibeFeedbackPresenter = .shared

  /// Diagnostic log ring buffer (tests inject an isolated instance).
  public var diagnosticLog: VibeDiagnosticLog = .shared

  /// Whether `sendFeedbackEmail` collects process `OSLogStore` lines (tests may toggle off).
  public var includeSystemOSLog: Bool = true

  private var mailCall: CapacitorPluginCall?

  public init() {
    super.init(pluginId: "KesokuFeedback")
  }

  public override var promiseMethods: [String] {
    ["sendFeedbackEmail"]
  }

  /// Validates a recipient address while rejecting empty strings and header/control characters.
  public nonisolated static func isValidEmail(_ raw: String) -> Bool {
    let email = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !email.isEmpty, email.count <= 254 else { return false }
    let forbidden = CharacterSet.whitespacesAndNewlines
      .union(.controlCharacters)
      .union(CharacterSet(charactersIn: "<>"))
    guard email.rangeOfCharacter(from: forbidden) == nil else { return false }
    let parts = email.split(separator: "@", omittingEmptySubsequences: false)
    guard parts.count == 2, !parts[0].isEmpty else { return false }
    let domain = String(parts[1])
    return domain.contains(".")
      && !domain.hasPrefix(".")
      && !domain.hasSuffix(".")
      && !domain.contains("..")
  }

  /// Replaces CR/LF/NUL sequences in email subjects with single spaces.
  public nonisolated static func sanitizeSubject(_ raw: String?) -> String {
    guard let raw else { return "" }
    var out = ""
    var inControlRun = false
    for scalar in raw.unicodeScalars {
      if scalar == "\r" || scalar == "\n" || scalar.value == 0 {
        if !inControlRun {
          out.append(" ")
          inControlRun = true
        }
      } else {
        inControlRun = false
        out.unicodeScalars.append(scalar)
      }
    }
    return out.trimmingCharacters(in: CharacterSet(charactersIn: "\r\n"))
  }

  /// Strips directory components and unsafe characters from attachment filenames.
  public nonisolated static func safeFileName(_ raw: String?) -> String {
    let base =
      (raw ?? "")
      .split(whereSeparator: { $0 == "/" || $0 == "\\" })
      .last
      .map(String.init) ?? ""
    if base.isEmpty || base.allSatisfy({ $0 == "." }) {
      return "feedback-screenshot.png"
    }
    let allowed = CharacterSet(
      charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-")
    let sanitized = String(
      base.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
    ).trimmingCharacters(in: CharacterSet(charactersIn: "._"))
    return sanitized.isEmpty ? "feedback-screenshot.png" : String(sanitized.suffix(80))
  }

  /// Builds a `mailto:` URL for fallback when in-app Mail composition is unavailable.
  public nonisolated static func mailtoURL(email: String, subject: String, body: String) -> URL? {
    var components = URLComponents()
    components.scheme = "mailto"
    components.path = email
    components.queryItems = [
      URLQueryItem(name: "subject", value: subject),
      URLQueryItem(name: "body", value: body),
    ]
    return components.url
  }

  public override func handle(_ call: CapacitorPluginCall) {
    guard call.methodName == "sendFeedbackEmail" else {
      call.unimplemented()
      return
    }

    let email = (call.string("email") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard Self.isValidEmail(email) else {
      call.reject("Invalid email", code: "INVALID_EMAIL")
      return
    }

    let subject = Self.sanitizeSubject(call.string("subject"))
    let body = call.string("body") ?? ""
    let includeLogs = call.bool("includeLogs") ?? false
    let webLogText = call.string("webLogText")
    let rawMime = (call.string("mimeType") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let mimeType = rawMime.isEmpty ? "image/png" : rawMime
    let fileName = Self.safeFileName(call.string("fileName"))

    var primaryAttachment: (data: Data, mimeType: String, fileName: String)?
    if let base64 = call.string("base64"), !base64.isEmpty {
      guard let decoded = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else {
        call.reject("Invalid attachment data", code: "INVALID_ATTACHMENT")
        return
      }
      guard decoded.count <= Self.maxAttachmentBytes else {
        call.reject("Attachment exceeds 10 MB", code: "IMAGE_TOO_LARGE")
        return
      }
      primaryAttachment = (decoded, mimeType, fileName)
    }

    guard mailCall == nil else {
      call.reject("Feedback composer is already open", code: "BUSY")
      return
    }

    var baseAttachments: [VibeFeedbackAttachment] = []
    if let primaryAttachment {
      baseAttachments.append(
        VibeFeedbackAttachment(
          data: primaryAttachment.data,
          mimeType: primaryAttachment.mimeType,
          fileName: primaryAttachment.fileName
        ))
    }

    if !includeLogs {
      deliverFeedback(
        call: call,
        email: email,
        subject: subject,
        body: body,
        attachments: baseAttachments,
        primaryAttachment: primaryAttachment,
        includeLogs: false
      )
      return
    }

    mailCall = call
    let log = diagnosticLog
    let includeOSLog = includeSystemOSLog
    let info = AppPlugin.info()
    let appVersion = (info["version"] as? String) ?? AppPlugin.fallbackVersion
    let appBuild = (info["build"] as? String) ?? AppPlugin.fallbackBuild

    Task { @MainActor [weak self] in
      guard let self else {
        call.reject("Feedback plugin deallocated")
        return
      }
      var extraSections: [VibeDiagnosticExtraSection] = []
      if let webLogText, !webLogText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        let cappedWebLog = VibeDiagnosticLog.truncateNewestPreserving(
          webLogText, maxBytes: 64 * 1024)
        extraSections.append(
          VibeDiagnosticExtraSection(
            title: "WEB / JS RING BUFFER — last 10m",
            content: cappedWebLog
          ))
      }
      let context = VibeDiagnosticExportContext(
        appName: "Kesoku",
        appSlug: "kesoku",
        projectAlias: "kesoku",
        appVersion: appVersion,
        appBuild: appBuild,
        subject: subject,
        userDescription: body,
        extraSections: extraSections
      )
      let logText = await log.exportRecentLogAsync(
        context: context,
        includeOSLog: includeOSLog
      )
      let logFileName = VibeDiagnosticLog.makeLogFileName(appSlug: "kesoku")
      var allAttachments = baseAttachments
      allAttachments.append(
        VibeFeedbackAttachment(
          data: Data(logText.utf8),
          mimeType: "text/plain",
          fileName: logFileName
        ))
      self.mailCall = nil
      self.deliverFeedback(
        call: call,
        email: email,
        subject: subject,
        body: body,
        attachments: allAttachments,
        primaryAttachment: primaryAttachment,
        includeLogs: true
      )
    }
  }

  private func deliverFeedback(
    call: CapacitorPluginCall,
    email: String,
    subject: String,
    body: String,
    attachments: [VibeFeedbackAttachment],
    primaryAttachment: (data: Data, mimeType: String, fileName: String)?,
    includeLogs: Bool
  ) {
    // Legacy test hook: explicit `presentMailHandler` preserves synchronous composer unit tests.
    if canSendMailProvider(), let presentMailHandler {
      mailCall = call
      let presented = presentMailHandler(email, subject, body, primaryAttachment) {
        [weak self] result, error in
        self?.finishMail(resultRaw: result.rawValue, errorText: error?.localizedDescription)
      }
      if presented {
        diagnosticLog.log("FEEDBACK", "dispatch=mailHook attachments=\(attachments.count)")
        return
      }
      mailCall = nil
    }

    // Legacy test hook: explicit `openURLHandler` without logs or share-sheet hook preserves
    // `chooser` + `attachmentDropped` unit tests.
    if !canSendMailProvider(), !includeLogs, let openURLHandler,
      feedbackPresenter.presentActivityHandler == nil
    {
      guard let url = Self.mailtoURL(email: email, subject: subject, body: body) else {
        call.reject("Invalid email", code: "INVALID_EMAIL")
        return
      }
      var payload: [String: Any] = ["ok": true, "mode": "chooser"]
      if primaryAttachment != nil {
        payload["attachmentDropped"] = true
      }
      openURLHandler(url) { [weak self] ok in
        self?.diagnosticLog.log("FEEDBACK", "dispatch=mailtoHook ok=\(ok)")
        if ok {
          call.resolve(payload)
        } else {
          call.reject("No email app available", code: "NO_EMAIL_APP")
        }
      }
      return
    }

    let hadAttachment = !attachments.isEmpty
    let payload = VibeFeedbackPayload(
      recipient: email,
      projectAlias: "kesoku",
      subject: subject,
      body: body,
      attachments: attachments
    )
    mailCall = call
    feedbackPresenter.present(payload, from: bridge?.presentingViewController()) {
      [weak self] result in
      let active = self?.mailCall ?? call
      self?.mailCall = nil
      self?.diagnosticLog.log(
        "FEEDBACK", "dispatch result=\(result) attachments=\(attachments.count)")
      switch result {
      case .mailSent, .mailSavedDraft:
        active.resolve(["ok": true, "mode": "email"])
      case .mailCancelled:
        active.resolve(["ok": false, "mode": "cancelled"])
      case .mailFailed(let msg):
        active.reject(msg ?? "Failed to send feedback email")
      case .sharedViaActivitySheet(let copiedRecipient):
        active.resolve(["ok": true, "mode": "share", "copiedRecipient": copiedRecipient])
      case .openedGmailCompose, .openedMailto:
        var out: [String: Any] = ["ok": true, "mode": "mailto"]
        if hadAttachment { out["attachmentDropped"] = true }
        active.resolve(out)
      case .noEmailAppAvailable:
        active.reject("No email app available", code: "NO_EMAIL_APP")
      case .invalidRecipient:
        active.reject("Invalid email", code: "INVALID_EMAIL")
      }
    }
  }

  private func finishMail(resultRaw: Int, errorText: String?) {
    guard let call = mailCall else { return }
    mailCall = nil
    if let errorText {
      call.reject(errorText)
    } else if resultRaw == MFMailComposeResult.cancelled.rawValue {
      call.resolve(["ok": false, "mode": "cancelled"])
    } else {
      call.resolve(["ok": true, "mode": "email"])
    }
  }
}
