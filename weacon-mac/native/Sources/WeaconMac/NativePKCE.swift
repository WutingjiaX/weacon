#if os(macOS)
import Foundation
import CryptoKit
import WeaconCore

struct NativePKCE {
    static func attempt() throws -> LoginAttempt {
        let state = token(), verifier = token()
        let challenge = base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
        return try LoginAttempt(state: state, verifier: verifier, challenge: challenge)
    }
    static func token() -> String {
        var random = SystemRandomNumberGenerator()
        return base64URL(Data((0..<32).map { _ in UInt8.random(in: .min ... .max, using: &random) }))
    }
    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
#endif
