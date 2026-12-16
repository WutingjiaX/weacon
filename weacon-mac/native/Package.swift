// swift-tools-version: 6.0
import PackageDescription

#if os(macOS)
let dependencies: [Package.Dependency] = [
    .package(url: "https://github.com/migueldeicaza/SwiftTerm.git", exact: "1.21.0")
]
let appDependencies: [Target.Dependency] = ["WeaconCore", .product(name: "SwiftTerm", package: "SwiftTerm")]
#else
let dependencies: [Package.Dependency] = []
let appDependencies: [Target.Dependency] = ["WeaconCore"]
#endif

let package = Package(
    name: "WeaconMac",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "WeaconMac", targets: ["WeaconMac"])],
    dependencies: dependencies,
    targets: [
        .target(name: "WeaconCore"),
        .executableTarget(name: "WeaconMac", dependencies: appDependencies),
        .testTarget(name: "WeaconCoreTests", dependencies: ["WeaconCore"])
    ],
    swiftLanguageModes: [.v5]
)

#if os(macOS)
package.targets.append(.executableTarget(name: "WeaconMacSmoke", dependencies: appDependencies))
#endif
