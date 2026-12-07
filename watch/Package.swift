// swift-tools-version:5.9
// Only for testing the platform-independent logic on the Mac: `swift test` in this folder.
import PackageDescription
let package = Package(
    name: "RemoteCore",
    platforms: [.macOS(.v14), .watchOS(.v10)],
    targets: [
        .target(name: "RemoteCore", path: "Core"),
        .testTarget(name: "RemoteCoreTests", dependencies: ["RemoteCore"], path: "Tests"),
    ]
)
