// Holds a computer's P-256 key in the Secure Enclave: `<blob> init | pub | sign`.
// The blob only works on this Mac, after its first unlock since boot. Exit 2: no enclave.
import CryptoKit
import Foundation
import Security

let arguments = CommandLine.arguments
guard arguments.count == 3 else { exit(64) }
let blob = URL(fileURLWithPath: arguments[1])

func stored() throws -> SecureEnclave.P256.Signing.PrivateKey {
    try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: Data(contentsOf: blob))
}

func spki(_ key: SecureEnclave.P256.Signing.PrivateKey) -> String {
    key.publicKey.derRepresentation.base64EncodedString()
}

guard SecureEnclave.isAvailable else { exit(2) }
do {
    switch arguments[2] {
    case "init":
        guard
            let access = SecAccessControlCreateWithFlags(
                nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, [.privateKeyUsage], nil)
        else { exit(1) }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        try key.dataRepresentation.write(to: blob, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: blob.path)
        print(spki(key))
    case "pub":
        print(spki(try stored()))
    case "sign":
        let message = FileHandle.standardInput.readDataToEndOfFile()
        print(try stored().signature(for: message).rawRepresentation.base64EncodedString())
    default:
        exit(64)
    }
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
