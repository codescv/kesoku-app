import Foundation
import MessageUI
import UIKit
import Capacitor

/// Native bridge for Settings "Feedback to Agent" on iOS (`MFMailComposeViewController` with
/// optional image attachment, or `mailto:` fallback when Mail is not configured).
@objc(KesokuFeedbackPlugin)
public class KesokuFeedbackPlugin: CAPPlugin, CAPBridgedPlugin, MFMailComposeViewControllerDelegate {
    public let identifier = "KesokuFeedbackPlugin"
    public let jsName = "KesokuFeedback"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "sendFeedbackEmail", returnType: CAPPluginReturnPromise)
    ]

    private static let maxAttachmentBytes = 10 * 1024 * 1024
    private var mailCall: CAPPluginCall?

    private static func topmostViewController(from root: UIViewController?) -> UIViewController? {
        var current = root
        while let next = current?.presentedViewController, !next.isBeingDismissed {
            current = next
        }
        return current
    }

    private static func isValidEmail(_ raw: String) -> Bool {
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

    private static func safeFileName(_ raw: String?) -> String {
        let base = URL(fileURLWithPath: raw ?? "").lastPathComponent
        let sanitized = base.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "._"))
        return sanitized.isEmpty ? "feedback-screenshot.png" : String(sanitized.suffix(80))
    }

    private static func mailtoURL(email: String, subject: String, body: String) -> URL? {
        var components = URLComponents()
        components.scheme = "mailto"
        components.path = email
        components.queryItems = [
            URLQueryItem(name: "subject", value: subject),
            URLQueryItem(name: "body", value: body),
        ]
        return components.url
    }

    @objc func sendFeedbackEmail(_ call: CAPPluginCall) {
        let email = (call.getString("email") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.isValidEmail(email) else {
            call.reject("Invalid email", "INVALID_EMAIL")
            return
        }
        let subject = (call.getString("subject") ?? "").replacingOccurrences(of: "[\\r\\n\\0]+", with: " ", options: .regularExpression)
        let body = call.getString("body") ?? ""
        let mimeType = call.getString("mimeType") ?? "image/png"
        let fileName = Self.safeFileName(call.getString("fileName"))

        var attachmentData: Data?
        if let base64 = call.getString("base64"), !base64.isEmpty {
            guard let decoded = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else {
                call.reject("Invalid attachment data", "INVALID_ATTACHMENT")
                return
            }
            guard decoded.count <= Self.maxAttachmentBytes else {
                call.reject("Attachment exceeds 10 MB", "IMAGE_TOO_LARGE")
                return
            }
            attachmentData = decoded
        }

        DispatchQueue.main.async {
            guard self.mailCall == nil else {
                call.reject("Feedback composer is already open", "BUSY")
                return
            }
            if MFMailComposeViewController.canSendMail(),
               let presenter = Self.topmostViewController(from: self.bridge?.viewController) {
                let composer = MFMailComposeViewController()
                composer.mailComposeDelegate = self
                composer.setToRecipients([email])
                composer.setSubject(subject)
                composer.setMessageBody(body, isHTML: false)
                if let attachmentData {
                    composer.addAttachmentData(attachmentData, mimeType: mimeType, fileName: fileName)
                }
                self.mailCall = call
                presenter.present(composer, animated: true)
                return
            }

            guard let url = Self.mailtoURL(email: email, subject: subject, body: body) else {
                call.reject("Invalid email", "INVALID_EMAIL")
                return
            }
            UIApplication.shared.open(url, options: [:]) { ok in
                if ok {
                    var payload: [String: Any] = ["ok": true, "mode": "chooser"]
                    if attachmentData != nil {
                        payload["attachmentDropped"] = true
                    }
                    call.resolve(payload)
                } else {
                    call.reject("No email app available", "NO_EMAIL_APP")
                }
            }
        }
    }

    public func mailComposeController(
        _ controller: MFMailComposeViewController,
        didFinishWith result: MFMailComposeResult,
        error: Error?
    ) {
        let call = mailCall
        mailCall = nil
        controller.dismiss(animated: true)
        guard let call else { return }
        if let error {
            call.reject(error.localizedDescription)
        } else if result == .cancelled {
            call.resolve(["ok": false, "mode": "cancelled"])
        } else {
            call.resolve(["ok": true, "mode": "email"])
        }
    }
}
