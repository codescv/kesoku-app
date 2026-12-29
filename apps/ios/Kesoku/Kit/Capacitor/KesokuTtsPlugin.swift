import AVFoundation
import Foundation

/// Injectable `@MainActor` speech engine abstraction so unit tests can exercise utterance queuing,
/// interruption (`{interrupted: true}`), `stop()`, and voice resolution deterministically without
/// requiring physical audio hardware in hostless simulator runs.
@MainActor
public protocol KesokuSpeechSynthesizing: AnyObject {
  var isSpeaking: Bool { get }
  var onFinish: (@MainActor (_ utteranceID: UUID, _ interrupted: Bool) -> Void)? { get set }
  func resolveVoice(forLanguage lang: String?) -> Result<
    AVSpeechSynthesisVoice?, CapacitorPluginError
  >
  func speak(id: UUID, text: String, voice: AVSpeechSynthesisVoice?, rate: Float)
  func stopImmediate()
}

/// Natural voice filter and `AVSpeechSynthesizer` adapter avoiding robotic `com.apple.eloquence.*`,
/// legacy MacInTalk (`com.apple.speech.synthesis.voice.*`), and `.isNoveltyVoice` voices.
@MainActor
public final class AVKesokuSpeechBackend: NSObject, KesokuSpeechSynthesizing,
  AVSpeechSynthesizerDelegate
{
  public struct VoiceCandidate: Equatable, Sendable {
    public let identifier: String
    public let name: String
    public let language: String
    public let qualityRank: Int
    public let isNovelty: Bool
    public let isPersonal: Bool

    public init(
      identifier: String,
      name: String,
      language: String,
      qualityRank: Int,
      isNovelty: Bool = false,
      isPersonal: Bool = false
    ) {
      self.identifier = identifier
      self.name = name
      self.language = language
      self.qualityRank = qualityRank
      self.isNovelty = isNovelty
      self.isPersonal = isPersonal
    }

    public init(_ voice: AVSpeechSynthesisVoice) {
      self.identifier = voice.identifier
      self.name = voice.name
      self.language = voice.language
      switch voice.quality {
      case .premium: self.qualityRank = 3
      case .enhanced: self.qualityRank = 2
      default: self.qualityRank = 1
      }
      self.isNovelty = voice.voiceTraits.contains(.isNoveltyVoice)
      self.isPersonal = voice.voiceTraits.contains(.isPersonalVoice)
    }
  }

  private nonisolated static let noveltyNames: Set<String> = [
    "albert", "bad news", "bahh", "bells", "boing", "bubbles", "cellos",
    "good news", "jester", "organ", "superstar", "trinoids", "whisper",
    "wobble", "zarvox",
  ]

  private nonisolated static let legacySyntheticNames: Set<String> = [
    "eddy", "flo", "grandma", "grandpa", "reed", "rocko", "sandy", "shelley",
    "fred", "junior", "kathy", "ralph",
  ]

  /// Rejects robotic DECTalk/Eloquence (`com.apple.eloquence.*`), legacy MacInTalk, and
  /// `.isNoveltyVoice` sound-effect voices.
  public nonisolated static func isNaturalVoice(
    identifier: String,
    name: String = "",
    isNovelty: Bool = false,
    isPersonal: Bool = false
  ) -> Bool {
    if isPersonal { return true }
    if isNovelty { return false }
    let id = identifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if id.isEmpty { return false }
    if id.contains(".eloquence.") || id.contains(".speech.synthesis.voice.") {
      return false
    }
    var baseName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    if let paren = baseName.firstIndex(where: { $0 == "(" || $0 == "（" }) {
      baseName = String(baseName[..<paren]).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    baseName = baseName.lowercased()
    if !baseName.isEmpty {
      if noveltyNames.contains(baseName) { return false }
      let isModernBundle =
        id.contains(".voice.compact.")
        || id.contains(".voice.enhanced.")
        || id.contains(".voice.premium.")
        || id.contains(".voice.super-compact.")
      if !isModernBundle && legacySyntheticNames.contains(baseName) {
        return false
      }
    }
    return true
  }

  public nonisolated static func normalizeLanguageTag(_ raw: String) -> String {
    let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: "_", with: "-")
    switch cleaned.lowercased() {
    case "ja": return "ja-JP"
    case "zh", "zh-cn", "zh-hans", "zh-hans-cn": return "zh-CN"
    case "zh-tw", "zh-hant", "zh-hant-tw": return "zh-TW"
    case "zh-hk", "yue", "yue-hk": return "zh-HK"
    case "en": return "en-US"
    case "ko": return "ko-KR"
    default: return cleaned
    }
  }

  /// Pure natural voice selector over candidate descriptors (deterministic for unit tests).
  public nonisolated static func selectBestNaturalCandidate(
    forLanguage lang: String,
    systemDefault: VoiceCandidate?,
    allVoices: [VoiceCandidate]
  ) -> VoiceCandidate? {
    let normalized = normalizeLanguageTag(lang)
    let primary = normalized.split(separator: "-").first.map { String($0).lowercased() } ?? ""
    guard !primary.isEmpty else { return nil }

    let natural = allVoices.filter {
      isNaturalVoice(
        identifier: $0.identifier,
        name: $0.name,
        isNovelty: $0.isNovelty,
        isPersonal: $0.isPersonal)
    }

    let exactMatches = natural.filter {
      $0.language.replacingOccurrences(of: "_", with: "-")
        .caseInsensitiveCompare(normalized) == .orderedSame
    }
    let bestExact = exactMatches.max { $0.qualityRank < $1.qualityRank }

    if let sys = systemDefault,
      isNaturalVoice(
        identifier: sys.identifier,
        name: sys.name,
        isNovelty: sys.isNovelty,
        isPersonal: sys.isPersonal)
    {
      let sysPrimary =
        sys.language.replacingOccurrences(of: "_", with: "-")
        .split(separator: "-").first.map { String($0).lowercased() } ?? ""
      if sysPrimary == primary {
        if sys.qualityRank >= 2 || sys.isPersonal { return sys }
        if let bestExact, bestExact.qualityRank > sys.qualityRank { return bestExact }
        return bestExact ?? sys
      }
    }

    if let bestExact { return bestExact }

    let primaryMatches = natural.filter {
      let p =
        $0.language.replacingOccurrences(of: "_", with: "-")
        .split(separator: "-").first.map { String($0).lowercased() } ?? ""
      return p == primary
    }
    return primaryMatches.max { $0.qualityRank < $1.qualityRank }
  }

  public var onFinish: (@MainActor (_ utteranceID: UUID, _ interrupted: Bool) -> Void)?
  private var synthesizer: AVSpeechSynthesizer?
  private var utteranceIDs: [ObjectIdentifier: UUID] = [:]
  private let managesAudioSession: Bool

  public init(managesAudioSession: Bool = true) {
    self.managesAudioSession = managesAudioSession
    super.init()
  }

  public var isSpeaking: Bool {
    (synthesizer?.isSpeaking ?? false) || !utteranceIDs.isEmpty
  }

  private func ensureSynthesizer() -> AVSpeechSynthesizer {
    if let synthesizer { return synthesizer }
    let s = AVSpeechSynthesizer()
    s.delegate = self
    synthesizer = s
    return s
  }

  public func resolveVoice(
    forLanguage lang: String?
  ) -> Result<AVSpeechSynthesisVoice?, CapacitorPluginError> {
    guard let lang = lang?.trimmingCharacters(in: .whitespacesAndNewlines), !lang.isEmpty else {
      return .success(nil)
    }
    let normalized = Self.normalizeLanguageTag(lang)
    let primary = normalized.split(separator: "-").first.map { String($0).lowercased() } ?? ""
    let allVoices = AVSpeechSynthesisVoice.speechVoices()
    let sysDefault = AVSpeechSynthesisVoice(language: normalized)

    if let best = Self.selectBestNaturalCandidate(
      forLanguage: normalized,
      systemDefault: sysDefault.map(VoiceCandidate.init),
      allVoices: allVoices.map(VoiceCandidate.init))
    {
      if let matched = allVoices.first(where: { $0.identifier == best.identifier })
        ?? AVSpeechSynthesisVoice(identifier: best.identifier)
      {
        return .success(matched)
      }
    }

    if let sysDefault {
      let sysPrimary =
        sysDefault.language.replacingOccurrences(of: "_", with: "-")
        .split(separator: "-").first.map { String($0).lowercased() } ?? ""
      if sysPrimary == primary {
        return .success(sysDefault)
      }
    }

    return .failure(
      CapacitorPluginError("Language not supported: \(lang)", code: "LANG_UNSUPPORTED"))
  }

  public func speak(id: UUID, text: String, voice: AVSpeechSynthesisVoice?, rate: Float) {
    let synth = ensureSynthesizer()
    if synth.isSpeaking || synth.isPaused {
      synth.stopSpeaking(at: .immediate)
    }
    if managesAudioSession {
      let session = AVAudioSession.sharedInstance()
      try? session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
      try? session.setActive(true)
    }
    let utterance = AVSpeechUtterance(string: text)
    if let voice { utterance.voice = voice }
    utterance.rate = rate
    utteranceIDs[ObjectIdentifier(utterance)] = id
    synth.speak(utterance)
  }

  public func stopImmediate() {
    guard let synthesizer else { return }
    if synthesizer.isSpeaking || synthesizer.isPaused {
      synthesizer.stopSpeaking(at: .immediate)
    }
    // Flush any remaining IDs if AVSpeechSynthesizer skipped delegate callbacks when idle.
    let leftover = Array(utteranceIDs.values)
    utteranceIDs.removeAll()
    for id in leftover {
      onFinish?(id, true)
    }
    deactivateAudioSessionIfIdle()
  }

  private func complete(_ utterance: AVSpeechUtterance, interrupted: Bool) {
    let key = ObjectIdentifier(utterance)
    guard let id = utteranceIDs.removeValue(forKey: key) else { return }
    onFinish?(id, interrupted)
    deactivateAudioSessionIfIdle()
  }

  private func deactivateAudioSessionIfIdle() {
    guard managesAudioSession, utteranceIDs.isEmpty else { return }
    try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
  }

  nonisolated public func speechSynthesizer(
    _ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance
  ) {
    let box = UncheckedBox(utterance)
    onMain { [weak self] in
      self?.complete(box.value, interrupted: false)
    }
  }

  nonisolated public func speechSynthesizer(
    _ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance
  ) {
    let box = UncheckedBox(utterance)
    onMain { [weak self] in
      self?.complete(box.value, interrupted: true)
    }
  }
}

/// `KesokuTts`: `@MainActor` `AVSpeechSynthesizer` plugin (`speak({text, lang?, rate?}) -> {interrupted}`, `stop()`).
@MainActor
public final class KesokuTtsPlugin: CapacitorPlugin {
  public static let maxTextChars = 4000

  public let backend: KesokuSpeechSynthesizing
  private var inFlightCalls: [UUID: CapacitorPluginCall] = [:]

  public init(backend: KesokuSpeechSynthesizing? = nil) {
    let resolvedBackend = backend ?? AVKesokuSpeechBackend()
    self.backend = resolvedBackend
    super.init(pluginId: "KesokuTts")
    resolvedBackend.onFinish = { [weak self] id, interrupted in
      self?.finishCall(id: id, interrupted: interrupted)
    }
  }

  public func invalidate() {
    backend.stopImmediate()
    for (_, call) in inFlightCalls {
      call.resolve(["interrupted": true])
    }
    inFlightCalls.removeAll()
  }

  public override var promiseMethods: [String] {
    ["speak", "stop"]
  }

  public nonisolated static func mapRate(_ rawRate: Double?) -> Float {
    let r = (rawRate?.isFinite == true) ? rawRate! : 1.0
    let factor = Float(min(3.0, max(0.25, r)))
    return min(
      AVSpeechUtteranceMaximumSpeechRate,
      max(AVSpeechUtteranceMinimumSpeechRate, AVSpeechUtteranceDefaultSpeechRate * factor))
  }

  public override func handle(_ call: CapacitorPluginCall) {
    switch call.methodName {
    case "speak":
      let text = (call.string("text") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      guard !text.isEmpty, text.count <= Self.maxTextChars else {
        call.reject("Invalid text", code: "INVALID_TEXT")
        return
      }
      let voice: AVSpeechSynthesisVoice?
      switch backend.resolveVoice(forLanguage: call.string("lang")) {
      case .success(let v):
        voice = v
      case .failure(let err):
        VibeDiagnosticLog.shared.log("TTS", "resolveVoice failed code=\(err.code ?? "unknown")")
        call.reject(err.message, code: err.code)
        return
      }

      // Interrupt any active utterance immediately before speaking the new one.
      if !inFlightCalls.isEmpty || backend.isSpeaking {
        let existing = inFlightCalls
        inFlightCalls.removeAll()
        backend.stopImmediate()
        for (_, prev) in existing {
          prev.resolve(["interrupted": true])
        }
      }

      let id = UUID()
      inFlightCalls[id] = call
      let rate = Self.mapRate(call.double("rate"))
      backend.speak(id: id, text: text, voice: voice, rate: rate)

    case "stop":
      let existing = inFlightCalls
      inFlightCalls.removeAll()
      backend.stopImmediate()
      for (_, prev) in existing {
        prev.resolve(["interrupted": true])
      }
      call.resolve()

    default:
      call.unimplemented()
    }
  }

  private func finishCall(id: UUID, interrupted: Bool) {
    if let call = inFlightCalls.removeValue(forKey: id) {
      call.resolve(["interrupted": interrupted])
    }
  }
}
