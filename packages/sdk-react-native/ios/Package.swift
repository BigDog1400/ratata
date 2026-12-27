// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "RatataReplay",
    platforms: [
        .iOS(.v13),
        .macOS(.v13),
    ],
    products: [
        .library(name: "RatataReplayCore", targets: ["RatataReplayCore"]),
        .library(name: "RatataReplayUIKit", targets: ["RatataReplayUIKit"]),
        .library(name: "RatataReplaySwiftUI", targets: ["RatataReplaySwiftUI"]),
        .library(name: "RatataReactNativeBridge", targets: ["RatataReactNativeBridge"]),
    ],
    targets: [
        .target(
            name: "RatataReplayCore",
            dependencies: [],
            path: "Sources/RatataReplayCore"
        ),
        .target(
            name: "RatataReplayUIKit",
            dependencies: ["RatataReplayCore"],
            path: "Sources/RatataReplayUIKit"
        ),
        .target(
            name: "RatataReplaySwiftUI",
            dependencies: ["RatataReplayCore", "RatataReplayUIKit"],
            path: "Sources/RatataReplaySwiftUI"
        ),
        .target(
            name: "RatataReactNativeBridge",
            dependencies: ["RatataReplayCore", "RatataReplayUIKit", "RatataReplaySwiftUI"],
            path: "Sources/RatataReactNativeBridge"
        ),
        .testTarget(
            name: "RatataReplayCoreTests",
            dependencies: ["RatataReplayCore"],
            path: "Tests/RatataReplayCoreTests"
        ),
    ]
)
