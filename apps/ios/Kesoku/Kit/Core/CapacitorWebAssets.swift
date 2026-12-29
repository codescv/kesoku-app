import Foundation

/// Origin the bundled `@kesoku/client` WebView app is served from (matching Capacitor iOS).
public enum CapacitorServer {
  public static let scheme = "capacitor"
  public static let host = "localhost"
  public static let serverURL = "capacitor://localhost"
  public static let filePrefix = "/_capacitor_file_"
  public static let contentPrefix = "/_capacitor_content_"

  /// Builds a `capacitor://localhost/_capacitor_file_<encoded-abs-path>` URL for local `fetch`.
  public static func convertFileSrc(_ absolutePath: String) -> String {
    var allowed = CharacterSet.urlPathAllowed
    allowed.remove(charactersIn: "?#%")
    let segments = absolutePath.split(separator: "/", omittingEmptySubsequences: false).map { seg in
      String(seg).addingPercentEncoding(withAllowedCharacters: allowed) ?? String(seg)
    }
    let encodedPath = segments.joined(separator: "/")
    let suffix = encodedPath.hasPrefix("/") ? encodedPath : "/" + encodedPath
    return serverURL + filePrefix + suffix
  }
}

/// MIME types for bundled web assets, picked media, fonts, and recorded/streamed audio.
public enum CapacitorMIME {
  private static let table: [String: String] = [
    "html": "text/html; charset=utf-8",
    "htm": "text/html; charset=utf-8",
    "xhtml": "application/xhtml+xml",
    "js": "application/javascript; charset=utf-8",
    "mjs": "application/javascript; charset=utf-8",
    "css": "text/css; charset=utf-8",
    "json": "application/json",
    "webmanifest": "application/manifest+json",
    "map": "application/json",
    "txt": "text/plain; charset=utf-8",
    "md": "text/markdown; charset=utf-8",
    "xml": "application/xml",
    "svg": "image/svg+xml",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "heic": "image/heic",
    "heif": "image/heif",
    "avif": "image/avif",
    "bmp": "image/bmp",
    "ico": "image/x-icon",
    "woff": "font/woff",
    "woff2": "font/woff2",
    "ttf": "font/ttf",
    "otf": "font/otf",
    "wasm": "application/wasm",
    "gz": "application/octet-stream",
    "bin": "application/octet-stream",
    "mp3": "audio/mpeg",
    "m4a": "audio/mp4",
    "aac": "audio/aac",
    "wav": "audio/wav",
    "ogg": "audio/ogg",
    "opus": "audio/ogg",
    "webm": "audio/webm",
    "flac": "audio/flac",
    "mp4": "video/mp4",
  ]

  public static func type(forPath path: String) -> String {
    let ext = (path as NSString).pathExtension.lowercased()
    return table[ext] ?? "application/octet-stream"
  }
}

/// A satisfiable inclusive byte range `start...end` of a file.
public struct CapacitorByteRange: Equatable, Sendable {
  public let start: Int64
  public let end: Int64
  public var length: Int64 { end - start + 1 }

  public init(start: Int64, end: Int64) {
    self.start = start
    self.end = end
  }
}

/// Parsed HTTP `Range` request header (RFC 9110 §14.2, first range only).
public enum CapacitorRangeRequest: Equatable, Sendable {
  case full
  case partial(CapacitorByteRange)
  case unsatisfiable

  public static func parse(_ header: String?, fileSize: Int64) -> CapacitorRangeRequest {
    guard let header = header?.trimmingCharacters(in: .whitespaces), !header.isEmpty else {
      return .full
    }
    guard header.lowercased().hasPrefix("bytes=") else { return .full }
    let spec =
      header.dropFirst("bytes=".count).split(separator: ",").first.map(String.init)?
      .trimmingCharacters(in: .whitespaces) ?? ""
    guard let dash = spec.firstIndex(of: "-") else { return .full }
    let startText = spec[spec.startIndex..<dash].trimmingCharacters(in: .whitespaces)
    let endText = spec[spec.index(after: dash)...].trimmingCharacters(in: .whitespaces)
    if startText.isEmpty {
      guard let suffix = Int64(endText), suffix > 0 else {
        return endText.isEmpty ? .full : .unsatisfiable
      }
      guard fileSize > 0 else { return .unsatisfiable }
      let start = max(0, fileSize - suffix)
      return .partial(CapacitorByteRange(start: start, end: fileSize - 1))
    }
    guard let start = Int64(startText), start >= 0 else { return .full }
    guard start < fileSize else { return .unsatisfiable }
    var end = fileSize - 1
    if !endText.isEmpty {
      guard let requested = Int64(endText) else { return .full }
      guard requested >= start else { return .unsatisfiable }
      end = min(requested, fileSize - 1)
    }
    return .partial(CapacitorByteRange(start: start, end: end))
  }
}

/// Decodes raw percent-encoded UTF-8 sequences leniently (preserving literal `%` when malformed).
public enum CapacitorPercentDecode {
  public static func lenient(_ s: String) -> String {
    guard s.contains("%") else { return s }
    let bytes = Array(s.utf8)
    var out: [UInt8] = []
    out.reserveCapacity(bytes.count)
    func hex(_ b: UInt8) -> UInt8? {
      switch b {
      case 0x30...0x39: return b - 0x30
      case 0x41...0x46: return b - 0x41 + 10
      case 0x61...0x66: return b - 0x61 + 10
      default: return nil
      }
    }
    var i = 0
    while i < bytes.count {
      if bytes[i] == 0x25, i + 2 < bytes.count, let hi = hex(bytes[i + 1]),
        let lo = hex(bytes[i + 2])
      {
        out.append(hi << 4 | lo)
        i += 3
      } else {
        out.append(bytes[i])
        i += 1
      }
    }
    return String(decoding: out, as: UTF8.self)
  }
}

/// What a `capacitor://localhost/...` request refers to.
public enum CapacitorRoute: Equatable, Sendable {
  /// A bundled web asset path relative to the `www` root (e.g. `index.html`, `assets/index.js`).
  case asset(String)
  /// An absolute local sandbox path (`/_capacitor_file_<path>`).
  case file(String)
  /// Unsupported / malformed / path-traversal request (mapped to HTTP 400).
  case invalid(String)

  public static func resolve(_ url: URL) -> CapacitorRoute {
    let rawPath = rawPercentEncodedPath(url)
    if rawPath.hasPrefix(CapacitorServer.filePrefix) {
      let encoded = String(rawPath.dropFirst(CapacitorServer.filePrefix.count))
      let decoded = CapacitorPercentDecode.lenient(encoded)
      guard !decoded.contains("\0"), !decoded.contains("\\") else {
        return .invalid("invalid path character")
      }
      guard decoded.hasPrefix("/") else { return .invalid("file path must be absolute") }
      if decoded.split(separator: "/").contains("..") {
        return .invalid("path traversal")
      }
      return .file(decoded)
    }
    if rawPath.hasPrefix(CapacitorServer.contentPrefix) {
      return .invalid("content:// URIs are Android-only")
    }
    let decoded = CapacitorPercentDecode.lenient(rawPath)
    guard !decoded.contains("\0"), !decoded.contains("\\") else {
      return .invalid("invalid path character")
    }
    var relative = decoded
    while relative.hasPrefix("/") { relative.removeFirst() }
    if relative.isEmpty { relative = "index.html" }
    if relative.split(separator: "/").contains(where: { $0 == ".." }) {
      return .invalid("path traversal")
    }
    return .asset(relative)
  }

  static func rawPercentEncodedPath(_ url: URL) -> String {
    if let components = URLComponents(url: url, resolvingAgainstBaseURL: false) {
      return components.percentEncodedPath
    }
    var rest = url.absoluteString
    if let schemeEnd = rest.range(of: "://") {
      rest = String(rest[schemeEnd.upperBound...])
      rest = rest.firstIndex(of: "/").map { String(rest[$0...]) } ?? "/"
    }
    if let hash = rest.firstIndex(of: "#") { rest = String(rest[..<hash]) }
    if let q = rest.firstIndex(of: "?") { rest = String(rest[..<q]) }
    return rest
  }
}

/// Finds bundled `www` assets regardless of how the build system structured the resources.
public struct CapacitorWebAssetResolver: Sendable {
  public let roots: [URL]
  private let flatFallbackBundles: [URL]

  public init(roots: [URL], flatFallbackBundles: [URL] = []) {
    self.roots = roots
    self.flatFallbackBundles = flatFallbackBundles
  }

  public init(bundles: [Bundle]) {
    var roots: [URL] = []
    var flat: [URL] = []
    let fm = FileManager.default
    for bundle in bundles {
      guard let base = bundle.resourceURL else { continue }
      for sub in ["www", "Resources/www", "public"] {
        let dir = base.appendingPathComponent(sub, isDirectory: true)
        if fm.fileExists(atPath: dir.appendingPathComponent("index.html").path),
          !roots.contains(dir)
        {
          roots.append(dir)
        }
      }
      if !flat.contains(base) { flat.append(base) }
    }
    self.init(roots: roots, flatFallbackBundles: flat)
  }

  public func url(for relativePath: String) -> URL? {
    let fm = FileManager.default
    var isDir: ObjCBool = false
    for root in roots {
      let candidate = root.appendingPathComponent(relativePath)
      if fm.fileExists(atPath: candidate.path, isDirectory: &isDir), !isDir.boolValue {
        return candidate
      }
    }
    let name = (relativePath as NSString).lastPathComponent
    for base in flatFallbackBundles {
      for candidate in [
        base.appendingPathComponent(relativePath), base.appendingPathComponent(name),
      ] {
        if fm.fileExists(atPath: candidate.path, isDirectory: &isDir), !isDir.boolValue {
          return candidate
        }
      }
    }
    return nil
  }

  /// Resolves an asset with SPA fallback: extension-less unknown routes serve `index.html`.
  public func resolve(_ relativePath: String) -> URL? {
    if let url = url(for: relativePath) { return url }
    if (relativePath as NSString).pathExtension.isEmpty { return url(for: "index.html") }
    return nil
  }

  /// `native-bridge.js` shipped next to (or inside) the `www` root.
  public func nativeBridgeURL() -> URL? {
    let fm = FileManager.default
    var candidates: [URL] = []
    for root in roots {
      candidates.append(root.deletingLastPathComponent().appendingPathComponent("native-bridge.js"))
      candidates.append(root.appendingPathComponent("native-bridge.js"))
    }
    for base in flatFallbackBundles {
      candidates.append(base.appendingPathComponent("native-bridge.js"))
      candidates.append(base.appendingPathComponent("Resources/native-bridge.js"))
    }
    return candidates.first { fm.fileExists(atPath: $0.path) }
  }
}
