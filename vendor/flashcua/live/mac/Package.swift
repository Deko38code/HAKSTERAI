// swift-tools-version:5.9
import PackageDescription
let package = Package(name: "Live", platforms: [.macOS("26.0")], targets: [
    .target(name: "CLiveNet", linkerSettings: [.unsafeFlags(["-L../net/target/release"]), .linkedLibrary("livenet"), .linkedLibrary("z")]),
    .executableTarget(name: "Live", dependencies: ["CLiveNet"], swiftSettings: [.unsafeFlags(["-Ounchecked"])]),
    .testTarget(name: "LiveTests", dependencies: ["Live"]),
])
