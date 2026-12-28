import Foundation
import Security
import CommonCrypto
import CryptoKit
import SQLite3

struct ChromeProfile: Equatable {
    let directory: String
    let displayName: String
    let cookiesURL: URL
}

struct ChromeCookieLoadResult {
    let cookies: [HTTPCookie]
    let statusMessage: String?
}

enum ChromeCookieError: Error, LocalizedError {
    case keychainDenied(OSStatus)
    case keyDerivationFailed(Int32)
    case profileNotFound(String)
    case databaseOpenFailed(Int32)

    var errorDescription: String? {
        switch self {
        case .keychainDenied(let status):
            return status == errSecItemNotFound
                ? "Chrome Safe Storage not found in Keychain."
                : "Chrome Keychain access unavailable (status \(status))."
        case .keyDerivationFailed:
            return "Could not derive Chrome cookie decryption key."
        case .profileNotFound(let profile):
            return "Chrome cookie database not found for profile \(profile)."
        case .databaseOpenFailed:
            return "Could not read Chrome cookie database snapshot."
        }
    }
}

/// Reads macOS Chrome cookies without modifying Chrome's private files.
/// Cookies are kept strictly native and never exposed to function packs.
final class ChromeCookieReader {
    typealias PasswordProvider = () throws -> Data

    private static let chromeEpochOffsetSeconds: Double = 11_644_473_600.0
    private static let pbkdf2Salt = Data("saltysalt".utf8)
    private static let pbkdf2Iterations: UInt32 = 1003
    private static let aesKeyLength = 16
    private static let aesIV = Data(repeating: 0x20, count: kCCBlockSizeAES128)
    private static let v10Prefix = Data("v10".utf8)

    let chromeDirectory: URL
    private let passwordProvider: PasswordProvider
    private let lock = NSLock()
    private var cachedKey: Data?

    init(
        chromeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Google/Chrome", isDirectory: true),
        passwordProvider: @escaping PasswordProvider = ChromeCookieReader.readKeychainPassword
    ) {
        self.chromeDirectory = chromeDirectory
        self.passwordProvider = passwordProvider
    }

    func clearCachedKey() {
        lock.lock()
        cachedKey = nil
        lock.unlock()
    }

    static func readKeychainPassword() throws -> Data {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "Chrome Safe Storage",
            kSecAttrAccount as String: "Chrome",
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else {
            throw ChromeCookieError.keychainDenied(status)
        }
        return data
    }

    static func deriveAESKey(from password: Data) throws -> Data {
        var derived = Data(count: aesKeyLength)
        let status: Int32 = derived.withUnsafeMutableBytes { derivedBytes in
            password.withUnsafeBytes { passwordBytes in
                pbkdf2Salt.withUnsafeBytes { saltBytes in
                    CCKeyDerivationPBKDF(
                        CCPBKDFAlgorithm(kCCPBKDF2),
                        passwordBytes.bindMemory(to: Int8.self).baseAddress,
                        password.count,
                        saltBytes.bindMemory(to: UInt8.self).baseAddress,
                        pbkdf2Salt.count,
                        CCPseudoRandomAlgorithm(kCCPRFHmacAlgSHA1),
                        pbkdf2Iterations,
                        derivedBytes.bindMemory(to: UInt8.self).baseAddress,
                        aesKeyLength
                    )
                }
            }
        }
        guard status == kCCSuccess else {
            throw ChromeCookieError.keyDerivationFailed(status)
        }
        return derived
    }

    private func aesKey() throws -> Data {
        lock.lock()
        if let cached = cachedKey {
            lock.unlock()
            return cached
        }
        lock.unlock()

        let password = try passwordProvider()
        let derived = try Self.deriveAESKey(from: password)

        lock.lock()
        cachedKey = derived
        lock.unlock()
        return derived
    }

    func discoverProfiles() -> [ChromeProfile] {
        let fm = FileManager.default
        var namesByDir = [String: String]()
        let localStateURL = chromeDirectory.appendingPathComponent("Local State")
        if let data = try? Data(contentsOf: localStateURL),
           let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let profile = root["profile"] as? [String: Any],
           let infoCache = profile["info_cache"] as? [String: Any] {
            for (dir, raw) in infoCache {
                guard let info = raw as? [String: Any] else { continue }
                let label = (info["name"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                    ?? (info["gaia_name"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                    ?? dir
                let email = (info["user_name"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                namesByDir[dir] = email.map { "\(label) (\($0))" } ?? label
            }
        }

        let excluded: Set<String> = ["System Profile", "Guest Profile"]
        guard let entries = try? fm.contentsOfDirectory(at: chromeDirectory, includingPropertiesForKeys: [.isDirectoryKey]) else {
            return []
        }

        var profiles = [ChromeProfile]()
        for entry in entries {
            let name = entry.lastPathComponent
            if excluded.contains(name) { continue }
            let cookiesURL = entry.appendingPathComponent("Cookies")
            guard fm.fileExists(atPath: cookiesURL.path) else { continue }
            let label = namesByDir[name] ?? name
            let display = label == name ? name : "\(name) · \(label)"
            profiles.append(ChromeProfile(directory: name, displayName: display, cookiesURL: cookiesURL))
        }

        profiles.sort { lhs, rhs in
            if lhs.directory == "Default" { return true }
            if rhs.directory == "Default" { return false }
            return lhs.directory.localizedStandardCompare(rhs.directory) == .orderedAscending
        }
        return profiles
    }

    static func candidateHostKeys(for rawHost: String) -> [String] {
        let host = rawHost.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        guard !host.isEmpty else { return [] }
        var keys = [host, "." + host]
        let labels = host.split(separator: ".")
        if labels.count >= 2 {
            // Walk parent domains containing at least two labels (never match bare TLDs like ".com").
            for start in 1..<(labels.count - 1) {
                let parent = labels[start...].joined(separator: ".")
                keys.append("." + parent)
            }
        }
        return Array(NSOrderedSet(array: keys)) as? [String] ?? keys
    }

    func loadCookies(for url: URL, profile: String, now: Date = Date()) -> ChromeCookieLoadResult {
        guard let host = url.host?.lowercased(), !host.isEmpty else {
            return ChromeCookieLoadResult(cookies: [], statusMessage: nil)
        }
        guard url.scheme?.lowercased() == "https" else {
            return ChromeCookieLoadResult(cookies: [], statusMessage: nil)
        }

        let profileDir = chromeDirectory.appendingPathComponent(profile, isDirectory: true)
        let sourceCookies = profileDir.appendingPathComponent("Cookies")
        guard FileManager.default.fileExists(atPath: sourceCookies.path) else {
            return ChromeCookieLoadResult(cookies: [], statusMessage: ChromeCookieError.profileNotFound(profile).localizedDescription)
        }

        let key: Data
        do {
            key = try aesKey()
        } catch {
            return ChromeCookieLoadResult(cookies: [], statusMessage: error.localizedDescription)
        }

        do {
            let cookies = try readSnapshotCookies(
                profileDir: profileDir,
                host: host,
                key: key,
                now: now
            )
            return ChromeCookieLoadResult(cookies: cookies, statusMessage: nil)
        } catch {
            return ChromeCookieLoadResult(cookies: [], statusMessage: error.localizedDescription)
        }
    }

    private func readSnapshotCookies(profileDir: URL, host: String, key: Data, now: Date) throws -> [HTTPCookie] {
        let fm = FileManager.default
        let tempDir = fm.temporaryDirectory.appendingPathComponent("cc-chrome-cookies-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: tempDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: tempDir) }

        for filename in ["Cookies", "Cookies-wal", "Cookies-shm"] {
            let src = profileDir.appendingPathComponent(filename)
            if fm.fileExists(atPath: src.path) {
                let dst = tempDir.appendingPathComponent(filename)
                try fm.copyItem(at: src, to: dst)
            }
        }

        let copyPath = tempDir.appendingPathComponent("Cookies").path
        var db: OpaquePointer?
        let openStatus = sqlite3_open_v2(copyPath, &db, SQLITE_OPEN_READONLY, nil)
        guard openStatus == SQLITE_OK, let db else {
            if let db { sqlite3_close(db) }
            throw ChromeCookieError.databaseOpenFailed(openStatus)
        }
        defer { sqlite3_close(db) }

        let schemaVersion = readSchemaVersion(db: db)
        let hostKeys = Self.candidateHostKeys(for: host)
        guard !hostKeys.isEmpty else { return [] }

        let placeholders = Array(repeating: "?", count: hostKeys.count).joined(separator: ",")
        let sql = """
        SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, has_expires, samesite
        FROM cookies
        WHERE host_key IN (\(placeholders))
        """

        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            return []
        }
        defer { sqlite3_finalize(stmt) }

        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for (index, keyValue) in hostKeys.enumerated() {
            sqlite3_bind_text(stmt, Int32(index + 1), keyValue, -1, transient)
        }

        var result = [HTTPCookie]()
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard let hostKey = columnString(stmt, 0),
                  let name = columnString(stmt, 1), !name.isEmpty else {
                continue
            }
            let plainValue = columnString(stmt, 2) ?? ""
            let encryptedValue = columnBlob(stmt, 3)
            let path = columnString(stmt, 4).flatMap { $0.isEmpty ? nil : $0 } ?? "/"
            let expiresUTC = sqlite3_column_int64(stmt, 5)
            let isSecure = sqlite3_column_int(stmt, 6) != 0
            let isHTTPOnly = sqlite3_column_int(stmt, 7) != 0
            let hasExpires = sqlite3_column_int(stmt, 8) != 0
            let sameSite = sqlite3_column_int(stmt, 9)

            var expiresDate: Date?
            if hasExpires && expiresUTC > 0 {
                let unixSeconds = Double(expiresUTC) / 1_000_000.0 - Self.chromeEpochOffsetSeconds
                let date = Date(timeIntervalSince1970: unixSeconds)
                if date <= now { continue }
                expiresDate = date
            }

            let value: String
            if !plainValue.isEmpty {
                value = plainValue
            } else if let decrypted = Self.decryptValue(encryptedValue, key: key, hostKey: hostKey, schemaVersion: schemaVersion) {
                value = decrypted
            } else {
                continue
            }

            var props: [HTTPCookiePropertyKey: Any] = [
                .domain: hostKey,
                .path: path,
                .name: name,
                .value: value
            ]
            if isSecure {
                props[.secure] = "TRUE"
            }
            if isHTTPOnly {
                props[HTTPCookiePropertyKey("HttpOnly")] = "TRUE"
            }
            if let expiresDate {
                props[.expires] = expiresDate
            } else {
                props[.discard] = "TRUE"
            }
            if sameSite == 1 {
                props[.sameSitePolicy] = HTTPCookieStringPolicy.sameSiteLax
            } else if sameSite == 2 {
                props[.sameSitePolicy] = HTTPCookieStringPolicy.sameSiteStrict
            }

            if let cookie = HTTPCookie(properties: props) {
                result.append(cookie)
            }
        }
        return result
    }

    private func readSchemaVersion(db: OpaquePointer) -> Int {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT value FROM meta WHERE key = 'version'", -1, &stmt, nil) == SQLITE_OK,
              let stmt else { return 0 }
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW, let text = columnString(stmt, 0) else { return 0 }
        return Int(text) ?? 0
    }

    private func columnString(_ stmt: OpaquePointer, _ index: Int32) -> String? {
        guard let cString = sqlite3_column_text(stmt, index) else { return nil }
        return String(cString: cString)
    }

    private func columnBlob(_ stmt: OpaquePointer, _ index: Int32) -> Data {
        let count = Int(sqlite3_column_bytes(stmt, index))
        guard count > 0, let bytes = sqlite3_column_blob(stmt, index) else { return Data() }
        return Data(bytes: bytes, count: count)
    }

    static func decryptValue(_ encrypted: Data, key: Data, hostKey: String, schemaVersion: Int) -> String? {
        guard encrypted.count > v10Prefix.count, encrypted.prefix(v10Prefix.count) == v10Prefix else {
            return nil
        }
        let ciphertext = Data(encrypted.dropFirst(v10Prefix.count))
        guard !ciphertext.isEmpty, ciphertext.count % kCCBlockSizeAES128 == 0 else {
            return nil
        }

        var plaintext = Data(count: ciphertext.count + kCCBlockSizeAES128)
        var outLength: size_t = 0
        let status: CCCryptorStatus = plaintext.withUnsafeMutableBytes { outBytes in
            ciphertext.withUnsafeBytes { inBytes in
                key.withUnsafeBytes { keyBytes in
                    aesIV.withUnsafeBytes { ivBytes in
                        CCCrypt(
                            CCOperation(kCCDecrypt),
                            CCAlgorithm(kCCAlgorithmAES),
                            CCOptions(kCCOptionPKCS7Padding),
                            keyBytes.baseAddress,
                            key.count,
                            ivBytes.baseAddress,
                            inBytes.baseAddress,
                            ciphertext.count,
                            outBytes.baseAddress,
                            outBytes.count,
                            &outLength
                        )
                    }
                }
            }
        }
        guard status == kCCSuccess else { return nil }
        var payload = plaintext.prefix(outLength)

        // Chromium DB version >= 24 prepends SHA256(host_key) (32 bytes) before the cookie value.
        if schemaVersion >= 24 && payload.count >= 32 {
            let expectedHash = Data(SHA256.hash(data: Data(hostKey.utf8)))
            if payload.prefix(32) == expectedHash {
                payload = payload.dropFirst(32)
            }
        }
        return String(data: payload, encoding: .utf8)
    }
}
